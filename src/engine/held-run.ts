// Linux only (bubblewrap): the files of a run that the server alone writes, while a sandboxed step of that run works.
//
// A read-only bind mount protects a file only while the file is not replaced: when the server renames a new file over it,
// the kernel drops the mount inside the sandbox and the step could write it. So while a step is held, `saveRun` writes
// run.json in place. And bwrap cannot mount over a file that does not exist yet (macOS denies it by name): what of these
// appears during a step, and the server did not make, is removed as soon as the step ends.
//
// This file has no heavy imports: state.ts uses it.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** Names in a run folder that only the server makes and that may be missing when a step starts. */
export const SERVER_ONLY_LATE = ["skill-lock.json", "evidence.json", "evidence.diff", "evidence.incomplete", "context.json", "context.attempt", "context", "delivery", "reference"] as const;

/** Markers that only lower what is trusted: a later start does not remove them (the server may have made one after a crash). */
const KEPT_AT_RESUME = new Set(["evidence.incomplete"]);

interface Held {
  steps: number;
  absent: Set<string>;
  made: Set<string>;
}

const held = new Map<string, Held>();

const there = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const journalFile = (runDir: string, data: string): string => join(data, "sandbox-guard", `${createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 32)}.json`);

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
    h = { steps: 0, absent: new Set(SERVER_ONLY_LATE.filter((n) => !there(join(dir, n)))), made: new Set() };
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
    }
    return removed;
  };
}
