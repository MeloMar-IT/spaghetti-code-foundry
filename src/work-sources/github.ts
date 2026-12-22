import { isLocalRepoName } from "../auth/local-name.js";
import { commentId, commentOnIssue, gh, ghJson, issueComments } from "../github.js";
import type { Comment } from "../github.js";
import { isNotFound } from "../stories/github-store.js";
import { storeFor } from "../stories/store.js";
import { GITHUB_SOURCE_NAME, WORK_SOURCE_TIMEOUT_MS, parseWorkComment, parseWorkItem, type WorkComment, type WorkItem, type WorkSource } from "./contract.js";

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const COMMENT_ID_RE = /^\d{1,20}$/;

interface IssueView {
  number: number;
  title: string;
  state?: string;
  body?: string | null;
  labels?: { name: string }[];
  createdAt?: string;
  updatedAt?: string;
}

function toItem(x: IssueView, state: "open" | "closed"): WorkItem {
  const item = parseWorkItem({
    id: x.number,
    title: x.title,
    body: x.body ?? "",
    statuses: (x.labels ?? []).map((l) => l?.name),
    state,
    ...(x.createdAt ? { createdAt: x.createdAt } : {}),
    ...(x.updatedAt ? { updatedAt: x.updatedAt } : {}),
  });
  if (!item) throw new Error("GitHub gave an issue that is not valid");
  return item;
}

/**
 * GitHub issues as a work source (#1767). It makes the gh calls the code makes today (src/github.ts, GitHubStore) and checks what gh
 * answers at run time. It is proven against the contract in tests; no watcher uses it yet. One deadline covers the calls of one function.
 */
export function githubWorkSource(repo: string, o?: { timeoutMs?: number }): WorkSource {
  if (typeof repo !== "string" || !REPO_RE.test(repo) || isLocalRepoName(repo)) throw new TypeError("githubWorkSource(repo): not a GitHub repository");
  const total = o?.timeoutMs ?? WORK_SOURCE_TIMEOUT_MS;
  /** The time left of one function's deadline; throws when the signal is aborted or the time is up. */
  const budget = (signal: AbortSignal): (() => number) => {
    const end = Date.now() + total;
    return () => {
      signal.throwIfAborted();
      const left = end - Date.now();
      if (left <= 0) throw new Error("out of time");
      return left;
    };
  };
  return {
    name: GITHUB_SOURCE_NAME,
    async listOpen(status, limit, signal) {
      const left = budget(signal);
      const issues = await storeFor(repo).listOpenWithLabel(status, { limit, timeoutMs: left() });
      if (!Array.isArray(issues)) throw new Error("GitHub gave a list that is not valid");
      return issues.map((i) => toItem(i, "open"));
    },
    async read(id, signal) {
      const left = budget(signal);
      let view: IssueView;
      try {
        view = await ghJson<IssueView>(["issue", "view", String(id), "--repo", repo, "--json", "number,title,state,body,labels"], undefined, left());
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
      const state = String(view?.state ?? "").toLowerCase();
      if (state !== "open" && state !== "closed") throw new Error("GitHub gave a state that is not valid");
      const item = toItem(view, state);
      const raw: Comment[] = await issueComments(repo, id, left());
      const comments: WorkComment[] = [];
      for (const c of Array.isArray(raw) ? raw : []) {
        const cid = commentId(c?.url);
        if (!cid) continue;
        const w = parseWorkComment({ id: cid, author: c.author?.login, body: c.body ?? "", createdAt: c.createdAt, mine: c.viewerDidAuthor === true });
        if (!w) throw new Error("GitHub gave a comment that is not valid");
        comments.push(w);
      }
      return { item, comments };
    },
    async postComment(id, body, signal) {
      const posted = await commentOnIssue(repo, id, body, budget(signal)());
      if (!posted) throw new Error("GitHub gave no comment id");
      return { id: posted };
    },
    async editComment(id, cid, body, signal) {
      if (typeof cid !== "string" || !COMMENT_ID_RE.test(cid)) throw new TypeError("not a GitHub comment id");
      await gh(["api", `repos/${repo}/issues/comments/${cid}`, "-X", "PATCH", "--input", "-"], undefined, budget(signal)(), JSON.stringify({ body }));
    },
    async addStatus(id, status, signal) {
      await storeFor(repo).setLabels(id, status, [], budget(signal)());
    },
    async removeStatus(id, status, signal) {
      await storeFor(repo).setLabels(id, undefined, [status], budget(signal)());
    },
    async isClosed(id, signal) {
      const out = (await gh(["issue", "view", String(id), "--repo", repo, "--json", "state", "--jq", ".state"], undefined, budget(signal)())).trim().toUpperCase();
      if (out !== "OPEN" && out !== "CLOSED") throw new Error("GitHub gave a state that is not valid");
      return out === "CLOSED";
    },
  };
}
