import { watcherChanges } from "../auth/audit-changes.js";
import { getRepo } from "../auth/repos.js";
import { githubNameOf } from "../auth/repo-url.js";
import { localRepoName } from "../auth/local-name.js";
import { shownSettingBackups, type SettingBackup } from "../repos/setting-backups.js";
import { storedEntryOf } from "../repos/watchers.js";
import { inspectStepStats, statRepoName, type StepStat } from "./step-stats.js";
import { median } from "./test-times.js";

/**
 * Did a change of a repository watcher's settings make the steps better or worse? Compares the step measures (step-stats.jsonl) of
 * the repository before and after the change, over a period that fits the setting. Pure core with best-effort readers; reads only.
 * Only ids, setting names and numbers are shown, never a value (a value can be a secret).
 *
 * Rules (assumed, fixed numbers so they are easy to test): a side needs OUTCOME_MIN_STEPS steps. Steps that were held or lost to
 * usage limits (and to the network, except for release waits) are not counted at all: not as failed and not as steps. The failed
 * share moves when it changes by FAILED_POINTS points and by 25% of the earlier share. A time moves when it changes by 20% and 1 s.
 */
export const OUTCOME_MIN_STEPS = 10;
const FAILED_POINTS = 5;
const FAILED_FACTOR = 0.25;
const TIME_FACTOR = 0.2;
const TIME_MIN_MS = 1000;
const DAY = 86_400_000;
/** The share of the steps of each side that must be of a step the other side has too, else the two sides are not compared. */
const COMPARABLE_SHARE = 0.8;

export type ChangeVerdict = "better" | "worse" | "unclear";
export type OutcomeMeasure = "failedPct" | "medianMs" | "slotWaitMs";
export type Direction = "better" | "worse" | "same";

export interface SettingChange {
  id: string;
  at: string;
  repo: string;
  watcherId: string;
  paths: string[];
}

export interface PeriodNumbers {
  from: string;
  to: string;
  steps: number;
  runs: number;
  failed: number;
  /** Not rounded. */
  failedPct: number;
  medianMs: number;
  slotWaitMs: number;
}

export interface ChangeOutcome {
  change: SettingChange;
  verdict: ChangeVerdict;
  why: string;
  /** False while the after window is still open. */
  final: boolean;
  days: number;
  before: PeriodNumbers;
  after: PeriodNumbers;
  measures: { name: OutcomeMeasure; before: number; after: number; direction: Direction }[];
}

interface Kind {
  days: number;
  measures: readonly OutcomeMeasure[];
}
const CONCURRENCY: Kind = { days: 3, measures: ["failedPct", "slotWaitMs", "medianMs"] };
const TIMEOUTS: Kind = { days: 7, measures: ["failedPct", "medianMs"] };
const RELEASE: Kind = { days: 14, measures: ["failedPct", "medianMs"] };
const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  ["max_per_tick", CONCURRENCY],
  ["one_at_a_time", CONCURRENCY],
  ["vars.test_slots", CONCURRENCY],
  ["vars.large_test_slots", CONCURRENCY],
  ["vars.test_silence_minutes", TIMEOUTS],
  ["vars.test_limit_small_sec", TIMEOUTS],
  ["vars.test_limit_medium_sec", TIMEOUTS],
  ["vars.test_limit_large_sec", TIMEOUTS],
  ["vars.test_file_budget_sec", TIMEOUTS],
  ["vars.verify_timeout_min", TIMEOUTS],
  ["restart_on_environment_failure", TIMEOUTS],
  ["vars.release_pr_waits", RELEASE],
]);
const ORDER: readonly OutcomeMeasure[] = ["failedPct", "slotWaitMs", "medianMs"];
const RELEASE_SETTING = "vars.release_pr_waits";

/** The length of the window and the measures that matter for these settings: the longest window, the union of the measures. */
export function periodOf(paths: readonly string[]): { days: number; measures: OutcomeMeasure[] } {
  const kinds = paths.map((p) => KINDS.get(p) ?? TIMEOUTS);
  if (!kinds.length) kinds.push(TIMEOUTS);
  const days = kinds.reduce((m, k) => Math.max(m, k.days), 0);
  return { days, measures: ORDER.filter((n) => kinds.some((k) => k.measures.includes(n))) };
}

/** The key under which the step lines of a repository are written (lower case GitHub name, or `local:<slug>-<id8>`). */
export function repoStatKey(rec: { id: string; url: string; method?: string }): string | undefined {
  try {
    const name = rec.method === "local" ? localRepoName(rec) : githubNameOf(rec.url);
    return name === undefined ? undefined : statRepoName(name);
  } catch {
    return undefined;
  }
}

/** `vars.<name>` for a variable, else the first part of the path. */
function settingOf(path: string): string {
  const parts = path.split(".");
  return parts[0] === "vars" && parts[1] !== undefined ? `vars.${parts[1]}` : (parts[0] ?? path);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The change a backup records, or undefined. Only a change or an undo of a change counts: the backup needs a before and an after
 * (an undo of an add or a remove has one of them missing), unless its values are withheld, and then its `paths` are used.
 * A time that is not a time, an unknown repository or no changed setting gives undefined. Throws only when `repoKey` does.
 */
export function settingChangeOf(b: SettingBackup, repoKey: (repoId: string) => string | undefined): SettingChange | undefined {
  const found = changedPaths(b);
  if (!found) return undefined;
  // Outside the try of changedPaths: a repository store that cannot be read is an error, not "the repository is gone".
  const repo = repoKey(b.repoId);
  return repo ? { id: b.id, at: found.at, repo, watcherId: b.watcherId, paths: found.paths } : undefined;
}

function changedPaths(b: SettingBackup): { at: string; paths: string[] } | undefined {
  try {
    if (b.action !== "change" && b.action !== "undo") return undefined;
    const t = Date.parse(b.at);
    if (!Number.isFinite(t)) return undefined;
    let raw: string[];
    if (b.withheld) raw = b.paths ?? [];
    else if (isObject(b.before) && isObject(b.after)) raw = watcherChanges(b.before, b.after).map((c) => c.path);
    else return undefined;
    const paths = [...new Set(raw.map(settingOf))].sort(byText);
    return paths.length ? { at: new Date(t).toISOString(), paths } : undefined;
  } catch {
    return undefined;
  }
}

/** What is missing from the step lines: see `changeOutcome`. */
export interface StepGaps {
  incomplete?: boolean;
  lostAt?: readonly number[];
}

const RUN_ID_TIME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/;

/** When a run was queued, from the time its id starts with (UTC); undefined for an id of another shape. */
export function queuedAtOf(runId: string): number | undefined {
  const m = RUN_ID_TIME.exec(runId);
  if (!m) return undefined;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isFinite(t) ? t : undefined;
}

type Groups = Map<string, StepStat[]>;

/** The steps by flow and step: only the same step is compared with itself. */
function groupBy(list: readonly StepStat[]): Groups {
  const groups: Groups = new Map();
  for (const s of list) {
    const key = `${s.flow}\u0000${s.step}`;
    const g = groups.get(key);
    if (g) g.push(s);
    else groups.set(key, [s]);
  }
  return groups;
}

/**
 * The numbers of the steps of `keys`. The failed share, the median and the slot wait are worked out per step and then weighted by
 * `weights` (the same weights on both sides), so a shift from slow steps to quick ones does not look like an improvement.
 */
function periodNumbers(groups: Groups, keys: readonly string[], weights: ReadonlyMap<string, number>, from: number, to: number): PeriodNumbers {
  const used = keys.flatMap((k) => groups.get(k) ?? []);
  let failedPct = 0;
  let medianMs = 0;
  let slotWaitMs = 0;
  for (const k of keys) {
    const list = groups.get(k) ?? [];
    if (!list.length) continue;
    const w = weights.get(k) ?? 0;
    failedPct += (w * (list.filter((s) => !s.ok).length * 100)) / list.length;
    medianMs += w * median(list.map((s) => s.ms));
    slotWaitMs += (w * list.reduce((t, s) => t + (s.slotWaitMs ?? 0), 0)) / list.length;
  }
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    steps: used.length,
    runs: new Set(used.map((s) => s.runId)).size,
    failed: used.filter((s) => !s.ok).length,
    failedPct,
    medianMs: Math.round(medianMs),
    slotWaitMs: Math.round(slotWaitMs),
  };
}

/** Lower is better. Unrounded numbers. */
export function directionOf(name: OutcomeMeasure, before: number, after: number): Direction {
  if (name === "failedPct") {
    if (after - before >= FAILED_POINTS && after >= before * (1 + FAILED_FACTOR)) return "worse";
    if (before - after >= FAILED_POINTS && after <= before * (1 - FAILED_FACTOR)) return "better";
    return "same";
  }
  if (after - before >= TIME_MIN_MS && after >= before * (1 + TIME_FACTOR)) return "worse";
  if (before - after >= TIME_MIN_MS && after <= before * (1 - TIME_FACTOR)) return "better";
  return "same";
}

const WORDS: Record<OutcomeMeasure, string> = { failedPct: "failed share", medianMs: "median", slotWaitMs: "slot wait" };

/**
 * Compares the measures of the repository before and after `change`. `others` are the other changes (any repository): the one before
 * and the one after, of the same repository, cut the windows; `now` cuts the after window. `gaps` says what is missing from `stats`:
 * `incomplete` (a file or lines whose time is not known) or `lostAt` (times of lines that were lost). The result is unclear when a
 * gap can touch the windows. Pure; never throws.
 */
export function changeOutcome(change: SettingChange, stats: readonly StepStat[], others: readonly SettingChange[], now: Date, gaps: StepGaps = {}): ChangeOutcome {
  const { days, measures: names } = periodOf(change.paths);
  const nowMs = now.getTime();
  const parsed = Date.parse(change.at);
  const at = Number.isFinite(parsed) ? parsed : nowMs;
  let from = at - days * DAY;
  let to = Math.max(at, Math.min(at + days * DAY, nowMs));
  let cut = false;
  for (const o of others) {
    const t = Date.parse(o.at);
    if (o.id === change.id || o.repo !== change.repo || !Number.isFinite(t)) continue;
    if (t < at && t > from) from = t;
    if (t > at && t < to) {
      to = t;
      cut = true;
    }
  }
  const netCounts = change.paths.includes(RELEASE_SETTING);
  // A step is placed by the start of its run and by its own end (the line holds the end and the time it took). A run keeps the
  // settings it was queued with (the scheduler reads them once, when the run gets its id), so the run starts when it was queued:
  // the time in its id (`YYYYMMDD-HHMMSS-xxxx`, UTC), or else the start of its first step. A run queued before the change is not
  // "after" it, and a run queued before the earlier change is not in the baseline. A run that is in neither window is left out.
  // A run whose id has no time cannot be placed: when it has a step in the windows, the outcome is unclear (it may have been queued
  // before the change and used the old settings).
  const mine = stats.filter((s) => s.repo === change.repo && Number.isFinite(Date.parse(s.at)));
  const runStart = new Map<string, number>();
  for (const s of mine) {
    const queued = queuedAtOf(s.runId);
    if (queued !== undefined) runStart.set(s.runId, queued);
  }
  const before: StepStat[] = [];
  const after: StepStat[] = [];
  let unplaced = 0;
  for (const s of mine) {
    if (s.failure === "held" || s.failure === "limit" || (s.failure === "network" && !netCounts)) continue;
    const end = Date.parse(s.at);
    const started = runStart.get(s.runId);
    if (started === undefined) {
      if (end >= from && end <= to) unplaced++;
      continue;
    }
    if (end >= from && end <= at && started >= from) before.push(s);
    else if (started >= at && end <= to) after.push(s);
  }
  const groupsB = groupBy(before);
  const groupsA = groupBy(after);
  const common = [...groupsB.keys()].filter((k) => groupsA.has(k)).sort(byText);
  const total = common.reduce((t, k) => t + (groupsB.get(k)?.length ?? 0) + (groupsA.get(k)?.length ?? 0), 0);
  const weights = new Map(common.map((k) => [k, ((groupsB.get(k)?.length ?? 0) + (groupsA.get(k)?.length ?? 0)) / total]));
  const beforeN = periodNumbers(groupsB, common, weights, from, at);
  const afterN = periodNumbers(groupsA, common, weights, at, to);
  const final = cut || at + days * DAY <= nowMs;
  const base = { change, final, days, before: beforeN, after: afterN };
  const unclear = (why: string): ChangeOutcome => ({ ...base, verdict: "unclear", why, measures: [] });

  if (gaps.incomplete || gaps.lostAt?.some((t) => t >= from && t <= to)) {
    return unclear("the step measures are incomplete (a file could not be read, or lines of the period are lost)");
  }
  if (unplaced) return unclear(`${unplaced} steps in the period are of runs whose queue time is not known, so the settings they ran with are not known`);
  const short = [before.length < OUTCOME_MIN_STEPS ? `before ${before.length}` : "", after.length < OUTCOME_MIN_STEPS ? `after ${after.length}` : ""].filter(Boolean);
  if (short.length) return unclear(`too few steps: ${short.map((x) => `${x} of ${OUTCOME_MIN_STEPS}`).join(", ")}`);
  const shareB = beforeN.steps / before.length;
  const shareA = afterN.steps / after.length;
  if (shareB < COMPARABLE_SHARE || shareA < COMPARABLE_SHARE || beforeN.steps < OUTCOME_MIN_STEPS || afterN.steps < OUTCOME_MIN_STEPS) {
    const p = (n: number) => `${Math.round(n * 100)}%`;
    return unclear(`different steps: ${p(shareB)} of the steps before and ${p(shareA)} after ran in both periods (needs ${p(COMPARABLE_SHARE)} and ${OUTCOME_MIN_STEPS} steps)`);
  }
  const measures = names.map((name) => ({ name, before: beforeN[name], after: afterN[name], direction: directionOf(name, beforeN[name], afterN[name]) }));
  const named = (d: Direction) => measures.filter((m) => m.direction === d).map((m) => WORDS[m.name]);
  const better = named("better");
  const worse = named("worse");
  const failedWorse = measures.some((m) => m.name === "failedPct" && m.direction === "worse");
  if (failedWorse || (worse.length && !better.length)) return { ...base, verdict: "worse", why: `${worse.join(", ")} worse`, measures };
  if (worse.length) return { ...base, verdict: "unclear", why: `mixed: ${better.join(", ")} better, ${worse.join(", ")} worse`, measures };
  if (better.length) return { ...base, verdict: "better", why: `${better.join(", ")} better`, measures };
  return { ...base, verdict: "unclear", why: "no clear difference", measures };
}

/** The step lines since a time, and what is missing from them (see `StepGaps`). */
export interface StepEvidence extends StepGaps {
  stats: StepStat[];
}

export interface OutcomeSources {
  backups: () => SettingBackup[];
  repoKey: (repoId: string) => string | undefined;
  stats: (sinceMs: number) => StepEvidence;
}

const defaultSources = (): OutcomeSources => ({
  backups: () => shownSettingBackups(storedEntryOf()),
  repoKey: (id) => {
    const r = getRepo(id);
    return r ? repoStatKey(r) : undefined;
  },
  stats: (since) => {
    const r = inspectStepStats({ since });
    // A lost line may have been a failure: it makes the windows that hold its time unclear. One whose time is not known, or a file
    // that was not read, can be anywhere.
    return { stats: r.stats, incomplete: r.unreadable > 0 || r.lostUnknown > 0, lostAt: r.lostAt };
  },
});

/**
 * The outcome of every setting change of the last `days` (default 30), newest first. Reads the backups, the repositories and the
 * step lines; writes nothing. Throws when a source cannot be read (an unreadable repository store is not "repository gone").
 */
export function settingChangeOutcomes(o: { now?: Date; days?: number; sources?: OutcomeSources } = {}): ChangeOutcome[] {
  const now = o.now ?? new Date();
  const days = o.days ?? 30;
  const src = o.sources ?? defaultSources();
  const keys = new Map<string, string | undefined>();
  const repoKey = (id: string) => {
    if (!keys.has(id)) keys.set(id, src.repoKey(id));
    return keys.get(id);
  };
  const all: SettingChange[] = [];
  for (const b of src.backups()) {
    const c = settingChangeOf(b, repoKey);
    if (c) all.push(c);
  }
  const nowMs = now.getTime();
  const recent = all.filter((c) => Date.parse(c.at) >= nowMs - days * DAY && Date.parse(c.at) <= nowMs);
  if (!recent.length) return [];
  const evidence = src.stats(nowMs - (days + 14) * DAY);
  return recent.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((c) => changeOutcome(c, evidence.stats, all, now, evidence));
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const pct = (n: number): string => `${n.toFixed(1)}%`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** One line, numbers and names only. */
export function changeOutcomeLine(o: ChangeOutcome): string {
  const ms = Date.parse(o.change.at);
  const when = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "?";
  const { before: b, after: a } = o;
  const so = o.final ? "" : " so far";
  return (
    `${when} ${o.change.watcherId.replace(CONTROL, "?")} ${o.change.paths.join(",")}: ${o.verdict}${so} — ${o.why}; ` +
    `failed ${pct(b.failedPct)} -> ${pct(a.failedPct)}, slot wait ${secs(b.slotWaitMs)} -> ${secs(a.slotWaitMs)}, ` +
    `median ${secs(b.medianMs)} -> ${secs(a.medianMs)} (${b.steps} -> ${a.steps} steps, ${o.days} days)`
  );
}
