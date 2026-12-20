// Linux only (bubblewrap): the files of a run that the server alone writes, while a sandboxed step of that run works.
//
// A read-only bind mount protects a file only while the file is not replaced: when the server renames a new file over it,
// the kernel drops the mount inside the sandbox and the step could write it. So while a step is held, `saveRun` writes
// run.json in place, after a recovery copy is committed to `<data>/sandbox-guard/` (#1653). And bwrap cannot mount over a
// file that does not exist yet (macOS denies it by name): what of these appears during a step, and the server did not
// make, is removed as soon as the step ends.
//
// This file has no heavy imports: state.ts uses it.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Names in a run folder that only the server makes and that may be missing when a step starts. */
export const SERVER_ONLY_LATE = ["skill-lock.json", "evidence.json", "evidence.diff", "evidence.incomplete", "context.json", "context.attempt", "context", "delivery", "reference"] as const;

/** Markers that only lower what is trusted: a later start does not remove them (the server may have made one after a crash). */
const KEPT_AT_RESUME = new Set(["evidence.incomplete"]);

interface Held {
  data: string;
  steps: number;
  absent: Set<string>;
  made: Set<string>;
}

const held = new Map<string, Held>();

const there = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const guardBase = (runDir: string, data: string): string => join(data, "sandbox-guard", createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 32));
const journalFile = (runDir: string, data: string): string => `${guardBase(runDir, data)}.json`;

/** Where the recovery copy of a run.json that is being written in place lives: outside the run folder, so no step can write it. */
export const heldRunCopyFile = (runDir: string, data: string): string => `${guardBase(runDir, data)}.run.json`;

/** Is a sandboxed step of the run in `runDir` working now? */
export const isHeldRunDir = (runDir: string): boolean => held.has(resolve(runDir));

/** The server says it makes this file or folder itself, so it is not removed after the step. */
export function noteServerWrite(path: string): void {
  const p = resolve(path);
  for (const [dir, h] of held) if (p.startsWith(dir + sep)) h.made.add(p.slice(dir.length + 1).split(sep)[0]!);
}

/** A write that is not confirmed yet: what run.json held before (base64 of its bytes) and what it gets. */
interface PendingWrite {
  version: 1;
  runDir: string;
  old: string;
  next: string;
}

/** The bytes of a plain file, never through a link and without waiting for a pipe. Undefined when it is not there. */
function readBytes(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error("not a plain file");
    return readFileSync(fd);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Writes into the file itself, so it stays the same file, and flushes it. A link is never followed. `create`: it must be missing. */
function writeRunInPlace(file: string, data: Buffer, create = false): void {
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | (create ? constants.O_CREAT | constants.O_EXCL : 0);
  const fd = openSync(file, flags);
  try {
    for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at, at);
    ftruncateSync(fd, data.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncFolder(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Temporary file, fsync, rename, fsync of the folder: the copy is on disk before run.json is touched. */
function commitCopy(runDir: string, data: string, record: PendingWrite): string {
  const copy = heldRunCopyFile(runDir, data);
  const tmp = `${copy}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, copy);
    syncFolder(dirname(copy));
    // every commit, not only the one that made the folder: the folder's own entry in the data folder must survive a crash
    // too, and holdRunFiles makes the folder before the first commit (#1653 review)
    syncFolder(data);
  } finally {
    rmSync(tmp, { force: true });
  }
  return copy;
}

const dropCopy = (copy: string): void => {
  try {
    rmSync(copy, { force: true });
  } catch {
    // a copy that stays is dropped by the next recovery
  }
};

/**
 * Writes run.json of a held run in place (the sandbox protects the inode), after a recovery copy was committed. Throws when
 * the copy cannot be committed (run.json is then untouched) or the write fails (the copy stays, for `restoreHeldRunCopy`).
 */
export function writeHeldRun(file: string, text: string): void {
  const dir = resolve(dirname(file));
  const h = held.get(dir);
  if (!h) throw new Error("the run is not held");
  const old = readBytes(file) ?? Buffer.alloc(0);
  const copy = commitCopy(dir, h.data, { version: 1, runDir: dir, old: old.toString("base64"), next: text });
  writeRunInPlace(file, Buffer.from(text));
  dropCopy(copy);
}

const BLOCK = 512;

/** Can this block be a prefix of the same block of `next` followed by the rest of the same block of `old`? */
function mixedBlock(now: Buffer, old: Buffer, next: Buffer): boolean {
  let prefix = 0;
  while (prefix < now.length && prefix < next.length && now[prefix] === next[prefix]) prefix++;
  if (prefix === now.length && (now.length === next.length || now.length >= old.length)) return true;
  if (now.length !== old.length) return false;
  let rest = now.length;
  while (rest > 0 && now[rest - 1] === old[rest - 1]) rest--;
  return rest <= prefix;
}

/** Is `now` what an unfinished in-place write of `next` over `old` can leave behind (also reordered blocks or no truncate yet)? */
function torn(now: Buffer, old: Buffer, next: Buffer): boolean {
  if (now.length < Math.min(old.length, next.length) || now.length > Math.max(old.length, next.length)) return false;
  for (let at = 0; at < now.length; at += BLOCK) {
    const block = (b: Buffer) => b.subarray(at, at + BLOCK);
    if (!mixedBlock(block(now), block(old), block(next))) return false;
  }
  return true;
}

const parses = (bytes: Buffer): boolean => {
  try {
    JSON.parse(bytes.toString("utf8"));
    return true;
  } catch {
    return false;
  }
};

function pendingWriteOf(bytes: Buffer): PendingWrite | undefined {
  try {
    const r = JSON.parse(bytes.toString("utf8")) as Partial<PendingWrite> | null;
    return r?.version === 1 && typeof r.runDir === "string" && typeof r.old === "string" && typeof r.next === "string" ? (r as PendingWrite) : undefined;
  } catch {
    return undefined;
  }
}

export type HeldRecovery = "none" | "restored" | "dropped" | "failed";

/**
 * Finishes a write of run.json that was not confirmed: when the file is missing, damaged or a torn mix, the new text is
 * written into it in place. A later whole record wins and the copy is dropped. Never throws; a failed restore keeps the copy.
 */
export function restoreHeldRunCopy(runDir: string, data: string): HeldRecovery {
  try {
    const dir = resolve(runDir);
    const copy = heldRunCopyFile(dir, data);
    const bytes = readBytes(copy);
    if (!bytes) return "none";
    const file = join(dir, "run.json");
    const now = readBytes(file);
    const record = pendingWriteOf(bytes);
    if (record?.runDir !== dir) {
      if (!now || !parses(now)) return "failed";
      dropCopy(copy);
      return "dropped";
    }
    const next = Buffer.from(record.next);
    if (now && parses(now) && !torn(now, Buffer.from(record.old, "base64"), next)) {
      dropCopy(copy);
      return "dropped";
    }
    const written = lstatSync(copy).mtime;
    writeRunInPlace(file, next, now === undefined);
    try {
      utimesSync(file, written, written); // the time of the save that was cut off: it says when the run last worked
    } catch {
      // the content counts
    }
    // a run.json that was made again must be durable in its folder before the copy goes. Also when it was there: an
    // earlier restore may have made it and failed here. A failure keeps the copy
    syncFolder(dir);
    dropCopy(copy);
    return now?.equals(next) ? "dropped" : "restored";
  } catch {
    return "failed";
  }
}

export interface PendingCopies {
  runDirs: string[];
  /** What could not be looked at or used, relative to the data folder: the folder itself or single copies. */
  unreadable: string[];
}

/**
 * The run folders that have a recovery copy, and the copies that cannot be used (#1666): a cut-off write they stand for
 * would go unnoticed. A whole copy whose name does not match its folder is ignored. Never throws.
 */
export function pendingRunCopies(data: string): PendingCopies {
  const out: PendingCopies = { runDirs: [], unreadable: [] };
  let names: string[];
  try {
    names = readdirSync(join(data, "sandbox-guard"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") out.unreadable.push("sandbox-guard");
    return out;
  }
  for (const name of names.filter((n) => /^[0-9a-f]{32}\.run\.json$/.test(n))) {
    const copy = join(data, "sandbox-guard", name);
    try {
      const bytes = readBytes(copy);
      if (!bytes) continue; // gone meanwhile: its write was confirmed
      const runDir = pendingWriteOf(bytes)?.runDir;
      if (runDir === undefined) out.unreadable.push(`sandbox-guard/${name}`);
      else if (heldRunCopyFile(runDir, data) === copy) out.runDirs.push(runDir);
    } catch {
      out.unreadable.push(`sandbox-guard/${name}`);
    }
  }
  return out;
}

/** Removes a file or a folder a step made, also with modes it set to keep us out. A link is removed, never followed. */
function removeForce(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    /* open the folders, then once more */
  }
  const open = (p: string) => {
    if (!lstatSync(p, { throwIfNoEntry: false })?.isDirectory()) return;
    chmodSync(p, 0o700);
    for (const n of readdirSync(p)) open(join(p, n));
  };
  open(path);
  rmSync(path, { recursive: true, force: true });
}

/** Removes the leftovers of a step that was never closed (the server was killed). Call before the run is read further. */
export function sweepHeldRun(runDir: string, data: string): string[] {
  const dir = resolve(runDir);
  if (held.has(dir)) return [];
  restoreHeldRunCopy(dir, data);
  const file = journalFile(dir, data);
  let absent: string[];
  try {
    absent = (JSON.parse(readFileSync(file, "utf8")) as { absent: string[] }).absent;
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const n of SERVER_ONLY_LATE) {
    if (!absent.includes(n) || KEPT_AT_RESUME.has(n) || !there(join(dir, n))) continue;
    removeForce(join(dir, n));
    removed.push(n);
  }
  rmSync(file, { force: true });
  return removed;
}

/**
 * Marks the run as held for one step. The returned function ends it and removes what the step made of the server's files;
 * it gives their names.
 */
export function holdRunFiles(runDir: string, lockDir: string, data: string): () => string[] {
  const dir = resolve(runDir);
  let h = held.get(dir);
  if (!h) {
    sweepHeldRun(dir, data);
    h = { data, steps: 0, absent: new Set(SERVER_ONLY_LATE.filter((n) => !there(join(dir, n)))), made: new Set() };
    mkdirSync(join(data, "sandbox-guard"), { recursive: true, mode: 0o700 });
    writeFileSync(journalFile(dir, data), JSON.stringify({ runDir: dir, absent: [...h.absent] }), { mode: 0o600 });
    held.set(dir, h);
  }
  h.steps++;
  // folders the server fills while the step works: they must exist, so they are mounted read-only
  for (const p of [join(dir, "step-pids"), join(lockDir, ".running")]) {
    try {
      mkdirSync(p, { recursive: true });
    } catch {
      /* a lock folder that cannot be made is not mounted either */
    }
  }
  let open = true;
  return () => {
    if (!open) return [];
    open = false;
    const removed: string[] = [];
    for (const n of h.absent) {
      if (h.made.has(n) || !there(join(dir, n))) continue;
      removeForce(join(dir, n));
      removed.push(n);
    }
    if (--h.steps === 0) {
      held.delete(dir);
      rmSync(journalFile(dir, data), { force: true });
      restoreHeldRunCopy(dir, data);
    }
    return removed;
  };
}
