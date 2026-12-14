import { readFindings, type Finding } from "./findings.js";
import { waitsForPerson } from "./fix.js";
import { directionOf, settingChangeOutcomes, type ChangeOutcome, type StepEvidence } from "./change-outcome.js";
import { inspectStepStats, type StepStat } from "./step-stats.js";
import { median } from "./test-times.js";

/**
 * Trends of the steps: per flow and step, the failed share and the median time of the last `days` days against the `days` before.
 * Pure core with best-effort sources, like change-outcome.ts, and it judges "better" and "worse" with the same numbers.
 * Held, limit and network failures are not counted (as in `changeOutcome`). Reads only; no value of a setting is returned.
 */
export const TREND_DAYS_DEFAULT = 7;
export const TREND_DAYS_MAX = 30;
/** A side needs this many steps, else the direction is "few". */
export const TREND_MIN_STEPS = 5;
const DAY = 86_400_000;

/** `few`: too few steps on a side. `unclear`: step lines are known to be missing, so no direction is given (as `changeOutcome` does). */
export type TrendDirection = "better" | "worse" | "same" | "few" | "unclear";

export interface TrendNumbers {
  steps: number;
  failed: number;
  failedPct: number;
  medianMs: number;
}

export interface StepTrend {
  flow: string;
  step: string;
  now: TrendNumbers;
  before: TrendNumbers;
  failed: TrendDirection;
  median: TrendDirection;
}

export interface TrendsView {
  days: number;
  from: string;
  to: string;
  steps: StepTrend[];
  stepsIncomplete: boolean;
  /** Null: the setting history cannot be read. */
  changes: ChangeOutcome[] | null;
  /** Null: the findings file is broken. */
  findings: { open: number; needsYou: number } | null;
}

export interface TrendSources {
  stats: (sinceMs: number) => StepEvidence;
  /** May throw. */
  outcomes: (now: Date) => ChangeOutcome[];
  findings: () => { findings: Finding[]; broken?: boolean };
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function numbers(list: readonly StepStat[]): TrendNumbers {
  const failed = list.filter((s) => !s.ok).length;
  return {
    steps: list.length,
    failed,
    failedPct: list.length ? (failed * 100) / list.length : 0,
    medianMs: list.length ? Math.round(median(list.map((s) => s.ms))) : 0,
  };
}

/** The trend of each step that ran in the last `days` days: rows with a "worse" first, then a "better", then by flow and step. */
export function stepTrends(stats: readonly StepStat[], now: Date, days: number, incomplete = false): StepTrend[] {
  const nowMs = now.getTime();
  const split = nowMs - days * DAY;
  const start = nowMs - 2 * days * DAY;
  const groups = new Map<string, { flow: string; step: string; current: StepStat[]; earlier: StepStat[] }>();
  for (const s of stats) {
    if (s.failure === "held" || s.failure === "limit" || s.failure === "network") continue;
    const t = Date.parse(s.at);
    if (!Number.isFinite(t) || t < start || t > nowMs) continue;
    const key = `${s.flow}\u0000${s.step}`;
    let g = groups.get(key);
    if (!g) {
      g = { flow: s.flow, step: s.step, current: [], earlier: [] };
      groups.set(key, g);
    }
    (t >= split ? g.current : g.earlier).push(s);
  }
  const rows: StepTrend[] = [];
  for (const g of groups.values()) {
    if (!g.current.length) continue;
    const cur = numbers(g.current);
    const old = numbers(g.earlier);
    const few = cur.steps < TREND_MIN_STEPS || old.steps < TREND_MIN_STEPS;
    // Lost failure lines can turn "worse" into "better": with known gaps no direction is given.
    const word = (d: () => TrendDirection): TrendDirection => (incomplete ? "unclear" : few ? "few" : d());
    rows.push({
      flow: g.flow,
      step: g.step,
      now: cur,
      before: old,
      failed: word(() => directionOf("failedPct", old.failedPct, cur.failedPct)),
      median: word(() => directionOf("medianMs", old.medianMs, cur.medianMs)),
    });
  }
  const rank = (r: StepTrend): number => (r.failed === "worse" || r.median === "worse" ? 0 : r.failed === "better" || r.median === "better" ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || byText(a.flow, b.flow) || byText(a.step, b.step));
}

/** The step lines with what is missing from them, as `settingChangeOutcomes` reads them. */
export function readStepEvidence(since: number, file?: string): StepEvidence {
  const r = inspectStepStats({ since, ...(file !== undefined ? { file } : {}) });
  return { stats: r.stats, incomplete: r.unreadable > 0 || r.lostUnknown > 0, lostAt: r.lostAt };
}

const defaultSources = (): TrendSources => ({
  stats: (since) => readStepEvidence(since),
  outcomes: (now) => settingChangeOutcomes({ now }),
  findings: () => readFindings(),
});

/** Everything the Trends page shows apart from the suggestions. A source that cannot be read gives null (or a note), never a throw. */
export function trendsView(o: { now?: Date; days?: number; target?: string; sources?: TrendSources } = {}): TrendsView {
  const now = o.now ?? new Date();
  const days = o.days ?? TREND_DAYS_DEFAULT;
  const src = o.sources ?? defaultSources();
  const nowMs = now.getTime();
  const from2 = nowMs - 2 * days * DAY;
  let steps: StepTrend[] = [];
  let stepsIncomplete = false;
  try {
    const ev = src.stats(from2);
    stepsIncomplete = !!ev.incomplete || !!ev.lostAt?.some((t) => t >= from2 && t <= nowMs);
    steps = stepTrends(ev.stats, now, days, stepsIncomplete);
  } catch {
    stepsIncomplete = true;
  }
  let changes: ChangeOutcome[] | null;
  try {
    changes = src.outcomes(now);
  } catch {
    changes = null;
  }
  let findings: TrendsView["findings"];
  try {
    const read = src.findings();
    findings = read.broken
      ? null
      : { open: read.findings.filter((f) => !f.gone).length, needsYou: read.findings.filter((f) => waitsForPerson(f, o.target)).length };
  } catch {
    findings = null;
  }
  return { days, from: new Date(from2).toISOString(), to: now.toISOString(), steps, stepsIncomplete, changes, findings };
}
