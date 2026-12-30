import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ZodType } from "zod";
import { factoryHome, claimHomeWrite } from "../home.js";
import { acquireLock, releaseLock } from "../home-migrate.js";

export type StoreErrorKind = "unreadable" | "not-json" | "wrong-format" | "locked" | "cannot-write" | "too-large";

/** A problem with a store file. The message names the file and the kind of problem, never a value from the file. */
export class StoreError extends Error {
  constructor(
    public kind: StoreErrorKind,
    public file: string,
    detail: string,
  ) {
    super(`${file} ${detail}`);
    this.name = "StoreError";
  }
}

/** The data folder, read on every call so tests and the data-folder move keep working. */
export const dataHome = () => process.env.FACTORY_HOME ?? factoryHome();

const LOCK_NAME = "auth.lock";
const WAIT_MS = 2000;

/** The `auth.lock` folder of a data folder (the one in use by default). */
export const authLockPath = (home: string = dataHome()): string => join(home, LOCK_NAME);
const RETRY_MS = 50;

/** The lock this process holds (the account folder), set only inside withAuthLock. */
let held: string | undefined;

/** True while this process is inside withAuthLock. */
export const authLockHeld = () => held !== undefined;

const lockHeldByUs = (lock: string) => {
  try {
    return readFileSync(join(lock, "pid"), "utf8").trim() === String(process.pid);
  } catch {
    return false;
  }
};

const cannotUnlock = (lock: string, e: unknown) =>
  new StoreError("cannot-write", lock, `cannot be unlocked (${(e as NodeJS.ErrnoException).code ?? "error"})`);

/**
 * Runs `fn` with `<home>/auth.lock` held. Creates a missing data folder (mode 0700); waits at most `waitMs`.
 * A lock that cannot be released after `fn` returned is a `StoreError`. With `onUnlockFailed`, that error goes to the
 * callback instead and the value of `fn` is returned: the work is done and its outcome must not be lost. This callback
 * also gets the move lock of the old data folder when it cannot be released.
 */
export function withAuthLock<T>(fn: () => T, waitMs = WAIT_MS, onUnlockFailed?: (e: StoreError) => void): T {
  if (held) throw new Error("withAuthLock is not re-entrant");
  const home = dataHome();
  const lock = authLockPath(home);
  const until = Date.now() + waitMs;
  let result!: { value: T };
  claimHomeWrite(
    lock,
    () => {
      try {
        mkdirSync(home, { recursive: true, mode: 0o700 });
      } catch (e) {
        throw new StoreError("cannot-write", home, `cannot be created (${(e as NodeJS.ErrnoException).code ?? "error"})`);
      }
      let got: boolean;
      try {
        got = acquireLock(lock, Math.max(0, until - Date.now()));
      } catch (e) {
        throw new StoreError("cannot-write", lock, `cannot be locked (${(e as NodeJS.ErrnoException).code ?? "error"})`);
      }
      if (!got) throw new StoreError("locked", lock, "is held by another scf process; try again, or delete this folder if no scf is running");
      held = lock;
      const release = () => {
        held = undefined;
        releaseLock(lock);
      };
      try {
        result = { value: fn() };
      } catch (e) {
        try {
          release();
        } catch {
          // a failed release must not hide the error of `fn`
        }
        throw e;
      }
      try {
        release();
      } catch (e) {
        const failed = cannotUnlock(lock, e);
        if (!onUnlockFailed) throw failed;
        try {
          onUnlockFailed(failed);
        } catch {
          // the callback must not replace the outcome of `fn`
        }
      }
    },
    waitMs,
    (kind, detail) =>
      kind === "busy"
        ? new StoreError("locked", detail, "is held by another scf process; try again in a moment")
        : new StoreError("cannot-write", home, `cannot be changed: the data folder moved to ${detail}; restart scf`),
    onUnlockFailed && ((e, moveLock) => onUnlockFailed(cannotUnlock(moveLock, e))),
  );
  return result.value;
}

/**
 * Like `withAuthLock`, but a lock held by someone else is waited for without blocking the event loop: every 50 ms the
 * lock is tried again, until `waitMs` is over. `fn` is sync and runs once, under the lock. Inside a lock this process
 * already holds, `fn` just runs.
 */
export async function withAuthLockAsync<T>(fn: () => T, waitMs = WAIT_MS, onUnlockFailed?: (e: StoreError) => void): Promise<T> {
  if (held) return fn();
  const until = Date.now() + waitMs;
  let started = false;
  const attempt = (): { value: T } | StoreError => {
    try {
      const run = () => {
        started = true;
        return fn();
      };
      return { value: withAuthLock(run, 0, onUnlockFailed) };
    } catch (e) {
      // only a lock that was not got is tried again; an `fn` that started is never run twice
      if (!started && e instanceof StoreError && e.kind === "locked") return e;
      throw e;
    }
  };
  let r = attempt();
  while (r instanceof StoreError) {
    if (Date.now() >= until) throw r;
    await sleep(RETRY_MS);
    r = attempt();
  }
  return r.value;
}

const lstatOk = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Reads and checks a JSON file. A missing file gives `empty`; anything else wrong is a StoreError. */
export function readJsonFile<T>(path: string, schema: ZodType<T>, empty: T): T {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO or another special file is refused at once, instead of holding the caller in open (#2040)
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !lstatOk(path)) return empty; // a dangling symlink is an existing, unreadable entry
    throw new StoreError("unreadable", path, `cannot be read (${code ?? "error"})`);
  }
  let text: string;
  try {
    if (!fstatSync(fd).isFile()) throw new StoreError("unreadable", path, "is not a regular file");
    text = readFileSync(fd, "utf8");
  } catch (e) {
    if (e instanceof StoreError) throw e;
    throw new StoreError("unreadable", path, `cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  } finally {
    closeSync(fd);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new StoreError("not-json", path, "is not valid JSON");
  }
  const r = schema.safeParse(data);
  if (!r.success) {
    const at = r.error.issues[0]?.path.join(".") || "(top level)";
    throw new StoreError("wrong-format", path, `has the wrong format at ${at}`);
  }
  return r.data;
}

/** The exact text writeJsonFile puts in a file. */
export const jsonFileText = (data: unknown): string => JSON.stringify(data, null, 2) + "\n";

/**
 * Writes the file through `<path>.tmp` (created 0600) and a rename. Only inside withAuthLock. `beforeRename` gets the
 * written temporary file, which keeps its identity, size and time when it becomes the file; a throw writes nothing.
 */
export function writeJsonFile(path: string, data: unknown, beforeRename?: (tmp: string) => void): void {
  if (!held) throw new Error("writeJsonFile must run inside withAuthLock");
  if (dirname(path) !== dirname(held)) throw new Error("writeJsonFile: the file is not in the locked folder");
  const tmp = `${path}.tmp`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, jsonFileText(data), { mode: 0o600, flag: "wx" });
    beforeRename?.(tmp);
    if (!lockHeldByUs(held)) throw new StoreError("locked", held, "was taken over while writing; try again");
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
    if (e instanceof StoreError) throw e;
    throw new StoreError("cannot-write", path, `cannot be written (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

/**
 * Replaces the file with what `fill` writes, through `<path>.tmp` (created 0600) and a rename. Only inside
 * withAuthLock. A StoreError from `fill` comes out as it is; any other error is `cannot-write`. The old file stays as
 * it was on every failure, and no `.tmp` is left. `beforeRename` gets the written temporary file, as in writeJsonFile.
 */
export function replaceFileLocked(path: string, fill: (write: (bytes: Uint8Array) => void) => void, beforeRename?: (tmp: string) => void): void {
  if (!held) throw new Error("replaceFileLocked must run inside withAuthLock");
  if (dirname(path) !== dirname(held)) throw new Error("replaceFileLocked: the file is not in the locked folder");
  const tmp = `${path}.tmp`;
  const fail = (e: unknown) => new StoreError("cannot-write", path, `cannot be written (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  let fd: number | undefined;
  try {
    rmSync(tmp, { force: true });
    fd = openSync(tmp, "wx", 0o600);
    fchmodSync(fd, 0o600); // the umask must not decide the mode
    const out = fd;
    fill((bytes) => {
      let off = 0;
      while (off < bytes.length) off += writeSync(out, bytes, off, bytes.length - off);
    });
    closeSync(fd);
    fd = undefined;
    beforeRename?.(tmp);
    if (!lockHeldByUs(held)) throw new StoreError("locked", held, "was taken over while writing; try again");
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // nothing more to do
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
    if (e instanceof StoreError) throw e;
    throw fail(e);
  }
}

export interface AppendFile {
  /** Appends one line (no newline in it); a cut-off last line in the file is first ended with a newline. */
  append(line: string): void;
  close(): void;
}

/**
 * Opens a file for appending (created or set to 0600), only inside withAuthLock. Checks what can fail before the caller
 * changes anything: the path must be a regular file or missing, and the lock must still be ours.
 */
export function openAppendLocked(path: string): AppendFile {
  if (!held) throw new Error("openAppendLocked must run inside withAuthLock");
  if (dirname(path) !== dirname(held)) throw new Error("openAppendLocked: the file is not in the locked folder");
  const fail = (e: unknown) => new StoreError("cannot-write", path, `cannot be written (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  const notFile = () => Object.assign(new Error("not a regular file"), { code: "ENOTSUP" });
  let fd: number | undefined;
  try {
    try {
      if (!lstatSync(path).isFile()) throw notFile();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    fd = openSync(path, "a+", 0o600);
    if (!fstatSync(fd).isFile()) throw notFile();
    fchmodSync(fd, 0o600);
    if (!lockHeldByUs(held)) throw new StoreError("locked", held, "was taken over while writing; try again");
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    if (e instanceof StoreError) throw e;
    throw fail(e);
  }
  const open = fd;
  let closed = false;
  return {
    append(line) {
      if (closed) throw fail({ code: "EBADF" });
      if (line.includes("\n")) throw new Error("append: a line must not hold a newline");
      try {
        // looked at for every line: another handle may have left a cut-off line since this one was opened
        let needsBreak = false;
        const size = fstatSync(open).size;
        if (size > 0) {
          const last = Buffer.alloc(1);
          readSync(open, last, 0, 1, size - 1);
          needsBreak = last[0] !== 0x0a;
        }
        const buf = Buffer.from((needsBreak ? "\n" : "") + line + "\n", "utf8");
        let off = 0;
        while (off < buf.length) off += writeSync(open, buf, off, buf.length - off);
      } catch (e) {
        throw fail(e);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        closeSync(open);
      } catch {
        // nothing more to do
      }
    },
  };
}
