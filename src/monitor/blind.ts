import { cleanLine } from "../errors.js";
import { parseInterval } from "../queue/watcher.js";
import { iso, plural, reportable, runDetectors, type DetectorInput, type DetectorLike } from "./detectors.js";
import type { FindingInput } from "./findings.js";
import { recordRepair, rerunDetectorsRepair, subjectHash } from "./repair-log.js";
import { readRepairSubjects, repairFailed } from "./repair-state.js";
import { readyWork, startsStandStillSince } from "./work-detectors.js";
import { compareCodeUnits } from "../code-unit-order.js";

// The monitor checks itself: three measures should always move. When one stands still for its limit and no detector that
// covers it reports anything, the monitor is blind and says so. The measuring is plain data in, findings out; only
// `repairBlind` writes (the server log and the repair log).

export const MONITOR_BLIND = "monitor-blind";
export type BlindMeasure = "runs-started" | "watcher-checks" | "log-lines";
const MEASURES: readonly BlindMeasure[] = ["runs-started", "watcher-checks", "log-lines"];
const MIN = 60_000;

/** The detectors whose findings explain why a measure stands still. A finding of a crashed one (`detector-failed|<name>`) counts too. */
export const COVERS: Record<BlindMeasure, readonly string[]> = {
  "runs-started": ["queue-stalled", "restart-overdue"],
  "watcher-checks": ["watcher-silent", "watcher-error", "github-limit", "restart-overdue"],
  "log-lines": [],
};

export interface StoppedMeasure {
  measure: BlindMeasure;
  /** When the measure last moved (or the standstill began). */
  since: string;
  minutes: number;
  limitMinutes: number;
  /** The watchers that stand still (measure `watcher-checks`). */
  watchers?: string[];
}

export interface BlindOptions {
  /** The monitor's check interval, in milliseconds. */
  everyMs: number;
  /** When the monitor started: a log without lines is judged from here. */
  startedAt?: string;
  /** The monitor has a server log to look at. */
  logKnown: boolean;
  /** The blind check is switched off (tests). */
  off?: boolean;
}

const num = (text: string | undefined): number => {
  const t = Date.parse(text ?? "");
  return Number.isFinite(t) ? t : 0;
};

/** The measures that stand still for their limit. A measure whose inputs are not known is not judged. */
export function stoppedMeasures(input: DetectorInput, o: BlindOptions): StoppedMeasure[] {
  const { now, asleep, config, queue, lastStart, wokeAt, watchers, restart, log } = input;
  const t = now.getTime();
  const base = config.monitor_blind.minutes;
  const out: StoppedMeasure[] = [];
  if (asleep) return out; // timers are overdue after a sleep: nothing is judged
  // runs started: judged while ready work and a free slot exist, also while a restart or drain is pending, counted from its start
  const still = startsStandStillSince({ queue, lastStart, wokeAt, restart });
  if (still !== undefined && t - still >= base * MIN) out.push({ measure: "runs-started", since: iso(still), minutes: Math.round((t - still) / MIN), limitMinutes: base });
  // watcher checks: stopped on purpose while the data folder moves
  if (restart?.why !== "data_folder") {
    const stale: { id: string; since: number; limit: number }[] = [];
    for (const { cfg, status } of watchers) {
      if (!cfg.enabled) continue;
      let every: number;
      try {
        every = parseInterval(cfg.every);
      } catch {
        continue;
      }
      const last = num(status.lastTick ?? status.startedAt);
      if (!last) continue;
      const since = Math.max(last, num(wokeAt));
      const limit = Math.max(base * MIN, config.watcher_silent.intervals * every);
      if (t - since >= limit) stale.push({ id: cfg.id, since, limit });
    }
    if (stale.length) {
      const worst = stale.reduce((a, b) => (b.since < a.since ? b : a), stale[0]!);
      out.push({ measure: "watcher-checks", since: iso(worst.since), minutes: Math.round((t - worst.since) / MIN), limitMinutes: Math.round(worst.limit / MIN), watchers: stale.map((s) => s.id).sort(compareCodeUnits) });
    }
  }
  // log lines: the newest line as seen when the check started
  if (o.logKnown) {
    const newest = Math.max(0, ...log.map((l) => num(l.at)));
    const since = Math.max(newest || num(o.startedAt), num(wokeAt));
    const limit = Math.max(base * MIN, 2 * o.everyMs);
    if (since && t - since >= limit) out.push({ measure: "log-lines", since: iso(since), minutes: Math.round((t - since) / MIN), limitMinutes: Math.round(limit / MIN) });
  }
  return out;
}

/** The stopped measures that no finding of this check explains. */
export function uncovered(stopped: StoppedMeasure[], found: FindingInput[]): StoppedMeasure[] {
  return stopped.filter((s) => {
    const names = COVERS[s.measure];
    return !found.some((f) => names.includes(f.detector) || names.some((n) => f.fingerprint === `detector-failed|${n}`));
  });
}

const TEXT: Record<BlindMeasure, string> = {
  "runs-started": "no job started although jobs could start and a slot is free",
  "watcher-checks": "no watcher check finished",
  "log-lines": "no line was written to the server log",
};

/** One finding per measure that stands still while no detector speaks. No run ids. */
export function blindFindings(blind: StoppedMeasure[]): FindingInput[] {
  return blind.map((b) => ({
    detector: MONITOR_BLIND,
    fingerprint: `${MONITOR_BLIND}|${b.measure}`,
    severity: "major" as const,
    summary: `The monitor may be blind: ${TEXT[b.measure]} for ${b.minutes} minutes (limit ${b.limitMinutes}), and no detector reports it.`,
    evidence: { counts: { stopped_minutes: b.minutes, limit_minutes: b.limitMinutes }, times: [b.since], ...(b.watchers?.length ? { watchers: b.watchers } : {}) },
    about: "foundry" as const,
    ...reportable([Date.parse(b.since) + b.limitMinutes * MIN]),
  }));
}

/** Runs the detectors and judges the measures. `found` holds no blind findings; `blind` holds the uncovered stopped measures. */
export function detectAll(detectors: readonly DetectorLike[], input: DetectorInput, o: BlindOptions): { found: FindingInput[]; blind: StoppedMeasure[] } {
  const found = runDetectors(detectors, input);
  return { found, blind: o.off ? [] : uncovered(stoppedMeasures(input, o), found) };
}

/** One line per detector (its number of findings, or `failed`) and one line of the inputs that gate them. */
export function detectorStateLines(detectors: readonly DetectorLike[], found: FindingInput[], input: DetectorInput): string[] {
  const lines = detectors.map((d) => {
    if (found.some((f) => f.fingerprint === `detector-failed|${d.name}`)) return `detector ${d.name}: failed`;
    return `detector ${d.name}: ${plural(found.filter((f) => f.detector === d.name).length, "finding")}`;
  });
  const { ready, free } = readyWork(input.queue);
  lines.push(
    `inputs: ${input.queue.pending.length} queued, ${ready.length} ready, ${input.queue.active.length} active, ${free} slots free of ${input.queue.concurrency}, `
    + `last start ${input.lastStart ?? "unknown"}, restart ${input.restart ? `${input.restart.why} since ${input.restart.since}` : "none"}, `
    + `asleep ${input.asleep}, ${plural(input.watchers.length, "watcher")}, ${plural(input.log.length, "log line")}`,
  );
  return lines;
}

export interface RepairBlindOptions {
  detectors: readonly DetectorLike[];
  /** Fresh inputs for the second run. The log observation of the first run stays: the repair's own writes are no sign of life. */
  again: () => DetectorInput;
  input: DetectorInput;
  blind: BlindOptions;
  /** Called with the inputs of the second run, only when its findings are the ones returned. */
  used?: (input: DetectorInput) => void;
  log: (line: string) => void;
  now: Date;
}

/** A later check without a stopped measure ends the failures of this repair, so `repair-failed` resolves. */
function recover(now: Date, measures: readonly BlindMeasure[]): void {
  try {
    const subjects = readRepairSubjects();
    for (const measure of measures) {
      const hash = subjectHash(`${MONITOR_BLIND}|${measure}`);
      if (subjects.some((s) => s.subject === hash && s.fails > 0)) recordRepair(rerunDetectorsRepair({ measure, at: now.toISOString() }, "done"), { now });
    }
  } catch {
    // tried again at the next check
  }
}

const dedupe = (list: FindingInput[]): FindingInput[] => {
  const seen = new Set<string>();
  return list.filter((f) => !seen.has(f.fingerprint) && !!seen.add(f.fingerprint));
};

/**
 * The automatic repair of a blind monitor: write the state of every detector to the server log, run the detectors again, and
 * write one repair line per blind measure (`done` when the second run covers it or it moves, else `failed`; two failures in a
 * row make a `repair-failed` finding). With nothing blind, outstanding failures are closed. Returns the findings of the check.
 * It never throws: a failing repair keeps the first run's blind findings and adds `detector-failed|monitor-blind`.
 */
export function repairBlind(first: { found: FindingInput[]; blind: StoppedMeasure[] }, o: RepairBlindOptions): FindingInput[] {
  // Each measure that is not blind in this check recovers on its own, so one measure's movement does not wait for the others.
  const blindNow = new Set(first.blind.map((b) => b.measure));
  recover(o.now, MEASURES.filter((m) => !blindNow.has(m)));
  if (!first.blind.length) return first.found;
  const at = o.now.toISOString();
  try {
    for (const b of first.blind) o.log(`blind: ${b.measure} stands still for ${b.minutes} minutes (limit ${b.limitMinutes})`);
    for (const line of detectorStateLines(o.detectors, first.found, o.input)) o.log(line);
    const fresh = o.again();
    const second = detectAll(o.detectors, fresh, o.blind);
    const still = new Set(second.blind.map((b) => b.measure));
    for (const b of first.blind) recordRepair(rerunDetectorsRepair({ measure: b.measure, at }, still.has(b.measure) ? "failed" : "done"), { now: o.now });
    const failed = repairFailed.run({ ...o.input, repairs: readRepairSubjects() });
    const out = dedupe([...failed, ...second.found, ...blindFindings(second.blind)]);
    o.used?.(fresh);
    return out;
  } catch (e) {
    for (const b of first.blind) recordRepair(rerunDetectorsRepair({ measure: b.measure, at }, "failed"), { now: o.now });
    let failed: FindingInput[] = [];
    try {
      failed = repairFailed.run({ ...o.input, repairs: readRepairSubjects() });
    } catch {
      // the findings of the first run are kept
    }
    const msg = cleanLine(String((e as Error)?.message ?? e)).slice(0, 200);
    return dedupe([
      ...failed,
      ...first.found,
      ...blindFindings(first.blind),
      {
        detector: "detector-failed",
        fingerprint: `detector-failed|${MONITOR_BLIND}`,
        severity: "major",
        summary: `Detector ${MONITOR_BLIND} failed, so its problems are not checked.`,
        evidence: { lines: [msg], counts: { failed: 1 } },
        about: "foundry",
      },
    ]);
  }
}
