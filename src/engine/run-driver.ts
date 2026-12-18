import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock } from "../home-migrate.js";
import { RUN_ID_RE, allRunsDirs, pidAlive, runFile, runsArchiveIn } from "./state.js";

/**
 * One process drives a run at a time (#1074). `<runDir>/driver.lock` names the driver: every start and resume takes it and
 * removes it at its end. It is checked and taken under the run's state lock, so two processes cannot both take it.
 */

export const DRIVER_LOCK_FILE = "driver.lock";
export const RUN_HELD_PREFIX = "this run is already running";
/** Why a driver that lost its lock stops. */
export const DRIVER_LOST = "another process drives this run now";

export const bootTime = (): number => Date.now() - uptime() * 1000;
const processStart = (): number => Date.now() - process.uptime() * 1000;

/** The run's state lock stayed held for as long as the caller was willing to wait. */
export class RunStateBusyError extends Error {
  constructor() {
    super("another scf process is writing the state of this run; try again");
  }
}

/**
 * Runs `write` while holding the run's state lock. Saving a run as interrupted, taking the driver lock and starting a
 * resume all take it, so one cannot overwrite the other between its read and its write, also across processes. Throws
 * when it stays held. Not re-entrant: `write` must not take it again.
 */
export function withRunStateLock<T>(runDir: string, write: () => T, waitMs = 5_000): T {
  const lock = join(runDir, ".state.lock");
  if (!acquireLock(lock, waitMs)) throw new RunStateBusyError();
  try {
    return write();
  } finally {
    releaseLock(lock);
  }
}

export interface DriverHolder {
  pid: number;
  host: string;
  startedAt: string;
  /** The lock file is there but cannot be read or understood: nothing says its driver is gone. */
  unreadable?: true;
}

/** Holds only a pid, a time and, for another host, the host name. */
export function heldMessage(h: DriverHolder): string {
  if (h.unreadable) return `${RUN_HELD_PREFIX}, or its ${DRIVER_LOCK_FILE} cannot be read; if no process drives it, remove ${DRIVER_LOCK_FILE} from the run folder`;
  return `${RUN_HELD_PREFIX} (process ${h.pid}${h.host !== hostname() ? ` on ${h.host}` : ""}, since ${h.startedAt})`;
}

export class RunHeldError extends Error {
  constructor(public holder: DriverHolder) {
    super(heldMessage(holder));
    this.name = "RunHeldError";
  }
}

type FileRead = { text: string } | { missing: true } | { invalid: true } | { error: true };

/** A bounded plain file, opened once without following a link or waiting for a pipe. */
function readPlain(path: string, maxBytes: number): FileRead {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { invalid: true };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.subarray(0, n).toString("utf8") };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { missing: true };
    return code === "ELOOP" ? { invalid: true } : { error: true };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface LockFile extends DriverHolder {
  token: string;
}
type LockRead = { lock: LockFile } | { missing: true } | { invalid: true } | { error: true };

function readDriverLock(runDir: string): LockRead {
  const r = readPlain(join(runDir, DRIVER_LOCK_FILE), 4_096);
  if (!("text" in r)) return r;
  try {
    const l = JSON.parse(r.text) as Record<string, unknown>;
    const { pid, host, startedAt, token } = l;
    if (
      l.version !== 1 || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 ||
      typeof host !== "string" || !/^[^\x00-\x1f\x7f]{1,255}$/.test(host) ||
      typeof startedAt !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]{8,12}Z$/.test(startedAt) || Number.isNaN(Date.parse(startedAt)) ||
      typeof token !== "string" || !token
    ) return { invalid: true };
    return { lock: { pid, host, startedAt, token } };
  } catch {
    return { invalid: true };
  }
}

export interface HolderOptions {
  /** This process's own pid counts as gone (only true at the start of a server). */
  ownPidDead?: boolean;
  bootMs?: number;
}

/** Can the driver of this lock still be running? A pid of another host cannot be checked, so it counts as running. */
function live(h: DriverHolder, o: HolderOptions): boolean {
  if (h.host !== hostname()) return true;
  const since = Date.parse(h.startedAt);
  if (h.pid === process.pid) return !o.ownPidDead && since >= processStart() - 1_000;
  return pidAlive(h.pid) && since >= (o.bootMs ?? bootTime()) - 60_000;
}

/** Older drivers wrote no lock: `running` with a live pid that is not ours, written after the last boot, is held too. */
function legacyHolder(runDir: string, o: HolderOptions): DriverHolder | undefined {
  const r = readPlain(runFile(runDir), 64 * 1024 * 1024);
  if (!("text" in r)) return undefined;
  let fd: number | undefined;
  try {
    const run = JSON.parse(r.text) as { status?: unknown; pid?: unknown };
    if (run.status !== "running" || run.pid === process.pid || !pidAlive(run.pid)) return undefined;
    fd = openSync(runFile(runDir), constants.O_RDONLY | constants.O_NONBLOCK);
    const { mtimeMs } = fstatSync(fd);
    if (mtimeMs < (o.bootMs ?? bootTime()) - 60_000) return undefined;
    return { pid: run.pid as number, host: hostname(), startedAt: new Date(Math.round(mtimeMs)).toISOString() };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const unreadable = (): DriverHolder => ({ pid: 0, host: hostname(), startedAt: "", unreadable: true });
const holderOf = ({ pid, host, startedAt }: DriverHolder): DriverHolder => ({ pid, host, startedAt });

/** Who holds the run, and the holder that is gone when the lock is left over. */
function inspect(runDir: string, o: HolderOptions): { holder?: DriverHolder; gone?: DriverHolder } {
  const r = readDriverLock(runDir);
  if ("invalid" in r || "error" in r) return { holder: unreadable() };
  let gone: DriverHolder | undefined;
  if ("lock" in r) {
    if (live(r.lock, o)) return { holder: holderOf(r.lock) };
    gone = holderOf(r.lock);
  }
  const legacy = legacyHolder(runDir, o);
  return legacy ? { holder: legacy } : { ...(gone ? { gone } : {}) };
}

/** The process that drives the run now, or undefined. Reads only, takes no lock, never throws. */
export function runDriverHolder(runDir: string, o: HolderOptions = {}): DriverHolder | undefined {
  try {
    return inspect(runDir, o).holder;
  } catch {
    return unreadable();
  }
}

/**
 * The real folders `<runs folder>/<id>` of a run, in every runs folder and the archive (links are never followed), whatever
 * run.json says. `unsure` is true when a folder could not be inspected for a reason other than "it does not exist".
 */
function candidates(runsDir: string, runId: string): { dirs: string[]; unsure: boolean } {
  const out = { dirs: [] as string[], unsure: false };
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return out;
  const archive = runsArchiveIn(runsDir);
  for (const base of [...allRunsDirs(runsDir), ...(archive ? [archive] : [])]) {
    const d = join(base, runId);
    try {
      if (lstatSync(d).isDirectory()) out.dirs.push(d);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") out.unsure = true;
    }
  }
  return out;
}

/** The existing run folders of a run id (see `candidates`). Never throws. */
export function runDirCandidates(runsDir: string, runId: string): string[] {
  try {
    return candidates(runsDir, runId).dirs;
  } catch {
    return [];
  }
}

/**
 * Does a live process drive this run? Reads the driver lock of every candidate folder and does not need run.json.
 * A lock that cannot be read, a folder that cannot be inspected, or a lock of another host counts as driven.
 */
export function runIsDriven(runsDir: string, runId: string): boolean {
  try {
    const { dirs, unsure } = candidates(runsDir, runId);
    if (unsure) return true;
    return dirs.some((d) => runDriverHolder(d) !== undefined);
  } catch {
    return true;
  }
}

export interface RunDriver {
  token: string;
  /** The driver whose left-over lock this one replaced. */
  tookOver?: DriverHolder;
  /** True once the lock holds another token or is gone; it stays true. A read that fails for a moment does not count. */
  lost(): boolean;
  /** Removes the lock when it is still ours. Waits at most `waitMs` for the state lock (default 5 s). Never throws. */
  release(waitMs?: number): void;
}

/** Makes this process the driver of the run. Throws RunHeldError when another driver holds it. */
export function takeRunDriver(runDir: string, waitMs = 5_000): RunDriver {
  return withRunStateLock(runDir, () => {
    const { holder, gone } = inspect(runDir, {});
    if (holder) throw new RunHeldError(holder);
    const token = randomBytes(16).toString("hex");
    const file = join(runDir, DRIVER_LOCK_FILE);
    const tmp = `${file}.${token}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), token }), { mode: 0o600, flag: "wx" });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return handle(runDir, token, gone);
  }, waitMs);
}

function handle(runDir: string, token: string, tookOver: DriverHolder | undefined): RunDriver {
  let isLost = false;
  let released = false;
  const removeOwn = () => {
    const r = readDriverLock(runDir);
    if ("lock" in r && r.lock.token === token) rmSync(join(runDir, DRIVER_LOCK_FILE), { force: true });
  };
  return {
    token,
    ...(tookOver ? { tookOver } : {}),
    lost() {
      if (isLost || released) return isLost;
      const r = readDriverLock(runDir);
      // a file that is damaged keeps every other driver out too, so only a missing lock or another token counts
      isLost = "missing" in r || ("lock" in r && r.lock.token !== token);
      return isLost;
    },
    release(waitMs = 5_000) {
      if (released) return;
      released = true;
      try {
        try {
          withRunStateLock(runDir, removeOwn, waitMs);
        } catch {
          removeOwn();
        }
      } catch {
        // a lock that stays is taken over once this process is gone
      }
    },
  };
}
