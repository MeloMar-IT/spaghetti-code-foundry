import type { RetryStage, UpdateState } from "./self-update-state.js";
import { compareCodeUnits } from "./code-unit-order.js";

/**
 * The automatic second chance of a failed self-update (#1015): which failures look like a busy machine, and when such a commit is
 * tried again. Pure functions; the record and the updater call them. Only types are imported, so there is no import cycle.
 */

/** The waits after the 1st, 2nd, 3rd and every later final failure of a commit. */
export const LATER_WAITS_MS: readonly number[] = [3_600_000, 3 * 3_600_000, 6 * 3_600_000, 24 * 3_600_000];
/** No try is scheduled or started later than this after the first final failure. */
export const LATER_FOR_MS = 72 * 3_600_000;

/** What one try of a commit ended in. `tests`: the failing test names, sorted. */
export interface TryOutcome {
  stage: RetryStage;
  tests?: string[];
  timedOut?: true;
}

type Later = UpdateState["later"];

/**
 * Does this failure look like load? False when any try failed at build. True when a try ran out of time, or the tries did not fail
 * the same way: one failed before the tests and another in them, or the failing test names differ. The same tests (or no names)
 * every time, or set-up and install failures alone, are real failures.
 */
export function looksLikeLoad(tries: readonly TryOutcome[]): boolean {
  if (!tries.length || tries.some((t) => t.stage === "build")) return false;
  // the same failing tests (or none named) in every try: a real failure, even when one try also ran out of time
  const sets = tries.map((t) => [...new Set(t.tests ?? [])].sort(compareCodeUnits).join("\n"));
  if (tries.every((t) => t.stage === "test") && sets.every((x) => x === sets[0])) return false;
  if (tries.some((t) => t.timedOut)) return true;
  const inTests = tries.map((t) => t.stage === "test");
  if (inTests.some((x) => x !== inTests[0])) return true;
  // the tests failed in every try, with different names
  return inTests[0] === true;
}

/** True when the schedule of `later` is past its limit (`since + LATER_FOR_MS`). An unreadable `since` is not expired. */
export function laterExpired(later: Later, nowMs: number): boolean {
  const since = Date.parse(later?.since ?? "");
  return !Number.isNaN(since) && nowMs > since + LATER_FOR_MS;
}

/**
 * The schedule after a final failure of `commit` at `nowMs`. Undefined when the failure is not load-like, or when the next try
 * would fall after `since + LATER_FOR_MS`. The same commit keeps `since` and `rounds`; another commit starts again.
 */
export function scheduleLater(prev: Later, commit: string, load: boolean, nowMs: number): Later {
  if (!load) return undefined;
  const same = prev?.commit === commit;
  const sinceMs = same ? Date.parse(prev.since) : Number.NaN;
  const since = Number.isNaN(sinceMs) ? nowMs : sinceMs;
  const rounds = same ? prev.rounds : 0;
  const nextMs = nowMs + (LATER_WAITS_MS[Math.min(rounds, LATER_WAITS_MS.length - 1)] ?? LATER_WAITS_MS[0]!);
  if (nextMs > since + LATER_FOR_MS) return undefined;
  return { commit, since: new Date(since).toISOString(), rounds, nextAt: new Date(nextMs).toISOString() };
}

/**
 * "never": no schedule for this commit, no `nextAt`, or it is expired (`nowMs` past `since + LATER_FOR_MS`).
 * "wait": before `nextAt`. "due": at or after it, or `nextAt` cannot be read.
 */
export function laterDue(later: Later, commit: string, nowMs: number): "never" | "wait" | "due" {
  if (!later || later.commit !== commit || !later.nextAt || laterExpired(later, nowMs)) return "never";
  const at = Date.parse(later.nextAt);
  return !Number.isNaN(at) && nowMs < at ? "wait" : "due";
}

/**
 * Clears the failed mark so that the commit is built again: `failed`, and `tested` and `retry` of that commit; `needsSupervisor` for
 * a start or apply failure. Leaves `later` alone. Returns the commit, or undefined when nothing failed.
 */
export function retryFailed(s: UpdateState): string | undefined {
  const f = s.failed;
  if (!f) return undefined;
  s.failed = undefined;
  if (s.tested?.commit === f.commit) s.tested = undefined;
  if (s.retry?.commit === f.commit) s.retry = undefined;
  // the supervisor that runs now may be an older one, which would not guard this commit again
  if (f.stage === "start" || f.stage === "apply") s.needsSupervisor = f.commit;
  return f.commit;
}

/** "about 45 minutes", "about 3 hours". */
export function aboutTime(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `about ${min} minute${min === 1 ? "" : "s"}`;
  const h = Math.round(min / 60);
  return `about ${h} hour${h === 1 ? "" : "s"}`;
}
