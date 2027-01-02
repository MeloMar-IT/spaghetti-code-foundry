import { statSync } from "node:fs";
import type { ChangeCheck, ChangeEdit, CodePlatform, MergeOptions, MergeOutcome, NewChange, OpenedChange, PlatformBranchMerge, PlatformChangeState, PlatformReview } from "../../src/code-platforms/contract.js";
import type { CodePlatformReleases, PlatformRelease } from "../../src/code-platforms/releases.js";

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
export function fakeCodePlatform(o: { name?: string; releases?: boolean } = {}) {
  const changes = new Map<number, FakeChange>();
  const releaseStore = new Map<string, PlatformRelease>();
  const tags = new Map<string, string>();
  const uploads: string[] = [];
  let nextRelease = 1;
  let nextAsset = 1;
  const calls: string[] = [];
  const checkLists = new Map<string, ChangeCheck[]>();
  // seeded branches: `head` is the commit a branch is at; `reach` holds the commits a branch contains
  const branches = new Map<string, { head: string; reach: Set<string> }>();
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
        headSha: branches.get(`${change.repo}@${change.head}`)?.head ?? fakeHeadSha(id),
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
      const base = branches.get(`${repo}@${c.base}`);
      const head = branches.get(`${repo}@${c.head}`);
      if (base && head) {
        for (const x of head.reach) base.reach.add(x);
        base.reach.add(c.sha);
      }
      return { merged: true, sha: c.sha };
    },
    findChange(repo: string, head: string): OpenedChange | null {
      calls.push(`findChange ${repo} ${head}`);
      for (const [id, c] of changes) {
        if (c.repo === repo && c.head === head && c.state === "open") return { id, url: `https://code.example/${repo}/changes/${id}` };
      }
      return null;
    },
    changeState(repo: string, id: number): PlatformChangeState {
      calls.push(`changeState ${repo} ${id}`);
      const c = changes.get(id);
      return c && c.repo === repo ? c.state : "gone";
    },
    branchMerged(repo: string, base: string, head: string): PlatformBranchMerge {
      calls.push(`branchMerged ${repo} ${base} ${head}`);
      const b = branches.get(`${repo}@${base}`);
      if (!b) return "gone";
      const h = branches.get(`${repo}@${head}`);
      let sha = h?.head;
      if (sha === undefined) {
        for (const [key, x] of branches) if (key.startsWith(`${repo}@`) && x.reach.has(head)) sha = head;
      }
      if (sha === undefined) return "gone";
      return b.reach.has(sha) ? "merged" : "not_merged";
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

  if (o.releases) {
    const release = (repo: string, id: string): PlatformRelease => {
      const r = releaseStore.get(`${repo}@${id}`);
      if (!r) throw new Error(`unknown release ${repo}@${id}`);
      return r;
    };
    const copy = (r: PlatformRelease): PlatformRelease => ({ ...r, assets: r.assets.map((a) => ({ ...a })) });
    const group: CodePlatformReleases = {
      list(repo) {
        calls.push(`releases.list ${repo}`);
        return [...releaseStore.entries()].filter(([k]) => k.startsWith(`${repo}@`)).map(([, r]) => copy(r));
      },
      get(repo, id) {
        calls.push(`releases.get ${repo} ${id}`);
        const r = releaseStore.get(`${repo}@${id}`);
        return r ? copy(r) : null;
      },
      latest(repo) {
        calls.push(`releases.latest ${repo}`);
        const all = [...releaseStore.entries()].filter(([k, r]) => k.startsWith(`${repo}@`) && !r.draft);
        const last = all[all.length - 1];
        return last ? copy(last[1]) : null;
      },
      createDraft(repo, rel) {
        calls.push(`releases.createDraft ${repo} ${rel.tag}`);
        const id = `r${nextRelease++}`;
        const made: PlatformRelease = { id, tag: rel.tag, draft: true, prerelease: rel.prerelease, body: rel.body, url: `https://code.example/${repo}/releases/${id}`, assets: [] };
        releaseStore.set(`${repo}@${id}`, made);
        if (rel.commit !== undefined && !tags.has(`${repo}@${rel.tag}`)) tags.set(`${repo}@${rel.tag}`, rel.commit);
        return copy(made);
      },
      updateNotes(repo, id, body) {
        calls.push(`releases.updateNotes ${repo} ${id}`);
        release(repo, id).body = body;
      },
      publish(repo, id) {
        calls.push(`releases.publish ${repo} ${id}`);
        const r = release(repo, id);
        r.draft = false;
        // a release keeps its place in the order of publishing
        releaseStore.delete(`${repo}@${id}`);
        releaseStore.set(`${repo}@${id}`, r);
        return copy(r);
      },
      remove(repo, id) {
        calls.push(`releases.remove ${repo} ${id}`);
        releaseStore.delete(`${repo}@${id}`);
      },
      uploadAsset(repo, id, file) {
        calls.push(`releases.uploadAsset ${repo} ${id} ${file.name}`);
        const r = release(repo, id);
        uploads.push(file.file);
        const asset = { id: `a${nextAsset++}`, name: file.name, size: statSync(file.file).size };
        r.assets.push(asset);
        return { ...asset };
      },
      removeAsset(repo, id, assetId) {
        calls.push(`releases.removeAsset ${repo} ${id} ${assetId}`);
        const r = release(repo, id);
        r.assets = r.assets.filter((a) => a.id !== assetId);
      },
      tagRef(repo, name) {
        calls.push(`releases.tagRef ${repo} ${name}`);
        const commit = tags.get(`${repo}@${name}`);
        return commit === undefined ? null : { name, commit };
      },
      createTag(repo, tag) {
        calls.push(`releases.createTag ${repo} ${tag.name}`);
        if (tags.has(`${repo}@${tag.name}`)) throw new Error("the tag is there already");
        tags.set(`${repo}@${tag.name}`, tag.commit);
        return { name: tag.name, commit: tag.commit };
      },
    };
    platform.releases = group;
  }

  return {
    platform,
    changes,
    calls,
    /** The files `releases.uploadAsset` was given. */
    uploads,
    releaseStore,
    tags,
    /** What `checks(repo, ref)` answers from now on. */
    setChecks(repo: string, ref: string, list: ChangeCheck[]): void {
      checkLists.set(`${repo}@${ref}`, list.map((c) => ({ ...c })));
    },
    /** Seeds a branch at commit `sha`: `branchMerged` and the head of changes opened from it use it. */
    branch(repo: string, name: string, sha: string): void {
      branches.set(`${repo}@${name}`, { head: sha, reach: new Set([sha]) });
    },
    /** Adds a review to a change. */
    addReview(repo: string, id: number, review: PlatformReview): void {
      find(repo, id).reviews.push({ ...review });
    },
  };
}

/** A valid review for tests. */
export const platformReview = (id: string, over: Partial<PlatformReview> = {}): PlatformReview => ({ id, author: "ann", state: "approved", body: "ok", ...over });
