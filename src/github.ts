import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { promisify } from "node:util";
import { isLocalRepoName } from "./auth/local-name.js";
import { validGithubName } from "./auth/repo-url.js";
import { ghReadOnly, ghRetryDelays, retryableGhError } from "./gh-retry.js";
import { ghTimed } from "./gh-timed.js";

const exec = promisify(execFile);

/** Marker in every comment the factory writes, e.g. <!-- claude-factory run=… --> */
export const BOT_MARKER = "<!-- claude-factory";
/** Markers that identify our own comments: the one we write, and the new product name's. */
export const BOT_MARKERS = [BOT_MARKER, "<!-- spaghetti-code-foundry"] as const;

/**
 * The identity `gh` acts as for the code that runs inside `withGhEnv`: the env that makes it use one repository's credential
 * (and nothing from the host), whether it is the GitHub App, and a stamp that changes when the account changes.
 * A session is frozen: a check that started with it keeps it until it ends.
 */
export interface GhSession {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** gh acts as a GitHub App installation: there is no user, so `api user` and collaborator checks do not work. */
  readonly app?: boolean;
  /** The login the issues and comments of this session have as author (an App: `<slug>[bot]`), when it is known without asking GitHub. */
  readonly login?: string;
  readonly stamp: string;
}

const sessions = new AsyncLocalStorage<GhSession | undefined>();

/** Runs `fn` (and everything it starts: timers, promises) with this identity for every `gh` call. `undefined` is the host login. */
export const withGhEnv = <T>(session: GhSession | undefined, fn: () => T): T => sessions.run(session, fn);

const stops = new AsyncLocalStorage<AbortSignal | undefined>();

/**
 * Runs `fn` with a stop signal: a `gh` call with a time limit is killed (with its process group) when the signal fires, rejects
 * with `killed: true` after the process has ended, and is not tried again. No call starts once the signal has fired.
 */
export const withGhSignal = <T>(signal: AbortSignal | undefined, fn: () => T): T => stops.run(signal, fn);

/** The identity of the running code, if a repository's. */
export const currentGhSession = (): GhSession | undefined => sessions.getStore();

/** Does `gh` act as a GitHub App here? */
export const ghActsAsApp = (): boolean => sessions.getStore()?.app === true;

/** The host's variables that would make `gh` act as someone else. */
const GH_AUTH_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"] as const;

function childEnv(env: NodeJS.ProcessEnv | undefined, session: GhSession | undefined): NodeJS.ProcessEnv {
  if (env) {
    const out: NodeJS.ProcessEnv = { ...process.env, ...env };
    // a key given as undefined removes the host's value (an Enterprise call must not inherit a github.com token, #1729)
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete out[k];
    return out;
  }
  if (!session?.env) return process.env;
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const k of GH_AUTH_VARS) delete out[k];
  for (const [k, v] of Object.entries(session.env)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** An error of a call made with a token: the token is replaced wherever the error holds it. */
function scrub(e: unknown, token: string): unknown {
  if (!e || typeof e !== "object") return e;
  const err = e as Record<string, unknown>;
  for (const k of ["message", "stderr", "stdout", "cmd"]) {
    if (typeof err[k] === "string" && (err[k] as string).includes(token)) err[k] = (err[k] as string).split(token).join("[redacted]");
  }
  return e;
}

/**
 * `timeoutMs` kills the process and everything it started (SIGKILL, see ghTimed) and then rejects; without it gh may take as
 * long as it likes.
 * A read that fails with a temporary error (HTTP 499 or 5xx, a timeout, a dropped connection) is tried up to 2 more times, after
 * 1 s and 3 s. Calls that change something are never repeated. `timeoutMs` is one budget for all tries and the waits between them.
 */
export async function gh(args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string): Promise<string> {
  const delays = ghReadOnly(args, input) ? ghRetryDelays() : [];
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const stop = stops.getStore();
  for (let attempt = 0; ; attempt++) {
    try {
      // no process starts once the stop signal has fired or the time is used up
      if (stop?.aborted) throw stoppedError();
      let left: number | undefined;
      if (deadline !== undefined) {
        left = deadline - Date.now();
        if (left <= 0) throw Object.assign(new Error(`gh: timeout — the call was stopped after ${Math.round((timeoutMs ?? 0) / 1000)} s`), { killed: true });
      }
      return await ghOnce(args, env, left, input);
    } catch (e) {
      const wait = delays[attempt];
      if (wait === undefined || !retryableGhError(e)) throw e;
      if (deadline !== undefined && Date.now() + wait >= deadline) throw e; // no time left for another try
      await pause(wait, stop);
    }
  }
}

function stoppedError(): Error {
  return Object.assign(new Error("gh: the call was stopped"), { killed: true, code: "ABORT_ERR" });
}

/** Waits `ms`; ends early when the signal fires. The timer and the listener are always removed. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** What GitHub says about who may read a repository. Only a confirmed private one is `private`; every doubt is `unknown`. */
export type RepoVisibility = "public" | "private" | "unknown";

/**
 * Reads whether `owner/name` is private (`gh api repos/<o>/<n>`). Never throws. A name that is not a valid GitHub name is not asked
 * about. An error, a time-out or an answer without a boolean `private` is `unknown`: callers treat that like public.
 */
export async function repoVisibility(repo: string, o: { timeoutMs?: number; run?: typeof gh } = {}): Promise<RepoVisibility> {
  if (!validGithubName(repo)) return "unknown";
  try {
    const out = await (o.run ?? gh)(["api", `repos/${repo}`], undefined, o.timeoutMs ?? 20_000);
    const j: unknown = JSON.parse(out);
    if (typeof j !== "object" || j === null || Array.isArray(j)) return "unknown";
    const priv = (j as Record<string, unknown>).private;
    return priv === true ? "private" : priv === false ? "public" : "unknown";
  } catch {
    return "unknown";
  }
}

async function ghOnce(args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string): Promise<string> {
  const session = sessions.getStore();
  const bin = process.env.FACTORY_GH_BIN ?? "gh";
  const token = !env ? session?.env?.GH_TOKEN : undefined;
  try {
    // A time limit has to end the whole process tree, which execFile cannot do.
    if (timeoutMs !== undefined) return await ghTimed(bin, args, childEnv(env, session), timeoutMs, input, stops.getStore());
    const p = exec(bin, args, { maxBuffer: 20_000_000, env: childEnv(env, session) });
    if (input !== undefined) {
      p.child.stdin?.on("error", () => {}); // gh may exit before it reads everything; its exit code tells
      p.child.stdin?.end(input);
    }
    return (await p).stdout;
  } catch (e) {
    throw token ? scrub(e, token) : e;
  }
}

/**
 * Runs gh with this process's stdout and stderr. Resolves with what a shell shows: gh's exit code, or 128 + the signal number. Rejects when gh cannot start.
 * `timeoutMs` kills the process; stderr then says it was a timeout.
 */
export function ghInherit(args: string[], input?: string, timeoutMs?: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FACTORY_GH_BIN ?? "gh", args, {
      stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
      env: childEnv(undefined, sessions.getStore()),
    });
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            process.stderr.write(`gh: timeout — the call was stopped after ${Math.round(timeoutMs / 1000)} s\n`);
            child.kill("SIGKILL");
          }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code ?? 128 + (constants.signals[signal as NodeJS.Signals] ?? 0));
    });
    if (input !== undefined) {
      child.stdin?.on("error", () => {}); // gh may exit before it reads everything; its exit code tells
      child.stdin?.end(input);
    }
  });
}

/** One resource of GitHub's request limit (`gh api rate_limit`). */
export interface RateResource { limit: number; used: number; remaining: number; reset: number }
/** What `gh api rate_limit` said, and when it was read. */
export interface RateReading { at: string; resources: Record<string, RateResource> }

/** The valid resources of a `rate_limit` answer. */
export function parseRateLimit(text: string, at = new Date(), prefix = ""): RateReading | undefined {
  try {
    const res = (JSON.parse(text) as { resources?: Record<string, Partial<RateResource>> }).resources ?? {};
    const resources: Record<string, RateResource> = {};
    // Every valid resource (core, graphql, search, …); `prefix` names another identity ("bot:").
    for (const [k, r] of Object.entries(res)) {
      if (r && [r.limit, r.used, r.remaining, r.reset].every((n) => typeof n === "number" && Number.isFinite(n)) && r.limit! > 0) {
        resources[`${prefix}${k}`] = { limit: r.limit!, used: r.used!, remaining: r.remaining!, reset: r.reset! };
      }
    }
    return Object.keys(resources).length ? { at: at.toISOString(), resources } : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the request limit (this call does not count against it). Never throws; undefined when it cannot be read. */
export async function readRateLimit(timeoutMs = 4_000, env?: NodeJS.ProcessEnv, prefix = ""): Promise<RateReading | undefined> {
  try {
    return parseRateLimit(await gh(["api", "rate_limit"], env, timeoutMs), new Date(), prefix);
  } catch {
    return undefined;
  }
}

export async function ghJson<T>(args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<T> {
  const out = (await gh(args, env, timeoutMs)).trim();
  return (out ? JSON.parse(out) : []) as T;
}

export interface Comment {
  author: { login: string };
  body: string;
  createdAt: string;
  /** Link to the comment (…#issuecomment-<id>); gh reports it. */
  url?: string;
  /** Did the account `gh` acts as write it? */
  viewerDidAuthor?: boolean;
}

export interface Issue {
  number: number;
  title: string;
  /** When the issue was last changed; gh reports it when asked for it. */
  updatedAt?: string;
  labels: { name: string }[];
  body?: string;
  state?: string;
  /** Why it was closed: gh's COMPLETED / NOT_PLANNED / REOPENED, or REST lower case; only when asked for. */
  stateReason?: string;
  createdAt?: string;
}

export const isBot = (c: { body: string }) => BOT_MARKERS.some((m) => c.body.includes(m));

/** Last line of the status comment: the one comment per issue the Foundry keeps up to date. */
export const STATUS_MARKER = "<!-- claude-factory status -->";
const STATUS_MARKERS: readonly string[] = [STATUS_MARKER, "<!-- spaghetti-code-foundry status -->"];

/** A status comment has its marker as the last line; a comment that only quotes the marker is not one. */
export function isStatusComment(c: { body: string }): boolean {
  const last = c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  return last !== undefined && STATUS_MARKERS.includes(last);
}

/** A comment the Foundry really wrote: its marker, and written by the account gh acts as (a marker alone can be copied). */
export const isFoundryComment = (c: Pick<Comment, "body" | "viewerDidAuthor">): boolean => isBot(c) && c.viewerDidAuthor === true;

const OVERRULE_REPLY = /^<!-- claude-factory overrule=[\w-]+( followup)? -->$/;

/** The Foundry's reply to an /overrule (its marker is the last line): never a question or an approval request. */
export function isOverruleReply(c: Pick<Comment, "body" | "viewerDidAuthor">): boolean {
  const last = c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  return isFoundryComment(c) && last !== undefined && OVERRULE_REPLY.test(last);
}

/** The numeric id in a comment link (…#issuecomment-123). */
export function commentId(url: string | undefined): string | undefined {
  return /#issuecomment-(\d+)\s*$/.exec(url?.trim() ?? "")?.[1];
}

const normal = (t: string) => t.replace(/\r\n/g, "\n").trim();
/** Is this the same comment text? Line ends and trailing white space do not count; no text is never the same. */
export function sameBody(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && normal(a) === normal(b);
}

export async function issueComments(repo: string, issue: number | string, timeoutMs?: number): Promise<Comment[]> {
  const r = await ghJson<{ comments: Comment[] }>(["issue", "view", String(issue), "--repo", repo, "--json", "comments,labels"], undefined, timeoutMs);
  return r.comments ?? [];
}

export async function prComments(repo: string, pr: number | string, timeoutMs?: number): Promise<Comment[]> {
  const r = await ghJson<{ comments: Comment[] }>(["pr", "view", String(pr), "--repo", repo, "--json", "comments"], undefined, timeoutMs);
  return r.comments ?? [];
}

/** The permission GitHub reports for this user on the repo ("admin", "write", "read", …). Rejects when GitHub cannot tell. */
export async function repoPermission(repo: string, login: string, timeoutMs?: number): Promise<string> {
  // A local repository has no collaborators: its owner is the owner of this machine (only an admin connects one).
  if (isLocalRepoName(repo)) return "admin";
  return (await gh(["api", `repos/${repo}/collaborators/${login}/permission`, "--jq", ".permission"], undefined, timeoutMs)).trim();
}

/** A runner (`StoryStore.releases`) on the gh session of the running code; each call gets the time limit `timeoutMs()` gives when it starts. A throwing `timeoutMs` rejects. */
export function sessionRunner(timeoutMs?: () => number): (args: string[], input?: string) => Promise<string> {
  return async (args, input) => gh(args, undefined, timeoutMs?.(), input);
}

/** Does this permission allow pushing? */
export const mayWrite = (perm: string) => ["admin", "maintain", "write"].includes(perm);

/** Can this user push to the repo? Used to trust /approve and /reject. A failing call counts as no. */
export async function canWrite(repo: string, login: string): Promise<boolean> {
  try {
    return mayWrite(await repoPermission(repo, login));
  } catch {
    return false;
  }
}

/** The login `gh` acts as. */
export async function ghLogin(timeoutMs?: number): Promise<string> {
  return (await gh(["api", "user", "--jq", ".login"], undefined, timeoutMs)).trim();
}

/** The 100 comments of a repository edited last, since a time: as the REST call answers (#1044). */
export async function recentRepoComments(repo: string, since: string, timeoutMs?: number): Promise<unknown> {
  return ghJson<unknown>(["api", `repos/${repo}/issues/comments?sort=updated&direction=desc&per_page=100&since=${since}`], undefined, timeoutMs);
}

/** Posts a comment; the text goes through stdin (not a shell, not the process list). Returns the id of the new comment when gh prints its link. */
export async function commentOnIssue(repo: string, issue: number, body: string, timeoutMs?: number): Promise<string | undefined> {
  const out = await gh(["issue", "comment", String(issue), "--repo", repo, "--body-file", "-"], undefined, timeoutMs, body);
  return commentId(out.split("\n").map((l) => l.trim()).filter(Boolean).at(-1));
}

/** Posts a comment on a pull request; the text goes through stdin. Returns the id of the new comment when gh prints its link. */
export async function commentOnPullRequest(repo: string, pr: number, body: string, timeoutMs?: number): Promise<string | undefined> {
  const out = await gh(["pr", "comment", String(pr), "--repo", repo, "--body-file", "-"], undefined, timeoutMs, body);
  return commentId(out.split("\n").map((l) => l.trim()).filter(Boolean).at(-1));
}

/**
 * The first comment that `match` accepts and that the account gh acts as wrote, or undefined. A comment of another login does not count.
 * An app has no user to compare with: without `viewerDidAuthor` it rejects with `APP_NO_AUTHOR` and does not ask for a login.
 */
export async function findOwnComment(comments: readonly Comment[], match: (c: Comment) => boolean, timeoutMs?: number): Promise<Comment | undefined> {
  let login: string | undefined;
  for (const c of comments) {
    if (!match(c)) continue;
    if (c.viewerDidAuthor === undefined && ghActsAsApp()) throw new Error(APP_NO_AUTHOR);
    if (c.viewerDidAuthor === undefined) login ??= await ghLogin(timeoutMs);
    if (c.viewerDidAuthor === true || (c.viewerDidAuthor === undefined && c.author.login === login)) return c;
  }
  return undefined;
}

export interface UpsertOptions {
  /** The comment id from an earlier call: edit it without reading the issue. */
  id?: string;
  /** Post a new comment when the issue has none of ours. */
  create: boolean;
  timeoutMs?: number;
  /** Time (ms since epoch) after which no call is made: the call rejects with "out of time". */
  deadline?: number;
  /** The login gh acts as, when known (saves a call). */
  login?: string;
  /** Which comments count as ours to keep (besides being written by this account). Default: status comments. */
  match?: (c: Comment) => boolean;
  /** Where the comments live: an issue (default) or a pull request. */
  on?: "issue" | "pr";
}
export interface UpsertResult {
  id?: string;
  /** Created or edited. */
  changed: boolean;
  /** A new comment was posted. */
  created?: boolean;
  /** Extra status comments of ours that were deleted. */
  removed: number;
  /** Extra status comments of ours that could not be deleted. */
  left: number;
  login?: string;
}

const MAX_REMOVE = 5;
export const APP_NO_AUTHOR = "this gh does not tell who wrote a comment, so the app cannot tell its own status comment; update gh";

/**
 * Keeps one status comment of ours on an issue or a pull request (`on`): edits it, or creates it. Ours means: accepted
 * by `match` (default: marker on the last line, `isStatusComment`) and written by the account gh acts as. Extra ones of ours (an older one exists) are deleted, best effort.
 * Rejects when a needed call fails, the comment has no link, or the deadline has passed.
 */
export async function upsertStatusComment(repo: string, issue: number, body: string, o: UpsertOptions): Promise<UpsertResult> {
  let login = o.login;
  const limit = () => {
    const left = o.deadline === undefined ? undefined : o.deadline - Date.now();
    if (left !== undefined && left <= 0) throw new Error("out of time");
    return left === undefined ? o.timeoutMs : Math.min(o.timeoutMs ?? left, left);
  };
  const edit = async (id: string) => {
    await gh(["api", `repos/${repo}/issues/comments/${id}`, "-X", "PATCH", "--input", "-"], undefined, limit(), JSON.stringify({ body }));
  };
  if (o.id) {
    await edit(o.id);
    return { id: o.id, changed: true, removed: 0, left: 0, login };
  }
  const comments = await (o.on === "pr" ? prComments : issueComments)(repo, issue, limit());
  const ours: Comment[] = [];
  const app = ghActsAsApp();
  const match = o.match ?? isStatusComment;
  for (const c of comments) {
    if (!match(c)) continue;
    // An app has no user to compare with: only what gh itself says is ours counts.
    if (app && c.viewerDidAuthor === undefined) throw new Error(APP_NO_AUTHOR);
    if (c.viewerDidAuthor === undefined) login ??= await ghLogin(limit());
    if (c.viewerDidAuthor === true || (c.viewerDidAuthor === undefined && c.author.login === login)) ours.push(c);
  }
  if (!ours.length) {
    if (!o.create) return { changed: false, removed: 0, left: 0, login };
    const id = await (o.on === "pr" ? commentOnPullRequest : commentOnIssue)(repo, issue, body, limit());
    return { id, changed: true, created: true, removed: 0, left: 0, login };
  }
  const first = ours[0]!;
  const id = commentId(first.url);
  if (!id) throw new Error("the status comment has no link, so it cannot be edited");
  const changed = !sameBody(first.body, body);
  if (changed) await edit(id);
  let removed = 0;
  let left = 0;
  for (const extra of ours.slice(1)) {
    const eid = commentId(extra.url);
    if (!eid || removed + left >= MAX_REMOVE) { left++; continue; }
    try {
      await gh(["api", `repos/${repo}/issues/comments/${eid}`, "-X", "DELETE"], undefined, limit());
      removed++;
    } catch {
      left++;
    }
  }
  return { id, changed, removed, left, login };
}

/** The human comments posted after the latest comment matching `after` (or all, if none matches). */
export function commentsAfter(comments: Comment[], after: (c: Comment) => boolean): Comment[] {
  let idx = -1;
  comments.forEach((c, i) => {
    if (after(c)) idx = i;
  });
  return comments.slice(idx + 1).filter((c) => !isBot(c));
}

export async function setLabels(repo: string, issue: number, add: string | undefined, remove: string[], timeoutMs?: number) {
  const args = ["issue", "edit", String(issue), "--repo", repo];
  for (const l of remove) if (l !== add) args.push("--remove-label", l);
  if (add) args.push("--add-label", add);
  await gh(args, undefined, timeoutMs);
}

export async function ensureLabel(repo: string, name: string, color: string, description: string) {
  await gh(["label", "create", name, "--repo", repo, "--color", color, "--description", description, "--force"]);
}

/** An issue as the REST API reports it. */
export interface RestIssue {
  number: number;
  state: string;
  /** "completed", "not_planned" or "reopened" once the issue was closed or reopened. */
  state_reason?: string | null;
  title: string;
  body?: string | null;
  html_url: string;
  created_at: string;
  closed_at?: string | null;
  updated_at?: string;
  /** Set when the "issue" is a pull request. */
  pull_request?: unknown;
  labels: ({ name?: string } | string)[];
  /** The author, as the REST list gives it. */
  user?: { login?: string } | null;
}

/** Whether a REST issue (GitHub or the local store) is open; the state is compared without case, as gh and GraphQL use upper case. */
export const isOpenRestIssue = (i: { state?: unknown }): boolean => typeof i.state === "string" && i.state.toLowerCase() === "open";

const errorText = (e: unknown) => `${String((e as { stderr?: string }).stderr ?? "")} ${String((e as Error).message)}`;

/** One call to the issue list of a repository: the answer as a list, pull requests left out. */
async function listIssues(repo: string, query: string, timeoutMs?: number): Promise<RestIssue[]> {
  return (await listPage(repo, query, timeoutMs)).issues;
}

async function listPage(repo: string, query: string, timeoutMs?: number): Promise<{ issues: RestIssue[]; full: boolean }> {
  const out = (await gh(["api", `repos/${repo}/issues?${query}state=all&per_page=100&sort=created&direction=desc`], undefined, timeoutMs)).trim();
  const list = (out ? JSON.parse(out) : []) as (RestIssue & { pull_request?: unknown })[];
  if (!Array.isArray(list)) throw new Error("GitHub gave an answer that is not a list of issues");
  return { issues: list.filter((i) => !i.pull_request), full: list.length >= 100 };
}

/** One page of the issue list for a query (without page=), as GitHub gave it. `check` runs on every element. */
async function readIssuePage(repo: string, query: string, page: number, timeoutMs?: number, check?: (v: unknown) => void): Promise<(RestIssue & { pull_request?: unknown })[]> {
  const out = (await gh(["api", `repos/${repo}/issues?${query}&page=${page}`], undefined, timeoutMs)).trim();
  const list = (out ? JSON.parse(out) : []) as (RestIssue & { pull_request?: unknown })[];
  if (!Array.isArray(list)) throw new Error("GitHub gave an answer that is not a list of issues");
  if (check) for (const v of list) check(v);
  return list;
}

/**
 * Open issues with one label, oldest first, 100 per page: `pages` pages from `fromPage` on. Every page read is kept.
 * `next` is 1 after a short page (the end), else the page after the last one read. A failing first page rejects; a later
 * one returns the pages before it, and `next` is the failed page, so the next check starts there. A label name with a comma is not supported.
 */
export async function listOpenIssuesByLabelPages(repo: string, label: string, o: { fromPage: number; pages: number; timeoutMs?: number }): Promise<{ pages: Map<number, RestIssue[]>; next: number }> {
  if (!Number.isInteger(o.pages) || o.pages < 1) throw new Error("pages must be a whole number of 1 or more");
  if (!Number.isInteger(o.fromPage) || o.fromPage < 1) throw new Error("fromPage must be a whole number of 1 or more");
  const query = `labels=${encodeURIComponent(label)}&state=open&per_page=100&sort=created&direction=asc`;
  const pages = new Map<number, RestIssue[]>();
  for (let p = o.fromPage; p < o.fromPage + o.pages; p++) {
    let list: (RestIssue & { pull_request?: unknown })[];
    try {
      list = await readIssuePage(repo, query, p, o.timeoutMs, checkIssue);
    } catch (e) {
      if (pages.size === 0) throw e;
      return { pages, next: p };
    }
    pages.set(p, list.filter((i) => !i.pull_request));
    if (list.length < 100) return { pages, next: 1 };
  }
  return { pages, next: o.fromPage + o.pages };
}

/** Pages of the issue list for a query (without page=): pull requests left out. `check` runs on every element first, the sentinel page too. */
async function pagedIssues(repo: string, query: string, o: { pages: number; fromPage?: number; pulls?: boolean; timeoutMs?: number }, check?: (v: unknown) => void): Promise<{ issues: RestIssue[]; cut: boolean }> {
  if (!Number.isInteger(o.pages) || o.pages < 1) throw new Error("pages must be a whole number of 1 or more");
  const from = o.fromPage ?? 1;
  if (!Number.isInteger(from) || from < 1) throw new Error("fromPage must be a whole number of 1 or more");
  const readPage = (page: number) => readIssuePage(repo, query, page, o.timeoutMs, check);
  const issues: RestIssue[] = [];
  for (let p = from; p < from + o.pages; p++) {
    const list = await readPage(p);
    issues.push(...(o.pulls ? list : list.filter((i) => !i.pull_request)));
    if (list.length < 100) return { issues, cut: false };
  }
  return { issues, cut: (await readPage(from + o.pages)).length > 0 };
}

/** The open issues (not pull requests), oldest number first, 100 per call, at most `pages` pages. `cut`: there are more. */
export function listOpenIssues(repo: string, o: { pages: number; timeoutMs?: number }): Promise<{ issues: RestIssue[]; cut: boolean }> {
  return pagedIssues(repo, "state=open&per_page=100&sort=created&direction=asc", o);
}

const isTimeOrNull = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));
const isTextOrNull = (v: unknown) => v === undefined || v === null || typeof v === "string";

/** Throws unless the element is an issue of the shape the issue list store needs. */
function checkIssue(v: unknown): void {
  const i = v as Record<string, unknown> | null;
  const ok =
    !!i && typeof i === "object" &&
    Number.isInteger(i.number) && (i.number as number) >= 1 && (i.number as number) <= 2147483647 &&
    typeof i.title === "string" &&
    (i.state === "open" || i.state === "closed") &&
    Array.isArray(i.labels) && i.labels.every((l) => typeof l === "string" || (!!l && typeof l === "object" && typeof (l as { name?: unknown }).name === "string")) &&
    typeof i.created_at === "string" && !Number.isNaN(Date.parse(i.created_at)) &&
    isTextOrNull(i.body) && isTextOrNull(i.state_reason) && isTimeOrNull(i.closed_at);
  if (!ok) throw new Error("GitHub gave an issue that is not well formed");
}

/**
 * All issues (not pull requests, unless `pulls`), open and closed, newest first, 100 per call, `pages` pages from `fromPage` (default 1).
 * `cut`: there are more after the last page read. Throws on an answer that is not a list of well-formed issues.
 */
export async function listAllIssues(repo: string, o: { pages: number; fromPage?: number; pulls?: boolean; timeoutMs?: number }): Promise<{ issues: RestIssue[]; cut: boolean }> {
  const r = await pagedIssues(repo, "state=all&per_page=100&sort=created&direction=desc", o, checkIssue);
  const seen = new Set<number>();
  return { issues: r.issues.filter((i) => !seen.has(i.number) && !!seen.add(i.number)), cut: r.cut };
}

/**
 * The issues (not pull requests) of `repo` whose text holds `needle`, from GitHub's search: one call, at most 100 answers, and it
 * does not depend on how many issues the repository has. Throws when the call fails or the answer is not a list of issues.
 * The search index may lag behind a new issue by a short time.
 */
export async function searchIssuesWithText(repo: string, needle: string, timeoutMs?: number): Promise<RestIssue[]> {
  const q = `repo:${repo} in:body ${needle}`;
  const out = JSON.parse((await gh(["api", "--method", "GET", `search/issues?q=${encodeURIComponent(q)}&per_page=100`], undefined, timeoutMs)).trim()) as unknown;
  const items = typeof out === "object" && out !== null ? (out as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) throw new Error("GitHub gave no list of search results");
  // An answer GitHub marks as incomplete cannot show that something is absent.
  if ((out as { incomplete_results?: unknown }).incomplete_results === true) throw new Error("GitHub's search answer was incomplete");
  return items.filter((i): i is RestIssue => typeof i === "object" && i !== null && Number.isSafeInteger((i as RestIssue).number) && (i as RestIssue).pull_request === undefined);
}

/** Like listNewestIssues, and whether GitHub's page was full (100 issues and pull requests), so that older ones may be missing. */
export async function listNewestIssuesCut(repo: string, timeoutMs?: number): Promise<{ issues: RestIssue[]; cut: boolean }> {
  const { issues, full } = await listPage(repo, "", timeoutMs);
  return { issues, cut: full };
}

/** The newest issues (not pull requests) with a label, open and closed: one call, at most 100. */
export const listIssuesByLabel = (repo: string, label: string, timeoutMs?: number): Promise<RestIssue[]> => listIssues(repo, `labels=${encodeURIComponent(label)}&`, timeoutMs);

/** The newest issues (not pull requests), open and closed: one call, at most 100. */
export const listNewestIssues = (repo: string, timeoutMs?: number): Promise<RestIssue[]> => listIssues(repo, "", timeoutMs);


/** One issue by number; undefined when GitHub says it does not exist. */
export async function restIssue(repo: string, issue: number, timeoutMs?: number): Promise<RestIssue | undefined> {
  try {
    return JSON.parse((await gh(["api", `repos/${repo}/issues/${issue}`], undefined, timeoutMs)).trim()) as RestIssue;
  } catch (e) {
    if (/not found|HTTP 404/i.test(errorText(e))) return undefined;
    throw e;
  }
}

/** What GitHub's comparison of base...head says: is every commit of head in base? */
export function compareState(json: unknown): "merged" | "not_merged" | "unknown" {
  const status = json && typeof json === "object" ? (json as { status?: unknown }).status : undefined;
  if (status === "identical" || status === "behind") return "merged";
  return status === "ahead" || status === "diverged" ? "not_merged" : "unknown";
}

/** A branch name in an API path: its "/" stay, everything else that a URL reads ("#", "%", …) is encoded. */
const refPath = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");

/** Is `head` (a branch name or a commit SHA) contained in `base`? "gone" when GitHub says one of them does not exist. */
export async function branchMerged(repo: string, base: string, head: string, timeoutMs?: number): Promise<"merged" | "not_merged" | "gone" | "unknown"> {
  try {
    return compareState(JSON.parse((await gh(["api", `repos/${repo}/compare/${refPath(base)}...${refPath(head)}?per_page=1`], undefined, timeoutMs)).trim()));
  } catch (e) {
    if (/not found|HTTP 404/i.test(errorText(e))) return "gone";
    throw e;
  }
}

/**
 * The state of a pull request: "closed" only when GitHub says it is closed and not merged; "gone" when GitHub says it does not exist;
 * "unknown" when the answer is not clear (so a caller can treat it as not closed).
 */
export async function pullState(repo: string, pr: number, timeoutMs?: number): Promise<"open" | "merged" | "closed" | "gone" | "unknown"> {
  let p: { state?: unknown; merged?: unknown; merged_at?: unknown };
  try {
    p = JSON.parse((await gh(["api", `repos/${repo}/pulls/${pr}`], undefined, timeoutMs)).trim());
  } catch (e) {
    if (/not found|HTTP 404/i.test(errorText(e))) return "gone";
    throw e;
  }
  if (!p || typeof p !== "object") return "unknown";
  if (p.merged === true || (typeof p.merged_at === "string" && p.merged_at)) return "merged";
  if (p.state === "open") return "open";
  if (p.state === "closed" && p.merged === false) return "closed";
  return "unknown";
}

/** The first 100 open pull requests, as GitHub gives them (src/bot-prs.ts). The caller checks the repository name. */
export const openPullsRaw = async (repo: string, timeoutMs?: number): Promise<unknown> =>
  JSON.parse(await gh(["api", `repos/${repo}/pulls?state=open&per_page=100`], undefined, timeoutMs)) as unknown;

/** One pull request, as GitHub gives it. The caller checks the repository name and the number. */
export const pullRaw = async (repo: string, pr: number, timeoutMs?: number): Promise<unknown> =>
  JSON.parse(await gh(["api", `repos/${repo}/pulls/${pr}`], undefined, timeoutMs)) as unknown;

/** Closes a pull request with a comment and deletes its branch. The comment must be a fixed text. */
export async function closePullAndBranch(repo: string, pr: number, comment: string, timeoutMs?: number): Promise<void> {
  await gh(["pr", "close", String(pr), "--repo", repo, "--comment", comment, "--delete-branch"], undefined, timeoutMs);
}

/** Makes an issue. Title and text go through stdin as JSON, never into the command line. */
export async function createIssue(repo: string, o: { title: string; body: string; labels: string[] }, timeoutMs?: number): Promise<RestIssue> {
  const out = await gh(["api", `repos/${repo}/issues`, "-X", "POST", "--input", "-"], undefined, timeoutMs, JSON.stringify(o));
  const made = JSON.parse(out.trim()) as RestIssue;
  if (!made || !Number.isSafeInteger(made.number) || made.number < 1) throw new Error("GitHub did not report the new issue");
  return made;
}

/** Replaces the title and text of an issue. Title and text go through stdin as JSON, never into the command line. */
export async function updateIssue(repo: string, issue: number, o: { title?: string; body: string }, timeoutMs?: number): Promise<RestIssue> {
  const input = JSON.stringify(o.title === undefined ? { body: o.body } : { title: o.title, body: o.body });
  const out = await gh(["api", `repos/${repo}/issues/${issue}`, "-X", "PATCH", "--input", "-"], undefined, timeoutMs, input);
  const changed = JSON.parse(out.trim()) as RestIssue;
  if (!changed || changed.number !== issue) throw new Error("GitHub did not report the changed issue");
  return changed;
}

/** Closes an issue with a reason. The JSON goes through stdin. Rejects when GitHub does not report it closed with that reason. */
export async function closeIssue(repo: string, issue: number, reason: "completed" | "not_planned", timeoutMs?: number): Promise<RestIssue> {
  const out = await gh(["api", `repos/${repo}/issues/${issue}`, "-X", "PATCH", "--input", "-"], undefined, timeoutMs, JSON.stringify({ state: "closed", state_reason: reason }));
  const closed = JSON.parse(out.trim()) as RestIssue & { state_reason?: unknown };
  if (!closed || closed.number !== issue || closed.state !== "closed" || closed.state_reason !== reason) throw new Error("GitHub did not report the issue as closed");
  return closed;
}

/** Makes a label when it is missing; an existing one is left as it is (no --force). Rejects on any other error. */
export async function createLabelIfMissing(repo: string, name: string, color: string, description: string, timeoutMs?: number): Promise<void> {
  try {
    await gh(["label", "create", name, "--repo", repo, "--color", color, "--description", description], undefined, timeoutMs);
  } catch (e) {
    if (/already exists/i.test(errorText(e))) return;
    throw e;
  }
}

/** At most this many issue numbers go in one GraphQL call; more go in sequential calls. */
export const ISSUE_STATE_BATCH = 500;

/**
 * The state of each issue, in one GraphQL call per 500 numbers. Rejects when a call fails, GitHub reports any
 * error (also for a deleted issue or a pull request), an issue is missing or has an unknown state.
 * `before` runs ahead of every call; when it throws, nothing more is asked.
 */
export async function issueStates(repo: string, numbers: number[], timeoutMs?: number, before?: () => void, env?: NodeJS.ProcessEnv): Promise<Map<number, "open" | "closed">> {
  const slash = repo.indexOf("/");
  const owner = repo.slice(0, Math.max(slash, 0));
  const name = repo.slice(slash + 1);
  if (slash < 0 || !owner || !name) throw new Error(`not a repository: ${repo}`);
  const wanted = [...new Set(numbers.filter((n) => Number.isInteger(n) && n > 0 && n <= 2147483647))];
  const out = new Map<number, "open" | "closed">();
  for (let i = 0; i < wanted.length; i += ISSUE_STATE_BATCH) {
    before?.();
    const chunk = wanted.slice(i, i + ISSUE_STATE_BATCH);
    // Only integers are written into the query text; the repository goes in as variables.
    const fields = chunk.map((n) => `i${n}: issue(number: ${n}) { state }`).join(" ");
    const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
    const text = await gh(["api", "graphql", "--input", "-"], env, timeoutMs, JSON.stringify({ query, variables: { owner, name } }));
    let body: { data?: { repository?: Record<string, { state?: unknown } | null> | null }; errors?: unknown[] };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error("GitHub gave an answer that is not JSON");
    }
    if (Array.isArray(body.errors) && body.errors.length) {
      const first = body.errors[0] as { message?: unknown };
      throw new Error(`GitHub reported an error: ${typeof first?.message === "string" ? first.message : "unknown"}`);
    }
    const repoData = body.data?.repository;
    if (!repoData || typeof repoData !== "object") throw new Error(`GitHub gave no repository for ${repo}`);
    for (const n of chunk) {
      const s = repoData[`i${n}`]?.state;
      const state = typeof s === "string" ? s.toLowerCase() : "";
      if (state !== "open" && state !== "closed") throw new Error(`GitHub did not report issue #${n}`);
      out.set(n, state);
    }
  }
  return out;
}

/** The state of one issue. Rejects when it cannot be read. */
export async function issueState(repo: string, issue: number, timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<"open" | "closed"> {
  if (!Number.isInteger(issue) || issue <= 0 || issue > 2147483647) throw new Error("not an issue number");
  const s = (await issueStates(repo, [issue], timeoutMs, undefined, env)).get(issue);
  if (!s) throw new Error(`GitHub did not report issue #${issue}`);
  return s;
}

/** The names of the labels of a repository (all pages). Rejects when GitHub cannot be reached or refuses. */
export async function repoLabels(repo: string, timeoutMs?: number): Promise<string[]> {
  // --jq prints one name per line, also over several pages (plain --paginate prints the arrays one after the other).
  const out = await gh(["api", `repos/${repo}/labels?per_page=100`, "--paginate", "--jq", ".[].name"], undefined, timeoutMs);
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}
