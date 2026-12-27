// What the `develop-red` check knows about the failing tests of a red merge: the names that the next step, red_develop,
// prints (tools/failing-tests.mjs summary). Pure: plain data in, no file reads.
import type { RunSummary, StepRecord } from "../engine/state.js";

/** Added to red_develop's time limit: the time to stop the step and save its record. */
const SAVE_MARGIN_MS = 10 * 60_000;
/** The time limit assumed when the flow gives red_develop none, so that a stalled run is judged in the end. */
const NO_LIMIT_SEC = 3600;

const MAX_LINE = 1000;
const HEADER = /^\| The failing tests \(from the [A-Za-z ]+\), (\d+) in all:$/;
const ITEM = /^\| {3}- (.+)$/;
const MORE = /^\| {3}… and \d+ more$/;
// The test file at the start of a name: followed by a space or ":" (test log), or "." (JUnit joins classname and name).
const TEST_FILE = /^(\S+?\.(?:test|spec)\.\w+)(?=[\s.:]|$)/;
const PYTEST_FILE = /^(\S+?\.py)::/;

/** The comparison key of one listed failing test: its test file when one can be read, else the text before the first ": ". */
export function failingTestKey(item: string): string | undefined {
  const text = item.trim();
  const file = TEST_FILE.exec(text) ?? PYTEST_FILE.exec(text);
  if (file) return file[1];
  const end = text.indexOf(": ");
  return (end < 0 ? text : text.slice(0, end)).trim() || undefined;
}

/**
 * The keys of the failing tests listed in red_develop's output. Undefined when the summary (the first "| " line) is not a
 * list, the list is empty, it was cut ("… and N more"), or it has not as many items as its first line says (the output
 * stopped halfway): those failing tests are not all known.
 */
export function summaryTestKeys(output: string): ReadonlySet<string> | undefined {
  const lines = output.split("\n").map((l) => l.slice(0, MAX_LINE).replace(/\r$/, ""));
  const start = lines.findIndex((l) => l.startsWith("| "));
  const total = start < 0 ? undefined : HEADER.exec(lines[start] ?? "")?.[1];
  if (total === undefined) return undefined;
  let items = 0;
  const keys = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (MORE.test(line)) return undefined;
    const item = ITEM.exec(line)?.[1];
    if (item === undefined) break;
    items++; // counted before keys are joined: several tests may share a file
    const key = failingTestKey(item);
    if (key) keys.add(key);
  }
  return keys.size && items === Number.parseInt(total, 10) ? keys : undefined;
}

/** The keys of the red test_develop visit at history[index], from the red_develop record right after it. */
export function redVisitKeys(history: readonly StepRecord[], index: number): ReadonlySet<string> | undefined {
  const next = history[index + 1];
  return next && next.id === "red_develop" && !next.parent ? summaryTestKeys(next.output ?? "") : undefined;
}

/**
 * Is the summary of this red visit still to come? The engine saves test_develop before red_develop has finished. Only for
 * the newest record of a run that is running or was interrupted (it is resumed there), and only as long as red_develop
 * may take: its time limit, counted from its start (or from a later resume), plus a margin.
 */
export function summaryPending(run: RunSummary, index: number, endedAt: number, now: number): boolean {
  if (index !== run.history.length - 1) return false;
  if (run.status !== "running" && !/^interrupted\b/.test(run.reason ?? "")) return false;
  const steps = run.flowDef?.steps;
  if (!steps?.some((s) => s.id === "test_develop" && s.on_failure === "red_develop")) return false;
  const limitSec = steps.find((s) => s.id === "red_develop")?.timeout_sec ?? run.flowDef.defaults?.timeout_sec ?? NO_LIMIT_SEC;
  const starts = [run.stepStartedAt, run.resumeLog?.at(-1)?.at].map((t) => Date.parse(t ?? "")).filter((t) => Number.isFinite(t));
  return now - Math.max(endedAt, ...starts) < limitSec * 1000 + SAVE_MARGIN_MS;
}

/** The line red_develop prints when it hands the first red merge to the story's own fix. Matched per physical line (no `m` flag). */
const FIRST_FIX = /^fix attempt 1 of \d+, on \S/;
// The way from a red merge back to its next test: the fix, its commit, the merge turn of develop (with its wait and the
// conflict agent), and the test itself.
const FIX_STEPS = ["fix_develop", "commit_develop_fix", "merge_develop", "wait_develop", "resolve_conflicts", "test_develop"] as const;

/**
 * Is this red visit still answered by the story's own first fix? True when the red_develop record right after it has a line
 * that starts with "fix attempt 1 of N, on ", the run is running or interrupted, and the time since the red visit ended is
 * within the time limits of the steps that follow (fix, commit, merge turn with its wait, conflicts, test) plus a margin,
 * counted from the newest of the red visit's end, the current step's start and the last resume. Lines end at CR or LF only: U+2028 and U+2029 stay
 * inside a line, so test-log text cannot start a marker line.
 */
export function firstOwnFix(run: RunSummary, index: number, endedAt: number, now: number): boolean {
  const next = run.history[index + 1];
  if (!next || next.id !== "red_develop" || next.parent) return false;
  if (!(next.output ?? "").split(/\r\n|\r|\n/).some((line) => FIRST_FIX.test(line))) return false;
  // once the story's fix has been tested again, the red is answered: its next result counts on its own
  if (run.history.slice(index + 2).some((r) => r.id === "test_develop" && !r.parent)) return false;
  if (run.status !== "running" && !/^interrupted/.test(run.reason ?? "")) return false;
  const steps = run.flowDef?.steps;
  if (!steps) return false;
  let totalSec = 0;
  for (const id of FIX_STEPS) {
    const sec = steps.find((s) => s.id === id)?.timeout_sec ?? run.flowDef.defaults?.timeout_sec;
    if (sec === undefined) return false;
    totalSec += sec;
  }
  // The window counts from the newest sign of life: the end of the red visit, the start of the step the run is at, or a
  // resume (downtime of a restart is not the story's time). Each step of the way is bounded, so a stalled run still ends.
  // An interrupted run (before its resume) has no stepStartedAt: recovery removes it and saves finishedAt as the time of
  // the run's last write, so that time is its last sign of life.
  const lastWrite = run.status === "running" ? undefined : run.finishedAt;
  const starts = [run.stepStartedAt, run.resumeLog?.at(-1)?.at, lastWrite].map((t) => Date.parse(t ?? "")).filter((t) => Number.isFinite(t));
  return now - Math.max(endedAt, ...starts) < totalSec * 1000 + SAVE_MARGIN_MS;
}

const LINE_END = /\r\n|\r|\n/;
const RETEST = /^(?:RETEST|BATCH_RED)\s*$/;
const STATIC_CHECKS = /^result: FAILED \(static checks, exit \d+\)$/;

/**
 * Is the red visit at history[index] a red of a batch? red_develop then drops the batch and prints a BATCH_RED line first
 * (so it counts when the release fails or the step stops) and RETEST last (older records have only that), with
 * no "| " summary line (every line of a test log it prints starts with "| ", so a log cannot forge it). The story is tested
 * again on its own right after, and that result counts. Lines end at CR or LF only.
 */
export function batchRed(history: readonly StepRecord[], index: number): boolean {
  const next = history[index + 1];
  if (!next || next.id !== "red_develop" || next.parent) return false;
  const lines = (next.output ?? "").split(LINE_END).map((l) => l.slice(0, MAX_LINE));
  return lines.some((l) => RETEST.test(l)) && !lines.some((l) => l.startsWith("| "));
}

/** Did the static checks of the test visit fail? True when the last non-empty line of its output says so. */
export function staticChecksFailed(output: string): boolean {
  const lines = output.split(LINE_END).map((l) => l.slice(0, MAX_LINE));
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    return STATIC_CHECKS.test(line);
  }
  return false;
}

export interface StoryTests {
  /** A red visit of the story has failing tests that could not be named. */
  unknown: boolean;
  keys: Set<string>;
  /** A red visit of the story failed its static checks (a group of its own, never compared with test names). */
  staticChecks?: boolean;
}

/**
 * The stories that may share one cause, in two parts: the ones with tests that could not be named, and the most stories
 * that share one failing test (`shared`), and the stories whose static checks failed (`statics`, a group of its own).
 */
export function alikeParts(stories: ReadonlyMap<string, StoryTests>): { unknown: number; shared: number; statics: number } {
  let unknown = 0;
  let most = 0;
  let statics = 0;
  const perKey = new Map<string, number>();
  for (const story of stories.values()) {
    if (story.unknown) {
      unknown++;
      continue;
    }
    if (story.staticChecks) statics++;
    for (const key of story.keys) {
      const count = (perKey.get(key) ?? 0) + 1;
      perKey.set(key, count);
      most = Math.max(most, count);
    }
  }
  return { unknown, shared: most, statics };
}

/** Stories that may share one cause: the unknown ones plus the larger of the stories that list one same key and the stories that failed static checks. */
export function storiesAlike(stories: ReadonlyMap<string, StoryTests>): number {
  const p = alikeParts(stories);
  return p.unknown + Math.max(p.shared, p.statics);
}
