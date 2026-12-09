import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { factoryHome } from "../flow/load.js";
import { acquireLock, releaseLock } from "../home-migrate.js";
// Types only: detectors.ts imports queue/watcher.ts, which imports the repair log, which imports this file.
import type { Detector } from "./detectors.js";
import { isRepairName, repairClassOf, type RepairName } from "./repairs.js";

/**
 * How often in a row the repair of one thing (its subject) failed, in monitor-repair-state.json. It is kept apart from the
 * repair log: the log rotates, and lost history must never look like a repair that succeeded. Only a success that was
 * recorded here ends a run of failures. A log line that could not be counted here is flagged `uncounted` and is counted
 * by the monitor at its next check (see reconcileRepairs).
 */

export const REPAIR_FAILED = "repair-failed";
/** At most this many subjects are kept. Above it, the oldest subjects that failed once (and have no success) go first. */
export const MAX_SUBJECTS = 500;
const MAX_SHOWN = 5;
const MAX_KEYS = 20;
const LOCK_WAIT_MS = 500;
const PREFIX = `${REPAIR_FAILED}|`;

export interface RepairFailure {
  at: string;
  repair: RepairName;
  what: string;
  where: string;
}

export interface RepairSubject {
  /** The hash of the thing being repaired. */
  subject: string;
  /** Failures in a row, since the newest success. */
  fails: number;
  /** The newest failures (at most 5), oldest first. */
  failures: RepairFailure[];
  /** When a repair of this thing last succeeded. */
  done?: string;
  /** The newest time of a counted occurrence. */
  updated: string;
  /** The newest occurrences that were counted (`<key>|<result>`), so a repeated report counts once. */
  keys: string[];
}

/** One occurrence to count: the subject and the occurrence are hashes, as in the repair log. */
export interface Counted extends RepairFailure {
  subject: string;
  result: "done" | "failed";
  key: string;
}

export const repairStateFile = (dir = process.env.FACTORY_HOME ?? factoryHome()): string => join(dir, "monitor-repair-state.json");

const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const failureShape = (x: unknown, repairOk: (r: unknown) => boolean): x is RepairFailure => {
  const f = x as RepairFailure | null;
  return !!f && isTime(f.at) && repairOk(f.repair) && typeof f.what === "string" && typeof f.where === "string";
};
const subjectShape = (x: unknown, repairOk: (r: unknown) => boolean): x is RepairSubject => {
  const s = x as RepairSubject | null;
  return !!s && typeof s.subject === "string" && /^[0-9a-f]{16}$/.test(s.subject) && Number.isInteger(s.fails) && s.fails >= 0
    && Array.isArray(s.failures) && s.failures.every((f) => failureShape(f, repairOk)) && (s.done === undefined || isTime(s.done)) && isTime(s.updated)
    && Array.isArray(s.keys) && s.keys.every((k) => typeof k === "string");
};
const isSubject = (x: unknown): x is RepairSubject => subjectShape(x, isRepairName);
/**
 * A subject that only a newer version can read (it has a repair name this version does not know). This version does not
 * use it, but it keeps it as it is when it writes the file: an older process running beside a newer one must not delete it.
 */
const isNewerSubject = (x: unknown): x is { subject: string } => !isSubject(x) && subjectShape(x, (r) => typeof r === "string");

/** "missing" and "broken" (not understood) can be written over; "unreadable" is left alone. */
function load(file: string): { subjects: RepairSubject[]; newer: { subject: string }[] } | "missing" | "broken" | "unreadable" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  try {
    const d = JSON.parse(text) as { subjects?: unknown };
    if (!Array.isArray(d.subjects)) return "broken";
    return { subjects: d.subjects.filter(isSubject), newer: d.subjects.filter(isNewerSubject) };
  } catch {
    return "broken";
  }
}

/** The stored subjects; none when the file is missing or cannot be read. Never throws. */
export function readRepairSubjects(file = repairStateFile()): RepairSubject[] {
  const d = load(file);
  return typeof d === "string" ? [] : d.subjects;
}

/** How many failures in a row make a finding: one for a repair that asks first, else `min`. */
const inARow = (s: RepairSubject, min: number): number => (repairClassOf(s.failures.at(-1)?.repair) === "ask" ? 1 : min);

/**
 * Above the limit, the oldest subjects that are not findings (too few failures, no success) go first. Findings, and
 * successes, are never dropped: a success is what ends a finding, so the list may stay above the limit.
 */
function capped(list: RepairSubject[]): RepairSubject[] {
  if (list.length <= MAX_SUBJECTS) return list;
  const drop = new Set(list.filter((s) => s.done === undefined && s.fails < inARow(s, 2))
    .sort((a, b) => Date.parse(a.updated) - Date.parse(b.updated))
    .slice(0, list.length - MAX_SUBJECTS));
  return list.filter((s) => !drop.has(s));
}

/**
 * Counts one occurrence into the list (pure). Undefined when it was counted already. `reconcile`: the occurrence comes from
 * the log, after a state that could not be written. Then it is counted only where it is not history the state already has:
 * a failure older than a counted success is not counted, and a success older than the newest counted occurrence is not.
 */
function applyOne(list: RepairSubject[], r: Counted, reconcile: boolean): RepairSubject[] | undefined {
  const have = list.find((s) => s.subject === r.subject);
  const cur: RepairSubject = have ?? { subject: r.subject, fails: 0, failures: [], updated: r.at, keys: [] };
  const seen = `${r.key}|${r.result}`;
  if (cur.keys.includes(seen)) return undefined;
  const at = Date.parse(r.at);
  if (reconcile && r.result === "failed" && cur.done !== undefined && at < Date.parse(cur.done)) return undefined;
  if (reconcile && r.result === "done" && at < Date.parse(cur.updated)) return undefined;
  const updated = at > Date.parse(cur.updated) ? r.at : cur.updated;
  const keys = [...cur.keys, seen].slice(-MAX_KEYS);
  const next: RepairSubject = r.result === "done"
    ? { subject: r.subject, fails: 0, failures: [], done: r.at, updated, keys }
    : { ...cur, fails: cur.fails + 1, failures: [...cur.failures, { at: r.at, repair: r.repair, what: r.what, where: r.where }].slice(-MAX_SHOWN), updated, keys };
  return [...list.filter((s) => s.subject !== r.subject), next];
}

/**
 * Reads the state under its lock, applies `change` and writes the result (only when `change` gives a list). True when the
 * state is as the change left it; false when it could not be read or written, and then nothing was changed. Never throws.
 */
function mutate(file: string, onError: ((msg: string) => void) | undefined, change: (list: RepairSubject[]) => RepairSubject[] | undefined): boolean {
  const lock = join(dirname(file), "monitor-repair-state.lock");
  const failed = (): false => {
    try {
      onError?.("the repair state could not be written");
    } catch {
      // the repair goes on
    }
    return false;
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (!acquireLock(lock, LOCK_WAIT_MS)) return failed();
    try {
      const d = load(file);
      if (d === "unreadable") return failed();
      if (d === "broken") renameSync(file, `${file}.broken`);
      const loaded = typeof d === "string" ? { subjects: [], newer: [] } : d;
      const next = change(loaded.subjects);
      if (next) {
        // The newer entries go back as they were, unless this version now holds the same subject.
        const mine = new Set(next.map((s) => s.subject));
        const kept = loaded.newer.filter((s) => !mine.has(s.subject));
        const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          writeFileSync(tmp, JSON.stringify({ version: 1, subjects: [...capped(next), ...kept] }), { mode: 0o600 });
          renameSync(tmp, file);
        } finally {
          rmSync(tmp, { force: true });
        }
      }
      return true;
    } finally {
      releaseLock(lock);
    }
  } catch {
    return failed();
  }
}

/** Counts one result of a repair. False when the state could not be written (the log line is then flagged). Never throws. */
export function countRepair(file: string, r: Counted, onError?: (msg: string) => void): boolean {
  return mutate(file, onError, (list) => applyOne(list, r, false));
}

/**
 * Counts the occurrences that the log holds with `uncounted` (the state could not take them when they were written), in the
 * order they happened. A failure that a later success in the log already ended is not counted. Never throws.
 */
export function reconcileRepairs(
  file: string,
  entries: (RepairFailure & { subject?: string; result: "done" | "failed"; key: string; uncounted?: true })[],
  onError?: (msg: string) => void,
): boolean {
  const successes = entries.filter((e) => e.result === "done" && e.subject !== undefined);
  const todo: Counted[] = entries
    .flatMap((e) => (e.uncounted && e.subject !== undefined && !successes.some((s) => s.subject === e.subject && Date.parse(s.at) > Date.parse(e.at)) ? [{ ...e, subject: e.subject }] : []))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!todo.length) return true;
  return mutate(file, onError, (list) => {
    let out: RepairSubject[] | undefined;
    for (const e of todo) out = applyOne(out ?? list, e, true) ?? out;
    return out;
  });
}

/**
 * Drops the successes that no open repair-failed finding needs any more (the monitor calls this after it saved the findings).
 * Subjects with a failure in a row are kept. Never throws.
 */
export function pruneRepairSubjects(file: string, open: ReadonlySet<string>, onError?: (msg: string) => void): boolean {
  return mutate(file, onError, (list) => {
    const kept = list.filter((s) => s.fails > 0 || open.has(s.subject));
    return kept.length === list.length ? undefined : kept;
  });
}

/** The subjects that have an open repair-failed finding in these findings. */
export const openRepairSubjects = (findings: readonly { detector: string; fingerprint: string; gone: boolean }[]): Set<string> =>
  new Set(findings.filter((f) => f.detector === REPAIR_FAILED && !f.gone && f.fingerprint.startsWith(PREFIX)).map((f) => f.fingerprint.slice(PREFIX.length)));

/** The subjects whose newest `min` or more repairs all failed (one is enough for a repair that asks first). */
export const failedInARow = (subjects: RepairSubject[], min = 2): RepairSubject[] => subjects.filter((s) => s.failures.length > 0 && s.fails >= inARow(s, min));

/** The subjects where a repair succeeded and that have not failed enough since to be a finding: theirs is resolved. */
export const repairedSubjects = (subjects: RepairSubject[]): string[] => subjects.filter((s) => s.done !== undefined && s.fails < inARow(s, 2)).map((s) => s.subject);

/** One finding per thing whose repair failed often enough in a row; a further failure keeps the same fingerprint. */
export const repairFailed: Detector = {
  name: REPAIR_FAILED,
  repair: "ask",
  description: "An automatic repair failed twice in a row for the same thing, or a repair that asks first failed once. The Foundry cannot fix it alone, so it asks you.",
  ask: "Find why this repair keeps failing and change the Foundry so that it succeeds, or so that it says what a person must do.",
  run({ repairs }) {
    return failedInARow(repairs ?? []).map((s) => {
      const newest = s.failures.at(-1)!;
      const where = /^[\w.-]+\/[\w.-]+$/.test(newest.where) ? newest.where : undefined;
      return {
        detector: REPAIR_FAILED,
        fingerprint: `${REPAIR_FAILED}|${s.subject}`,
        severity: "major" as const,
        summary: (repairClassOf(newest.repair) === "ask" ? `${newest.what} (${newest.where}).` : `The repair ${newest.repair} failed ${s.fails} times in a row: ${newest.what} (${newest.where}).`).slice(0, 300),
        evidence: {
          counts: { failed_in_a_row: s.fails },
          times: s.failures.map((f) => f.at).reverse(),
          lines: s.failures.slice(-2).map((f) => `${f.what} (${f.where}): failed`),
          ...(where ? { repos: [where] } : {}),
        },
        about: "foundry" as const,
        ...(where ? { repo: where } : {}),
      };
    });
  },
};
