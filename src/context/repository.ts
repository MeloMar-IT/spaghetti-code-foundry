import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { isSafeRelativePath } from "../evidence/identity.js";
import type { AsyncGitCall, GitOutcome } from "../engine/local-git.js";

/**
 * One repository at one commit, as the context selector sees it: the list of what the commit holds, and the bytes of
 * a file of that commit. Nothing else of the repository can be reached through it.
 *
 * `openRepositoryAt` reads through git only (`ls-tree` and `cat-file` of the given commit), never through the
 * working tree. So a file that was changed, added or left behind in the folder and is not part of the commit cannot
 * get into a bundle, a link is seen as a link and is never followed, and no path outside the repository can be named.
 */

export type RepositoryEntryKind = "file" | "symlink" | "submodule" | "other";

export interface RepositoryEntry {
  /** Relative to the repository root, with `/` between parts. Always a safe relative path. */
  path: string;
  kind: RepositoryEntryKind;
  /** The size in bytes of a file or of the text of a link; 0 for anything else. Known before the file is read. */
  bytes: number;
}

export interface RepositorySnapshot {
  /** The full commit id everything is read at. */
  readonly commit: string;
  /** Everything the commit holds, each path once. */
  readonly entries: readonly RepositoryEntry[];
  /** How many paths of the commit are not in `entries` because they cannot be named safely (see `isSafeRelativePath`). */
  readonly unlisted: number;
  /** The bytes of a file in `entries`. Throws for a path that is not a file of the commit. */
  read(path: string): Uint8Array;
}

export type ContextRepositoryErrorCode = "no-git" | "not-a-repository" | "no-commit" | "too-large" | "timeout" | "bad-listing" | "read-failed";

/** Reading the repository failed. The message is a fixed code: never git's text, a path or a value. */
export class ContextRepositoryError extends Error {
  constructor(readonly code: ContextRepositoryErrorCode) {
    super(`context repository: ${code}`);
    this.name = "ContextRepositoryError";
  }
}

export const REPOSITORY_LIMITS = { timeoutMs: 30_000, listBytes: 67_108_864, entries: 500_000 } as const;
export interface OpenRepositoryOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The most bytes the list of the commit may have. */
  listBytes?: number;
  /**
   * An absolute time, in the ms of `now`, by which every git call must have ended (`read()` included): each call gets
   * the smaller of its timeout and the time left, and with none left it throws "timeout" without starting git.
   */
  deadlineMs?: number;
  /** The clock for `deadlineMs`. Default `Date.now`; only read when `deadlineMs` is set. */
  now?: () => number;
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Settings git is always given: no hooks, no file-system monitor program, no pager. */
const OPTIONS = ["--no-pager", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * The environment git runs in: none of the caller's `GIT_*` variables, no user or system configuration, no prompt,
 * no replaced objects, no fetching of missing objects (so no network), and no looking for a repository above `top`.
 */
function gitEnv(base: NodeJS.ProcessEnv, top: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("GIT_") && v !== undefined) env[k] = v;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CEILING_DIRECTORIES: dirname(top),
    LC_ALL: "C",
  };
}

function failure(r: SpawnSyncReturns<Buffer>, own: ContextRepositoryErrorCode): ContextRepositoryError | undefined {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return new ContextRepositoryError("timeout");
  if (code === "ENOENT") return new ContextRepositoryError("no-git");
  if (code === "ENOBUFS") return new ContextRepositoryError("too-large");
  if (r.error || r.status !== 0) return new ContextRepositoryError(own);
  return undefined;
}

const HEADER = /^(\d{6}) ([a-z]+) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Listed extends RepositoryEntry {
  id: string;
}

/** One record of `git ls-tree -r -l -z`; undefined for a path that cannot be named safely. Throws for a record that is not one. */
function parseRecord(rec: Buffer): Listed | undefined {
  const tab = rec.indexOf(0x09);
  const m = tab < 0 ? null : rec.subarray(0, tab).toString("latin1").match(HEADER);
  if (!m) throw new ContextRepositoryError("bad-listing");
  const [, mode, type, id, size] = m as unknown as [string, string, string, string, string];
  let path: string;
  try {
    path = utf8.decode(rec.subarray(tab + 1));
  } catch {
    return undefined;
  }
  if (!isSafeRelativePath(path)) return undefined;
  const bytes = size === "-" ? 0 : Number(size);
  if (!Number.isSafeInteger(bytes)) throw new ContextRepositoryError("bad-listing");
  if (type === "blob" && (mode === "100644" || mode === "100755")) return { path, kind: "file", bytes, id };
  if (type === "blob" && mode === "120000") return { path, kind: "symlink", bytes, id };
  if (type === "commit" && mode === "160000") return { path, kind: "submodule", bytes: 0, id };
  return { path, kind: "other", bytes: 0, id };
}

/** The records of the whole output of `git ls-tree -r -l -z`. Throws ContextRepositoryError. */
function parseListing(out: Buffer): { byPath: Map<string, Listed>; unlisted: number } {
  const byPath = new Map<string, Listed>();
  let unlisted = 0;
  let from = 0;
  while (from < out.length) {
    const end = out.indexOf(0x00, from);
    if (end < 0) throw new ContextRepositoryError("bad-listing");
    const entry = parseRecord(out.subarray(from, end));
    if (!entry) unlisted++;
    else if (byPath.has(entry.path)) throw new ContextRepositoryError("bad-listing");
    else byPath.set(entry.path, entry);
    if (byPath.size + unlisted > REPOSITORY_LIMITS.entries) throw new ContextRepositoryError("too-large");
    from = end + 1;
  }
  return { byPath, unlisted };
}

/**
 * The full id of the commit HEAD names in `dir`, by `deadlineMs` (in the ms of `now`). Git is not started when no
 * time is left, and gets the smaller of 10 s and the time left. Throws ContextRepositoryError.
 */
export function gitHead(dir: string, deadlineMs: number, now: () => number = Date.now, base: NodeJS.ProcessEnv = process.env): string {
  let top: string;
  try {
    top = realpathSync(dir);
  } catch {
    throw new ContextRepositoryError("not-a-repository");
  }
  const left = Math.floor(deadlineMs - now());
  if (!(left >= 1)) throw new ContextRepositoryError("timeout");
  const r = spawnSync("git", [...OPTIONS, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: top, env: gitEnv(base, top), timeout: Math.min(10_000, left), maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] });
  const err = failure(r, "no-commit");
  if (err) throw err;
  const id = r.stdout.toString("latin1").trim();
  if (!COMMIT.test(id)) throw new ContextRepositoryError("no-commit");
  return id;
}

/**
 * Opens the repository in folder `dir` at `commit` (a full commit id, never a branch or a tag). `dir` must itself be
 * the repository (its root, or a bare repository): a repository in a folder above it is not used.
 * Throws ContextRepositoryError.
 */
export function openRepositoryAt(dir: string, commit: string, opts: OpenRepositoryOptions = {}): RepositorySnapshot {
  if (!COMMIT.test(commit)) throw new ContextRepositoryError("no-commit");
  let top: string;
  try {
    top = realpathSync(dir);
  } catch {
    throw new ContextRepositoryError("not-a-repository");
  }
  const env = gitEnv(opts.env ?? process.env, top);
  const timeout = opts.timeoutMs ?? REPOSITORY_LIMITS.timeoutMs;
  const clock = opts.now ?? Date.now;
  const limit = (): number => {
    if (opts.deadlineMs === undefined) return timeout;
    const left = Math.floor(opts.deadlineMs - clock());
    if (!(left >= 1)) throw new ContextRepositoryError("timeout"); // also NaN; never 0, which spawnSync reads as "no limit"
    return timeout > 0 ? Math.min(timeout, left) : left; // a timeout of 0 means none, so the deadline alone applies
  };
  const git = (maxBuffer: number, ...args: string[]) => spawnSync("git", [...OPTIONS, ...args], { cwd: top, env, timeout: limit(), maxBuffer, stdio: ["ignore", "pipe", "ignore"] });

  // The folder must be the repository itself: its root (the prefix inside the work tree is empty) or a bare one.
  const where = git(4096, "rev-parse", "--is-bare-repository", "--show-prefix");
  let err = failure(where, "not-a-repository");
  if (err) throw err;
  const [bare, prefix = ""] = where.stdout.toString("utf8").split("\n");
  if (bare !== "true" && prefix !== "") throw new ContextRepositoryError("not-a-repository");

  // With "^{commit}" git must open the object: it fails for an id that is not there or is not a commit.
  const named = git(4096, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`);
  err = failure(named, "no-commit");
  if (err || named.stdout.toString("latin1").trim() !== commit) throw err ?? new ContextRepositoryError("no-commit");

  const list = git(opts.listBytes ?? REPOSITORY_LIMITS.listBytes, "ls-tree", "-r", "-l", "-z", "--full-tree", commit);
  err = failure(list, "bad-listing");
  if (err) throw err;
  const { byPath, unlisted } = parseListing(list.stdout);
  const entries: RepositoryEntry[] = [...byPath.values()].map(({ path, kind, bytes }) => ({ path, kind, bytes }));
  return {
    commit,
    entries,
    unlisted,
    read(path) {
      const entry = byPath.get(path);
      if (!entry || entry.kind !== "file") throw new ContextRepositoryError("read-failed");
      // By object id, never by path: the id comes from the list of this commit, so this is the file of this commit.
      const blob = git(entry.bytes + 1, "cat-file", "blob", entry.id);
      const bad = failure(blob, "read-failed");
      if (bad) throw bad;
      if (blob.stdout.length !== entry.bytes) throw new ContextRepositoryError("read-failed");
      return blob.stdout;
    },
  };
}

// ── with git in the run container (#1469) ──
// A call there is async, but the selector reads files synchronously. So the snapshot hands out only files that `load` read
// before (one `cat-file --batch` for many); `read` of any other file throws BlobNotLoaded, and the caller loads and tries again.

/** `read` of a file that was not loaded yet. */
export class BlobNotLoaded extends Error {
  constructor(readonly path: string) {
    super("context repository: blob not loaded");
    this.name = "BlobNotLoaded";
  }
}

export interface LoadableSnapshot extends RepositorySnapshot {
  /** Reads these files of the commit in one call. Throws ContextRepositoryError. Files that are not files of the commit are ignored. */
  load(paths: readonly string[]): Promise<void>;
}

/** What a call that gave no answer stands for. */
function outcomeError(r: GitOutcome, own: ContextRepositoryErrorCode): ContextRepositoryError | undefined {
  if (r.timedOut) return new ContextRepositoryError("timeout");
  if (r.tooLarge) return new ContextRepositoryError("too-large");
  if (r.failed !== undefined || r.code !== 0) return new ContextRepositoryError(own);
  return undefined;
}

/** The time one call may take: the smaller of `timeout` and what is left of the deadline. Throws "timeout" with none left. */
function leftOf(deadlineMs: number | undefined, now: () => number, timeout: number): number {
  if (deadlineMs === undefined) return timeout;
  const left = Math.floor(deadlineMs - now());
  if (!(left >= 1)) throw new ContextRepositoryError("timeout");
  return timeout > 0 ? Math.min(timeout, left) : left;
}

/** `gitHead` with git in the run container: the commit HEAD names, by `deadlineMs`. Throws ContextRepositoryError. */
export async function headCommitAsync(git: AsyncGitCall, deadlineMs: number, now: () => number = Date.now): Promise<string> {
  const timeoutMs = leftOf(deadlineMs, now, 10_000);
  const r = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs, maxBytes: 4096 });
  const err = outcomeError(r, "no-commit");
  if (err) throw err;
  const id = r.stdout.toString("latin1").trim();
  if (!COMMIT.test(id)) throw new ContextRepositoryError("no-commit");
  return id;
}

/** `openRepositoryAt` with git in the run container; `git` is bound to the folder that must be the repository itself. */
export async function openRepositoryAtAsync(git: AsyncGitCall, commit: string, opts: Pick<OpenRepositoryOptions, "timeoutMs" | "listBytes" | "deadlineMs" | "now"> = {}): Promise<LoadableSnapshot> {
  if (!COMMIT.test(commit)) throw new ContextRepositoryError("no-commit");
  const timeout = opts.timeoutMs ?? REPOSITORY_LIMITS.timeoutMs;
  const clock = opts.now ?? Date.now;
  const call = (maxBytes: number, args: string[], stdin?: string): Promise<GitOutcome> =>
    git(args, { timeoutMs: leftOf(opts.deadlineMs, clock, timeout), maxBytes, ...(stdin === undefined ? {} : { stdin }) });

  const where = await call(4096, ["rev-parse", "--is-bare-repository", "--show-prefix"]);
  let err = outcomeError(where, "not-a-repository");
  if (err) throw err;
  const [bare, prefix = ""] = where.stdout.toString("utf8").split("\n");
  if (bare !== "true" && prefix !== "") throw new ContextRepositoryError("not-a-repository");

  const named = await call(4096, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  err = outcomeError(named, "no-commit");
  if (err || named.stdout.toString("latin1").trim() !== commit) throw err ?? new ContextRepositoryError("no-commit");

  const list = await call(opts.listBytes ?? REPOSITORY_LIMITS.listBytes, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
  err = outcomeError(list, "bad-listing");
  if (err) throw err;
  const { byPath, unlisted } = parseListing(list.stdout);
  const entries: RepositoryEntry[] = [...byPath.values()].map(({ path, kind, bytes }) => ({ path, kind, bytes }));
  const loaded = new Map<string, Buffer>();
  return {
    commit,
    entries,
    unlisted,
    read(path) {
      const entry = byPath.get(path);
      if (!entry || entry.kind !== "file") throw new ContextRepositoryError("read-failed");
      const bytes = loaded.get(path);
      if (!bytes) throw new BlobNotLoaded(path);
      return bytes;
    },
    async load(paths) {
      const wanted = [...new Set(paths)].map((p) => byPath.get(p)).filter((e): e is Listed => e !== undefined && e.kind === "file" && !loaded.has(e.path));
      if (wanted.length === 0) return;
      const total = wanted.reduce((sum, e) => sum + e.bytes + 160, 0);
      const r = await call(total, ["cat-file", "--batch"], `${wanted.map((e) => e.id).join("\n")}\n`);
      const bad = outcomeError(r, "read-failed");
      if (bad) throw bad;
      // each answer is `<id> blob <size>\n<bytes>\n`, checked against the listing of the commit
      const out = r.stdout;
      let pos = 0;
      const got = new Map<string, Buffer>();
      for (const e of wanted) {
        const nl = out.indexOf(0x0a, pos);
        if (nl < 0) throw new ContextRepositoryError("read-failed");
        const header = out.subarray(pos, nl).toString("latin1").split(" ");
        pos = nl + 1;
        if (header[0] !== e.id || header[1] !== "blob" || header[2] !== String(e.bytes)) throw new ContextRepositoryError("read-failed");
        if (pos + e.bytes + 1 > out.length || out[pos + e.bytes] !== 0x0a) throw new ContextRepositoryError("read-failed");
        got.set(e.path, Buffer.from(out.subarray(pos, pos + e.bytes)));
        pos += e.bytes + 1;
      }
      for (const [path, bytes] of got) loaded.set(path, bytes);
    },
  };
}
