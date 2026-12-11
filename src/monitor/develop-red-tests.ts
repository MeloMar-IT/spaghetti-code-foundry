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

export interface StoryTests {
  /** A red visit of the story has failing tests that could not be named. */
  unknown: boolean;
  keys: Set<string>;
}

/** Stories that may share one cause: the unknown ones plus the most known stories that list one same key. */
export function storiesAlike(stories: ReadonlyMap<string, StoryTests>): number {
  let unknown = 0;
  let most = 0;
  const perKey = new Map<string, number>();
  for (const story of stories.values()) {
    if (story.unknown) {
      unknown++;
      continue;
    }
    for (const key of story.keys) {
      const count = (perKey.get(key) ?? 0) + 1;
      perKey.set(key, count);
      most = Math.max(most, count);
    }
  }
  return unknown + most;
}
