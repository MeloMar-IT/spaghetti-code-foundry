import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, rmSync, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
import { makeRedactor } from "../credentials/redact.js";
import { DiffTimeout, SAFE_OPTIONS, type PathsGit } from "../engine/diff.js";
import type { AsyncGitCall, GitOutcome } from "../engine/local-git.js";
import { runProcess } from "../steps/process.js";
import type { StepContainer } from "./run-steps.js";

/**
 * Git that the engine runs on a run's workspace while the run is going (#1469): one request to the run container, never a process
 * on the server. The raw bytes of stdout are read from the result folder of the step (a text copy would corrupt a binary blob).
 * Nothing here rejects: a git problem is a `GitOutcome`, so a git problem never fails a run.
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const STDERR_KEEP = 8192;
const POLL_MS = 100;
/** The settings no caller can lift. GIT_NO_REPLACE_OBJECTS: replacement refs would change the content the facts describe (as on the host). */
const FIXED_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SCRATCH = /^\/tmp\/scf-git-[0-9a-f]{32}$/;

export interface ContainerGitOptions {
  /** The folder on the server that the container maps (the workspace or a folder in it). */
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  /** Default 30 s. */
  timeoutMs?: number;
  /** The most bytes of stdout; more gives `tooLarge` (the call is aborted while it runs). Default 32 MiB. */
  maxBytes?: number;
  signal?: AbortSignal;
}

export type ResultRead = { ok: true; bytes: Buffer; tooLarge: boolean } | { ok: false; why: string };

/** Whether the runner's exit.json says it hid a credential in the stdout. Text that is not an object counts as masked (never a fact). */
export function maskedOf(bytes: Buffer): boolean {
  try {
    const v = JSON.parse(bytes.toString("utf8")) as { stdoutMasked?: unknown } | null;
    if (typeof v !== "object" || v === null) return true;
    return v.stdoutMasked === true;
  } catch {
    return true;
  }
}

const sameFolder = (a: Stats, b: Stats): boolean => a.ino === b.ino && a.dev === b.dev;

interface Located {
  dir: string;
  before: Stats;
  real: string;
  path: string;
  named: Stats;
}

/** The path checks before a result file is opened: the folder is a plain folder inside the results folder, the file is a plain file. */
function locateResult(resultsDir: string, id: string, name: "stdout" | "exit.json"): Located | { why: string } {
  const root = realpathSync(resultsDir);
  const dir = join(resultsDir, id);
  const before = lstatSync(dir);
  if (!before.isDirectory()) return { why: "the result folder is not a folder" };
  const real = realpathSync(dir);
  if (real !== join(root, id) || !real.startsWith(root + sep)) return { why: "the result folder is outside the results folder" };
  const path = join(real, name);
  const named = lstatSync(path);
  if (!named.isFile()) return { why: "the output file is not a plain file" };
  return { dir, before, real, path, named };
}

export interface OpenedResult {
  fh: FileHandle;
  size: number;
  /** Is the result folder still the one that was opened? */
  same(): boolean;
}

/** Opens `<resultsDir>/<id>/stdout` for reading with the checks of `readResultFile`. The caller closes `fh`. Never throws. */
export async function openResultFile(resultsDir: string, id: string, name: "stdout"): Promise<OpenedResult | { why: string }> {
  let fh: FileHandle | undefined;
  try {
    const at = locateResult(resultsDir, id, name);
    if ("why" in at) return at;
    const { dir, before, real, path, named } = at;
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile() || !sameFolder(st, named)) {
      await fh.close();
      return { why: "the output file is not a plain file" };
    }
    const opened = fh;
    return {
      fh: opened,
      size: st.size,
      same: () => {
        try {
          return sameFolder(before, lstatSync(dir)) && realpathSync(dir) === real;
        } catch {
          return false;
        }
      },
    };
  } catch {
    await fh?.close().catch(() => undefined);
    return { why: "the output of the call cannot be read" };
  }
}

/**
 * Reads `<resultsDir>/<id>/<name>` (`stdout` or `exit.json`), which the container wrote: the real path of the folder must lie inside
 * the results folder, the folder must be the same before and after, a file that is not a plain file is refused before it is opened
 * (a FIFO would block the open), the open does not follow a link and does not block, and `fstat` must be what the name said.
 * Reads at most `max + 1` bytes. Never throws.
 */
export function readResultFile(resultsDir: string, id: string, name: "stdout" | "exit.json", max: number, sizeOnly = false): ResultRead {
  let fd: number | undefined;
  try {
    const at = locateResult(resultsDir, id, name);
    if ("why" in at) return { ok: false, why: at.why };
    const { dir, before, real, path, named } = at;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || !sameFolder(st, named)) return { ok: false, why: "the output file is not a plain file" };
    let bytes = Buffer.alloc(0);
    if (!sizeOnly) {
      const want = Math.min(st.size, max + 1);
      bytes = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, bytes, got, want - got, got);
        if (n === 0) break;
        got += n;
      }
      bytes = bytes.subarray(0, got);
    }
    const after = lstatSync(dir);
    if (!sameFolder(before, after) || realpathSync(dir) !== real) return { ok: false, why: "the result folder changed while it was read" };
    const size = sizeOnly ? st.size : bytes.length;
    const tooLarge = size > max;
    return { ok: true, bytes: tooLarge ? bytes.subarray(0, max) : bytes, tooLarge };
  } catch {
    return { ok: false, why: "the output of the call cannot be read" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface Command {
  program: string;
  args: readonly string[];
}

/** What one request to the container came to. `use` runs, with the result folder still there, only after a clean exit code. */
type Called<T> = { kind: "failed"; why: string; stderr?: string } | { kind: "timedOut"; stderr: string } | { kind: "tooLarge" } | { kind: "done"; code: number; stderr: string; value: T };

/**
 * One request to the container: the abort wiring, the overflow poll on stdout and the removal of the result folder are here.
 * Never rejects. `use` gets the folder of the results and the id of the request.
 */
async function request<T>(container: StepContainer, cmd: Command, env: Record<string, string>, o: ContainerGitOptions, use: (resultsDir: string, id: string, code: number) => Promise<T> | T): Promise<Called<T>> {
  const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
  // a copy without the keeper: a call of ours is never the step that goes on through a restart of the server (#1467)
  const { restart: dropped, ...rest } = container;
  void dropped;
  const box: StepContainer = rest;
  const own = new AbortController();
  const onAbort = (): void => own.abort(o.signal?.reason);
  if (o.signal?.aborted) return { kind: "failed", why: "cancelled" };
  o.signal?.addEventListener("abort", onAbort, { once: true });
  let id: string | undefined;
  let overflow = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const run = runProcess(cmd.program, [...cmd.args], {
      cwd: o.cwd,
      env,
      stdin: o.stdin ?? "",
      timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: own.signal,
      logFile: "/dev/null",
      redactor: makeRedactor([]),
      keep: { stdout: 1, stderr: STDERR_KEEP },
      container: box,
      onContainerRequest: (requestId) => {
        id = requestId;
        timer = setInterval(() => {
          const r = id ? readResultFile(box.resultsDir, id, "stdout", max, true) : undefined;
          if (r?.ok && r.tooLarge && !overflow) {
            overflow = true;
            own.abort();
          }
        }, POLL_MS);
      },
    });
    const r = await run;
    if (timer) clearInterval(timer);
    timer = undefined;
    if (!id) return { kind: "failed", why: "the call was not made" };
    if (overflow) return { kind: "tooLarge" };
    if (r.timedOut) return { kind: "timedOut", stderr: r.stderr };
    if (r.aborted || r.exitCode === null) return { kind: "failed", why: o.signal?.aborted ? "cancelled" : "the call did not finish", stderr: r.stderr };
    return { kind: "done", code: r.exitCode, stderr: r.stderr, value: await use(box.resultsDir, id, r.exitCode) };
  } catch (e) {
    return { kind: "failed", why: e instanceof Error ? e.message : String(e) };
  } finally {
    if (timer) clearInterval(timer);
    o.signal?.removeEventListener("abort", onAbort);
    if (id) {
      try {
        rmSync(join(box.resultsDir, id), { recursive: true, force: true });
      } catch {
        // the run's folder goes with the run
      }
    }
  }
}

/** The step runner says in exit.json whether it hid a run credential in the stdout; masked bytes are never used as facts. */
function exitProblem(resultsDir: string, id: string): string | undefined {
  const exit = readResultFile(resultsDir, id, "exit.json", 4096);
  if (!exit.ok) return exit.why;
  return maskedOf(exit.bytes) ? "output was masked" : undefined;
}

type StdoutRead = { failed: string } | { tooLarge: true } | { bytes: Buffer };

async function inContainer(container: StepContainer, cmd: Command, o: ContainerGitOptions): Promise<GitOutcome> {
  const out = (over: Partial<GitOutcome>): GitOutcome => ({ code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, tooLarge: false, ...over });
  const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const c = await request<StdoutRead>(container, cmd, { ...o.env, ...FIXED_ENV }, o, (resultsDir, id) => {
    const read = readResultFile(resultsDir, id, "stdout", max);
    if (!read.ok) return { failed: read.why };
    if (read.tooLarge) return { tooLarge: true };
    const bad = exitProblem(resultsDir, id);
    return bad === undefined ? { bytes: read.bytes } : { failed: bad };
  });
  switch (c.kind) {
    case "failed":
      return out({ failed: c.why, ...(c.stderr === undefined ? {} : { stderr: c.stderr }) });
    case "timedOut":
      return out({ timedOut: true, stderr: c.stderr });
    case "tooLarge":
      return out({ tooLarge: true });
    case "done":
      if ("failed" in c.value) return out({ failed: c.value.failed, stderr: c.stderr });
      if ("tooLarge" in c.value) return out({ tooLarge: true });
      return out({ code: c.code, stdout: c.value.bytes, stderr: c.stderr });
  }
}

/**
 * Runs a program in the container and lets `use` read its raw stdout (see `openResultFile`) while the result folder still exists
 * (#1787). `use` runs only after an exit code, no overflow past `maxBytes`, no timeout, no abort, and an exit.json that is
 * readable and not masked. Never rejects: a problem is `{ ok: false }` with a short reason.
 */
export async function containerOutput<T>(
  container: StepContainer,
  program: string,
  args: readonly string[],
  o: ContainerGitOptions & { maxBytes: number },
  use: (resultsDir: string, id: string, code: number) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; why: string }> {
  const c = await request<{ value: T } | { failed: string }>(container, { program, args }, { ...o.env }, o, async (resultsDir, id, code) => {
    const bad = exitProblem(resultsDir, id);
    return bad === undefined ? { value: await use(resultsDir, id, code) } : { failed: bad };
  });
  switch (c.kind) {
    case "failed":
      return { ok: false, why: c.why };
    case "timedOut":
      return { ok: false, why: "the call timed out" };
    case "tooLarge":
      return { ok: false, why: "the output of the call is too large" };
    case "done":
      return "failed" in c.value ? { ok: false, why: c.value.failed } : { ok: true, value: c.value.value };
  }
}

/** Runs `git <args>` in the run container. Returns the exit code, the raw stdout and the end of stderr. Never rejects. */
export function containerGit(container: StepContainer, args: readonly string[], o: ContainerGitOptions): Promise<GitOutcome> {
  return inContainer(container, { program: "git", args: [...SAFE_OPTIONS, "-c", "protocol.allow=never", ...args] }, o);
}

export interface ContainerCommandResult {
  code: number | null;
  /** The end of stderr. */
  stderr: string;
  timedOut: boolean;
}

/**
 * Runs a program in the run container for the engine (#1573): an install from a lockfile. Unlike `containerGit` it has none of
 * the git restrictions, gets no variables of its own and no limit on the output. Never rejects.
 */
export async function containerCommand(container: StepContainer, program: string, args: readonly string[], o: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<ContainerCommandResult> {
  // a copy without the keeper: a call of ours is never the step that goes on through a restart of the server (#1467)
  const { restart: dropped, ...box } = container;
  void dropped;
  let id: string | undefined;
  try {
    const r = await runProcess(program, [...args], {
      cwd: o.cwd,
      env: {},
      stdin: "",
      timeoutMs: o.timeoutMs,
      ...(o.signal ? { signal: o.signal } : {}),
      logFile: "/dev/null",
      redactor: makeRedactor([]),
      keep: { stdout: 1, stderr: STDERR_KEEP },
      container: box,
      onContainerRequest: (requestId) => (id = requestId),
    });
    return { code: r.aborted ? null : r.exitCode, stderr: r.stderr, timedOut: r.timedOut };
  } catch (e) {
    return { code: null, stderr: e instanceof Error ? e.message : String(e), timedOut: false };
  } finally {
    if (id) {
      try {
        rmSync(join(box.resultsDir, id), { recursive: true, force: true });
      } catch {
        // the run's folder goes with the run
      }
    }
  }
}

/** `containerGit` bound to a folder: the shape the git readers take. */
export function boundContainerGit(container: StepContainer, cwd: string, signal?: AbortSignal): AsyncGitCall {
  return (args, o = {}) =>
    containerGit(container, args, { cwd, ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}), ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}), ...(signal ? { signal } : {}) });
}

/** The commit HEAD is at in a checkout of the run, or undefined (no checkout, no commit, bad output). Never rejects. */
export async function containerHeadCommit(container: StepContainer, workdir: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    lstatSync(join(workdir, ".git"));
  } catch {
    return undefined;
  }
  const r = await containerGit(container, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: workdir, timeoutMs: 10_000, maxBytes: 4096, ...(signal ? { signal } : {}) });
  const sha = r.stdout.toString("utf8").trim();
  return r.code === 0 && OBJECT_ID.test(sha) ? sha : undefined;
}

/** Removes a private git folder in the container: only `/tmp/scf-git-<32 hex>` is accepted. Never rejects. */
export async function containerRemoveScratch(container: StepContainer, dir: string, signal?: AbortSignal): Promise<void> {
  if (!SCRATCH.test(dir)) return;
  await inContainer(container, { program: "rm", args: ["-rf", "--", dir] }, { cwd: join(container.runDir, "workspace"), timeoutMs: 10_000, maxBytes: 4096, ...(signal ? { signal } : {}) });
}

/** The git of the paths fact (src/engine/diff.ts) in the run container; its private git folder is under /tmp there. */
export function containerPathsGit(container: StepContainer): PathsGit {
  return {
    make(budgetMs, signal) {
      const deadline = Date.now() + budgetMs;
      return async (cwd, args, extra, input) => {
        const left = deadline - Date.now();
        if (left <= 0) throw new DiffTimeout();
        if (signal?.aborted) throw new Error("cancelled");
        const r = await containerGit(container, args, { cwd, timeoutMs: left, maxBytes: 50_000_000, ...(extra ? { env: extra } : {}), ...(input !== undefined ? { stdin: input } : {}), ...(signal ? { signal } : {}) });
        if (r.timedOut) throw new DiffTimeout();
        if (signal?.aborted) throw new Error("cancelled");
        if (r.failed) throw new Error(r.failed);
        if (r.tooLarge) throw new Error("the output of git is too large");
        if (r.code !== 0) throw new Error(`git ended with ${String(r.code)}`);
        return r.stdout.toString("utf8");
      };
    },
    async privateFolder(git, cwd, objects, format) {
      const dir = `/tmp/scf-git-${randomBytes(16).toString("hex")}`;
      const remove = async (): Promise<void> => containerRemoveScratch(container, dir);
      try {
        await git(cwd, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
      } catch (e) {
        await remove();
        throw e;
      }
      return { env: { GIT_DIR: dir, GIT_WORK_TREE: ".", GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }, remove };
    },
  };
}
