import { statSync } from "node:fs";
import type { CheckRun } from "../../src/delivery/handoff.js";
import type { Comment } from "../../src/github.js";
import type { BranchMergeState, ChangeActivity, ChangeId, ChangeRef, ChangeState, MergedChange, OpenChange, PlatformRunner, ReleaseCalls, ReviewComment } from "../../src/stories/store.js";

/**
 * The code-platform half of the in-memory fake store (see fake-store.ts): change requests (pull requests), branches and commits,
 * checks, CI runs, files, releases and tags. Everything is plain memory and synchronous inside; nothing starts a process.
 * A missing branch, change, run, job, file or release is answered like gh answers a 404: an Error with `stderr` "gh: Not Found (HTTP 404)".
 */

export interface FakeComment { id: number; author: string; body: string; createdAt: string }
export type FakeChangeState = "open" | "merged" | "closed";
export interface FakeChange {
  number: number; url: string; head: string; base: string; title: string; body: string; draft: boolean;
  state: FakeChangeState; createdAt: string; mergedAt: string | null; mergeCommit: string | null; comments: FakeComment[]; reviewers: string[];
}
export interface FakeCiJob { id: number; name: string; conclusion: string | null; log?: string }
export interface FakeCiRun { id: number; branch: string; workflow: string; status: string; conclusion: string | null; createdAt: string; jobs: FakeCiJob[]; log?: string }
export interface FakeRelease {
  id: number; tag_name: string; draft: boolean; prerelease: boolean; created_at: string; body: string; html_url: string; upload_url: string;
  target_commitish?: string; assets: { id: number; name: string; size: number; label?: string }[];
}

/** The error of a 404, in the words of gh (callers match on `stderr` or `message`). */
export function notFound(what: string): Error {
  return Object.assign(new Error(`${what}: Not Found (HTTP 404)`), { stderr: "gh: Not Found (HTTP 404)" });
}

const newestFirst = (a: { createdAt: string; id: number }, b: { createdAt: string; id: number }): number => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id;

/** The fields `pr view --json` can give; the same keys for every change. */
export function changeView(c: FakeChange, headSha: string, login: string, asComment: (c: FakeComment, base: string) => Comment): Record<string, unknown> {
  return {
    number: c.number, title: c.title, body: c.body, state: c.state.toUpperCase(), url: c.url, headRefName: c.head, baseRefName: c.base, headRefOid: headSha,
    isDraft: c.draft, mergedAt: c.mergedAt, createdAt: c.createdAt, author: { login, is_bot: false },
    reviewRequests: c.reviewers.map((l) => ({ __typename: "User", login: l })), reviews: [],
    comments: c.comments.map((x) => asComment(x, c.url)),
  };
}

/** The names of a `--json` field list of a pull request, sorted. Throws for a bad list or an unknown field. */
export function checkChangeFields(fields: string, known: Record<string, unknown>): string[] {
  if (typeof fields !== "string" || !/^[A-Za-z]+(?:,[A-Za-z]+)*$/.test(fields)) throw new Error("not a field list");
  const names = fields.split(",").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const f of names) if (!(f in known)) throw new Error(`Unknown JSON field: "${f}"`);
  return names;
}

export class FakePlatform {
  readonly changes: FakeChange[] = [];
  readonly releaseList: FakeRelease[] = [];
  readonly ciRunList: FakeCiRun[] = [];
  private seq = 0;
  private commentSeq = 0;
  /** Commit id to its parents. */
  private readonly commits = new Map<string, string[]>();
  private readonly heads = new Map<string, string>();
  private readonly checkRuns = new Map<string, CheckRun[]>();
  private readonly files = new Map<string, string>();
  private readonly permissions = new Map<string, string>();
  private readonly tagObjects = new Map<string, { tag: string; commit: string }>();
  private readonly tags = new Map<string, { sha: string; type: "tag" | "commit" }>();
  private assetSeq = 4999;
  /** Release ids come from this counter, so an id is never given out twice, also after a delete. */
  private releaseSeq = 1000;

  constructor(readonly repo: string, protected readonly login: string, protected readonly now: () => Date) {}

  /** One counter per store, shared by the comments of stories and of changes. */
  protected nextCommentId(): number { return ++this.commentSeq; }
  private sha(): string { return (++this.seq).toString(16).padStart(40, "0"); }
  protected iso(): string { return this.now().toISOString(); }

  protected asComment(c: FakeComment, base: string): Comment {
    return { author: { login: c.author }, body: c.body, createdAt: c.createdAt, url: `${base}#issuecomment-${c.id}`, viewerDidAuthor: c.author === this.login };
  }

  /** A change by number, by "<n>" or by its address; throws a 404 for an unknown one. */
  protected change(pr: ChangeId): FakeChange {
    const text = String(pr);
    const m = /^(\d+)$/.exec(text) ?? /\/pull\/(\d+)$/.exec(text);
    const c = m ? this.changes.find((x) => x.number === Number(m[1])) : undefined;
    if (!c) throw notFound(`pull request ${text}`);
    return c;
  }
  protected headSha(c: FakeChange): string { return this.heads.get(c.head) ?? ""; }
  protected changeJson(c: FakeChange): Record<string, unknown> { return changeView(c, this.headSha(c), this.login, (x, b) => this.asComment(x, b)); }

  // seeding (a test, or a contract subject, sets the world up with these)
  /** Makes branch `name` at a new commit on top of `from` (a branch or a commit id), or at a new first commit. Returns the commit id. */
  branch(name: string, from?: string): string {
    const parent = from === undefined ? undefined : this.resolve(from);
    if (from !== undefined && !parent) throw notFound(`branch ${from}`);
    const id = this.sha();
    this.commits.set(id, parent ? [parent] : []);
    this.heads.set(name, id);
    return id;
  }
  /** Moves branch `base` to `head` (a fast-forward merge). */
  fastForward(base: string, head: string): void {
    const to = this.resolve(head);
    if (!to) throw notFound(`branch ${head}`);
    this.heads.set(base, to);
  }
  setChecks(sha: string, runs: CheckRun[]): void { this.checkRuns.set(sha, runs); }
  addCiRun(r: Omit<FakeCiRun, "createdAt" | "jobs"> & { jobs?: FakeCiJob[] }): void {
    this.ciRunList.push({ ...r, jobs: r.jobs ?? [], createdAt: new Date(this.now().getTime() + this.ciRunList.length * 1000).toISOString() });
  }
  setFile(path: string, commit: string, text: string): void { this.files.set(`${commit}:${path}`, text); }
  setPermission(login: string, permission: string): void { this.permissions.set(login, permission); }

  private resolve(ref: string): string | undefined { return this.heads.get(ref) ?? (this.commits.has(ref) ? ref : undefined); }
  /** Every commit reachable from `from`, itself included. */
  private reach(from: string): Set<string> {
    const seen = new Set<string>();
    const todo = [from];
    for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...(this.commits.get(c) ?? []));
    }
    return seen;
  }

  // change requests
  async findChange(branch: string): Promise<ChangeRef | undefined> {
    if (!branch) throw new Error("no branch");
    const c = this.changes.find((x) => x.state === "open" && x.head === branch);
    return c && { number: c.number, url: c.url, headRefName: c.head, state: "OPEN" };
  }
  async changeState(pr: number): Promise<ChangeState> {
    return this.changes.find((x) => x.number === pr)?.state ?? "gone";
  }
  /** `head` is a branch or a commit id. "gone" when a branch or the commit is unknown. */
  async branchMerged(base: string, head: string): Promise<BranchMergeState> {
    const b = this.resolve(base);
    const h = this.resolve(head);
    if (!b || !h) return "gone";
    return this.reach(b).has(h) ? "merged" : "not_merged";
  }
  protected makeChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }): FakeChange {
    const number = this.changes.length + 1;
    const c: FakeChange = { number, url: `https://fake.invalid/${this.repo}/pull/${number}`, head: o.head, base: o.base || "main", title: o.title, body: o.body, draft: o.draft === true, state: "open", createdAt: this.iso(), mergedAt: null, mergeCommit: null, comments: [], reviewers: [] };
    this.changes.push(c);
    return c;
  }
  async openChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }): Promise<string> { return this.makeChange(o).url; }
  /** The change is recorded only after the runner answered: a runner that rejects leaves nothing behind. */
  async openChangeWith<R>(o: { head: string; base: string; title: string; body: string; draft?: boolean }, run: (args: string[], stdin: string) => Promise<R>): Promise<R> {
    const out = await run(["fake", "pr", "create", `https://fake.invalid/${this.repo}/pull/${this.changes.length + 1}`], o.body);
    this.makeChange(o);
    return out;
  }
  protected editChange(pr: ChangeId, o: { title?: string; body: string }): void {
    const c = this.change(pr);
    if (o.title !== undefined) c.title = o.title;
    c.body = o.body;
  }
  async updateChange(pr: ChangeId, o: { title?: string; body: string }): Promise<void> { this.editChange(pr, o); }
  protected merge(pr: ChangeId): void {
    const c = this.change(pr);
    c.state = "merged";
    c.mergedAt = this.iso();
    if (this.heads.has(c.head) && this.heads.has(c.base)) this.fastForward(c.base, c.head);
    // The merge commit is kept when the change merges, so a later move of the base does not change it.
    c.mergeCommit = this.heads.get(c.base) ?? null;
  }
  async mergeChange(pr: ChangeId): Promise<void> { this.merge(pr); }
  async closeChange(pr: ChangeId): Promise<void> { this.change(pr).state = "closed"; }
  async changeComments(pr: number): Promise<Comment[]> {
    const c = this.change(pr);
    return c.comments.map((x) => this.asComment(x, c.url));
  }
  protected addChangeComment(pr: ChangeId, body: string): { url: string; id: number } {
    const c = this.change(pr);
    const id = this.nextCommentId();
    c.comments.push({ id, author: this.login, body, createdAt: this.iso() });
    return { url: c.url, id };
  }
  async commentOnChange(pr: number, body: string): Promise<string | undefined> { return String(this.addChangeComment(pr, body).id); }
  async mergedChanges(limit: number): Promise<MergedChange[]> {
    return this.changes.filter((c) => c.state === "merged").reverse().slice(0, limit).map((c) => ({ number: c.number, title: c.title, url: c.url, mergedAt: c.mergedAt, baseRefName: c.base, body: c.body }));
  }
  async mergedBetween(o: { base: string; head: string; limit: number }): Promise<unknown> {
    return this.changes.filter((c) => c.state === "merged" && c.base === o.base && c.head === o.head).slice(0, o.limit)
      .map((c) => ({ number: c.number, body: c.body, headRefName: c.head, isCrossRepository: false, mergedAt: c.mergedAt, mergeCommit: { oid: c.mergeCommit ?? "" } }));
  }
  async checks(sha: string): Promise<CheckRun[]> { return this.checkRuns.get(sha) ?? []; }
  async reviewComments(pr: number): Promise<ReviewComment[]> {
    this.change(pr);
    return [];
  }
  async openChanges(limit: number): Promise<OpenChange[]> {
    return this.changes.filter((c) => c.state === "open").slice(0, limit).map((c) => ({ number: c.number, headRefName: c.head, state: "OPEN", url: c.url, title: c.title, createdAt: c.createdAt }));
  }
  async changeActivity(pr: number): Promise<ChangeActivity> {
    return { comments: await this.changeComments(pr), reviews: [], commits: [] };
  }
  async probeAccess<R>(run: (args: string[], stdin: string) => Promise<R>): Promise<{ stories: PromiseSettledResult<R>; changes: PromiseSettledResult<R> }> {
    const [stories, changes] = await Promise.allSettled([run(["stories"], ""), run(["changes"], "")]);
    return { stories: stories!, changes: changes! };
  }

  // commits and CI: GitHub-shaped JSON text, as the platform returns it
  async branchHead(branch: string): Promise<string> {
    const sha = this.heads.get(branch);
    if (!sha) throw notFound(`branch ${branch}`);
    return JSON.stringify({ ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
  }
  async fileAt(path: string, commit: string): Promise<string> {
    const text = this.files.get(`${commit}:${path}`);
    if (text === undefined) throw notFound(`file ${path}`);
    return JSON.stringify({ type: "file", path, encoding: "base64", content: Buffer.from(text).toString("base64") });
  }
  async compareCommits(from: string, to: string): Promise<string> {
    const a = this.resolve(from);
    const b = this.resolve(to);
    if (!a || !b) throw notFound(`compare ${from}...${to}`);
    const [ra, rb] = [this.reach(a), this.reach(b)];
    const status = a === b ? "identical" : ra.has(b) ? "behind" : rb.has(a) ? "ahead" : "diverged";
    return JSON.stringify({ status, total_commits: [...rb].filter((c) => !ra.has(c)).length, commits: [] });
  }
  private runsOf(f: (r: FakeCiRun) => boolean): FakeCiRun[] { return this.ciRunList.filter(f).sort(newestFirst); }
  private runJson(r: FakeCiRun): Record<string, unknown> {
    return { id: r.id, name: r.workflow, head_branch: r.branch, status: r.status, conclusion: r.conclusion, created_at: r.createdAt, path: `.github/workflows/${r.workflow}` };
  }
  private runList(runs: FakeCiRun[], total = runs.length): string { return JSON.stringify({ total_count: total, workflow_runs: runs.map((r) => this.runJson(r)) }); }
  async ciRuns(branch: string): Promise<string> { return this.runList(this.runsOf((r) => r.branch === branch && r.status === "completed")); }
  private run(id: number): FakeCiRun {
    const r = this.ciRunList.find((x) => x.id === id);
    if (!r) throw notFound(`run ${id}`);
    return r;
  }
  async ciJobs(runId: number): Promise<string> {
    const jobs = this.run(runId).jobs;
    return JSON.stringify({ total_count: jobs.length, jobs: jobs.map((j) => ({ id: j.id, name: j.name, status: "completed", conclusion: j.conclusion })) });
  }
  async ciJobLog(jobId: number): Promise<string> {
    const log = this.ciRunList.flatMap((r) => r.jobs).find((j) => j.id === jobId)?.log;
    if (log === undefined) throw notFound(`job ${jobId}`);
    return log;
  }
  async ciRun(runId: number): Promise<string> { return JSON.stringify(this.runJson(this.run(runId))); }
  async ciRunLog(runId: number): Promise<string> {
    const log = this.run(runId).log;
    if (log === undefined) throw notFound(`run ${runId} logs`);
    return log;
  }
  async ciLatestFailed(branch: string): Promise<string> {
    return this.runList(this.runsOf((r) => r.branch === branch && r.status === "completed" && r.conclusion === "failure").slice(0, 1));
  }
  async ciWorkflowRuns(workflow: string, o: { page: number; perPage: number }): Promise<string> {
    const all = this.runsOf((r) => r.workflow === workflow && r.status === "completed");
    return this.runList(all.slice((o.page - 1) * o.perPage, o.page * o.perPage), all.length);
  }
  async permission(login: string): Promise<string> { return this.permissions.get(login) ?? "write"; }

  // releases and tags, in memory; the runner is never used
  private release(id: number): FakeRelease {
    const r = this.releaseList.find((x) => x.id === id);
    if (!r) throw notFound(`release ${id}`);
    return r;
  }
  private assetsOf(r: FakeRelease): { id: number; name: string; size: number; label?: string }[] { return r.assets.map((a) => ({ id: a.id, name: a.name, size: a.size, ...(a.label === undefined ? {} : { label: a.label }) })); }
  private releaseJson(r: FakeRelease): string { return JSON.stringify({ id: r.id, tag_name: r.tag_name, draft: r.draft, prerelease: r.prerelease, created_at: r.created_at, html_url: r.html_url, upload_url: r.upload_url, body: r.body, assets: this.assetsOf(r) }); }
  releases(_run: PlatformRunner): ReleaseCalls {
    return {
      list: async () => [...this.releaseList].reverse().map((r) => `${this.releaseJson(r)}\n`).join(""),
      get: async (id) => this.releaseJson(this.release(id)),
      latest: async () => {
        const r = [...this.releaseList].reverse().find((x) => !x.draft && !x.prerelease);
        if (!r) throw notFound("latest release");
        return this.releaseJson(r);
      },
      create: async (o) => {
        const id = ++this.releaseSeq;
        const r: FakeRelease = {
          id, tag_name: o.tag, draft: true, prerelease: o.prerelease, created_at: new Date(this.now().getTime() + this.releaseList.length * 1000).toISOString(), body: o.body,
          html_url: `https://fake.invalid/${this.repo}/releases/tag/untagged-${id}`, upload_url: `https://fake.invalid/uploads/${this.repo}/releases/${id}/assets{?name,label}`,
          ...(o.commit ? { target_commitish: o.commit } : {}), assets: [],
        };
        this.releaseList.push(r);
        return this.releaseJson(r);
      },
      remove: async (id) => {
        this.releaseList.splice(this.releaseList.indexOf(this.release(id)), 1);
        return "";
      },
      removeAsset: async (id) => {
        const r = this.releaseList.find((x) => x.assets.some((a) => a.id === id));
        if (!r) throw notFound(`asset ${id}`);
        r.assets = r.assets.filter((a) => a.id !== id);
        return "";
      },
      updateNotes: async (id, body) => {
        this.release(id).body = body;
        return this.releaseJson(this.release(id));
      },
      renameAsset: async (id, name) => {
        const r = this.releaseList.find((x) => x.assets.some((a) => a.id === id));
        const asset = r?.assets.find((a) => a.id === id);
        if (!r || !asset) throw notFound(`asset ${id}`);
        if (r.assets.some((a) => a !== asset && a.name === name)) throw Object.assign(new Error("Validation Failed (HTTP 422)"), { stderr: "gh: Validation Failed (HTTP 422)" });
        asset.name = name;
        delete asset.label;
        return JSON.stringify(asset);
      },
      upload: async (uploadUrl, name, file, label) => {
        const m = /\/releases\/(\d+)\/assets/.exec(uploadUrl);
        const r = this.release(Number(m?.[1]));
        if (r.assets.some((a) => a.name === name)) throw Object.assign(new Error("Validation Failed (HTTP 422)"), { stderr: "gh: Validation Failed (HTTP 422)" });
        const asset = { id: ++this.assetSeq, name, size: statSync(file).size, ...(label === undefined ? {} : { label }) };
        r.assets.push(asset);
        return JSON.stringify(asset);
      },
      tagObject: async (sha) => {
        const t = this.tagObjects.get(sha);
        if (!t) throw notFound(`tag ${sha}`);
        return JSON.stringify({ sha, tag: t.tag, object: { sha: t.commit, type: "commit" } });
      },
      tagRefs: async (prefix) => [...this.tags].filter(([n]) => n.startsWith(prefix)).map(([n, t]) => `refs/tags/${n} ${t.type} ${t.sha}\n`).join(""),
      tagRef: async (name) => {
        const t = this.tags.get(name);
        if (!t) throw notFound(`tag ${name}`);
        return JSON.stringify({ ref: `refs/tags/${name}`, object: { sha: t.sha, type: t.type } });
      },
      createTagObject: async (o) => {
        const sha = this.sha();
        this.tagObjects.set(sha, { tag: o.tag, commit: o.commit });
        return JSON.stringify({ sha });
      },
      createTagRef: async (name, tagSha) => {
        if (this.tags.has(name)) throw Object.assign(new Error("Reference already exists (HTTP 422)"), { stderr: "gh: Reference already exists (HTTP 422)" });
        this.tags.set(name, { sha: tagSha, type: this.tagObjects.has(tagSha) ? "tag" : "commit" });
        return JSON.stringify({ ref: `refs/tags/${name}`, object: { sha: tagSha, type: "tag" } });
      },
    };
  }
}
