import type { RunSummary, StepRecord } from "./engine/state.js";
import type { NextStep, RunTiming } from "./next-step.js";

// Progress and estimates for runs. Pure: the caller passes in the runs and the time.
// An estimate needs at least MIN_SAMPLES earlier succeeded runs of the same flow (same steps) in the same repository.

export const MIN_SAMPLES = 3;
const SLOW_FACTOR = 3;
const SLOW_FLOOR_MS = 2 * 60_000;
const MIN = 60_000;
/** One visit as the slow rule sees it: the figure compared with the usual figure, and the whole working time. */
interface VisitTime { readonly each: number; readonly total: number }
/** The rule for a slow visit: its figure is more than `factor` times the usual figure, and the whole visit more than 2 minutes. */
const slowBy = ({ each, total }: VisitTime, usualMs: number, factor: number) => each > factor * usualMs && total > SLOW_FLOOR_MS;
/** An agent visit of the history: its whole working time, and its time per model turn and per tool call (0 without calls). */
interface VisitRate { readonly total: number; readonly turn: number; readonly call: number }
// (`call` is 0 without calls, or when the tool time holds the visit's own test runs or its counts are unknown, #1880.)

/**
 * The speed of an agent visit (#1681). Undefined for every other step, for a record without complete and valid figures,
 * and when the figures do not describe the visit: time lost to the network (they cover the final try only), a wait for a
 * lock (it is inside the tool time, at an unknown call), or more than 2 minutes of the visit outside the measured session.
 */
function ratesOf(r: Pick<StepRecord, "type" | "agentTime" | "netLostMs" | "durationMs" | "slotWaitMs" | "pausedMs" | "lockWaitMs" | "githubWaitMs" | "testRuns" | "testRunsMissing">): { turn: number; call: number } | undefined {
  const t = r.agentTime;
  if (r.type !== "claude" || !t || (validMs(r.netLostMs) && r.netLostMs > 0) || (validMs(r.lockWaitMs) && r.lockWaitMs > 0)) return undefined;
  if (!Number.isSafeInteger(t.turns) || t.turns < 1 || !Number.isSafeInteger(t.calls) || t.calls < 0 || !validMs(t.modelMs) || !validMs(t.toolMs)) return undefined;
  if (workMs(r) - t.modelMs - t.toolMs > SLOW_FLOOR_MS) return undefined;
  // Its tool time holds its own test runs: the time per call is then 0 ("not comparable"), only the turns are compared (#1880).
  return { turn: t.modelMs / t.turns, call: t.calls && !ownTestRuns(r) ? t.toolMs / t.calls : 0 };
}

/**
 * The visit ran tests itself, or its test counts are not known: its tool time then holds test runs (#1880).
 * Counts every kind of run that takes time (full, narrow, per file, stopped), not the ones that only reused a pass.
 */
function ownTestRuns(r: Pick<StepRecord, "testRuns" | "testRunsMissing">): boolean {
  const t = r.testRuns;
  return r.testRunsMissing === true || count(t?.full) + count(t?.below) + count(t?.alone) + count(t?.stopped) > 0;
}

/**
 * True when a visit's time per model turn or per tool call is more than `factor` times the usual median. The turn median is
 * taken over `turnUsual`; the tool-time median over the visits of `callUsual` that made a call (a tool-free visit has no tool
 * time). Without `minSamples` of them, the tool time is not compared at all.
 */
function slowerThan(turnUsual: VisitRate[], callUsual: VisitRate[], factor: number, minSamples: number): (v: { turn: number; call: number }) => boolean {
  const turn = quantile(turnUsual.map((v) => v.turn).sort((x, y) => x - y), 0.5);
  const calls = callUsual.filter((v) => v.call > 0).map((v) => v.call).sort((x, y) => x - y);
  const call = calls.length >= minSamples ? quantile(calls, 0.5) : undefined;
  return (v) => v.turn > factor * turn || (call !== undefined && v.call > 0 && v.call > factor * call);
}

/** Enough usual visits to compare model turns with. */
function enoughTurns(usual: VisitRate[], minSamples: number): boolean {
  return usual.length >= minSamples;
}

/** Enough usual visits that made tool calls to compare tool time with. */
function enoughCalls(usual: VisitRate[], minSamples: number): boolean {
  return usual.filter((s) => s.call > 0).length >= minSamples;
}

/** The step's own usual speeds when `enough` accepts them, else the flow's pooled speeds, else none (#1692). */
function baseFor(own: VisitRate[] | undefined, pool: VisitRate[], enough: (usual: VisitRate[]) => boolean): VisitRate[] | undefined {
  if (own && enough(own)) return own;
  return enough(pool) ? pool : undefined;
}

const POOLED = new WeakMap<FlowHistory, VisitRate[]>();

/** The speeds of every agent visit of a history entry (same repository, flow and step list), cached per entry. */
function flowSpeeds(h: FlowHistory): VisitRate[] {
  let all = POOLED.get(h);
  if (!all) {
    all = Object.values(h.rates).flat();
    POOLED.set(h, all);
  }
  return all;
}

/** Steps that only split an issue into smaller ones; the run still ends as succeeded. */
const SPLIT_STEPS = ["create_split", "force_split"];

/** Samples of one flow in one repository. Every array has one sample per run, sorted. */
export interface FlowHistory {
  /** Working time of a whole run. */
  totals: number[];
  /** Working time of the runs that built a story: `totals` without the runs that only split the issue. */
  built: number[];
  /** Time of one visit of a step ("id#visit"). */
  ms: Record<string, number[]>;
  /** Time of one visit of a step ("id#visit") without the wait for a test slot and overload pauses; per full test run, an agent step over its whole visit (see judgedWorkMs). Without short visits that only reused a test pass (see skippedAsReused) and without per-file visits (see `alone`). */
  work: Record<string, number[]>;
  /** How many samples of `work` ("id#visit") were divided by more than one full test run. Those samples are per run, not whole-visit times. Never an agent step. */
  scaled: Record<string, number>;
  /** Per-file visits ("id#visit", see aloneFiles), which are not in `work`: the time per test file and the whole working time, sorted by the time per file. */
  alone: Record<string, VisitTime[]>;
  /** Agent visits of `work` with complete timing and no network loss ("id#visit"), see ratesOf. */
  rates: Record<string, VisitRate[]>;
  /** Time from the start of a step visit ("id#visit") to the end of the run. */
  left: Record<string, number[]>;
  /** Time after a step visit has ended, to the end of the run. */
  after: Record<string, number[]>;
}

export type DurationHistory = Map<string, FlowHistory>;

const validMs = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** A step's time without the wait for a test slot, for a lock of another run, for the tests on GitHub and overload pauses, never below 0. It can still hold retries. */
export function workMs(r: Pick<StepRecord, "durationMs" | "slotWaitMs" | "pausedMs" | "lockWaitMs" | "githubWaitMs">): number {
  return Math.max(0, r.durationMs - (validMs(r.slotWaitMs) ? r.slotWaitMs : 0) - (validMs(r.pausedMs) ? r.pausedMs : 0) - (validMs(r.lockWaitMs) ? r.lockWaitMs : 0) - (validMs(r.githubWaitMs) ? r.githubWaitMs : 0));
}

/**
 * How many full test-suite runs a visit made: 1 when the count is absent or invalid. A record with `testRunsMissing`
 * has an unknown count; it is left out of per-run comparisons (see `hasKnownRuns`), so this returns 1 for it only as a safe value.
 */
function fullRuns(r: Pick<StepRecord, "testRuns" | "testRunsMissing">): number {
  if (r.testRunsMissing) return 1;
  const full: unknown = r.testRuns?.full;
  return typeof full === "number" && Number.isSafeInteger(full) && full >= 2 ? full : 1;
}

/** False when the test counts of a visit are incomplete: its time cannot be put on a per-run scale, so it is neither a sample nor judged. */
const hasKnownRuns = (r: Pick<StepRecord, "testRunsMissing">): boolean => !r.testRunsMissing;

/** An agent's time is its own work, not a number of test runs: the full suites it starts on its own do not divide it (#1592). */
const isAgentStep = (r: Pick<StepRecord, "type">): boolean => r.type === "claude";

const count = (n: unknown): number => (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0);

/**
 * How many test files a visit ran alone (`tools/test-budget.mjs`), when its time is compared per file: not for an agent
 * step, a visit with a full test run or one whose counts are not complete. 0 for every other visit.
 */
function aloneFiles(r: Pick<StepRecord, "type" | "testRuns" | "testRunsMissing">): number {
  if (isAgentStep(r) || r.testRunsMissing || count(r.testRuns?.full)) return 0;
  return count(r.testRuns?.alone);
}

/**
 * A visit (not an agent's) in which a test file went over its time budget (`over`, written by tools/test-budget.mjs; #2015).
 * Its time is the story's own test cost, not the Foundry's speed: it is neither judged nor used as a usual time.
 */
const storyTimed = (r: Pick<StepRecord, "type" | "testRuns">): boolean => !isAgentStep(r) && count(r.testRuns?.over) > 0;

/** What the slow-step comparison divides the time of a visit by, when it is not a per-file visit. */
const judgedRuns = (r: Pick<StepRecord, "type" | "testRuns" | "testRunsMissing">): number => (isAgentStep(r) ? 1 : fullRuns(r));

/** False when a visit's time cannot be put on the scale of its step. An agent step is not scaled, so its counts do not matter. */
const knownScale = (r: Pick<StepRecord, "type" | "testRunsMissing">): boolean => isAgentStep(r) || hasKnownRuns(r);

/**
 * A visit that only took an earlier test pass (`reused` in test-runs, see MARK_REUSED in scripts/build-flows.mjs) and did
 * nothing long after it: neither a work sample nor judged as slow. Some steps build or run slow tests after a reuse without
 * any count, so a visit over SLOW_FLOOR_MS stays.
 */
export function skippedAsReused(r: Pick<StepRecord, "durationMs" | "slotWaitMs" | "pausedMs" | "lockWaitMs" | "githubWaitMs" | "testRuns">): boolean {
  const t = r.testRuns;
  return count(t?.reused) > 0 && !count(t?.full) && !count(t?.below) && workMs(r) <= SLOW_FLOOR_MS;
}

/**
 * A step's working time per full test-suite run: a visit that ran the full suite N times on purpose
 * (a batch search, a retry) is judged per run.
 */
export function perRunWorkMs(r: Pick<StepRecord, "durationMs" | "slotWaitMs" | "pausedMs" | "lockWaitMs" | "githubWaitMs" | "testRuns" | "testRunsMissing">): number {
  return workMs(r) / fullRuns(r);
}

/** The figure slow-step compares: an agent step's whole working time; else the time per test file of a per-file visit, or per full test run. */
export function judgedWorkMs(r: Pick<StepRecord, "type" | "durationMs" | "slotWaitMs" | "pausedMs" | "lockWaitMs" | "githubWaitMs" | "testRuns" | "testRunsMissing">): number {
  return workMs(r) / (aloneFiles(r) || judgedRuns(r));
}

function keyOf(run: RunSummary): string | undefined {
  const gh = run.vars?.github_repo;
  const repo = gh && gh !== "owner/repo" ? gh : run.repo; // "owner/repo" is the placeholder, not a repository
  const steps = run.flowDef?.steps;
  if (!repo || !run.flow || !Array.isArray(steps)) return undefined;
  return [repo, run.flow, steps.map((s) => `${s.id}:${s.type}`).join(",")].join("\n");
}

/**
 * The records that count: top-level, not cut short by a limit, not children of a parallel step.
 * The children of a parallel step are recorded right before the step's own record, one per child id.
 */
function counted(run: RunSummary): StepRecord[] {
  const all = (Array.isArray(run.history) ? run.history : []).filter(Boolean);
  const flow = run.flowDef?.steps ?? [];
  const children = new Set<StepRecord>();
  all.forEach((r, i) => {
    const p = r.parent ? undefined : flow.find((s) => s.id === r.id && s.type === "parallel");
    if (p?.type !== "parallel") return;
    for (let j = i - 1, left = p.steps.length; j >= 0 && left > 0 && p.steps.includes(all[j]!.id); j--, left--) children.add(all[j]!);
  });
  return all.filter((r) => !r.parent && !r.limited && !children.has(r));
}

const quantile = (sorted: number[], q: number) => {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};

const push = (o: Record<string, number[]>, k: string, v: number) => (o[k] ??= []).push(v);

/** Samples from succeeded runs. Runs that are not succeeded, have no key or have a bad duration are skipped. */
export function buildHistory(runs: RunSummary[]): DurationHistory {
  const out: DurationHistory = new Map();
  for (const run of runs) {
    if (run.status !== "succeeded") continue;
    const key = keyOf(run);
    if (!key) continue;
    const recs = counted(run);
    if (!recs.length || !recs.every((r) => validMs(r.durationMs))) continue;
    const h = out.get(key) ?? { totals: [], built: [], ms: {}, work: {}, scaled: {}, alone: {}, rates: {}, left: {}, after: {} };
    out.set(key, h);
    const total = recs.reduce((a, r) => a + r.durationMs, 0);
    h.totals.push(total);
    if (!recs.some((r) => SPLIT_STEPS.includes(r.id))) h.built.push(total); // a run that ends in a split built nothing
    const seen: Record<string, number> = {};
    let done = 0;
    for (const r of recs) {
      const visit = (seen[r.id] = (seen[r.id] ?? 0) + 1);
      push(h.ms, `${r.id}#${visit}`, r.durationMs);
      if (knownScale(r) && !skippedAsReused(r) && !storyTimed(r)) {
        if (aloneFiles(r)) (h.alone[`${r.id}#${visit}`] ??= []).push({ each: judgedWorkMs(r), total: workMs(r) });
        else {
          push(h.work, `${r.id}#${visit}`, judgedWorkMs(r));
          if (judgedRuns(r) > 1) h.scaled[`${r.id}#${visit}`] = (h.scaled[`${r.id}#${visit}`] ?? 0) + 1;
          const rates = ratesOf(r);
          if (rates) (h.rates[`${r.id}#${visit}`] ??= []).push({ total: workMs(r), ...rates });
        }
      }
      push(h.left, `${r.id}#${visit}`, total - done);
      done += r.durationMs;
      push(h.after, `${r.id}#${visit}`, total - done);
    }
  }
  const sort = (a: number[]) => a.sort((x, y) => x - y);
  for (const h of out.values()) {
    sort(h.totals);
    sort(h.built);
    for (const o of [h.ms, h.work, h.left, h.after]) for (const a of Object.values(o)) sort(a);
    for (const a of Object.values(h.alone)) a.sort((x, y) => x.each - y.each);
  }
  return out;
}

/** The flows that build one story. Planning, refinement, question and release runs are not story time. */
export const STORY_FLOWS: readonly string[] = ["issue-gitflow", "issue-code-daily"];

/**
 * Median working time of a whole succeeded run that built a story (split-only runs are left out), from the same samples as the run
 * estimate (`buildHistory`). Only the runs of `flows` count (default STORY_FLOWS). Undefined below MIN_SAMPLES.
 */
export function medianRunMs(history: DurationHistory, repo: string, flows: readonly string[] = STORY_FLOWS): number | undefined {
  const all: number[] = [];
  for (const [key, h] of history) {
    const [r, flow] = key.split("\n");
    if (r === repo && flow !== undefined && flows.includes(flow)) all.push(...h.built);
  }
  if (all.length < MIN_SAMPLES) return undefined;
  all.sort((x, y) => x - y);
  return Math.round(quantile(all, 0.5));
}

/** Progress of a run that is not finished: "Step N of M". */
export function runProgress(run: RunSummary): RunTiming | undefined {
  const steps = run.flowDef?.steps;
  if (run.status === "succeeded" || !Array.isArray(steps) || !steps.length) return undefined;
  let id = run.state?.next ?? null;
  if (!id && run.status === "running" && !run.history?.length) id = steps.find((s) => !s.jump_only)?.id ?? null;
  if (!id) return undefined;
  const i = steps.findIndex((s) => s.id === id);
  if (i < 0) return undefined;
  return { step: i + 1, of: steps.length, stepId: id, progress: `Step ${i + 1} of ${steps.length}` };
}

/** "4 min", "25 min", "1.5 h". */
export function span(ms: number): string {
  const min = ms / MIN;
  if (min < 10) return `${Math.max(1, Math.round(min))} min`;
  if (min < 90) return `${Math.round(min / 5) * 5} min`;
  return `${Math.round(min / 30) / 2} h`;
}

/** "usually 25–40 min", "usually about 30 min", "usually 50 min – 1.5 h". */
function usual([lo, hi]: [number, number]): string {
  const a = span(lo);
  const b = span(hi);
  if (a === b) return `usually about ${a}`;
  const unit = (s: string) => s.slice(s.indexOf(" "));
  return unit(a) === unit(b) ? `usually ${a.slice(0, a.indexOf(" "))}–${b}` : `usually ${a} – ${b}`;
}

const enough = (a: number[] | undefined): a is number[] => !!a && a.length >= MIN_SAMPLES;

/** Progress, plus (for a running run, when there is enough history) the usual time, a slow hint and the time left. */
export function runTiming(run: RunSummary, history: DurationHistory, now: Date = new Date()): RunTiming | undefined {
  const t = runProgress(run);
  if (!t || run.status !== "running") return t;
  const key = keyOf(run);
  const h = key ? history.get(key) : undefined;
  if (!h) return t;
  const out: RunTiming = { ...t };
  if (enough(h.totals)) out.usualTotalMs = [Math.round(quantile(h.totals, 0.25)), Math.round(quantile(h.totals, 0.75))];

  const started = run.stepStartedAt ? Date.parse(run.stepStartedAt) : Number.NaN;
  const elapsed = Number.isFinite(started) ? Math.max(0, now.getTime() - started) : undefined;
  // Loops: samples are per visit, so a second visit of a step has its own numbers.
  const visit = counted(run).filter((r) => r.id === t.stepId).length + 1;
  const ms = h.ms[`${t.stepId}#${visit}`];
  if (elapsed !== undefined && enough(ms)) {
    if (elapsed > SLOW_FACTOR * quantile(ms, 0.5) && elapsed > SLOW_FLOOR_MS) {
      out.slow = true;
      out.note = "Taking longer than usual";
    }
  }

  const left = h.left[`${t.stepId}#${visit}`];
  const after = h.after[`${t.stepId}#${visit}`];
  if (enough(left) && enough(after)) {
    out.leftMs = Math.round(Math.max(quantile(left, 0.5) - (elapsed ?? 0), quantile(after, 0.5)));
  }

  if (out.usualTotalMs) {
    const total = `${usual(out.usualTotalMs)} in total`;
    out.estimate = out.leftMs !== undefined ? `Estimate: about ${span(out.leftMs)} left (${total})` : `Estimate: ${total}`;
  }
  return out;
}

/** A visit of a step that took much longer than usual. Both times leave out the wait for a test slot and overload pauses; `endedAt` is the real end. */
export interface SlowVisit { id: string; visit: number; endedAt: number; durationMs: number; usualMs: number }

/** A visit of a step compared with the usual times of the same visit. */
export interface StepVisit extends SlowVisit {
  /**
   * More than `factor` times the median of the usual times, and more than 2 minutes. A per-file visit: the time per file for the first, the whole visit for the 2 minutes.
   * An agent visit with timing figures, against enough usual visits with them (its own step's, or else all agent visits of the flow, #1692): its time per model turn or per tool call must be that much longer too.
   * Not when it made tool calls and too few usual visits did (see ratesOf for the visits without usable figures).
   */
  slow: boolean;
  /** Share (0–1) of the usual times of this visit that were slow by the same rule. */
  usualSlowShare: number;
  /** The figure the slow rule compares (see judgedWorkMs): per test file or full test run, or the whole working time of an agent step. */
  perRunMs: number;
  /** Agent visits only: `compared` when its speeds were compared with usual speeds, `whole` when its whole working time alone decided. Absent for other steps. */
  speed?: "compared" | "whole";
}

/**
 * Every visit of a run with at least `minSamples` usual times of the same visit, and a valid start and duration.
 * Visits cut short by a limit, children of other steps, short visits that only reused a test pass and visits with a test
 * file over its time budget (see storyTimed) are ignored.
 */
export function stepVisits(run: RunSummary, history: DurationHistory, factor = SLOW_FACTOR, minSamples = MIN_SAMPLES): StepVisit[] {
  const key = keyOf(run);
  const h = key ? history.get(key) : undefined;
  if (!h) return [];
  const out: StepVisit[] = [];
  const seen: Record<string, number> = {};
  for (const r of counted(run)) {
    const visit = (seen[r.id] = (seen[r.id] ?? 0) + 1);
    if (!validMs(r.durationMs) || !knownScale(r) || skippedAsReused(r) || storyTimed(r)) continue;
    // A per-file visit is compared with per-file visits only: visits with no changed test files take about 0 s.
    const perFile = aloneFiles(r) > 0;
    const usual = perFile ? h.alone[`${r.id}#${visit}`] : h.work[`${r.id}#${visit}`]?.map((m) => ({ each: m, total: m }));
    if (!usual || usual.length < minSamples) continue;
    // A run from before the test counts were recorded (or whose counts are unknown) has whole-visit times only.
    // Against a per-run baseline they would look several times slower, so such a visit is not judged.
    if (!perFile && h.scaled[`${r.id}#${visit}`] &&(run.testRecording !== 1 || run.testCountsUnknown)) continue;
    const took = workMs(r);
    const perRun = judgedWorkMs(r);
    const started = Date.parse(r.startedAt);
    if (!Number.isFinite(started)) continue;
    const usualMs = quantile(usual.map((s) => s.each), 0.5);
    let slow = slowBy({ each: perRun, total: perFile ? took : perRun }, usualMs, factor);
    let usualSlowShare = usual.filter((s) => slowBy(s, usualMs, factor)).length / usual.length;
    // A long agent visit that only had more to do is not slow (#1681): its turns or tool calls must be slower too.
    const rates = ratesOf(r);
    // Turns and tool calls each use the step's own usual speeds when there are enough of them, else the speeds of every
    // agent visit of the flow (#1692). Without enough to compare with, the speed is unknown, so the whole visit decides.
    const own = h.rates[`${r.id}#${visit}`];
    const pool = flowSpeeds(h);
    const turnBase = rates && baseFor(own, pool, (u) => enoughTurns(u, minSamples));
    const callBase = rates?.call ? baseFor(own, pool, (u) => enoughCalls(u, minSamples)) : turnBase;
    // Without a usable tool-call baseline, tool time is not compared and the turns decide (#1880).
    if (rates && turnBase) {
      const slower = slowerThan(turnBase, callBase ?? [], factor, minSamples);
      slow &&= slower(rates);
      // The usual visits are judged on the same dimensions as this visit: tool time only when this visit has its own (#1880).
      const slowerLike = (s: VisitRate) => slower(rates.call > 0 ? s : { turn: s.turn, call: 0 });
      // Pooled speeds belong to other steps: the share stays the whole-time share unless both baselines are the step's own.
      // Without a tool-call baseline only the turns decide, for this visit and for the usual ones (slower has no tool median then).
      if (own && turnBase === own && (callBase === own || callBase === undefined)) usualSlowShare = own.filter((s) => slowBy({ each: s.total, total: s.total }, usualMs, factor) && slowerLike(s)).length / own.length;
    }
    const speed = isAgentStep(r) ? (rates && turnBase ? "compared" : "whole") : undefined;
    out.push({ id: r.id, visit, endedAt: started + r.durationMs, durationMs: took, usualMs: Math.round(usualMs), slow, usualSlowShare, perRunMs: perRun, ...(speed ? { speed } : {}) });
  }
  return out;
}

/**
 * The visits of a run that took more than `factor` times the median of the same visit in the history (and more than
 * 2 minutes), both without the wait for a test slot and overload pauses (`workMs`). Needs MIN_SAMPLES samples. Visits cut short by a limit and children of other steps are ignored.
 */
export function slowVisits(run: RunSummary, history: DurationHistory, factor = SLOW_FACTOR): SlowVisit[] {
  return stepVisits(run, history, factor)
    .filter((v) => v.slow)
    .map(({ id, visit, endedAt, durationMs, usualMs }) => ({ id, visit, endedAt, durationMs, usualMs }));
}

/** "after #88" becomes "after #88 (about 20 min left)". */
export function withWaitLeft(n: NextStep, leftMs: number | undefined): NextStep {
  if (leftMs === undefined || !Number.isFinite(leftMs)) return n;
  const base = n.until ?? (n.afterRun ? "after that run" : undefined);
  if (!base) return n;
  return { ...n, until: `${base} (about ${span(leftMs)} left)` };
}
