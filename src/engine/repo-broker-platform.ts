import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { PullRequestIdentitySchema, type PullRequestIdentity } from "../evidence/identity.js";
import { CodePlatformError, type CodePlatformHandle } from "../code-platforms/contract.js";
import { factoryHome } from "../flow/load.js";
import type { BrokerResult } from "./repo-broker.js";
import type { RepoRequest } from "./repo-request.js";

/**
 * The pull request work of a plugin code platform (#1875, #1876): open and merge, at most once. What the run opened or merged is
 * kept in a record file of the server's data folder, `<data>/repo-broker/<runId>.json`, which no sandboxed step can write.
 * A record is written before the call (the intent) and after it (the outcome); a call whose outcome was not written is never
 * made again, a person checks the platform. Each record is keyed by repository, platform and branch.
 */

export const PLATFORM_NEEDS_MACHINE = "the tool profile gives this operation no machine sign-in; a code platform of a plugin signs in with the server's own credential";
export const PLATFORM_URL_REFUSED = "the code platform answered with an address that has user information; it is not shown";
export const PLATFORM_MAY_EXIST = "the pull request may already exist on the code platform; a person checks it before a rerun";
export const PLATFORM_MAY_MERGE = "the pull request may be merged already on the code platform; a person checks it before a rerun";
export const PLATFORM_RECORDS_UNREADABLE = "the record of the pull requests of this run cannot be read; nothing was sent to the code platform";
export const PLATFORM_RECORD_NOT_SAVED = "the record of this pull request could not be saved";
export const MERGE_PLATFORM_ONLY = "a merge is carried out only through a code platform of a plugin; this repository is on GitHub";
export const platformNotOpened = (branch: string): string => `this run did not open a pull request for ${branch}`;
export const platformUnknownOutcome = (branch: string): string => `an earlier request for ${branch} has no known outcome; a person checks the code platform before a rerun`;
export const platformNotMerged = (id: number): string => `the code platform did not merge pull request ${id}`;

export const PLATFORM_URL_TOO_LONG = "the code platform answered with an address that is longer than this run keeps";

export const MAX_CHANGE_RECORDS = 100;
/** The longest address a record keeps, after normalisation (percent-encoding can make it longer than the answer). */
export const MAX_RECORD_URL = 2000;

export interface ChangeRecord {
  repository: string;
  platform: string;
  branch: string;
  state: "opening" | "opened" | "merging" | "merged";
  id?: number;
  url?: string;
  sha?: string;
}

const RecordSchema = z
  .object({
    repository: z.string().min(1).max(200),
    platform: z.string().min(1).max(100),
    branch: z.string().min(1).max(255),
    state: z.enum(["opening", "opened", "merging", "merged"]),
    id: z.number().int().positive().optional(),
    url: z.string().max(MAX_RECORD_URL).optional(),
    sha: z.string().max(100).optional(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), runId: z.string(), changes: z.array(RecordSchema).max(MAX_CHANGE_RECORDS) }).strict();

/** `<data>/repo-broker/<runId>.json`. Throws on a run id that could name another path. */
export function changesFile(data: string, runId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error("the run id is not valid for the record of pull requests");
  return join(data, "repo-broker", `${runId}.json`);
}

/** The records of a run; a file that is not there is an empty list. A file that cannot be read or checked is a problem, never an empty list. */
export function readChanges(file: string, runId: string): ChangeRecord[] | { problem: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : { problem: PLATFORM_RECORDS_UNREADABLE };
  }
  try {
    const p = FileSchema.safeParse(JSON.parse(text));
    return p.success && p.data.runId === runId ? p.data.changes : { problem: PLATFORM_RECORDS_UNREADABLE };
  } catch {
    return { problem: PLATFORM_RECORDS_UNREADABLE };
  }
}

/** Flushes a folder's entries to disk. Throws. */
export function syncFolder(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Makes the folder and every folder above it that is missing, and syncs the parent of each one made: the new folder's own entry
 * must be on disk before a record in it is trusted (a crash must not lose the intent before a platform call). Throws.
 */
export function makeFolder(dir: string): void {
  const missing: string[] = [];
  for (let d = dir; !existsSync(d); d = dirname(d)) missing.unshift(d);
  if (missing.length === 0) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const d of missing) syncFolder(dirname(d));
}

/** Temporary file, fsync, rename, fsync of the folder: the old records stay whole when a step of this fails. Throws. */
export function writeChanges(file: string, runId: string, list: ChangeRecord[]): void {
  if (list.length > MAX_CHANGE_RECORDS) throw new Error("too many pull request records");
  const dir = dirname(file);
  makeFolder(dir);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, runId, changes: list }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    syncFolder(dir);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const fileQueues = new Map<string, Promise<unknown>>();

/** Runs `fn` (one short read-modify-write, never a platform call) after every earlier one on the same records file. */
export function withChangeFile<T>(file: string, fn: () => T): Promise<T> {
  const prev = fileQueues.get(file) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(file, tail);
  void tail.then(() => {
    if (fileQueues.get(file) === tail) fileQueues.delete(file);
  });
  return run;
}

const locks = new Map<string, Promise<void>>();

/** Waits until `p` settles, or the signal aborts. Gives false on an abort. */
function settled(p: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
  if (!signal) return p.then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    void p.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    });
  });
}

/** One at a time per key. A cancel while waiting gives "cancelled" and `fn` never runs. */
export async function withChangeLock<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T | "cancelled"> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  try {
    if (!(await settled(prev, signal)) || signal?.aborted) return "cancelled";
    return await fn();
  } finally {
    release();
  }
}

export type Reply = (outcome: "done" | "failed", text: string, prefix?: string, pullRequest?: PullRequestIdentity) => BrokerResult;

export interface PlatformCall {
  handle: CodePlatformHandle;
  platform: string;
  /** Lower case "owner/name". */
  repository: string;
  runId: string;
  /** The server's data folder; default the Foundry's own. */
  data?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  reply: Reply;
}

const sameChange = (c: PlatformCall, branch: string) => (r: ChangeRecord) => r.repository === c.repository && r.platform === c.platform && r.branch === branch;

/** Changes the record of one branch (or adds it) in one short transaction. Gives a problem text, or undefined when it is saved. */
async function save(c: PlatformCall, file: string, next: ChangeRecord): Promise<string | undefined> {
  // the whole record must pass the reader's rules before it is written: a record the reader refuses would block every later request
  if (!RecordSchema.safeParse(next).success) return PLATFORM_RECORD_NOT_SAVED;
  try {
    return await withChangeFile(file, () => {
      const list = readChanges(file, c.runId);
      if ("problem" in list) return list.problem;
      const i = list.findIndex(sameChange(c, next.branch));
      const out = i < 0 ? [...list, next] : list.map((r, j) => (j === i ? next : r));
      writeChanges(file, c.runId, out);
      return undefined;
    });
  } catch {
    return PLATFORM_RECORD_NOT_SAVED;
  }
}

async function find(c: PlatformCall, file: string, branch: string): Promise<ChangeRecord | undefined | { problem: string }> {
  const list = await withChangeFile(file, () => readChanges(file, c.runId));
  return "problem" in list ? list : list.find(sameChange(c, branch));
}

/**
 * The address without user information, query and fragment. "refused" for one with user information, "too-long" when the
 * normalised form is longer than a record keeps, undefined for one that is not an address.
 */
function cleanUrl(raw: string): string | "refused" | "too-long" | undefined {
  try {
    const u = new URL(raw);
    if (u.username !== "" || u.password !== "") return "refused";
    u.search = "";
    u.hash = "";
    const out = u.toString();
    return out.length > MAX_RECORD_URL ? "too-long" : out;
  } catch {
    return undefined;
  }
}

const identityOf = (repository: string, id: number | undefined, url: string | undefined): PullRequestIdentity | undefined => {
  const p = PullRequestIdentitySchema.safeParse({ repository, number: id, url });
  return p.success ? p.data : undefined;
};

/**
 * Opens the pull request through a plugin's code platform. One call, never retried: a call that failed or timed out may have
 * created it already, so the intent stays and a rerun is refused. Nothing of the plugin's own error text is shown.
 */
export async function openWithPlatform(c: PlatformCall, req: Extract<RepoRequest, { op: "pull-request" }>): Promise<BrokerResult> {
  const { reply, signal } = c;
  if (signal?.aborted) return reply("failed", "", "cancelled");
  const file = changesFile(c.data ?? factoryHome(), c.runId);
  const out = await withChangeLock(`${c.platform}|${c.repository}|${req.head}`, signal, async (): Promise<BrokerResult> => {
    const known = await find(c, file, req.head);
    if (known && "problem" in known) return reply("failed", known.problem);
    if (known?.state === "opened") return reply("done", known.url ?? "", "already opened by this run", identityOf(c.repository, known.id, known.url));
    if (known?.state === "merged") return reply("failed", `the pull request for ${req.head} was merged by this run already`);
    if (known) return reply("failed", platformUnknownOutcome(req.head));
    const intent = await save(c, file, { repository: c.repository, platform: c.platform, branch: req.head, state: "opening" });
    if (intent) return reply("failed", `${intent}; nothing was sent to the code platform`);
    if (signal?.aborted) return reply("failed", "", "cancelled");
    let opened: Awaited<ReturnType<CodePlatformHandle["openChange"]>>;
    try {
      opened = await c.handle.openChange({ repo: c.repository, head: req.head, base: req.base, title: req.title, body: req.body ?? "", ...(req.draft !== undefined ? { draft: req.draft } : {}) }, { signal, timeoutMs: c.timeoutMs });
    } catch (e) {
      if (signal?.aborted) return reply("failed", PLATFORM_MAY_EXIST, "cancelled");
      // only the fixed reasons of the contract are passed on, never a plugin's own words
      const why = e instanceof CodePlatformError ? e.message : "the call failed";
      return reply("failed", `${why}; ${PLATFORM_MAY_EXIST}`);
    }
    // an answer that arrives after the run was cancelled is not reported as done: the pull request may exist, so say so
    if (signal?.aborted) return reply("failed", PLATFORM_MAY_EXIST, "cancelled");
    const url = cleanUrl(opened.url);
    if (url === "refused") return reply("failed", `${PLATFORM_URL_REFUSED}; ${PLATFORM_MAY_EXIST}`);
    // the record stays at "opening": a later open is refused as no known outcome, and the records file stays readable
    if (url === "too-long") return reply("failed", `${PLATFORM_URL_TOO_LONG}; ${PLATFORM_MAY_EXIST}`);
    if (url === undefined) return reply("failed", `the code platform answered with an address that is not valid; ${PLATFORM_MAY_EXIST}`);
    const saved = await save(c, file, { repository: c.repository, platform: c.platform, branch: req.head, state: "opened", id: opened.id, url });
    if (saved) return reply("failed", `${saved}; the pull request was opened: ${url}`);
    return reply("done", url, "", identityOf(c.repository, opened.id, url));
  });
  return out === "cancelled" ? reply("failed", "", "cancelled") : out;
}

/**
 * Merges the pull request this run opened for the branch (squash), once. The id comes from the run's own record; a branch the
 * run did not open is refused with no call. A call that threw or was cancelled leaves the intent: a rerun is refused.
 */
export async function mergeWithPlatform(c: PlatformCall, req: Extract<RepoRequest, { op: "merge" }>): Promise<BrokerResult> {
  const { reply, signal } = c;
  if (signal?.aborted) return reply("failed", "", "cancelled");
  const file = changesFile(c.data ?? factoryHome(), c.runId);
  const out = await withChangeLock(`${c.platform}|${c.repository}|${req.head}`, signal, async (): Promise<BrokerResult> => {
    const known = await find(c, file, req.head);
    if (known && "problem" in known) return reply("failed", known.problem);
    if (!known) return reply("failed", platformNotOpened(req.head));
    if (known.state === "merged") return reply("done", `pull request ${known.id ?? "of this run"} is merged already${known.sha ? ` as ${known.sha}` : ""}`);
    if (known.state !== "opened" || known.id === undefined) return reply("failed", platformUnknownOutcome(req.head));
    const id = known.id;
    const intent = await save(c, file, { ...known, state: "merging" });
    if (intent) return reply("failed", `${intent}; nothing was sent to the code platform`);
    if (signal?.aborted) return reply("failed", "", "cancelled");
    let outcome: Awaited<ReturnType<CodePlatformHandle["mergeChange"]>>;
    try {
      outcome = await c.handle.mergeChange(c.repository, id, { method: "squash" }, { signal, timeoutMs: c.timeoutMs });
    } catch (e) {
      if (signal?.aborted) return reply("failed", PLATFORM_MAY_MERGE, "cancelled");
      const why = e instanceof CodePlatformError ? e.message : "the call failed";
      return reply("failed", `${why}; ${PLATFORM_MAY_MERGE}`);
    }
    if (!outcome.merged) {
      await save(c, file, { ...known, state: "opened" });
      return reply("failed", platformNotMerged(id));
    }
    const text = `merged pull request ${id}${outcome.sha ? ` as ${outcome.sha}` : ""}`;
    const saved = await save(c, file, { ...known, state: "merged", ...(outcome.sha ? { sha: outcome.sha } : {}) });
    return saved ? reply("failed", `${saved}; ${text}`) : reply("done", text);
  });
  return out === "cancelled" ? reply("failed", "", "cancelled") : out;
}
