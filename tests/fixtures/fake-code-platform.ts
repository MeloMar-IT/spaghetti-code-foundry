import type { ChangeCheck, ChangeEdit, CodePlatform, MergeOptions, MergeOutcome, NewChange, OpenedChange, PlatformReview } from "../../src/code-platforms/contract.js";

/** One change request (pull request) of the fake platform. */
export interface FakeChange {
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: "open" | "merged" | "closed";
  /** The commit the head branch is at now. */
  headSha: string;
  /** The merge commit; set when the change is merged. */
  sha?: string;
  comments: { id: string; body: string }[];
  reviews: PlatformReview[];
}

/** The head commit a new change gets (distinct for each id). */
export const fakeHeadSha = (id: number): string => id.toString(16).padStart(40, "a");
/** The merge commit of a change. */
export const fakeMergeSha = (id: number): string => id.toString(16).padStart(40, "0");

/**
 * A working in-memory code platform: a store of change requests. Every call is logged in `calls`, for example
 * "openChange o/r feature/x". Changes are found by repository and id: another repository's id is unknown.
 */
export function fakeCodePlatform(o: { name?: string } = {}) {
  const changes = new Map<number, FakeChange>();
  const calls: string[] = [];
  const checkLists = new Map<string, ChangeCheck[]>();
  let nextId = 1;
  let nextComment = 1;

  const find = (repo: string, id: number): FakeChange => {
    const c = changes.get(id);
    if (!c || c.repo !== repo) throw new Error(`unknown change ${repo}#${id}`);
    return c;
  };

  const platform: CodePlatform = {
    name: o.name ?? "fake",
    openChange(change: NewChange): OpenedChange {
      calls.push(`openChange ${change.repo} ${change.head}`);
      for (const c of changes.values()) {
        if (c.repo === change.repo && c.head === change.head && c.state === "open") throw new Error("a change for this branch is open already");
      }
      const id = nextId++;
      changes.set(id, {
        repo: change.repo,
        head: change.head,
        base: change.base,
        title: change.title,
        body: change.body,
        draft: change.draft ?? false,
        state: "open",
        headSha: fakeHeadSha(id),
        comments: [],
        reviews: [],
      });
      return { id, url: `https://code.example/${change.repo}/changes/${id}` };
    },
    updateChange(repo: string, id: number, edit: ChangeEdit): void {
      calls.push(`updateChange ${repo} ${id}`);
      const c = find(repo, id);
      if (edit.title !== undefined) c.title = edit.title;
      if (edit.body !== undefined) c.body = edit.body;
      if (edit.base !== undefined) c.base = edit.base;
      if (edit.state !== undefined && c.state !== "merged") c.state = edit.state;
    },
    mergeChange(repo: string, id: number, options: MergeOptions): MergeOutcome {
      calls.push(`mergeChange ${repo} ${id}`);
      const c = find(repo, id);
      if (c.state !== "open") return { merged: false };
      if (options.expectedHead !== undefined && options.expectedHead !== c.headSha) return { merged: false };
      c.state = "merged";
      c.sha = fakeMergeSha(id);
      return { merged: true, sha: c.sha };
    },
    checks(repo: string, ref: string): ChangeCheck[] {
      calls.push(`checks ${repo} ${ref}`);
      return (checkLists.get(`${repo}@${ref}`) ?? []).map((c) => ({ ...c }));
    },
    reviews(repo: string, id: number): PlatformReview[] {
      calls.push(`reviews ${repo} ${id}`);
      return find(repo, id).reviews.map((r) => ({ ...r }));
    },
    comment(repo: string, id: number, body: string): { id: string } {
      calls.push(`comment ${repo} ${id}`);
      const c = find(repo, id);
      const cid = `n${nextComment++}`;
      c.comments.push({ id: cid, body });
      return { id: cid };
    },
  };

  return {
    platform,
    changes,
    calls,
    /** What `checks(repo, ref)` answers from now on. */
    setChecks(repo: string, ref: string, list: ChangeCheck[]): void {
      checkLists.set(`${repo}@${ref}`, list.map((c) => ({ ...c })));
    },
    /** Adds a review to a change. */
    addReview(repo: string, id: number, review: PlatformReview): void {
      find(repo, id).reviews.push({ ...review });
    },
  };
}

/** A valid review for tests. */
export const platformReview = (id: string, over: Partial<PlatformReview> = {}): PlatformReview => ({ id, author: "ann", state: "approved", body: "ok", ...over });
