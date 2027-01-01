import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { factoryHome } from "../flow/load.js";
import { healingOf, noteFailure } from "../monitor/healing.js";
import { heldRunCopyFile, isHeldRunDir, pendingRunCopies, restoreHeldRunCopy, type HeldRecovery } from "./held-run.js";
import { bootTime, runDirCandidates, runDriverHolder, RunStateBusyError, withRunStateLock } from "./run-driver.js";
import { DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";
import { validKeptStep } from "../containers/kept-steps.js";
import { allRunsDirs, appendLiveLog, pidAlive, RUN_ID_RE, rewriteRunMark, runDirOf, runFile, saveRun, workspaceFolderIn, workspaceFoldersIn, type RunSummary } from "./state.js";

/**
 * A small "running" marker per run in `<lock folder>/.running`, so `tools/area-lock` can tell that a run is still running
 * without reading its `run.json` (a sandboxed step may not read other runs' folders). The file holds a token of the driver
 * that made it; only that driver removes it.
 */

/**
 * The lock folder: for a workspace other than `default` it is `<data>/workspaces/<id>/locks` (#824; throws for a link that
 * leaves the data folder); otherwise the environment's, or `<data>/locks`.
 */
export const lockRoot = (ws?: string): string =>
  validWorkspaceId(ws) && ws !== DEFAULT_WORKSPACE
    ? join(workspaceFolderIn(process.env.FACTORY_HOME ?? factoryHome(), ws), "locks")
    : process.env.SCF_LOCK_DIR || process.env.FACTORY_LOCK_DIR || join(process.env.FACTORY_HOME ?? factoryHome(), "locks");

/** The default lock folder, then the `locks` folder of every workspace folder that has a real one. Never throws. */
export function allLockRoots(): { workspace?: string; dir: string }[] {
  const out: { workspace?: string; dir: string }[] = [{ dir: lockRoot() }];
  for (const w of workspaceFoldersIn(process.env.FACTORY_HOME ?? factoryHome())) {
    try {
      const dir = lockRoot(w.id);
      if (lstatSync(dir).isDirectory()) out.push({ workspace: w.id, dir });
    } catch {
      // no lock folder, or a link that leaves the data folder
    }
  }
  return out;
}

/**
 * Like `allLockRoots`, but with fs/promises, and an error is not swallowed: the caller (the monitor's bounded lock scan)
 * must know that the workspaces could not be listed. A missing `workspaces` folder or lock folder is no error; a workspace
 * folder whose real path leaves the data folder is left out, as in `workspaceFoldersIn`.
 */
export async function allLockRootsAsync(): Promise<{ workspace?: string; dir: string; unreadable?: true }[]> {
  const data = process.env.FACTORY_HOME ?? factoryHome();
  const out: { workspace?: string; dir: string; unreadable?: true }[] = [{ dir: lockRoot() }];
  const container = join(data, "workspaces");
  let entries: Dirent[];
  let realData: string;
  try {
    const [rd, realContainer] = [await realpath(data), await realpath(container)];
    realData = rd;
    if (realContainer !== realData && !realContainer.startsWith(realData + sep)) return out;
    entries = await readdir(container, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return out;
    throw e; // the workspaces themselves cannot be listed: no workspace is known
  }
  const ids = entries
    .filter((d) => d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE)
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const id of ids) {
    const dir = join(container, id, "locks");
    try {
      if (!(await lstat(dir)).isDirectory()) continue;
      const real = await realpath(dir);
      if (real !== realData && !real.startsWith(realData + sep)) continue; // a link that leaves the data folder is not followed
      out.push({ workspace: id, dir });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // no lock folder: nothing to read; any other failure is kept as an unreadable root, so only this workspace is unsure
      if (code !== "ENOENT" && code !== "ENOTDIR") out.push({ workspace: id, dir, unreadable: true });
    }
  }
  return out;
}

/** The lock file that marks a running run inside a lock folder (the same name as `markedRunning` reads). */
export const markerPathIn = (lockDir: string, runId: string): string => join(lockDir, ".running", markerName(runId));

const markerName = (runId: string): string => runId.replace(/[^\w.-]/g, "_");
const STALE_TMP_MS = 60_000;

/** Marks the run as running. Returns the token, or undefined when the marker could not be written (the run goes on). */
export function markRunning(runId: string, ws?: string): string | undefined {
  const token = randomBytes(8).toString("hex");
  let dir = "";
  let tmp = "";
  try {
    dir = join(lockRoot(ws), ".running");
    tmp = join(dir, `.tmp-${markerName(runId)}-${token}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, token);
    renameSync(tmp, join(dir, markerName(runId)));
    return token;
  } catch {
    try {
      if (tmp) rmSync(tmp, { force: true });
    } catch {
      // nothing to clean
    }
    return undefined;
  }
}

/** True while the run has its running marker: its area locks still count. */
export function markedRunning(runId: string, ws?: string): boolean {
  try {
    return existsSync(join(lockRoot(ws), ".running", markerName(runId)));
  } catch {
    return false;
  }
}

/** Removes the marker when it still holds this token. */
export function unmarkRunning(runId: string, token: string | undefined, ws?: string): void {
  if (!token) return;
  try {
    const f = join(lockRoot(ws), ".running", markerName(runId));
    if (readFileSync(f, "utf8") === token) rmSync(f, { force: true });
  } catch {
    // already gone
  }
}

type Read = { text: string } | { missing: true } | { unreadable: true };

/** A bounded plain file, opened once without following a link or waiting for a pipe (a step may write in the lock folder). */
function safeRead(path: string, maxBytes = 65_536): Read {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { unreadable: true };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.subarray(0, n).toString("utf8") };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { missing: true } : { unreadable: true };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** "running" | "ended" | "unknown" by the run's own run.json; a file that cannot be read or parsed counts as unknown (kept). */
function runState(runDir: string): "running" | "ended" | "unknown" {
  const r = safeRead(join(runDir, "run.json"), 4_000_000);
  if ("missing" in r) return "ended";
  if (!("text" in r)) return "unknown";
  try {
    return JSON.parse(r.text).status === "running" ? "running" : "ended";
  } catch {
    return "unknown";
  }
}

/** Removes markers (and old temp files) of runs that ended or are gone, and lock files without the flag of ended runs. Never throws. */
export function sweepRunning(runsDir: string): void {
  for (const r of allLockRoots()) sweepRunningIn(r.dir, runsDir);
}

/** The folder of a run by its id: where its run.json is, else the (missing) default place. */
const runFolder = (runsDir: string, id: string): string => runDirOf(runsDir, id) ?? join(runsDir, id);

function sweepRunningIn(root: string, runsDir: string): void {
  try {
    for (const f of readdirSync(join(root, ".running"))) {
      const path = join(root, ".running", f);
      try {
        if (f.startsWith(".tmp-")) {
          if (Date.now() - lstatSync(path).mtimeMs > STALE_TMP_MS) rmSync(path, { force: true });
        } else if (!/^\.+$/.test(f) && runState(runFolder(runsDir, f)) === "ended") rmSync(path, { force: true });
      } catch {
        // skip
      }
    }
  } catch {
    // no marker folder yet
  }
  try {
    for (const repo of readdirSync(root, { withFileTypes: true })) {
      if (!repo.isDirectory() || repo.name.startsWith(".")) continue;
      for (const f of readdirSync(join(root, repo.name))) {
        if (!f.endsWith(".json")) continue;
        const path = join(root, repo.name, f);
        try {
          const r = safeRead(path);
          if (!("text" in r)) continue;
          const lock = JSON.parse(r.text) as { marker?: boolean; runId?: unknown };
          // the run folder comes from the runs folder and the run id, never from the lock's own `runDir`
          if (lock.marker === true || typeof lock.runId !== "string" || !/^[\w.-]+$/.test(lock.runId) || /^\.+$/.test(lock.runId)) continue;
          // only a run folder that is there and says it ended frees the lock; a run that lives elsewhere is left to area-lock itself
          const dir = runFolder(runsDir, lock.runId);
          const known = !("missing" in safeRead(join(dir, "run.json"), 4_000_000));
          if (known && runState(dir) === "ended") rmSync(path, { force: true });
        } catch {
          // half-written or not ours
        }
      }
    }
  } catch {
    // no lock folder yet
  }
}

export const RUNNING_SWEEP_MS = 60_000;
/** The abort reason the scheduler uses for a restart. */
export const RESTART_INTERRUPT = "scf:restart-interrupt";
/** What `stopBefore` answers while a restart waits: the run ends as interrupted before that step (#1588). */
export const RESTART_PAUSE = "scf:restart-pause";
/** Where a paused run goes on. It is queued with its resume before run.json is written, so a crash in between loses nothing (#1588). */
export interface RestartPauseIntent {
  step: string;
  next: string;
  retryStep?: string | undefined;
}
export const RESTART_INTERRUPTED = "interrupted by a restart of the server — resume it to continue";

/** A run that a restart or the end of its process interrupted, as it is stored. */
export const restartInterrupted = (r: { status?: string; reason?: string }): boolean => (r.status === "failed" || r.status === "cancelled") && r.reason === RESTART_INTERRUPTED;

/**
 * Does a run that a restart interrupted wait for its resume with a step that goes on in its run container (#1467)? Reads the
 * run.json of the run in the runs folders (not the archive). A file that cannot be read counts as waiting: the container then
 * lives until its time limit, which costs a container and never a running step. Never throws.
 */
export function runAwaitsResume(runsDir: string, runId: string): boolean {
  try {
    if (!RUN_ID_RE.test(runId)) return false;
    for (const base of allRunsDirs(runsDir)) {
      const r = safeRead(join(base, runId, "run.json"), 4_000_000);
      if ("missing" in r) continue;
      if (!("text" in r)) return true;
      try {
        const run = JSON.parse(r.text) as { status?: string; reason?: string; containerStep?: unknown };
        // "running" too: the step record is saved before the run is saved as interrupted, and a server that stopped in between left "running"
        if ((run.status === "running" || restartInterrupted(run)) && validKeptStep(run.containerStep)) return true;
      } catch {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export interface FreedLock {
  runId: string;
  repo: string;
  areas: string[];
}
export interface StaleSweep {
  markers: string[];
  locks: FreedLock[];
}

/** "live": it says running and a process that can still be its driver is alive. Otherwise nobody drives it. */
function ownerState(run: { status?: unknown; pid?: unknown }, mtimeMs: number, bootMs: number, ownPidDead: boolean): "live" | "dead" {
  const alive = pidAlive(run.pid) && !(ownPidDead && run.pid === process.pid);
  return run.status === "running" && alive && mtimeMs >= bootMs - 60_000 ? "live" : "dead";
}

export { bootTime, withRunStateLock };

/** The first save of a resumed run: from here on it has a live process again. */
export function saveResumedRun(run: RunSummary, waitMs?: number): void {
  withRunStateLock(run.runDir, () => saveRun(run), waitMs);
}

const dataHome = (): string => process.env.FACTORY_HOME ?? factoryHome();

export type RunRecovery = HeldRecovery | "busy";

/**
 * Finishes a write of a held run.json that was cut off (held-run.ts), under the run's state lock and only when no live
 * process drives the run ("busy" otherwise). The copy of a run folder that is gone is dropped. Never throws.
 */
export function recoverHeldRunCopy(runDir: string, data: string, o: { ownPidDead?: boolean; bootMs?: number } = {}): RunRecovery {
  try {
    if (isHeldRunDir(runDir)) return "busy";
    const copy = heldRunCopyFile(runDir, data);
    if (!existsSync(copy)) return "none";
    if (!lstatSync(runDir, { throwIfNoEntry: false })) {
      rmSync(copy, { force: true });
      return "dropped";
    }
    return withRunStateLock(runDir, () => (runDriverHolder(runDir, o) ? "busy" : restoreHeldRunCopy(runDir, data)), 0);
  } catch (e) {
    return e instanceof RunStateBusyError ? "busy" : "failed";
  }
}

export interface HeldRecoveries {
  restored: string[];
  failed: string[];
  /** Recovery copies (or their folder) that cannot be read, relative to the data folder. */
  unreadable: string[];
}

/** Recovers every pending copy of the data folder. Gives the ids of the runs that were restored and that could not be. Never throws. */
export function recoverHeldRunCopies(data: string, o: { ownPidDead?: boolean; bootMs?: number } = {}): HeldRecoveries {
  const { runDirs, unreadable } = pendingRunCopies(data);
  const out: HeldRecoveries = { restored: [], failed: [], unreadable };
  for (const runDir of runDirs) {
    const done = recoverHeldRunCopy(runDir, data, o);
    if (done === "restored") out.restored.push(basename(runDir));
    else if (done === "failed") out.failed.push(basename(runDir));
  }
  return out;
}

/** Why a backup or export stops. */
export function unrestoredText(runIds: string[], unreadable: readonly string[] = []): string {
  const parts: string[] = [];
  if (runIds.length > 0) parts.push(`the record of these runs was cut off while it was written and cannot be restored: ${runIds.join(", ")}`);
  if (unreadable.length > 0) parts.push(`these recovery copies in the data folder cannot be read, so a cut-off run record may be missed: ${unreadable.join(", ")}`);
  return parts.join("; ");
}

/**
 * What the server logs about a recovery. The unreadable copies are named only when they differ from `lastUnreadable` (the
 * value the call before gave back), so the sweep does not repeat them every minute.
 */
export function recoveryLogLines(r: HeldRecoveries, lastUnreadable: string): { lines: string[]; lastUnreadable: string } {
  const lines: string[] = [];
  if (r.restored.length > 0) lines.push(`run record(s) restored after a cut-off write: ${r.restored.join(", ")}`);
  if (r.failed.length > 0) lines.push(`! run record(s) cut off while written cannot be restored yet: ${r.failed.join(", ")}`);
  const unreadable = r.unreadable.join(", ");
  if (unreadable && unreadable !== lastUnreadable) lines.push(`! recovery copies that cannot be read (a cut-off run record may not be restored): ${unreadable}; check them in the data folder`);
  return { lines, lastUnreadable: unreadable };
}

/** Before a run is read by its id (its record may be damaged or missing): recovers it. Throws when that fails. */
export function recoverRunBeforeRead(runsDir: string, runId: string): void {
  for (const dir of runDirCandidates(runsDir, runId)) {
    if (recoverHeldRunCopy(dir, dataHome()) === "failed") throw new Error(`run ${runId}: its run.json was cut off while it was written and cannot be restored yet (is the disk full?)`);
  }
}

/**
 * Saves a `running` run whose process is gone as interrupted (`failed` with RESTART_INTERRUPTED). A live run is never
 * touched, nor is a run whose driver lock a live process holds (see run-driver.ts). `ownPidDead`: this process's pid
 * counts as gone (only true at the start of a server). Returns true when
 * run.json was replaced; false when there was nothing to do or the write did not work (try again later). Never throws.
 */
export function markRunInterrupted(runDir: string, o: { ownPidDead?: boolean; bootMs?: number; hooks?: { beforeSwap?: () => void } } = {}): boolean {
  const bootMs = o.bootMs ?? bootTime();
  const held = () => runDriverHolder(runDir, { bootMs, ownPidDead: o.ownPidDead }) !== undefined;
  const change = (s: Record<string, unknown>): Record<string, unknown> | undefined => {
    if (held()) return undefined;
    const mtimeMs = lstatSync(runFile(runDir)).mtimeMs;
    if (s.status !== "running" || ownerState(s, mtimeMs, bootMs, o.ownPidDead === true) === "live") return undefined;
    const next: Record<string, unknown> = { ...s, status: "failed", reason: RESTART_INTERRUPTED, finishedAt: s.finishedAt ?? new Date(Math.round(mtimeMs)).toISOString() };
    next.healing = noteFailure(healingOf(s.healing), { cause: "interrupted", at: String(next.finishedAt), runId: typeof s.runId === "string" ? s.runId : basename(runDir) });
    delete next.stepStartedAt;
    delete next.modelWait;
    delete next.waiting;
    return next;
  };
  try {
    if (held()) return false;
    const done = withRunStateLock(runDir, () => {
      // a write that was cut off is finished first: the record may not parse
      if (!held() && !isHeldRunDir(runDir)) restoreHeldRunCopy(runDir, dataHome());
      return rewriteRunMark(runDir, change, o.hooks);
    }, 0);
    if (done) appendLiveLog(runDir, "■ interrupted: its process was gone, so the server saved it as interrupted");
    return done;
  } catch {
    return false;
  }
}

/** Who owns a run folder: a live process of another server/CLI, nobody, or a run.json that cannot be read. */
function owner(runDir: string, bootMs: number): "live" | "dead" | "missing" | "unreadable" {
  const file = join(runDir, "run.json");
  const r = safeRead(file, 4_000_000);
  if ("missing" in r) return "missing";
  if (!("text" in r)) return "unreadable";
  try {
    const run = JSON.parse(r.text) as { status?: unknown; pid?: unknown };
    return ownerState(run, lstatSync(file).mtimeMs, bootMs, true);
  } catch {
    return "unreadable";
  }
}

/**
 * Removes markers and locks of runs that are neither active here nor live in another process (a crash leaves them behind).
 * At start an unreadable run.json counts as gone; while the server runs it is kept. Never throws.
 */
export function sweepStaleRunning(runsDir: string, isActive: (runId: string) => boolean, o: { atStart?: boolean; bootMs?: number } = {}): StaleSweep {
  const out: StaleSweep = { markers: [], locks: [] };
  const bootMs = o.bootMs ?? bootTime();
  for (const r of allLockRoots()) sweepStaleIn(r.dir, runsDir, isActive, o, bootMs, out);
  return out;
}

function sweepStaleIn(root: string, runsDir: string, isActive: (runId: string) => boolean, o: { atStart?: boolean }, bootMs: number, out: StaleSweep): void {
  const gone = (state: ReturnType<typeof owner>, withMissing: boolean): boolean =>
    state === "dead" || (withMissing && state === "missing") || (state === "unreadable" && o.atStart === true);
  try {
    for (const f of readdirSync(join(root, ".running"))) {
      if (f.startsWith(".")) continue;
      try {
        if (isActive(f) || !gone(owner(runFolder(runsDir, f), bootMs), true)) continue;
        rmSync(join(root, ".running", f), { force: true });
        out.markers.push(f);
      } catch {
        // skip
      }
    }
  } catch {
    // no marker folder yet
  }
  try {
    for (const repo of readdirSync(root, { withFileTypes: true })) {
      if (!repo.isDirectory() || repo.name.startsWith(".")) continue;
      for (const f of readdirSync(join(root, repo.name))) {
        if (!f.endsWith(".json")) continue;
        const path = join(root, repo.name, f);
        try {
          const r = safeRead(path);
          if (!("text" in r)) continue;
          const lock = JSON.parse(r.text) as { marker?: boolean; runId?: unknown; areas?: unknown };
          if (typeof lock.runId !== "string" || !/^[\w.-]+$/.test(lock.runId) || /^\.+$/.test(lock.runId)) continue;
          if (isActive(lock.runId)) continue;
          if (lock.marker === true) {
            if (!("missing" in safeRead(join(root, ".running", markerName(lock.runId))))) continue;
          } else if (!gone(owner(runFolder(runsDir, lock.runId), bootMs), false)) continue;
          rmSync(path, { force: true });
          const areas = Array.isArray(lock.areas) ? lock.areas.filter((a): a is string => typeof a === "string").slice(0, 5) : [];
          out.locks.push({ runId: lock.runId, repo: repo.name, areas });
        } catch {
          // half-written or not ours
        }
      }
    }
  } catch {
    // no lock folder yet
  }
}
