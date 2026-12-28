import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { PROGRAM_NAME } from "./proc-tree.js";
import { compareCodeUnits } from "../code-unit-order.js";

// The time a step spends waiting for a test slot (tools/test-slot) does not count against its time limit.
// test-slot writes one file per wait into a folder of the step (FACTORY_TEST_SLOT_WAIT_DIR): `<startMs>-<pid>.wait`
// while it waits (touched at least every 5 s), renamed to `.done` when the wait ends. The engine reads only names and mtimes.
// tools/area-lock writes `<startMs>-<pid>.lockwait` (ms waited for a lock of another run) there too: working time leaves it out.
// This module imports nothing from engine/ (short-env.ts reaches it).

/** The folder of a run that holds one folder of waits per step visit. */
export const SLOT_WAITS_DIR = "slot-waits";
/** A `.wait` file not touched for this long belongs to a process that is gone: it counts up to its last touch. */
export const WAIT_STALE_MS = 15_000;
/** Newest wait files read per step. */
const MAX_FILES = 1000;
/** While a wait is open the time left does not shrink, so the next look is at least this far away. */
const OPEN_FLOOR_MS = 1000;

const NAME = /^(\d+)-\d+(-pause)?\.(wait|done)$/;

/** The folder of one step visit in `<runDir>/slot-waits`, named after the step's log file. */
export function slotWaitDirOf(runDir: string, logFile: string): string {
  return join(runDir, SLOT_WAITS_DIR, basename(logFile).replace(/\.log$/, ""));
}

/** The file in that folder where test-slot keeps processes it could not stop (FACTORY_TEST_SLOT_TRACK_FILE). */
export const TRACK_FILE_NAME = "tests.procs";
/** What test-slot writes about the processes the tests left behind: `<startMs>-<pid>.leftovers`. */
const LEFTOVERS_NAME = /^\d+-\d+\.leftovers$/;
const MAX_LEFTOVERS = { files: 100, bytes: 64 * 1024, programs: 10 };

/** The processes the tests of one step left behind, summed over its test runs. */
export interface Leftovers {
  stopped: number;
  /** Left running: shared build daemons and what runs under them. */
  kept: number;
  /** Program names only (never arguments), at most 10. */
  programs: string[];
  /** How many of `stopped` were stopped at the time limit of a test run. */
  atLimit?: number;
  /** At least one test run could not be checked completely: 0 stopped does not mean that nothing was left. */
  unchecked?: true;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** The reports in `dir` summed up; undefined when there is no valid one. Links, big files and bad content are skipped. Never throws. */
export function readLeftovers(dir: string): Leftovers | undefined {
  let names: string[];
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    names = readdirSync(dir).filter((n) => LEFTOVERS_NAME.test(n)).sort().slice(0, MAX_LEFTOVERS.files);
  } catch {
    return undefined;
  }
  let reports = 0;
  let stopped = 0;
  let kept = 0;
  let atLimit = 0;
  let unchecked = false;
  const programs = new Set<string>();
  for (const name of names) {
    try {
      const file = join(dir, name);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_LEFTOVERS.bytes) continue;
      const r = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; stopped?: unknown; kept?: unknown; atLimit?: unknown; unchecked?: unknown } | null;
      if (r?.version !== 1 || !Array.isArray(r.stopped) || !isCount(r.kept)) continue;
      const list = r.stopped as ({ program?: unknown; ageSec?: unknown } | null)[];
      if (!list.every((p) => typeof p?.program === "string" && PROGRAM_NAME.test(p.program) && isCount(p.ageSec))) continue;
      reports++;
      stopped += list.length;
      kept += r.kept;
      if (r.atLimit === true) atLimit += list.length;
      if (r.unchecked === true) unchecked = true;
      for (const p of list) programs.add(p!.program as string);
    } catch {
      // not a report
    }
  }
  if (!reports) return undefined;
  return { stopped, kept, programs: [...programs].sort(compareCodeUnits).slice(0, MAX_LEFTOVERS.programs), ...(atLimit ? { atLimit } : {}), ...(unchecked ? { unchecked: true as const } : {}) };
}

/** Removes the reports once the step's record holds them, so a later visit with the same folder does not count them again. */
export function removeLeftovers(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const n of readdirSync(dir)) if (LEFTOVERS_NAME.test(n)) rmSync(join(dir, n), { recursive: true, force: true });
  } catch {
    // nothing to remove
  }
}

/** What tools/area-lock writes while it waits for a lock of another run: `<startMs>-<pid>.lockwait`, the ms waited so far. */
const LOCK_WAIT_NAME = /^(\d+)-\d+\.lockwait$/;
const LOCK_WAIT_TMP = /^\d+-\d+\.lockwait\.tmp$/;
const LOCK_WAIT_CONTENT = /^\d{1,10}\n$/;
const MAX_LOCK_WAIT_FILES = 100;
const MAX_LOCK_WAIT_BYTES = 32;

/**
 * The time (ms) a step waited for locks of other runs, summed over its records; undefined when there is no valid one. Never throws.
 * A record says the wait began at the start in its name and has lasted `ms` since. With a `window` (the visit: start and end,
 * epoch ms) only the part of each wait inside it counts, so a wait that began before the visit does not count for it.
 * That holds also when a process that outlived a restart wrote the record again.
 */
export function readLockWaits(dir: string, window?: { from: number; to: number }): number | undefined {
  let names: string[];
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    names = readdirSync(dir).filter((n) => LOCK_WAIT_NAME.test(n)).sort(compareCodeUnits).slice(0, MAX_LOCK_WAIT_FILES);
  } catch {
    return undefined;
  }
  let total = 0;
  for (const name of names) {
    try {
      const file = join(dir, name);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_LOCK_WAIT_BYTES) continue;
      const text = readFileSync(file, "utf8");
      if (!LOCK_WAIT_CONTENT.test(text)) continue;
      const ms = Number.parseInt(text, 10);
      if (!Number.isSafeInteger(ms) || ms <= 0) continue;
      if (!window) {
        total += ms;
        continue;
      }
      const began = Number(LOCK_WAIT_NAME.exec(name)?.[1]);
      if (!Number.isSafeInteger(began)) continue;
      total += Math.max(0, Math.min(began + ms, window.to) - Math.max(began, window.from));
    } catch {
      // not a record
    }
  }
  return total > 0 ? total : undefined;
}

/**
 * The lock wait a step record keeps: the records of `dir`, at most the step's duration; undefined when there is none.
 * With `startedAtMs` only the part of a wait after the visit began counts. Never throws.
 */
export function lockWaitForRecord(dir: string, durationMs: number, startedAtMs?: number): number | undefined {
  const ms = readLockWaits(dir, startedAtMs === undefined ? undefined : { from: startedAtMs, to: startedAtMs + durationMs });
  return ms === undefined ? undefined : Math.min(ms, durationMs);
}

/** Removes the lock wait records (and half-written ones) of a visit. Never throws. */
export function removeLockWaits(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const n of readdirSync(dir)) if (LOCK_WAIT_NAME.test(n) || LOCK_WAIT_TMP.test(n)) rmSync(join(dir, n), { recursive: true, force: true });
  } catch {
    // nothing to remove
  }
}

/** The log line of a step that waited for a lock of another run. */
export function lockWaitLine(ms: number): string {
  return "waited " + slotWaitText(ms) + " for a lock";
}

/**
 * The test runs of one step visit, one word per line: `full`, `below` (quick or failed-first tests), `reused` (an earlier pass) or `alone` (one test file, by the time budget). `over` (a file run alone that went over its time budget) is no run of its own (#2015).
 * test-slot and the test steps of the flows append to it.
 */
export const TEST_RUNS_FILE = "test-runs";
/** Made by test-slot when it could not add its line: the counts of the visit are then not complete. */
export const TEST_RUNS_MISSING_FILE = "test-runs.missing";
/**
 * The shared pending marker of older test-slot versions, still read as a marker. test-slot now also makes it, with
 * TEST_RUNS_LEGACY_CONTENT, so that an older Foundry (after a rollback) never takes a step's counts as complete; it never
 * removes it. With that content it is no marker here: the own files of the commands tell.
 */
export const TEST_RUNS_PENDING_FILE = "test-runs.pending";
/** See tools/test-slot, which writes this content. */
export const TEST_RUNS_LEGACY_CONTENT = "see test-runs.*.pending\n";
/**
 * test-slot's own pending marker, `test-runs.<startMs>-<pid>.pending`: written before a test command starts and removed once
 * its line is in; left behind, the record is not known. One per command, so commands running at the same time in one folder
 * never remove each other's (see tools/test-slot, which writes this name).
 */
export const TEST_RUNS_PENDING_NAME = /^test-runs\.\d+-\d+\.pending$/;
/** A marker of one writer that could not add its line (`test-runs.over-<pid>-<time>.missing`, tools/test-budget.mjs; #2015). */
const TEST_RUNS_OWN_MISSING = /^test-runs\.[\w-]+\.missing$/;
const TEST_RUN_MARKERS = [TEST_RUNS_MISSING_FILE, TEST_RUNS_PENDING_FILE];
/** True for a file name that says the test run record is not complete. */
export function isTestRunMarker(name: string): boolean {
  return TEST_RUN_MARKERS.includes(name) || TEST_RUNS_PENDING_NAME.test(name) || TEST_RUNS_OWN_MISSING.test(name);
}
/** The marker names in `dir`. Throws when the folder cannot be listed. */
const testRunMarkers = (dir: string): string[] => readdirSync(dir).filter((n) => isTestRunMarker(n));
/** True when this marker file says the record is not complete. Throws when it cannot be read. */
function saysIncomplete(dir: string, name: string): boolean {
  if (name !== TEST_RUNS_PENDING_FILE) return true;
  const file = join(dir, name);
  const st = lstatSync(file);
  return !st.isFile() || st.size !== TEST_RUNS_LEGACY_CONTENT.length || readFileSync(file, "utf8") !== TEST_RUNS_LEGACY_CONTENT;
}
/** Also `stopped` (tools/test-silence): an attempt the watchdog stopped for silence. It is no test run; the monitor reads it as a stop sign. */
const TEST_RUN_KINDS = ["full", "below", "reused", "alone", "stopped", "over"] as const;
export type TestRuns = Partial<Record<(typeof TEST_RUN_KINDS)[number], number>>;

/**
 * The test runs recorded in `dir`; `{}` when there were none. Undefined when that cannot be told (no folder, an unreadable,
 * linked or too big file, a line that could not be written): never read that as zero. Never throws.
 */
export function readTestRuns(dir: string): TestRuns | undefined {
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    if (testRunMarkers(dir).some((n) => saysIncomplete(dir, n))) return undefined;
    const file = join(dir, TEST_RUNS_FILE);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return {};
    if (!st.isFile() || st.size > MAX_LEFTOVERS.bytes) return undefined;
    const lines = readFileSync(file, "utf8").split("\n");
    const out: TestRuns = {};
    for (const kind of TEST_RUN_KINDS) {
      const n = lines.filter((l) => l === kind).length;
      if (n) out[kind] = n;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** Removes the test run records once the step's record holds them (see removeLeftovers). */
export function removeTestRuns(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const n of [TEST_RUNS_FILE, ...testRunMarkers(dir)]) rmSync(join(dir, n), { recursive: true, force: true });
  } catch {
    // nothing to remove
  }
}

/**
 * True when a folder of this run that no history record names (a step that did not finish before the run stopped, or a
 * parallel sibling whose record was lost) holds test run records, or cannot be looked into. The totals of such a run are
 * then not known. `known` are the log files of the history. Never throws.
 */
export function unrecordedTestRuns(runDir: string, known: string[]): boolean {
  const root = join(runDir, SLOT_WAITS_DIR);
  const named = new Set(known.map((l) => basename(l).replace(/\.log$/, "")));
  try {
    return readdirSync(root).some((n) => !named.has(n) && holdsTestRuns(join(root, n)));
  } catch (e) {
    return !isNoFolder(e);
  }
}

/** Nothing there, or not a folder: there are no records. Any other error means they cannot be inspected. */
function isNoFolder(e: unknown): boolean {
  const code = e instanceof Error && "code" in e ? e.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

function holdsTestRuns(dir: string): boolean {
  try {
    return readdirSync(dir).some((f) => f === TEST_RUNS_FILE || (isTestRunMarker(f) && saysIncomplete(dir, f)));
  } catch (e) {
    return !isNoFolder(e);
  }
}

/**
 * Empties the folder for a new try of a step. The reports and test run records of earlier tries (retries, other models) and
 * the track file stay: they belong to the same step visit. A link or a file in the folder's place is removed.
 */
export function clearForNewTry(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) return rmSync(dir, { force: true });
  for (const n of readdirSync(dir)) {
    const path = join(dir, n);
    const keep = n === TRACK_FILE_NAME || n === TEST_RUNS_FILE || isTestRunMarker(n) ||LEFTOVERS_NAME.test(n) || LOCK_WAIT_NAME.test(n);
    if (keep && lstatSync(path).isFile()) continue;
    rmSync(path, { recursive: true, force: true });
  }
}

/** The log line of a step whose test runs cannot be checked for processes they leave behind. */
export const uncheckedLeftoversLine = (why: string): string => `processes the tests leave behind are not checked: ${why}`;

export interface SlotWaitWatch {
  dir: string;
  /** The most time that can be left out of the limit. */
  maxExtraMs: number;
}

export interface SlotWait {
  from: number;
  to: number;
  /** Still waiting as far as can be told (a fresh `.wait` file). */
  open: boolean;
  /** "slot": waiting for a test slot; "pause": a test run paused while the machine is overloaded (`<startMs>-<pid>-pause.wait|done`). */
  kind: "slot" | "pause";
}

/** `nextCheckMs` 0 = the time is up. */
export interface SlotClock {
  nextCheckMs: number;
  /** Union of all spans (waits and pauses). */
  waitedMs: number;
  countedMs: number;
  /** Union of the pause spans only. */
  pausedMs: number;
}

/** The longest time that is left out of a step's limit: FACTORY_TEST_SLOT_WAIT_SEC (digits only), default 21600 s, the longest wait of tools/test-slot. */
export function slotWaitLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.FACTORY_TEST_SLOT_WAIT_SEC;
  return (/^\d+$/.test(v ?? "") ? Number(v) : 21_600) * 1000;
}

/**
 * The waits recorded in `dir`: plain files named `<startMs>-<pid>.wait|done`, the newest 1000. Never throws.
 * A `.wait` file that is renamed to `.done` between the listing and the look at it is found under its new name,
 * so the interval is never lost. `afterList` is called between the two (for tests).
 */
export function readSlotWaits(dir: string, now: number, afterList?: () => void): SlotWait[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  afterList?.();
  const ids = new Map<string, { start: number; kind: SlotWait["kind"]; listed: Set<string> }>();
  for (const n of names) {
    const m = NAME.exec(n);
    if (!m) continue;
    const id = n.slice(0, n.lastIndexOf("."));
    const hit = ids.get(id) ?? { start: Number(m[1]), kind: m[2] ? ("pause" as const) : ("slot" as const), listed: new Set<string>() };
    hit.listed.add(m[3]!);
    ids.set(id, hit);
  }
  const newest = [...ids.entries()].sort((a, b) => b[1].start - a[1].start).slice(0, MAX_FILES);
  const out: SlotWait[] = [];
  for (const [id, { start, kind, listed }] of newest) {
    // done first: it is the final name; a listed `.wait` may have become `.done` by now
    const tries = listed.has("done") ? ["done"] : ["wait", "done"];
    for (const ext of tries) {
      let mtime: number;
      try {
        const st = lstatSync(join(dir, `${id}.${ext}`));
        if (!st.isFile()) continue;
        mtime = st.mtimeMs;
      } catch {
        continue;
      }
      const open = ext === "wait" && now - mtime <= WAIT_STALE_MS;
      out.push({ from: start, to: open ? now : mtime, open, kind });
      break;
    }
  }
  return out;
}

/**
 * Pure. How much of the waits counts and when the step must be looked at again.
 * The time left is `began + limit + counted − now`, counted being the union of the waits (clipped to the life of the
 * process and to now) up to `maxExtraMs`. The next look is never later than the hard end `began + limit + maxExtra`.
 */
export function slotClock(waits: SlotWait[], o: { began: number; limitMs: number; maxExtraMs: number; now: number }): SlotClock {
  const unionMs = (list: SlotWait[]) => {
    const spans = list
      .map((w) => [Math.max(w.from, o.began), Math.min(w.to, o.now)] as const)
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0]);
    let total = 0;
    let end = -Infinity;
    for (const [a, b] of spans) {
      if (b <= end) continue;
      total += b - Math.max(a, end);
      end = b;
    }
    return total;
  };
  const waitedMs = unionMs(waits);
  const pausedMs = unionMs(waits.filter((w) => w.kind === "pause"));
  const countedMs = Math.max(0, Math.min(waitedMs, o.maxExtraMs));
  const left = o.began + o.limitMs + countedMs - o.now;
  const hardLeft = o.began + o.limitMs + o.maxExtraMs - o.now;
  if (left <= 0 || hardLeft <= 0) return { nextCheckMs: 0, waitedMs, countedMs, pausedMs };
  const next = waits.some((w) => w.open) ? Math.max(left, OPEN_FLOOR_MS) : left;
  return { nextCheckMs: Math.min(next, hardLeft), waitedMs, countedMs, pausedMs };
}

/** "40 s", "18 min". */
export function slotWaitText(ms: number): string {
  return ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

/**
 * The error of a step that ended on its time limit. Without a wait or a pause it is exactly `timed out`.
 * `waitedMs` is the time waited for a test slot; `pausedMs` the time test runs were paused.
 */
export function timedOutError(w?: { waitedMs: number; countedMs: number; capped?: boolean; pausedMs?: number }): string {
  const paused = w?.pausedMs ?? 0;
  if (!w || (w.waitedMs <= 0 && paused <= 0)) return "timed out";
  const tail = w.capped ? `more than the ${slotWaitText(w.countedMs)} that can be left out` : "which did not count";
  const parts = [...(w.waitedMs > 0 ? [waitedLine(w.waitedMs)] : []), ...(paused > 0 ? [pausedLine(paused)] : [])];
  return `timed out (${parts.join(" and ")}, ${tail})`;
}

/** The text the step log and the run page show. */
export function waitedLine(ms: number): string {
  return `waited ${slotWaitText(ms)} for a test slot`;
}

/** "paused 3 min while the machine was overloaded". */
export function pausedLine(ms: number): string {
  return `paused ${slotWaitText(ms)} while the machine was overloaded`;
}

/** Calls `each` for the wait files under `<runDir>/slot-waits/*` (at most 5000). A file that is gone meanwhile is skipped. Never throws. */
function eachWaitFile(runDir: string, each: (name: string, path: string) => void): void {
  let seen = 0;
  const root = join(runDir, SLOT_WAITS_DIR);
  try {
    for (const d of readdirSync(root)) {
      let files: string[];
      try {
        files = readdirSync(join(root, d));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!NAME.test(f) || ++seen > 5000) continue;
        try {
          each(f, join(root, d, f));
        } catch {
          // renamed or removed meanwhile
        }
      }
    }
  } catch {
    // no folder
  }
}

/** The earliest start (ms) of a fresh pause record (`*-pause.wait`, touched within `WAIT_STALE_MS`) of the run; undefined when none. Never throws. */
export function pausedSince(runDir: string, now: number): number | undefined {
  let since: number | undefined;
  eachWaitFile(runDir, (name, path) => {
    const m = NAME.exec(name);
    if (!m?.[2] || m[3] !== "wait") return;
    const st = lstatSync(path);
    if (!st.isFile() || now - st.mtimeMs > WAIT_STALE_MS) return;
    const start = Number(m[1]);
    since = since === undefined ? start : Math.min(since, start);
  });
  return since;
}

/** The newest time any wait file under `<runDir>/slot-waits` was touched (ms), 0 when there is none. Never throws. */
export function newestSlotWait(runDir: string): number {
  let newest = 0;
  eachWaitFile(runDir, (_name, path) => {
    const st = lstatSync(path);
    if (st.isFile()) newest = Math.max(newest, st.mtimeMs);
  });
  return newest;
}
