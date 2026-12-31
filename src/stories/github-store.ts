import type { CheckRun } from "../delivery/handoff.js";
import * as github from "../github.js";
import { gh, ghInherit, ghJson } from "../github.js";
import type { Comment, Issue, RestIssue, UpsertOptions, UpsertResult } from "../github.js";
import { lastCiOf } from "./ci-last.js";
import { mergeStateLine } from "./merge-state.js";
import type { BranchMergeState, ChangeActivity, ChangeForFix, ChangeForReview, ChangeId, ChangeRef, ChangeReview, ChangeState, CommitStatusToSet, GhCall, ReviewThread, ReviewToPost, GhRunner, MergedChange, OpenChange, PlatformRunner, ReleaseCalls, ReviewComment, StoryState, StoryStore, SyncStories, SyncStory } from "./store.js";

const whole = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= max;

/** A number that ends up in an argument or an API path: only a positive whole number may. */
function number(n: unknown, what: string): number {
  if (!whole(n)) throw new Error(`not ${what}`);
  return n;
}

/** A pull request as gh takes it: its number or its https address. Anything else could become a gh option. */
function changeRef(pr: ChangeId): string {
  if (typeof pr === "number" && whole(pr)) return String(pr);
  if (typeof pr === "string" && (/^[0-9]{1,15}$/.test(pr) || /^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/[0-9]+$/.test(pr))) return pr;
  throw new Error("not a pull request");
}

// The jq programs of the old pull_ticket step, byte for byte: what tools/story saves must not change.
const FOUNDRY_IDS = String.raw`[.comments[] | select(.viewerDidAuthor == true and ((.body // "") | contains("<!-- claude-factory") or contains("<!-- spaghetti-code-foundry"))) | (.url // "") | select(test("#issuecomment-[0-9]+$")) | capture("#issuecomment-(?<id>[0-9]+)$").id | tonumber]`;
const TICKET_TEXT = String.raw`
  "# #\(.number): \(.title)\n\(.url)\nLabels: \([.labels[].name] | join(", "))\n\n\(.body // "" | gsub("(?m)^--- comment by"; "> --- comment by"))\n"
  + ([.comments[] | "\n--- comment by \(.author.login)\(if .viewerDidAuthor == true and ((.body // "") | contains("<!-- claude-factory") or contains("<!-- spaghetti-code-foundry")) then " (Foundry)" else "" end):\n\(.body // "" | gsub("(?m)^--- comment by"; "> --- comment by"))"] | join("\n"))`;

// The programs of the flow steps that moved here, as the shell lines had them (without the doubled backslashes of build-flows.mjs).
const PLAIN_TEXT = String.raw`
    "# #\(.number): \(.title)\nLabels: \([.labels[].name] | join(", "))\n\n\(.body)\n"
    + ([.comments[] | "\n--- comment by \(.author.login):\n\(.body)"] | join("\n"))`;
const AUTHORS_QUERY = String.raw`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){author{login} editor{login}}}}`;
const MINE_QUERY = String.raw`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){viewerDidAuthor}}}`;
const AUTHORS_JQ =String.raw`.data.repository.issue | [(.author.login // ""), (.editor.login // "")] | join(" ")`;
const CI_RUN_TEXT = String.raw`"workflow: \(.workflowName)\ncommit: \(.headSha)\nbranch: \(.headBranch)\nurl: \(.url)"`;
const CHANGE_TEXT =String.raw`"# PR #\(.number // "") \(.title)\n\(.body)\n"`;
const REVIEW_COMMENTS = String.raw`.[] | select(.body | (contains("claude-factory") or contains("spaghetti-code-foundry")) | not) | "--- \(.user.login) on \(.path):\(.line // .original_line):\n\(.body)\n"`;
const REVIEWS = String.raw`
  (.reviews[] | select(.body != "") | "--- review by \(.author.login) (\(.state)):\n\(.body)\n"),
  (.comments[] | select(.body | (contains("claude-factory") or contains("spaghetti-code-foundry")) | not) | "--- \(.author.login):\n\(.body)\n")`;

// The review threads of a pull request: one page of 100, `$endCursor` and `pageInfo` as `gh api --paginate` needs them; only the first comment of a thread.
const THREADS_QUERY = String.raw`query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated resolvedBy{login} path line originalLine comments(first:20){totalCount nodes{author{login __typename} viewerDidAuthor body isMinimized pullRequestReview{fullDatabaseId} reactionGroups{content users(first:20){nodes{login __typename}}}}}}}}}}`;
// `up` and `down` are the logins of people (not bots) who reacted 👍 ❤️ 🎉 🚀, or 👎 😕, to the first comment; `replies` are the later comments (#1737).
const reacted = (contents: string): string => `[.comments.nodes[0].reactionGroups[]? | select(.content | IN(${contents})) | .users.nodes[]? | select((.__typename // "") != "Bot") | .login]`;
const THREADS_JQ = String.raw`.data.repository.pullRequest.reviewThreads.nodes[] | {id, isResolved, isOutdated, path: (.path // ""), line: (.line // .originalLine // 0), comments: .comments.totalCount, author: (.comments.nodes[0].author.login // ""), body: (.comments.nodes[0].body // ""), reviewId: ((.comments.nodes[0].pullRequestReview.fullDatabaseId // "0") | tonumber), mine: (.comments.nodes[0].viewerDidAuthor == true), resolvedBy: (.resolvedBy.login // ""), minimized: (.comments.nodes[0].isMinimized // false), up: `
  + reacted('"THUMBS_UP","HEART","HOORAY","ROCKET"')
  + ", down: "
  + reacted('"THUMBS_DOWN","CONFUSED"')
  + String.raw`, replies: [.comments.nodes[1:][]? | select((.author.__typename // "") != "Bot") | {author: (.author.login // ""), body: ((.body // "")[0:1000])}]}`;
/** The reviews the viewer wrote: GitHub's answer for a token with no login (a GitHub App). A null id prints `null`, which the parser rejects. */
const OWN_REVIEWS_QUERY = String.raw`query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviews(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{fullDatabaseId viewerDidAuthor}}}}}`;
/** One JSON object per review of each page; the viewer's own are picked by `parseOwnReviewLines`, which checks every id. */
const OWN_REVIEWS_JQ = String.raw`.data.repository.pullRequest.reviews.nodes[] | {fullDatabaseId, viewerDidAuthor}`;

/**
 * The ids of the reviews the viewer wrote, from the lines gh prints for OWN_REVIEWS_QUERY (one JSON object per review, every page).
 * Strict: a line that is not an object, or a review whose id is null or not a safe positive integer, throws. Blank lines are skipped.
 */
export function parseOwnReviewLines(out: string): number[] {
  const bad = (): never => {
    throw new Error("gh gave no usable list of the own reviews");
  };
  const ids: number[] = [];
  for (const l of out.split("\n")) {
    if (l.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(l);
    } catch {
      return bad();
    }
    if (typeof parsed !== "object" || parsed === null) return bad();
    const review = parsed as { fullDatabaseId?: unknown; viewerDidAuthor?: unknown };
    const digits = typeof review.fullDatabaseId === "string" && /^[1-9]\d{0,15}$/.test(review.fullDatabaseId) ? Number(review.fullDatabaseId) : Number.NaN;
    if (!Number.isSafeInteger(digits)) return bad();
    if (review.viewerDidAuthor === true) ids.push(digits);
  }
  return ids;
}
/** One page of THREADS_QUERY: a first line `{"next": cursor or null}`, then one object per thread. */
const THREADS_PAGE_JQ = String.raw`(.data.repository.pullRequest.reviewThreads.pageInfo | {next: (if .hasNextPage then .endCursor else null end)}), (${THREADS_JQ})`;
/** A GraphQL page cursor: it is an argument of gh, so only plain characters pass. */
const PAGE_CURSOR = /^[A-Za-z0-9+/=_.-]{1,200}$/;

/** The valid threads among the lines gh printed (one JSON object each), at most `limit`; a malformed entry is left out. */
function parseThreadLines(lines: readonly string[], limit: number): ReviewThread[] {
  const list: ReviewThread[] = [];
  for (const l of lines) {
    if (l.trim() === "") continue;
    if (list.length >= limit) break;
    let r: Record<string, unknown> | null;
    try {
      r = JSON.parse(l) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (!r || typeof r !== "object") continue;
    const { id, isResolved, isOutdated, path, line, comments, author, body, reviewId, mine } = r;
    if (typeof id !== "string" || !THREAD_ID.test(id) || typeof isResolved !== "boolean" || typeof isOutdated !== "boolean") continue;
    if (typeof path !== "string" || typeof line !== "number" || !Number.isSafeInteger(line) || line < 0) continue;
    if (typeof comments !== "number" || !Number.isSafeInteger(comments) || comments < 0) continue;
    if (typeof author !== "string" || typeof body !== "string" || typeof reviewId !== "number" || !Number.isSafeInteger(reviewId) || reviewId < 0) continue;
    list.push({ id, isResolved, isOutdated, path, line, comments, author, body, reviewId, mine: mine === true, ...threadSignals(r) });
  }
  return list;
}
const RESOLVE_QUERY = String.raw`mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}`;
/** The most threads that are read; the rest are left alone. */
const MAX_THREADS = 1000;
/** A GraphQL node id: it is an argument of gh, so only plain characters pass. */
const RUN_MARKER = /^<!-- claude-factory run=[A-Za-z0-9._-]{1,100}(?: [a-z][a-z-]{0,39})? -->$/;
const KEEP_COMMENT_BUDGET_MS = 120_000;
const lastLine = (s: string): string => (s.replace(/\r\n/g, "\n").trimEnd().split("\n").at(-1) ?? "").trim();
const THREAD_ID = /^[A-Za-z0-9_=-]{1,200}$/;

/** A list of at most 80 short logins; anything else is not a list (the field is left out). */
function logins(v: unknown): string[] | undefined {
  // four reaction groups of up to 20 users each can be joined: at most 80 entries
  if (!Array.isArray(v) || v.length > 80) return undefined;
  return v.every((x) => typeof x === "string" && x.length >= 1 && x.length <= 100) ? [...new Set(v as string[])] : undefined;
}

/** The optional feedback fields of a thread (#1737). A field that is missing or not valid is left out; the thread is kept. */
function threadSignals(r: Record<string, unknown>): Pick<ReviewThread, "resolvedBy" | "minimized" | "up" | "down" | "replies"> {
  const out: Pick<ReviewThread, "resolvedBy" | "minimized" | "up" | "down" | "replies"> = {};
  if (typeof r.resolvedBy === "string" && r.resolvedBy.length >= 1 && r.resolvedBy.length <= 100) out.resolvedBy = r.resolvedBy;
  if (typeof r.minimized === "boolean") out.minimized = r.minimized;
  const up = logins(r.up);
  if (up) out.up = up;
  const down = logins(r.down);
  if (down) out.down = down;
  const replies = r.replies;
  if (Array.isArray(replies) && replies.length <= 20) {
    const ok = replies.every((x: unknown) => {
      if (typeof x !== "object" || x === null) return false;
      const e = x as { author?: unknown; body?: unknown };
      return typeof e.author === "string" && e.author.length <= 100 && typeof e.body === "string" && e.body.length <= 1000;
    });
    if (ok) out.replies = (replies as { author: string; body: string }[]).map((e) => ({ author: e.author, body: e.body }));
  }
  return out;
}

/** A branch as gh takes it: it must not become an option. Empty passes (a detached HEAD sends one today). */
function branchRef(branch: string): string {
  if (typeof branch !== "string" || branch.startsWith("-") || /\s/.test(branch)) throw new Error("not a branch");
  return branch;
}

/** A comma list of JSON field names for `--json`: it cannot become an option. */
function fieldList(s: unknown): string {
  if (typeof s !== "string" || !/^[A-Za-z]+(?:,[A-Za-z]+)*$/.test(s)) throw new Error("not a field list");
  return s;
}

/** Every issue of a repository is read in pages of this size, at most MAX_STORY_PAGES pages (20000 issues). */
const STORY_PAGE = 100;
const MAX_STORY_PAGES = 200;
const listSize =(n: unknown, max = 1000): number => {
  if (!whole(n, max)) throw new Error("not a list size");
  return n;
};

/** The gh arguments of the after-merge sweep: issues in any state with an /overrule in a comment, updated since `since` (YYYY-MM-DD). */
export function overruleSearchArgs(repo: string, since: string, limit: number): string[] {
  return ["issue", "list", "--repo", repo, "--state", "all", "--search", `overrule in:comments updated:>=${since}`,
    "--limit", String(limit), "--json", "number,updatedAt"];
}

/**
 * The gh arguments of the read-only look-ups of Ask Foundry (`server/help-github.ts`, which checks who may make them and runs
 * them). The repository and a branch were checked by the schema of the look-up.
 */
export const lookUpArgs = {
  issue: (repo: string, issue: number): string[] => ["issue", "view", String(number(issue, "an issue number")), "--repo", repo, "--json", "number,title,state,labels,comments"],
  closing: (repo: string, issue: number): string[] => ["issue", "view", String(number(issue, "an issue number")), "--repo", repo, "--json", "closedByPullRequestsReferences"],
  pull: (repo: string, n: number): string[] => ["api", `repos/${repo}/pulls/${number(n, "a pull request number")}`, "--method", "GET"],
  timeline: (repo: string, issue: number, page: number): string[] => ["api", `repos/${repo}/issues/${number(issue, "an issue number")}/timeline?per_page=100&page=${number(page, "a page")}`, "--method", "GET"],
  pulls: (repo: string, o: { head?: string; limit: number; fields: string }): string[] => [
    "pr", "list", "--repo", repo, ...(o.head === undefined ? [] : ["--head", branchRef(o.head)]), "--state", "all", "--limit", String(listSize(o.limit, 100)), "--json", fieldList(o.fields),
  ],
};

const TIMELINE_PATH = /^repos\/[\w.-]+\/[\w.-]+\/issues\/\d+\/timeline\?per_page=100&page=[1-3]$/;
const PULL_PATH = /^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+$/;

/**
 * Is this one of the forms the look-ups may run: an issue view, a pull request list, or a GET of an issue's timeline or of
 * one pull request by its number?
 */
export function isLookUpCall(args: readonly string[]): boolean {
  const call = `${args[0]} ${args[1]}`;
  if (call === "issue view" || call === "pr list") return true;
  return args.length === 4 && args[0] === "api" && (TIMELINE_PATH.test(args[1]!) || PULL_PATH.test(args[1]!)) && args[2] === "--method" && args[3] === "GET";
}

/** A story from a gh answer; undefined when it is not one. */
function toStory(x: unknown): SyncStory | undefined {
  const o = x as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Number.isInteger(o.number) || (o.number as number) <= 0 || typeof o.title !== "string") return undefined;
  return { number: o.number as number, title: o.title, state: typeof o.state === "string" ? o.state.toUpperCase() : "OPEN", body: typeof o.body === "string" ? o.body : "" };
}

export function isNotFound(e: unknown): boolean {
  const o = e as { stderr?: unknown; message?: unknown } | undefined;
  return /Could not resolve to an Issue|Not Found|HTTP 404/i.test(`${typeof o?.stderr === "string" ? o.stderr : ""}\n${typeof o?.message === "string" ? o.message : ""}`);
}

/**
 * The stories of one GitHub repository. It wraps the functions of src/github.ts (same arguments, same timeouts) and calls gh
 * itself where there is no such function. It holds no gh session: gh reads the session of the caller (`withGhEnv`) at each call.
 */
export class GitHubStore implements StoryStore {
  constructor(readonly repo: string) {}

  listByLabel(label: string, timeoutMs?: number): Promise<RestIssue[]> {
    return github.listIssuesByLabel(this.repo, label, timeoutMs);
  }
  async listOpenWithLabel(label: string, o: { limit: number; timeoutMs?: number }): Promise<Issue[]> {
    if (!whole(o.limit, 1000)) throw new Error("not a list size");
    return ghJson<Issue[]>(
      ["issue", "list", "--repo", this.repo, "--label", label, "--state", "open", "--limit", String(o.limit), "--json", "number,title,labels,body,createdAt,updatedAt"],
      undefined,
      o.timeoutMs,
    );
  }
  async listOpenWithAnyLabel(label: string, anyOf: string[], o: { limit: number; timeoutMs?: number }): Promise<Issue[]> {
    const limit = listSize(o.limit);
    const any = anyOf.map((l) => `"${l.replace(/"/g, "")}"`).join(",");
    return ghJson<Issue[]>(
      ["issue", "list", "--repo", this.repo, "--label", label, "--state", "open", "--limit", String(limit),
        "--search", `label:${any} sort:created-asc`, "--json", "number,title,labels,body,createdAt,updatedAt"],
      undefined,
      o.timeoutMs,
    );
  }
  async listClosedWithAnyLabel(anyOf: string[], o: { limit: number; timeoutMs?: number }): Promise<Issue[]> {
    const limit = listSize(o.limit);
    const any = anyOf.map((l) => `"${l}"`).join(",");
    return ghJson<Issue[]>(
      ["issue", "list", "--repo", this.repo, "--state", "closed", "--limit", String(limit),
        "--search", `label:${any} sort:updated-desc`, "--json", "number,title,labels,state"],
      undefined,
      o.timeoutMs,
    );
  }
  async listWithBodies(limit: number, timeoutMs?: number): Promise<Issue[]> {
    return ghJson<Issue[]>(
      ["issue", "list", "--repo", this.repo, "--state", "all", "--limit", String(listSize(limit)), "--json", "number,title,labels,state,body,stateReason"],
      undefined,
      timeoutMs,
    );
  }
  async isClosed(issue: number, timeoutMs?: number): Promise<boolean> {
    number(issue, "an issue number");
    const out = await gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "state", "--jq", ".state"], undefined, timeoutMs);
    return out.trim().toUpperCase() === "CLOSED";
  }
  /** The state of an issue as gh prints it, upper case and not interpreted (the work source checks it). */
  async stateText(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return (await gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "state", "--jq", ".state"], undefined, timeoutMs)).trim().toUpperCase();
  }
  /** An issue as gh answers it, not checked (the work source checks it). Rejects when the issue is not there. */
  async viewForSource(issue: number, timeoutMs?: number): Promise<{ number: number; title: string; state?: string; body?: string | null; labels?: { name: string }[]; createdAt?: string; updatedAt?: string }> {
    number(issue, "an issue number");
    return ghJson<{ number: number; title: string; state?: string; body?: string | null; labels?: { name: string }[]; createdAt?: string; updatedAt?: string }>(["issue", "view", String(issue), "--repo", this.repo, "--json", "number,title,state,body,labels"], undefined, timeoutMs);
  }
  /** Replaces the text of one comment; the comment id is digits only, the text goes through stdin. */
  async editCommentText(commentId: string, body: string, timeoutMs?: number): Promise<void> {
    if (typeof commentId !== "string" || !/^\d{1,20}$/.test(commentId)) throw new TypeError("not a GitHub comment id");
    await gh(["api", `repos/${this.repo}/issues/comments/${commentId}`, "-X", "PATCH", "--input", "-"], undefined, timeoutMs, JSON.stringify({ body }));
  }
  async stateAndLabels(issue: number, timeoutMs?: number): Promise<{ state: string; labels: { name: string }[] }> {
    number(issue, "an issue number");
    return ghJson<{ state: string; labels: { name: string }[] }>(["issue", "view", String(issue), "--repo", this.repo, "--json", "state,labels"], undefined, timeoutMs);
  }
  async searchOverrules(o: { since: string; limit: number; timeoutMs?: number }): Promise<{ number: number; updatedAt?: string }[]> {
    const limit = listSize(o.limit);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.since)) throw new Error("not a date");
    const got = await ghJson<unknown>(overruleSearchArgs(this.repo, o.since, limit), undefined, o.timeoutMs);
    return Array.isArray(got) ? (got as { number: number; updatedAt?: string }[]) : [];
  }
  listOpenByLabelPages(label: string, o: { fromPage: number; pages: number; timeoutMs?: number }) {
    return github.listOpenIssuesByLabelPages(this.repo, label, o);
  }
  listOpen(o: { pages: number; timeoutMs?: number }) {
    return github.listOpenIssues(this.repo, o);
  }
  listAll(o: { pages: number; fromPage?: number; pulls?: boolean; timeoutMs?: number }) {
    return github.listAllIssues(this.repo, o);
  }
  listNewest(timeoutMs?: number): Promise<RestIssue[]> {
    return github.listNewestIssues(this.repo, timeoutMs);
  }
  listNewestCut(timeoutMs?: number) {
    return github.listNewestIssuesCut(this.repo, timeoutMs);
  }
  get(issue: number, timeoutMs?: number): Promise<RestIssue | undefined> {
    return github.restIssue(this.repo, issue, timeoutMs);
  }
  states(numbers: number[], o?: { timeoutMs?: number; before?: () => void; env?: NodeJS.ProcessEnv }): Promise<Map<number, StoryState>> {
    return github.issueStates(this.repo, numbers, o?.timeoutMs, o?.before, o?.env);
  }
  state(issue: number, o?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<StoryState> {
    return github.issueState(this.repo, issue, o?.timeoutMs, o?.env);
  }
  create(o: { title: string; body: string; labels: string[]; files?: readonly unknown[] }, timeoutMs?: number): Promise<RestIssue> {
    if (o.files?.length) return Promise.reject(new Error("a GitHub issue cannot carry files; nothing was uploaded"));
    return github.createIssue(this.repo, { title: o.title, body: o.body, labels: o.labels }, timeoutMs);
  }
  edit(issue: number, o: { title?: string; body: string }, timeoutMs?: number): Promise<RestIssue> {
    return github.updateIssue(this.repo, issue, o, timeoutMs);
  }
  async setLabels(issue: number, add: string | undefined, remove: string[], timeoutMs?: number): Promise<void> {
    await github.setLabels(this.repo, issue, add, remove, timeoutMs);
  }
  ensureLabel(name: string, color: string, description: string): Promise<void> {
    return github.ensureLabel(this.repo, name, color, description);
  }
  createLabelIfMissing(name: string, color: string, description: string, timeoutMs?: number): Promise<void> {
    return github.createLabelIfMissing(this.repo, name, color, description, timeoutMs);
  }
  labels(timeoutMs?: number): Promise<string[]> {
    return github.repoLabels(this.repo, timeoutMs);
  }
  comments(issue: number, timeoutMs?: number): Promise<Comment[]> {
    return github.issueComments(this.repo, issue, timeoutMs);
  }
  comment(issue: number, body: string, timeoutMs?: number): Promise<string | undefined> {
    return github.commentOnIssue(this.repo, issue, body, timeoutMs);
  }
  async stepIssue(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "body,number,title,updatedAt"], undefined, timeoutMs);
  }
  async stepBody(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "body", "--jq", ".body"], undefined, timeoutMs);
  }
  async stepText(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "number,title,body,url,labels,comments", "--jq", TICKET_TEXT], undefined, timeoutMs);
  }
  async stepComments(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["api", "--paginate", `repos/${this.repo}/issues/${issue}/comments?per_page=100`, "--jq", ".[] | {id, html_url, created_at, updated_at, body}"], undefined, timeoutMs);
  }
  async stepFoundryComments(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "comments", "--jq", FOUNDRY_IDS], undefined, timeoutMs);
  }
  async stepComment(issue: number, body: string, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "comment", String(issue), "--repo", this.repo, "--body-file", "-"], undefined, timeoutMs, body);
  }
  /** Creates the issue with gh itself (not the REST call), so a label that cannot be set fails the call. The text goes through stdin. */
  async stepCreate(o: { title: string; body: string; labels: string[] }, timeoutMs?: number): Promise<string> {
    return gh(this.createArgs(o), undefined, timeoutMs, o.body);
  }
  async stepTitle(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "title", "-q", ".title"], undefined, timeoutMs);
  }
  async stepLabels(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "labels", "--jq", ".labels[].name"], undefined, timeoutMs);
  }
  async stepCommentsAndLabels(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "comments,labels"], undefined, timeoutMs);
  }
  async stepPlainText(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    return gh(["issue", "view", String(issue), "--repo", this.repo, "--json", "number,title,body,labels,comments", "--jq", PLAIN_TEXT], undefined, timeoutMs);
  }
  async stepAuthors(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    const [owner, name] = this.repo.split("/");
    return gh(["api", "graphql", "-F", `n=${issue}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-f", `query=${AUTHORS_QUERY}`, "--jq", AUTHORS_JQ], undefined, timeoutMs);
  }
  async stepClose(issue: number, reason: "completed" | "not planned", timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    if (reason !== "completed" && reason !== "not planned") throw new Error("not a close reason");
    return gh(["issue", "close", String(issue), "--repo", this.repo, "--reason", reason], undefined, timeoutMs);
  }
  async stepFindChange(branch: string, timeoutMs?: number): Promise<string> {
    return gh(["pr", "view", branchRef(branch), "--repo", this.repo, "--json", "url", "-q", ".url"], undefined, timeoutMs);
  }
  async stepReviewDecision(branch: string, timeoutMs?: number): Promise<string> {
    return gh(["pr", "view", branchRef(branch), "--repo", this.repo, "--json", "reviewDecision", "-q", ".reviewDecision"], undefined, timeoutMs);
  }
  async stepListChanges(o: { head: string; base: string }, timeoutMs?: number): Promise<string> {
    return gh(["pr", "list", "--repo", this.repo, "--head", branchRef(o.head), "--base", branchRef(o.base), "--state", "open", "--json", "number,headRefName,state,isDraft,author"], undefined, timeoutMs);
  }
  async stepLogin(timeoutMs?: number): Promise<string> {
    return github.ghLogin(timeoutMs);
  }
  /** The author's login of one comment, as the REST issue list shows it: "name[bot]" for an app. */
  async stepCommentAuthor(commentId: number, timeoutMs?: number): Promise<string> {
    number(commentId, "a comment id");
    const comment = JSON.parse(await gh(["api", `repos/${this.repo}/issues/comments/${commentId}`], undefined, timeoutMs)) as { user?: { login?: unknown } } | null;
    const login = comment?.user?.login;
    if (typeof login !== "string" || !login) throw new Error("GitHub did not name the author of the comment");
    return `${login}\n`;
  }
  async stepCommentOnChange(pr: ChangeId, body: string, timeoutMs?: number): Promise<string> {
    return gh(["pr", "comment", changeRef(pr), "--repo", this.repo, "--body-file", "-"], undefined, timeoutMs, body);
  }
  /** Keeps one comment of ours on an issue whose last line is `marker` (a run marker): updates it, or posts it when there is none.
   *  A rerun after a lost answer updates the comment GitHub took instead of posting it again (#1778). Prints the comment's link.
   *  One time budget covers the read, the ownership check and the write. */
  async stepKeepComment(issue: number, body: string, marker: string, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    if (!RUN_MARKER.test(marker)) throw new Error("not a run marker of the Foundry");
    if (lastLine(body) !== marker) throw new Error("the text does not end with its marker, so it is not posted");
    const deadline = Date.now() + (timeoutMs ?? KEEP_COMMENT_BUDGET_MS);
    const left = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error("out of time");
      return ms;
    };
    const ours = await github.findOwnComment(await this.comments(issue, left()), (c) => lastLine(c.body) === marker, left());
    if (!ours) return this.stepComment(issue, body, left());
    const id = github.commentId(ours.url);
    if (!id || !ours.url) throw new Error("our comment has no link, so it cannot be updated");
    if (!github.sameBody(ours.body, body)) await this.editCommentText(id, body, left());
    return `${ours.url.trim()}\n`;
  }
  /** Did the account gh acts as write the issue? "true" or "false" (GraphQL `viewerDidAuthor` of the issue). Rejects when GitHub does not say. */
  async stepIssueMine(issue: number, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    const [owner, name] = this.repo.split("/");
    const out = (await gh(["api", "graphql", "-F", `n=${issue}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-f", `query=${MINE_QUERY}`, "--jq", ".data.repository.issue.viewerDidAuthor"], undefined, timeoutMs)).trim();
    if (out !== "true" && out !== "false") throw new Error("GitHub did not say who wrote the issue");
    return `${out}\n`;
  }
  /** The strict writer (story comment --exact): posts `body` when no comment of ours ends with `marker`; does nothing when ours already holds
   *  exactly `body`; throws when ours holds other text. It never edits a comment, so an edit by anyone is kept. Prints the comment's link (or gh's answer). */
  async stepCommentExact(issue: number, body: string, marker: string, timeoutMs?: number): Promise<string> {
    number(issue, "an issue number");
    if (!RUN_MARKER.test(marker)) throw new Error("not a run marker of the Foundry");
    if (lastLine(body) !== marker) throw new Error("the text does not end with its marker, so it is not posted");
    const deadline = Date.now() + (timeoutMs ?? KEEP_COMMENT_BUDGET_MS);
    const left = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error("out of time");
      return ms;
    };
    const ours = await github.findOwnComment(await this.comments(issue, left()), (c) => lastLine(c.body) === marker, left());
    if (!ours) return this.stepComment(issue, body, left());
    if (!github.sameBody(ours.body, body)) throw new Error("our comment with this marker was changed: it is kept as it is and nothing is written");
    return `${(ours.url ?? "").trim()}\n`;
  }
  /** Keeps one comment of ours on a pull request whose last line is `marker` (a run marker): updates it, or posts it when there is none.
   *  A resume after a lost answer updates the comment GitHub took instead of posting a second one (#1701). Prints nothing. */
  async stepKeepCommentOnChange(pr: number, body: string, marker: string, timeoutMs?: number): Promise<string> {
    number(pr, "a pull request number");
    if (!RUN_MARKER.test(marker)) throw new Error("not a run marker of the Foundry");
    if (lastLine(body) !== marker) throw new Error("the text does not end with its marker, so it is not posted");
    const budget = timeoutMs ?? KEEP_COMMENT_BUDGET_MS;
    await github.upsertStatusComment(this.repo, pr, body, { create: true, on: "pr", match: (c) => lastLine(c.body) === marker, timeoutMs: budget, deadline: Date.now() + budget });
    return "";
  }
  async stepSetReady(pr: ChangeId, ready: boolean, timeoutMs?: number): Promise<string> {
    return gh(["pr", "ready", changeRef(pr), "--repo", this.repo, ...(ready ? [] : ["--undo"])], undefined, timeoutMs);
  }
  async stepChangeText(pr: number, timeoutMs?: number): Promise<string> {
    number(pr, "a pull request number");
    return gh(["pr", "view", String(pr), "--repo", this.repo, "--json", "number,title,body", "-q", CHANGE_TEXT], undefined, timeoutMs);
  }
  async stepReviewComments(pr: number, timeoutMs?: number): Promise<string> {
    number(pr, "a pull request number");
    return gh(["api", `repos/${this.repo}/pulls/${pr}/comments`, "--jq", REVIEW_COMMENTS], undefined, timeoutMs);
  }
  async stepReviews(pr: number, timeoutMs?: number): Promise<string> {
    number(pr, "a pull request number");
    return gh(["pr", "view", String(pr), "--repo", this.repo, "--json", "reviews,comments", "--jq", REVIEWS], undefined, timeoutMs);
  }
  async stepOpenStories(o: { limit?: number; comments: boolean; state?: "open" | "all"; timeoutMs?: number }): Promise<number> {
    if (o.state === "all" && o.limit === undefined) return this.allStories(o.comments, o.timeoutMs);
    const limit = listSize(o.limit);
    // `state: "all"` (#1758) also lists the closed stories (the follow-up marker is looked up there); `state` is "open" and `timeoutMs` unset otherwise.
    const fields = o.comments ? "number,title,body,labels,comments" : o.state === "all" ? "number,title,body,labels,state" : "number,title,body,labels";
    return ghInherit(["issue", "list", "--repo", this.repo, "--state", o.state ?? "open", "--limit", String(limit), "--json", fields], undefined, o.timeoutMs);
  }
  /**
   * Every issue (open and closed), read page by page through the REST list: no cap of 1000, so a large repository is read whole.
   * Pull requests are left out. A page that cannot be read fails the call, and so does a list longer than MAX_STORY_PAGES pages:
   * then nothing is printed, so a caller never takes a part for the whole.
   */
  private async allStories(comments: boolean, timeoutMs?: number): Promise<number> {
    if (comments) throw new Error("the comments are not listed with --state all");
    const out: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= MAX_STORY_PAGES; page++) {
      const batch: unknown = JSON.parse(await gh(["api", `repos/${this.repo}/issues?state=all&per_page=${STORY_PAGE}&page=${page}`], undefined, timeoutMs));
      if (!Array.isArray(batch)) throw new Error("GitHub did not answer with a list of issues");
      for (const i of batch as Array<Record<string, unknown>>) {
        if (!i || i.pull_request !== undefined) continue;
        const user = i.user as { login?: unknown } | null | undefined;
        out.push({
          number: i.number, title: i.title, body: i.body ?? "", labels: Array.isArray(i.labels) ? i.labels : [],
          state: String(i.state ?? "").toUpperCase(), url: i.html_url, author: { login: typeof user?.login === "string" ? user.login : "" },
        });
      }
      if (batch.length < STORY_PAGE) {
        process.stdout.write(`${JSON.stringify(out)}\n`);
        return 0;
      }
    }
    throw new Error(`${this.repo} has more than ${MAX_STORY_PAGES * STORY_PAGE} issues: not every issue could be listed, so nothing is listed`);
  }
  private createArgs(o: { title: string; labels: string[] }): string[] {
    return ["issue", "create", "--repo", this.repo, "--title", o.title, "--body-file", "-", ...o.labels.flatMap((l) => ["--label", l])];
  }
  private updateChangeArgs(pr: ChangeId, o: { title?: string }): string[] {
    return ["pr", "edit", changeRef(pr), "--repo", this.repo, ...(o.title !== undefined ? ["--title", o.title] : []), "--body-file", "-"];
  }
  private openChangeArgs(o: { head: string; base?: string; title: string; draft?: boolean }): string[] {
    return ["pr", "create", "--repo", this.repo, ...(o.base ? ["--base", o.base] : []), "--head", o.head, "--title", o.title, "--body-file", "-", ...(o.draft ? ["--draft"] : [])];
  }
  async stepOpenChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }, timeoutMs?: number): Promise<number> {
    branchRef(o.head);
    if (o.base) branchRef(o.base);
    return ghInherit(this.openChangeArgs(o), o.body, timeoutMs);
  }
  async stepLastCi(branch: string, timeoutMs = 30_000): Promise<string> {
    const out = await gh(["api", `repos/${this.repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=100`], undefined, timeoutMs);
    return `${JSON.stringify(lastCiOf(JSON.parse(out)))}\n`;
  }
  async stepCiRun(runId: number, timeoutMs = 30_000): Promise<number> {
    return ghInherit(["run", "view", String(number(runId, "a run number")), "--repo", this.repo, "--json", "workflowName,headSha,headBranch,url", "--jq", CI_RUN_TEXT], undefined, timeoutMs);
  }
  async stepCiFailedLog(runId: number, timeoutMs = 120_000): Promise<number> {
    return ghInherit(["run", "view", String(number(runId, "a run number")), "--repo", this.repo, "--log-failed"], undefined, timeoutMs);
  }
  async stepChecks(branch: string): Promise<number> {
    return ghInherit(["pr", "checks", branchRef(branch), "--repo", this.repo, "--watch", "--fail-fast", "--interval", "20"]);
  }
  async stepCheckout(pr: ChangeId): Promise<number> {
    return ghInherit(["pr", "checkout", changeRef(pr), "--repo", this.repo, "--force"]);
  }
  async stepMerge(branch: string, matchHead?: string, timeoutMs?: number): Promise<number> {
    const ref = branchRef(branch);
    if (matchHead !== undefined && !/^[0-9a-f]{40,64}$/.test(matchHead)) throw new Error("not a commit");
    return ghInherit(["pr", "merge", ref, "--repo", this.repo, "--squash", "--delete-branch", ...(matchHead === undefined ? [] : ["--match-head-commit", matchHead])], undefined, timeoutMs);
  }
  async stepMergeState(branch: string, timeoutMs: number): Promise<string> {
    const raw = await ghJson<unknown>(["pr", "view", branchRef(branch), "--repo", this.repo, "--json", "state,headRefOid,baseRefName,reviewDecision,reviews"], undefined, timeoutMs);
    return `${mergeStateLine(raw)}\n`;
  }
  upsertStatusComment(issue: number, body: string, o: UpsertOptions): Promise<UpsertResult> {
    return github.upsertStatusComment(this.repo, issue, body, o);
  }
  close(issue: number, reason: "completed" | "not_planned", timeoutMs?: number): Promise<RestIssue> {
    return github.closeIssue(this.repo, issue, reason, timeoutMs);
  }
  async reopen(issue: number, timeoutMs?: number): Promise<RestIssue> {
    number(issue, "an issue number");
    const out = await gh(["api", `repos/${this.repo}/issues/${issue}`, "-X", "PATCH", "--input", "-"], undefined, timeoutMs, JSON.stringify({ state: "open" }));
    const opened = JSON.parse(out.trim()) as RestIssue;
    if (!opened || opened.number !== issue || opened.state !== "open") throw new Error("GitHub did not report the issue as open");
    return opened;
  }

  async findChange(branch: string, timeoutMs?: number): Promise<ChangeRef | undefined> {
    if (!branch) throw new Error("no branch");
    const list = await ghJson<unknown[]>(
      ["pr", "list", "--repo", this.repo, "--head", branch, "--state", "open", "--json", "number,url,headRefName,state", "--limit", "20"],
      undefined,
      timeoutMs,
    );
    for (const e of Array.isArray(list) ? list : []) {
      const p = e as { number?: unknown; url?: unknown; headRefName?: unknown; state?: unknown } | null;
      if (p && p.headRefName === branch && typeof p.state === "string" && p.state.toUpperCase() === "OPEN" && typeof p.number === "number" && typeof p.url === "string") {
        return { number: p.number, url: p.url, headRefName: branch, state: p.state };
      }
    }
    return undefined;
  }
  changeState(pr: number, timeoutMs?: number): Promise<ChangeState> {
    return github.pullState(this.repo, pr, timeoutMs);
  }
  branchMerged(base: string, head: string, timeoutMs?: number): Promise<BranchMergeState> {
    return github.branchMerged(this.repo, base, head, timeoutMs);
  }
  /** `--name=value`: a head, base or title that starts with "-" stays a value. The caller's runner starts gh. */
  openChangeWith<R>(o: { head: string; base: string; title: string; body: string; draft?: boolean }, run: GhRunner<R>): Promise<R> {
    return run(["pr", "create", `--repo=${this.repo}`, `--head=${o.head}`, `--base=${o.base}`, `--title=${o.title}`, "--body-file", "-", ...(o.draft ? ["--draft"] : [])], o.body);
  }
  async openChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }, timeoutMs?: number): Promise<string> {
    const out = await gh(this.openChangeArgs(o), undefined, timeoutMs, o.body);
    const url = out.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
    if (!url || !/^https:\/\/\S+\/pull\/\d+$/.test(url)) throw new Error("GitHub did not report the new pull request");
    return url;
  }
  async updateChange(pr: ChangeId, o: { title?: string; body: string }, timeoutMs?: number): Promise<void> {
    await gh(this.updateChangeArgs(pr, o), undefined, timeoutMs, o.body);
  }
  async mergeChange(pr: ChangeId, timeoutMs?: number): Promise<void> {
    await gh(["pr", "merge", changeRef(pr), "--repo", this.repo, "--squash", "--delete-branch"], undefined, timeoutMs);
  }
  async closeChange(pr: ChangeId, timeoutMs?: number): Promise<void> {
    await gh(["pr", "close", changeRef(pr), "--repo", this.repo], undefined, timeoutMs);
  }
  changeComments(pr: number, timeoutMs?: number): Promise<Comment[]> {
    return github.prComments(this.repo, pr, timeoutMs);
  }
  commentOnChange(pr: number, body: string, timeoutMs?: number): Promise<string | undefined> {
    return github.commentOnPullRequest(this.repo, pr, body, timeoutMs);
  }
  async mergedChanges(limit: number, timeoutMs?: number): Promise<MergedChange[]> {
    if (!whole(limit, 1000)) throw new Error("not a list size");
    return ghJson<MergedChange[]>(
      ["pr", "list", "--repo", this.repo, "--state", "merged", "--limit", String(limit), "--json", "number,title,url,mergedAt,baseRefName,body"],
      undefined,
      timeoutMs,
    );
  }
  async mergedBetween(o: { base: string; head: string; limit: number }, timeoutMs?: number): Promise<unknown> {
    if (!whole(o.limit, 5000)) throw new Error("not a list size");
    return ghJson<unknown>(
      ["pr", "list", "--repo", this.repo, "--state", "merged", "--base", o.base, "--head", o.head, "--limit", String(o.limit), "--json", "number,body,headRefName,isCrossRepository,mergedAt,mergeCommit"],
      undefined,
      timeoutMs,
    );
  }
  async checks(sha: string,timeoutMs = 30_000): Promise<CheckRun[]> {
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error("not a commit");
    const out = await gh(["api", `repos/${this.repo}/commits/${sha}/check-runs?per_page=100`], undefined, timeoutMs);
    const list = (JSON.parse(out) as { check_runs?: unknown } | null)?.check_runs;
    if (!Array.isArray(list)) throw new Error("no check runs list");
    const runs: CheckRun[] = [];
    for (const e of list as unknown[]) {
      const r = e as { name?: unknown; status?: unknown; conclusion?: unknown } | null;
      if (!r || typeof r.name !== "string" || typeof r.status !== "string") continue;
      runs.push({ name: r.name, status: r.status, conclusion: typeof r.conclusion === "string" ? r.conclusion : null });
    }
    return runs;
  }
  async reviewComments(pr: number, timeoutMs?: number): Promise<ReviewComment[]> {
    number(pr, "a pull request number");
    return ghJson<ReviewComment[]>(["api", `repos/${this.repo}/pulls/${pr}/comments`], undefined, timeoutMs);
  }
  async openChanges(limit: number, timeoutMs?: number): Promise<OpenChange[]> {
    return ghJson<OpenChange[]>(
      ["pr", "list", "--repo", this.repo, "--state", "open", "--limit", String(listSize(limit)), "--json", "number,headRefName,state,url,title,createdAt"],
      undefined,
      timeoutMs,
    );
  }
  /** `firstPage`: the first page to read (default 1), so a list of more than `pages` pages is read in windows. */
  async openChangesForReview(pages: number, timeoutMs?: number, firstPage = 1): Promise<{ entries: unknown[]; more: boolean }> {
    if (!whole(pages, 100)) throw new Error("not a page count");
    if (!whole(firstPage, 100_000)) throw new Error("not a page number");
    const entries: unknown[] = [];
    for (let page = firstPage; page < firstPage + pages; page++) {
      // REST, oldest first, 100 to a page: gh pr list cannot go past its own limit
      const list = await ghJson<unknown>(["api", `repos/${this.repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`], undefined, timeoutMs);
      if (!Array.isArray(list)) throw new Error("gh gave no list of pull requests");
      entries.push(...(list as unknown[]));
      if (list.length < 100) return { entries, more: false };
    }
    return { entries, more: true };
  }
  async recentReviewComments(o: { since: string; pages: number }, timeoutMs?: number): Promise<{ entries: unknown[]; more: boolean }> {
    if (!whole(o.pages, 20)) throw new Error("not a page count");
    if (typeof o.since !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(o.since)) throw new Error("not a time");
    const entries: unknown[] = [];
    for (let page = 1; page <= o.pages; page++) {
      const list = await ghJson<unknown>(["api", `repos/${this.repo}/pulls/comments?sort=created&direction=desc&since=${o.since}&per_page=100&page=${page}`], undefined, timeoutMs);
      if (!Array.isArray(list)) throw new Error("gh gave no list of review comments");
      entries.push(...(list as unknown[]));
      if (list.length < 100) return { entries, more: false };
    }
    return { entries, more: true };
  }
  /** `fromPage`: the first page to read (default 1), so a long thread is read in steps. */
  async changeReviewComments(pr: number, pages: number, timeoutMs?: number, fromPage = 1): Promise<{ entries: unknown[]; more: boolean }> {
    number(pr, "a pull request number");
    if (!whole(pages, 20)) throw new Error("not a page count");
    if (!whole(fromPage, 100_000)) throw new Error("not a page number");
    const entries: unknown[] = [];
    for (let page = fromPage; page < fromPage + pages; page++) {
      const list = await ghJson<unknown>(["api", `repos/${this.repo}/pulls/${pr}/comments?per_page=100&page=${page}`], undefined, timeoutMs);
      if (!Array.isArray(list)) throw new Error("gh gave no list of review comments");
      entries.push(...(list as unknown[]));
      if (list.length < 100) return { entries, more: false };
    }
    return { entries, more: true };
  }
  async reviewComment(id: number, timeoutMs?: number): Promise<unknown> {
    number(id, "a comment number");
    return ghJson<unknown>(["api", `repos/${this.repo}/pulls/comments/${id}`], undefined, timeoutMs);
  }
  async changeReviewById(pr: number, reviewId: number, timeoutMs?: number): Promise<{ body: string; login: string }> {
    number(pr, "a pull request number");
    number(reviewId, "a review number");
    const r = await ghJson<{ body?: unknown; user?: { login?: unknown } | null } | null>(["api", `repos/${this.repo}/pulls/${pr}/reviews/${reviewId}`], undefined, timeoutMs);
    return { body: typeof r?.body === "string" ? r.body : "", login: typeof r?.user?.login === "string" ? r.user.login : "" };
  }
  async replyToReviewComment(pr: number, commentId: number, body: string, timeoutMs?: number): Promise<{ id: number; url: string }> {
    number(pr, "a pull request number");
    number(commentId, "a comment number");
    if (typeof body !== "string" || body === "" || body.length > 60_000) throw new Error("not a reply text");
    const out = await gh(["api", "-X", "POST", `repos/${this.repo}/pulls/${pr}/comments/${commentId}/replies`, "--input", "-"], undefined, timeoutMs, JSON.stringify({ body }));
    const r = JSON.parse(out) as { id?: unknown; html_url?: unknown } | null;
    return { id: typeof r?.id === "number" ? r.id : 0, url: typeof r?.html_url === "string" ? r.html_url : "" };
  }
  async changeForFix(pr: number, timeoutMs?: number): Promise<ChangeForFix> {
    number(pr, "a pull request number");
    const v = await ghJson<Record<string, unknown> | null>(["pr", "view", String(pr), "--repo", this.repo, "--json", "number,state,headRefName,headRefOid,baseRefName,isCrossRepository,title"], undefined, timeoutMs);
    if (!v || typeof v.state !== "string" || typeof v.headRefName !== "string" || typeof v.headRefOid !== "string" || typeof v.baseRefName !== "string") throw new Error("gh gave no usable answer for the pull request");
    return { number: pr, state: v.state, headRefName: v.headRefName, headRefOid: v.headRefOid, baseRefName: v.baseRefName, fork: v.isCrossRepository !== false, title: typeof v.title === "string" ? v.title : "" };
  }
  async changeActivity(pr: number, timeoutMs?: number): Promise<ChangeActivity> {
    number(pr, "a pull request number");
    return ghJson<ChangeActivity>(["pr", "view", String(pr), "--repo", this.repo, "--json", "comments,reviews,commits"], undefined, timeoutMs);
  }

  async changeForReview(pr: number, timeoutMs?: number): Promise<ChangeForReview> {
    number(pr, "a pull request number");
    const v = await ghJson<Record<string, unknown> | null>(["pr", "view", String(pr), "--repo", this.repo, "--json", "number,state,title,body,baseRefName,headRefOid"], undefined, timeoutMs);
    if (!v || typeof v.state !== "string" || typeof v.baseRefName !== "string" || typeof v.headRefOid !== "string") throw new Error("gh gave no usable answer for the pull request");
    return { number: pr, state: v.state, title: typeof v.title === "string" ? v.title : "", body: typeof v.body === "string" ? v.body : "", baseRefName: v.baseRefName, headRefOid: v.headRefOid };
  }
  async changeReviews(pr: number, timeoutMs?: number): Promise<ChangeReview[]> {
    number(pr, "a pull request number");
    const jq = '.[] | {id: (.id // 0), body: (.body // ""), commitId: (.commit_id // ""), login: (.user.login // "")}';
    const out = await gh(["api", "--paginate", `repos/${this.repo}/pulls/${pr}/reviews?per_page=100`, "--jq", jq], undefined, timeoutMs);
    const list: ChangeReview[] = [];
    for (const l of out.split("\n")) {
      if (l.trim() === "") continue;
      const r = JSON.parse(l) as { id?: unknown; body?: unknown; commitId?: unknown; login?: unknown } | null;
      if (r && typeof r.body === "string" && typeof r.commitId === "string" && typeof r.login === "string") {
        list.push({ body: r.body, commitId: r.commitId, login: r.login, ...(typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0 ? { id: r.id } : {}) });
      }
    }
    return list;
  }
  private ownerAndName(): { owner: string; name: string } {
    const slash = this.repo.indexOf("/");
    const owner = this.repo.slice(0, slash);
    const name = this.repo.slice(slash + 1);
    if (slash < 1 || name === "") throw new Error("not a repository");
    return { owner, name };
  }
  async ownReviewIds(pr: number, timeoutMs?: number): Promise<number[]> {
    number(pr, "a pull request number");
    const { owner, name } = this.ownerAndName();
    const out = await gh(
      ["api", "graphql", "--paginate", "-F", `pr=${pr}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${OWN_REVIEWS_QUERY}`, "--jq", OWN_REVIEWS_JQ],
      undefined,
      timeoutMs,
    );
    return parseOwnReviewLines(out);
  }
  async reviewThreads(pr: number, timeoutMs: number): Promise<ReviewThread[]> {
    number(pr, "a pull request number");
    const { owner, name } = this.ownerAndName();
    const out = await gh(
      ["api", "graphql", "--paginate", "-F", `pr=${pr}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${THREADS_QUERY}`, "--jq", THREADS_JQ],
      undefined,
      timeoutMs,
    );
    return parseThreadLines(out.split("\n"), MAX_THREADS);
  }
  /**
   * One page (at most 100) of the review threads, from the cursor `after` (none: the first page). `next`: the cursor of the following page,
   * absent on the last one. For a long pull request read over several checks; malformed entries are left out as in reviewThreads.
   */
  async reviewThreadPage(pr: number, after: string | undefined, timeoutMs: number): Promise<{ threads: ReviewThread[]; next?: string }> {
    number(pr, "a pull request number");
    if (after !== undefined && !PAGE_CURSOR.test(after)) throw new Error("not a page cursor");
    const { owner, name } = this.ownerAndName();
    const out = await gh(
      ["api", "graphql", "-F", `pr=${pr}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...(after === undefined ? [] : ["-f", `endCursor=${after}`]), "-f", `query=${THREADS_QUERY}`, "--jq", THREADS_PAGE_JQ],
      undefined,
      timeoutMs,
    );
    const lines = out.split("\n").filter((l) => l.trim() !== "");
    let head: unknown;
    try {
      head = JSON.parse(lines[0] ?? "");
    } catch {
      head = undefined;
    }
    const next = typeof head === "object" && head !== null ? (head as { next?: unknown }).next : undefined;
    if (typeof head !== "object" || head === null || !("next" in head)) throw new Error("gh gave no usable page of review threads");
    if (next !== null && !(typeof next === "string" && PAGE_CURSOR.test(next))) throw new Error("gh gave no usable page of review threads");
    return { threads: parseThreadLines(lines.slice(1), 100), ...(typeof next === "string" ? { next } : {}) };
  }
  async resolveReviewThread(threadId: string, timeoutMs: number): Promise<void> {
    if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new Error("not a review thread id");
    const out = await gh(["api", "graphql", "-f", `id=${threadId}`, "-f", `query=${RESOLVE_QUERY}`, "--jq", ".data.resolveReviewThread.thread.isResolved"], undefined, timeoutMs);
    if (out.trim() !== "true") throw new Error("GitHub did not resolve the review thread");
  }
  async postReview(pr: number, review: ReviewToPost, timeoutMs?: number): Promise<{ id: number; url: string }> {
    number(pr, "a pull request number");
    if (!/^[0-9a-f]{40}$/.test(review.commitId)) throw new Error("not a commit");
    if (review.comments.length > 50) throw new Error("too many line comments");
    for (const c of review.comments) if (typeof c.path !== "string" || c.path === "" || !whole(c.line)) throw new Error("a line comment needs a path and a line");
    const payload = JSON.stringify({ commit_id: review.commitId, body: review.body, event: "COMMENT", comments: review.comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body })) });
    const out = await gh(["api", "-X", "POST", `repos/${this.repo}/pulls/${pr}/reviews`, "--input", "-"], undefined, timeoutMs, payload);
    const r = JSON.parse(out) as { id?: unknown; html_url?: unknown } | null;
    return { id: typeof r?.id === "number" ? r.id : 0, url: typeof r?.html_url === "string" ? r.html_url : "" };
  }
  async setCommitStatus(sha: string, status: CommitStatusToSet, timeoutMs?: number): Promise<void> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("not a commit");
    if (!["pending", "success", "failure", "error"].includes(status.state)) throw new Error("not a commit state");
    if (!/^[\w./-]{1,100}$/.test(status.context)) throw new Error("not a status context");
    const payload = JSON.stringify({
      state: status.state,
      context: status.context,
      description: status.description.slice(0, 140),
      ...(status.targetUrl && /^https:\/\/\S+$/.test(status.targetUrl) ? { target_url: status.targetUrl } : {}),
    });
    await gh(["api", "-X", "POST", `repos/${this.repo}/statuses/${sha}`, "--input", "-"], undefined, timeoutMs, payload);
  }

  /** `host` is github.com unless the repository is on a GitHub Enterprise Server host (#1729). */
  async probeAccess<R>(run: GhRunner<R>, host: string = "github.com"): Promise<{ stories: PromiseSettledResult<R>; changes: PromiseSettledResult<R> }> {
    const probe = (path: string) => run(["api", `repos/${this.repo}/${path}`, "--hostname", host], "");
    const [stories, changes] = await Promise.allSettled([probe("issues?per_page=1"), probe("pulls?per_page=1&state=all")]);
    return { stories: stories!, changes: changes! };
  }

  sync(run: GhCall): SyncStories {
    const repo = this.repo;
    const createArgs = (o: { title: string; labels: string[] }) => this.createArgs(o);
    const updateChangeArgs = (pr: ChangeId, o: { title?: string }) => this.updateChangeArgs(pr, o);
    const openChangeArgs = (o: { head: string; base?: string; title: string; draft?: boolean }) => this.openChangeArgs(o);
    return {
      get(n) {
        number(n, "an issue number");
        let out: string;
        try { out = run(["issue", "view", String(n), "--repo", repo, "--json", "number,title,state,body"]); }
        catch (e) { if (isNotFound(e)) return undefined; throw e; }
        let story: SyncStory | undefined;
        try { story = toStory(JSON.parse(out)); } catch { story = undefined; }
        if (!story || story.number !== n) throw new Error(`Unexpected answer from gh for #${n}.`);
        return story;
      },
      list(limit) {
        const out = run(["issue", "list", "--repo", repo, "--state", "all", "--limit", String(listSize(limit)), "--json", "number,title,state,body"]);
        const parsed: unknown = JSON.parse(out);
        if (!Array.isArray(parsed)) throw new Error("Unexpected answer from gh for the issue list.");
        return parsed.map(toStory).filter((i): i is SyncStory => !!i);
      },
      setBody(n, body) {
        number(n, "an issue number");
        run(["issue", "edit", String(n), "--repo", repo, "--body-file", "-"], body);
      },
      view(n, fields) {
        number(n, "an issue number");
        return run(["issue", "view", String(n), "--repo", repo, "--json", fieldList(fields)]);
      },
      openList(limit, fields) {
        return run(["issue", "list", "--repo", repo, "--state", "open", "--limit", String(listSize(limit)), "--json", fieldList(fields)]);
      },
      create(o) {
        return run(createArgs(o), o.body);
      },
      comment(n, body) {
        number(n, "an issue number");
        return run(["issue", "comment", String(n), "--repo", repo, "--body-file", "-"], body);
      },
      setLabels(n, add, remove) {
        number(n, "an issue number");
        run(["issue", "edit", String(n), "--repo", repo, ...remove.flatMap((l) => ["--remove-label", l]), ...(add ? ["--add-label", add] : [])]);
      },
      close(n, reason) {
        number(n, "an issue number");
        if (reason !== "completed" && reason !== "not planned") throw new Error("not a close reason");
        run(["issue", "close", String(n), "--repo", repo, "--reason", reason]);
      },
      viewer() {
        return run(["api", "user", "--jq", ".login"]);
      },
      listChanges(o) {
        if (o.state !== "open" && o.state !== "all") throw new Error("not a state");
        return run(["pr", "list", "--repo", repo, ...(o.head !== undefined ? ["--head", branchRef(o.head)] : []), "--state", o.state,
          "--limit", String(listSize(o.limit)), "--json", fieldList(o.fields)]);
      },
      viewChange(pr, fields) {
        return run(["pr", "view", changeRef(pr), "--repo", repo, "--json", fieldList(fields)]);
      },
      openChange(o) {
        branchRef(o.head);
        if (o.base) branchRef(o.base);
        return run(openChangeArgs(o), o.body);
      },
      updateChange(pr, o) {
        run(updateChangeArgs(pr, o), o.body);
      },
      requestReview(pr, who) {
        if (typeof who !== "string" || !who || who.startsWith("-") || /\s/.test(who)) throw new Error("not a reviewer");
        run(["pr", "edit", changeRef(pr), "--repo", repo, "--add-reviewer", who]);
      },
    };
  }

  // code platform: commits, CI, releases. Each returns the text of gh, unchanged; the caller parses it.
  async branchHead(branch: string, timeoutMs?: number): Promise<string> {
    return this.read(`git/ref/heads/${pathOf(nonEmptyBranch(branch))}`, timeoutMs);
  }
  async fileAt(path: string, commit: string, timeoutMs?: number): Promise<string> {
    return this.read(`contents/${filePath(path)}?ref=${commitSha(commit)}`, timeoutMs);
  }
  async compareCommits(from: string, to: string, timeoutMs?: number): Promise<string> {
    return this.read(`compare/${commitSha(from)}...${commitSha(to)}`, timeoutMs);
  }
  async ciRuns(branch: string, timeoutMs?: number): Promise<string> {
    return this.read(`actions/runs?branch=${encodeURIComponent(nonEmptyBranch(branch))}&status=completed&per_page=30`, timeoutMs);
  }
  async ciJobs(runId: number, timeoutMs?: number): Promise<string> {
    return this.read(`actions/runs/${number(runId, "a run number")}/jobs?filter=latest`, timeoutMs);
  }
  async ciJobLog(jobId: number, timeoutMs?: number): Promise<string> {
    return this.read(`actions/jobs/${number(jobId, "a job number")}/logs`, timeoutMs);
  }
  async ciRun(runId: number, timeoutMs?: number): Promise<string> {
    return this.read(`actions/runs/${number(runId, "a run number")}`, timeoutMs);
  }
  async ciRunLog(runId: number, timeoutMs?: number): Promise<string> {
    // `actions/runs/<id>/logs` answers with a zip archive; `gh run view --log` prints the same logs as text
    return gh(["run", "view", String(number(runId, "a run number")), "--repo", this.repo, "--log"], undefined, timeoutMs);
  }
  async ciLatestFailed(branch: string, timeoutMs?: number): Promise<string> {
    return this.read(`actions/runs?branch=${encodeURIComponent(nonEmptyBranch(branch))}&status=failure&per_page=1`, timeoutMs);
  }
  async ciWorkflowRuns(workflow: string, o: { page: number; perPage: number }, timeoutMs?: number): Promise<string> {
    if (typeof workflow !== "string" || !/^\w[\w.-]*$/.test(workflow)) throw new Error("not a workflow");
    if (!whole(o.perPage, 100)) throw new Error("not a list size");
    return this.read(`actions/workflows/${workflow}/runs?status=completed&per_page=${o.perPage}&page=${number(o.page, "a page")}`, timeoutMs);
  }
  permission(login: string, timeoutMs?: number): Promise<string> {
    return github.repoPermission(this.repo, login, timeoutMs);
  }

  /** One read of the API on the current sign-in. `input` stays undefined, so the read may be tried again. */
  private async read(path: string, timeoutMs?: number): Promise<string> {
    return gh(["api", `repos/${this.repo}/${path}`], undefined, timeoutMs);
  }

  /** The tags and releases of this repository on the caller's runner: the store builds the arguments and passes the answer or the error on. */
  releases(run: PlatformRunner): ReleaseCalls {
    const repo = this.repo;
    const json = (o: unknown): string => JSON.stringify(o);
    return {
      list: async () => run(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", LIST_JQ]),
      get: async (id) => run(["api", `repos/${repo}/releases/${number(id, "a release number")}`]),
      latest: async () => run(["api", `repos/${repo}/releases/latest`]),
      create: async (o) => {
        const tag = tagName(o.tag);
        if (o.latest !== undefined && o.latest !== "false" && o.latest !== "legacy") throw new Error("not a latest setting");
        return run([
          "api", "-X", "POST", `repos/${repo}/releases`,
          "-f", `tag_name=${tag}`, ...(o.commit ? ["-f", `target_commitish=${o.commit}`] : []), "-f", `name=${tag}`, "-f", `body=${o.body}`,
          "-F", "draft=true", "-F", `prerelease=${o.prerelease ? "true" : "false"}`, ...(o.latest ? ["-f", `make_latest=${o.latest}`] : []),
        ]);
      },
      remove: async (id) => run(["api", "-X", "DELETE", `repos/${repo}/releases/${number(id, "a release number")}`]),
      removeAsset: async (id) => run(["api", "-X", "DELETE", `repos/${repo}/releases/assets/${number(id, "an asset number")}`]),
      renameAsset: async (id, name) => run(["api", "-X", "PATCH", `repos/${repo}/releases/assets/${number(id, "an asset number")}`, "-f", `name=${assetFileName(name)}`, "-f", "label="]),
      updateNotes: async (id, body) => run(["api", "-X", "PATCH", `repos/${repo}/releases/${number(id, "a release number")}`, "-f", `body=${body}`]),
      upload: async (uploadUrl, name, file, label) => {
        if (typeof uploadUrl !== "string" || !/^https:\/\/[^\s?#]+$/.test(uploadUrl)) throw new Error("not an upload address");
        if (typeof file !== "string" || !file) throw new Error("not a file");
        const labelArg = label === undefined ? "" : `&label=${encodeURIComponent(label)}`;
        return run(["api", "-X", "POST", `${uploadUrl}?name=${encodeURIComponent(name)}${labelArg}`, "-H", "Content-Type: application/octet-stream", "--input", file]);
      },
      tagObject: async (sha) => run(["api", `repos/${repo}/git/tags/${commitSha(sha)}`]),
      tagRefs: async (prefix) => run(["api", "--paginate", `repos/${repo}/git/matching-refs/tags/${pathOf(tagName(prefix, true))}`, "--jq", '.[] | "\\(.ref) \\(.object.type) \\(.object.sha)"']),
      tagRef: async (name) => run(["api", `repos/${repo}/git/ref/tags/${tagName(name)}`]),
      createTagObject: async (o) => run(["api", `repos/${repo}/git/tags`, "-X", "POST", "--input", "-"], json({ tag: tagName(o.tag), message: o.message, object: commitSha(o.commit), type: "commit" })),
      createTagRef: async (name, tagSha) => run(["api", `repos/${repo}/git/refs`, "-X", "POST", "--input", "-"], json({ ref: `refs/tags/${tagName(name)}`, sha: commitSha(tagSha) })),
    };
  }
}

/** The jq program of the release list, one JSON object per line. */
const LIST_JQ =
  ".[] | {id, tag_name, draft, prerelease, created_at, html_url, upload_url, body, assets: [.assets[] | {id, name, size}]} | tojson";

/** The name of a release asset as it goes into a gh argument: no leading `-` or `.`, no spaces. */
function assetFileName(n: unknown): string {
  if (typeof n !== "string" || !/^\w[\w.-]{0,254}$/.test(n)) throw new Error("not an asset name");
  return n;
}

const pathOf =(s: string): string => s.split("/").map(encodeURIComponent).join("/");

function nonEmptyBranch(branch: string): string {
  if (!branchRef(branch)) throw new Error("not a branch");
  return branch;
}

function commitSha(sha: unknown): string {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error("not a commit");
  return sha;
}

/** A path inside the repository: no empty, `.` or `..` part. */
function filePath(path: unknown): string {
  if (typeof path !== "string" || !path.split("/").every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== "..")) throw new Error("not a file path");
  return path;
}

/**
 * A tag name, or the start of one (`allowEmpty`): a loose safety check, not the rule of the release names. No length limit: a recipe's
 * `{version}` placeholders expand the tag beyond the 128 characters of the template, and every name a recipe makes must pass.
 * What could become an option, a path or whitespace does not.
 */
function tagName(tag: unknown, allowEmpty = false): string {
  if (typeof tag !== "string" || (!allowEmpty && !tag) || /[\s\u0000-\u001f\u007f]/.test(tag) || tag.startsWith("-") || tag.includes("..")) throw new Error("not a tag name");
  return tag;
}
