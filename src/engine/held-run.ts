// Linux only (bubblewrap): the files of a run that the server alone writes, while a sandboxed step of that run works.
//
// A read-only bind mount protects a file only while the file is not replaced: when the server renames a new file over it,
// the kernel drops the mount inside the sandbox and the step could write it. So while a step is held, `saveRun` writes
// run.json in place. And bwrap cannot mount over a file that does not exist yet (macOS denies it by name): what of these
// appears during a step, and the server did not make, is removed as soon as the step ends.
//
// Writing in place can stop halfway (a full disk, a killed server). So the whole new text is first saved as a recovery copy
// in `<data>/sandbox-guard`, which no step can write, and put back before the run is read again (#1657).
//
// This file has no heavy imports: state.ts uses it.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Names in a run folder that only the server makes and that may be missing when a step starts. */
export const SERVER_ONLY_LATE = ["skill-lock.json", "evidence.json", "evidence.diff", "evidence.incomplete", "context.json", "context.attempt", "context", "delivery", "reference"] as const;

/** Markers that only lower what is trusted: a later start does not remove them (the server may have made one after a crash). */
const KEPT_AT_RESUME = new Set(["evidence.incomplete"]);

interface Held {
  steps: number;
  absent: Set<string>;
  made: Set<string>;
  data: string;
}

const held = new Map<string, Held>();

const there = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const keyOf = (runDir: string): string => createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 32);
const journalFile = (runDir: string, data: string): string => join(data, "sandbox-guard", `${keyOf(runDir)}.json`);

const COPY_SUFFIX = ".run.json";
/** The recovery copy of a run.json: a header line `{v, runDir, base}`, then the text exactly as it is written. */
export const heldCopyFile = (runDir: string, data: string): string => join(data, "sandbox-guard", `${keyOf(runDir)}${COPY_SUFFIX}`);

const sha = (text: Buffer): string => createHash("sha256").update(text).digest("hex");

/** Makes a rename or a removal in a folder durable. A file system that cannot sync a folder is left as it is. */
function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (e) {
    if (!["EISDIR", "EPERM", "EINVAL", "ENOTSUP", "EBADF"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Writes a new file beside `file`, syncs it and renames it over `file`, durably. The old file stays whole on any failure. */
function publish(file: string, parts: (string | Buffer)[], mode: number): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      for (const p of parts) writeFileSync(fd, p);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, file);
    syncDir(dirname(file));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Removes a recovery copy. One that cannot be removed does no harm: it is put back only over a run.json it still fits. */
function removeCopy(file: string): void {
  try {
    rmSync(file, { force: true });
    syncDir(dirname(file));
  } catch {
    // tried again when it is read next
  }
}

/** Saves the whole new run.json of a held run before the file is overwritten. Throws when it cannot: run.json is then left alone. */
export function saveHeldCopy(runDir: string, text: string): void {
  const dir = resolve(runDir);
  const h = held.get(dir);
  if (!h) throw new Error("the run is not held");
  const header = JSON.stringify({ v: 1, runDir: dir, base: sha(readFileSync(join(dir, "run.json"))) });
  syncDir(h.data); // the sandbox-guard folder itself, when it is new
  publish(heldCopyFile(dir, h.data), [`${header}\n`, text], 0o600);
}

/** The copy has done its work: run.json holds the text. Never throws. */
export function dropHeldCopy(runDir: string): void {
  const h = held.get(resolve(runDir));
  if (h) removeCopy(heldCopyFile(runDir, h.data));
}

export function hasHeldCopy(runDir: string, data: string): boolean {
  try {
    return there(heldCopyFile(runDir, data));
  } catch {
    return false;
  }
}

/** A copy that is a plain file with a valid header and a whole JSON object as text. Throws when it cannot be read. */
function readCopy(file: string): { runDir: string; base: string; text: Buffer } | undefined {
  if (!lstatSync(file).isFile()) return undefined;
  const all = readFileSync(file);
  const end = all.indexOf("\n");
  if (end < 0) return undefined;
  const header: unknown = parseJson(all.subarray(0, end));
  const text = all.subarray(end + 1);
  if (!isObject(header) || header.v !== 1 || typeof header.runDir !== "string" || typeof header.base !== "string") return undefined;
  return isObject(parseJson(text)) ? { runDir: header.runDir, base: header.base, text } : undefined;
}

function parseJson(text: Buffer): unknown {
  try {
    return JSON.parse(text.toString("utf8"));
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Puts a leftover recovery copy back as run.json; true when it did. Only over a run.json that is damaged, or still the one the
 * cut-off save started from: any other whole run.json is newer (another save, also by an older version) and stays. Not while
 * this process holds the run. A failed write keeps the copy. Never throws.
 */
export function restoreHeldCopy(runDir: string, data: string): boolean {
  const dir = resolve(runDir);
  if (held.has(dir)) return false;
  try {
    const file = heldCopyFile(dir, data);
    if (!there(file)) return false;
    const copy = readCopy(file);
    const target = join(dir, "run.json");
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (copy?.runDir !== dir || !st?.isFile()) {
      removeCopy(file);
      return false;
    }
    const now = readFileSync(target);
    if (isObject(parseJson(now)) && sha(now) !== copy.base) {
      removeCopy(file);
      return false;
    }
    publish(target, [copy.text], st.mode & 0o777);
    removeCopy(file);
    return true;
  } catch {
    return false;
  }
}

/** The run folders that have a recovery copy. Never throws. */
export function heldCopyRunDirs(data: string): string[] {
  const guard = join(data, "sandbox-guard");
  let names: string[];
  try {
    names = readdirSync(guard).filter((n) => n.endsWith(COPY_SUFFIX));
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      const dir = readCopy(join(guard, n))?.runDir;
      return dir !== undefined && `${keyOf(dir)}${COPY_SUFFIX}` === n ? [dir] : [];
    } catch {
      return [];
    }
  });
}

/** Is a sandboxed step of the run in `runDir` working now? */
export const isHeldRunDir = (runDir: string): boolean => held.has(resolve(runDir));

/** The server says it makes this file or folder itself, so it is not removed after the step. */
export function noteServerWrite(path: string): void {
  const p = resolve(path);
  for (const [dir, h] of held) if (p.startsWith(dir + sep)) h.made.add(p.slice(dir.length + 1).split(sep)[0]!);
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
    h = { steps: 0, absent: new Set(SERVER_ONLY_LATE.filter((n) => !there(join(dir, n)))), made: new Set(), data };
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
      restoreHeldCopy(dir, data); // a save that stopped halfway during the step: no mount is left, so it is put back now
      rmSync(journalFile(dir, data), { force: true });
    }
    return removed;
  };
}
