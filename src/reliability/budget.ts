// The error budget changes what is built first (#1032). When a reliability target has used its error budget over the last
// 7 days, the repository builds its reliability work (bug stories, stories of a reliability epic) before feature stories and
// starts no new feature story while such work waits. Pure rules here; the small record of the state is in budget-record.ts.
import { epicOf, isTrackingEpic } from "../queue/issue-list.js";
import { budgetOf as targetBudget, computeReliability, type ReliabilityInput, type ReliabilitySettings, type TargetId, type TargetResult } from "./targets.js";

/** The window the budget is judged over. */
export const BUDGET_DAYS = 7;
/** The longest override an admin can set. */
export const MAX_OVERRIDE_HOURS = 168;

/** A target whose error budget is used up over the last 7 days. */
export interface SpentTarget {
  id: TargetId;
  label: string;
  /** Bad events (or minutes) in the window. */
  used: number;
  /** What the objective allows in the window. */
  allowed: number;
  /** used - allowed (0 or more). */
  over: number;
  counts: TargetResult["counts"];
}

/** The targets that have used their error budget over the last 7 days: something counted, something bad, nothing left. */
export function spentTargets(results: readonly TargetResult[]): SpentTarget[] {
  const out: SpentTarget[] = [];
  for (const t of results) {
    const w = t.windows.find((x) => x.days === BUDGET_DAYS);
    if (!w || !w.counted || w.bad <= 0 || w.budget.left > 0) continue;
    out.push({ id: t.id, label: t.label, used: w.budget.used, allowed: w.budget.allowed, over: Math.round(Math.max(0, -w.budget.left) * 100) / 100, counts: t.counts });
  }
  return out;
}

/** The share of the 7-day error budget that, once used, is reported before it is spent (#1274). */
export const LOW_SHARE = 0.75;

/** A target that used at least `LOW_SHARE` of its 7-day budget, or all of it (#1274). */
export interface LowTarget {
  id: TargetId;
  label: string;
  counts: TargetResult["counts"];
  used: number;
  allowed: number;
  left: number;
  /** Nothing is left: the budget is spent. */
  spent: boolean;
}

/** The targets with something bad in the last 7 days that used at least `share` of their budget (all of it counts too). */
export function lowTargets(results: readonly TargetResult[], share: number = LOW_SHARE): LowTarget[] {
  const out: LowTarget[] = [];
  for (const t of results) {
    const w = t.windows.find((x) => x.days === BUDGET_DAYS);
    if (!w || !w.counted || w.bad <= 0) continue;
    const spent = w.budget.left <= 0;
    if (!spent && w.budget.used < share * w.budget.allowed) continue;
    out.push({ id: t.id, label: t.label, counts: t.counts, used: w.budget.used, allowed: w.budget.allowed, left: w.budget.left, spent });
  }
  return out;
}

/** The short window of the burn check (#1520): the last day. */
export const BURN_DAYS = 1;
/** The share of the 7-day budget that, used within `BURN_DAYS`, is a fast burn (#1520). */
export const BURN_SHARE = 0.25;
/** The fewest bad events (or minutes) in the last day that count as a burn. */
export const BURN_MIN_BAD = 2;

/** A target that used at least `BURN_SHARE` of its 7-day budget in the last day and is not yet low (#1520). */
export interface BurningTarget {
  id: TargetId;
  label: string;
  counts: TargetResult["counts"];
  /** Bad events (or minutes) in the last day. */
  usedDay: number;
  /** Bad events (or minutes) in 7 days. */
  used: number;
  allowed: number;
  left: number;
}

/**
 * The targets that burn their 7-day budget fast: at least `share` of it used in the last day, not yet low or spent (those are
 * left to `lowTargets`). Needs the 1-day window in `results`. Releases are not judged: they date at the time they were seen,
 * and turn bad only after the release limit, which is past a one-day window.
 */
export function burningTargets(results: readonly TargetResult[], share: number = BURN_SHARE): BurningTarget[] {
  const out: BurningTarget[] = [];
  for (const t of results) {
    if (t.id === "release_installed") continue;
    const week = t.windows.find((x) => x.days === BUDGET_DAYS);
    const day = t.windows.find((x) => x.days === BURN_DAYS);
    if (!week || !day || !week.counted || week.budget.allowed <= 0 || week.budget.left <= 0) continue;
    if (week.budget.used >= LOW_SHARE * week.budget.allowed) continue;
    if (day.bad < BURN_MIN_BAD || day.bad < share * week.budget.allowed) continue;
    out.push({ id: t.id, label: t.label, counts: t.counts, usedDay: day.bad, used: week.budget.used, allowed: week.budget.allowed, left: week.budget.left });
  }
  return out;
}

/** The share of the 7-day budget used in the last day, in whole percent. */
export function burnPercent(t: Pick<BurningTarget, "usedDay" | "allowed">): number {
  return t.allowed > 0 ? Math.round((t.usedDay / t.allowed) * 100) : 100;
}

/** How many days the rest of the budget lasts at the pace of the last day (1 decimal; 0 when nothing was used). */
export function daysLeft(t: Pick<BurningTarget, "usedDay" | "left">): number {
  return t.usedDay > 0 ? Math.round((t.left / t.usedDay) * 10) / 10 : 0;
}

/** A target where one more bad event would use up the 7-day budget, while less than `LOW_SHARE` of it is used (#1527). */
export interface EdgeTarget {
  id: TargetId;
  label: string;
  counts: TargetResult["counts"];
  used: number;
  allowed: number;
  left: number;
}

/**
 * The targets one bad event from a used-up budget that are not yet low. A new bad event is also counted, so it raises what is
 * allowed: the budget is worked out with it. Targets counted in minutes have no single next event and are not judged.
 */
export function edgeTargets(results: readonly TargetResult[]): EdgeTarget[] {
  const out: EdgeTarget[] = [];
  for (const t of results) {
    if (t.counts === "minutes") continue;
    const w = t.windows.find((x) => x.days === BUDGET_DAYS);
    if (!w || !w.counted || w.bad < 1 || w.budget.left <= 0) continue;
    if (w.budget.used >= LOW_SHARE * w.budget.allowed) continue;
    if (targetBudget(t.objective, w.bad + 1, w.counted + 1).left > 0) continue;
    out.push({ id: t.id, label: t.label, counts: t.counts, used: w.budget.used, allowed: w.budget.allowed, left: w.budget.left });
  }
  return out;
}

/** The window of the shrink check (#2154): the 7-day window as it is in 24 hours, when nothing new is counted. */
export const SHRINK_DAYS = BUDGET_DAYS - 1;

/** A target whose budget is used up at the 24-hour mark as old events leave the 7-day window, while it is not yet low (#2154). */
export interface ShrinkTarget {
  id: TargetId;
  label: string;
  counts: TargetResult["counts"];
  used: number;
  allowed: number;
  left: number;
  /** Bad events of the last 6 days: what stays in the window in 24 hours. */
  usedNext: number;
  /** What the objective allows of the last 6 days. */
  allowedNext: number;
  /** Counted events older than 6 days: they leave the window within 24 hours. */
  leaving: number;
}

/**
 * The targets counted in stories or faults whose 7-day budget still has room and is less than `LOW_SHARE` used, but is used up
 * in 24 hours: the good events older than 6 days leave the window, the bad ones stay. Needs the 6-day window in `results`
 * (the 7-day window as it will be, if nothing new is counted). Only the 24-hour mark is judged, not the time between.
 */
export function shrinkTargets(results: readonly TargetResult[]): ShrinkTarget[] {
  const out: ShrinkTarget[] = [];
  for (const t of results) {
    if (t.counts !== "stories" && t.counts !== "faults") continue;
    const week = t.windows.find((x) => x.days === BUDGET_DAYS);
    const next = t.windows.find((x) => x.days === SHRINK_DAYS);
    if (!week || !next) continue;
    if (!week.counted || week.bad < 1 || week.budget.left <= 0 || week.budget.used >= LOW_SHARE * week.budget.allowed) continue;
    if (!next.counted || next.bad < 1 || next.budget.left > 0) continue;
    out.push({
      id: t.id, label: t.label, counts: t.counts, used: week.budget.used, allowed: week.budget.allowed, left: week.budget.left,
      usedNext: next.bad, allowedNext: next.budget.allowed, leaving: week.counted - next.counted,
    });
  }
  return out;
}

/** A target that stories still running, which already needed help, would use up if they end as bad (#2036). */
export interface PendingTarget {
  id: TargetId;
  label: string;
  counts: TargetResult["counts"];
  used: number;
  allowed: number;
  left: number;
  /** How many such stories are still running. */
  pending: number;
  /** Their issue numbers (at most `PENDING_ISSUES_SHOWN`, ascending). */
  issues: number[];
}
export const PENDING_ISSUES_SHOWN = 5;

/**
 * The targets that running stories, which already needed help, would use up if they end as bad (#2036). Only the stories target
 * is judged: the others have no event that is bad before it is counted. A budget that is used up now is left to `spentTargets`.
 */
export function pendingTargets(results: readonly TargetResult[], pending: { count: number; issues: readonly number[] }): PendingTarget[] {
  const n = pending.count;
  if (!(n >= 1)) return [];
  const out: PendingTarget[] = [];
  for (const t of results) {
    if (t.id !== "stories_unaided") continue;
    const w = t.windows.find((x) => x.days === BUDGET_DAYS);
    if (!w) continue;
    if (w.counted > 0 && w.bad > 0 && w.budget.left <= 0) continue;
    if (targetBudget(t.objective, w.bad + n, w.counted + n).left > 0) continue;
    out.push({ id: t.id, label: t.label, counts: t.counts, used: w.budget.used, allowed: w.budget.allowed, left: w.budget.left, pending: n, issues: pending.issues.slice(0, PENDING_ISSUES_SHOWN) });
  }
  return out;
}

/** Waits for `p`, but rejects as soon as `signal` is aborted, so a request that never answers does not hold its caller (#1274). */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** The share of the budget used, in whole percent (100 when nothing is allowed). */
export function usedPercent(t: Pick<LowTarget, "used" | "allowed">): number {
  return t.allowed > 0 ? Math.round((t.used / t.allowed) * 100) : 100;
}

const same = (a: string | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();

/**
 * The records that count for one repository. Its runs, its incidents and its findings count for it. What belongs to the Foundry
 * itself (updates, the health route, an incident or finding that names no repository) counts only for the Foundry's own repository.
 */
export function inputForRepo(input: ReliabilityInput, repo: string, selfRepo: string | undefined): ReliabilityInput {
  const own = selfRepo !== undefined && same(selfRepo, repo);
  const mine = (r: string | undefined) => (r === undefined ? own : same(r, repo));
  return {
    now: input.now,
    runs: input.runs.filter((r) => same(typeof r.vars?.github_repo === "string" ? r.vars.github_repo : undefined, repo)),
    facts: input.facts,
    releases: own ? input.releases : [],
    incidents: input.incidents.filter((i) => mine((i as { repo?: string }).repo)),
    findings: input.findings.filter((f) => mine((f as { repo?: string }).repo)),
    up: own ? input.up : { version: 1, days: {} },
    // the up-minutes count as health_up for the own repository only, but every repository's faults are judged against them (#1916)
    monitorUp: input.monitorUp ?? input.up,
  };
}

/** The spent targets of one repository. */
export function spentFor(input: ReliabilityInput, settings: ReliabilitySettings, repo: string, selfRepo: string | undefined): SpentTarget[] {
  return spentTargets(computeReliability(inputForRepo(input, repo, selfRepo), settings));
}

const countWord = (t: Pick<SpentTarget, "counts">) => ({ stories: "stories", releases: "releases", minutes: "minutes", faults: "faults" })[t.counts];
const num = (n: number) => String(Math.round(n * 10) / 10);

/** One target in words: "Stories done without help: 4 bad stories, 1.5 allowed, 2.5 over". */
export function spentText(t: SpentTarget): string {
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed, ${num(t.over)} over`;
}

/** One low target in words: "Stories done without help: 4 bad stories in 7 days, 5 allowed, 80% used". */
export function lowText(t: LowTarget): string {
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed, ${usedPercent(t)}% used`;
}

/** One burning target in words. */
export function burnText(t: BurningTarget): string {
  return `${t.label}: ${num(t.usedDay)} bad ${countWord(t)} in the last 24 hours, ${num(t.used)} in 7 days, ${num(t.allowed)} allowed in 7 days, ${burnPercent(t)}% of the budget used in one day`;
}

/** One target at the edge in words. */
export function edgeText(t: EdgeTarget): string {
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed, ${num(t.left)} left; one more bad one uses up the budget`;
}

/** One shrinking target in words. */
export function shrinkText(t: ShrinkTarget): string {
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed; ${t.leaving} older than 6 days leave the window within 24 hours, then ${num(t.usedNext)} bad, ${num(t.allowedNext)} allowed: the budget is used up`;
}

/** One pending target in words. */
export function pendingText(t: PendingTarget): string {
  const list = t.issues.length ? ` (${t.issues.map((i) => `#${i}`).join(", ")})` : "";
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed, ${t.pending} more already needed help and are still running${list}; if they end as bad, the budget is used up`;
}

/** The notice for the owner: which target, by how much, and what is built first now. */
export function noticeText(repo: string, targets: readonly SpentTarget[]): string {
  return `${repo} has used the error budget of ${targets.map(spentText).join("; ")}. Bug stories and stories of a reliability epic go first now, and no new feature story starts while they wait.`;
}

/** The one line of the digest when the budget is back: which target. */
export function backText(repo: string, targets: readonly string[]): string {
  return `${repo}: back within the error budget (${targets.join(", ")}); the normal order is back.`;
}

// ---- which stories are reliability work

interface IssueLike { number: number; title?: string; body?: string | null; labels?: readonly ({ name?: string } | string)[] }
const labelsOf = (i: IssueLike): string[] => (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "").trim().toLowerCase()).filter(Boolean);
const RELIABILITY = /reliab/i;

/** The numbers of the reliability epics: epics whose title says reliability or that carry a `reliability` label. */
export function reliabilityEpics(all: readonly IssueLike[]): Set<number> {
  const out = new Set<number>();
  for (const i of all) {
    if (!isTrackingEpic({ number: i.number, body: i.body, labels: i.labels })) continue;
    if (RELIABILITY.test(i.title ?? "") || labelsOf(i).includes("reliability")) out.add(i.number);
  }
  return out;
}

/** Is this story reliability work: a priority (bug) label, a `reliability` label, or an epic that is a reliability epic? */
export function isReliabilityWork(issue: IssueLike, epics: ReadonlySet<number>, priorityLabels: readonly string[]): boolean {
  const names = labelsOf(issue);
  const prio = new Set(priorityLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  if (names.some((n) => prio.has(n) || n === "reliability")) return true;
  const epic = epicOf({ number: issue.number, body: issue.body });
  return epic !== undefined && epics.has(epic);
}

// ---- the state of one repository

/** The state of one repository as the queue sees it. */
export interface RepoBudget {
  repo: string;
  /** The budget is spent and no override holds: reliability work goes first. */
  active: boolean;
  /** The targets whose budget is spent (also while overridden). */
  targets: SpentTarget[];
  /** An admin override that still holds: the normal order applies until `until`. */
  override?: { until: string; by: string; at: string };
  /** The notice text, when there are spent targets. */
  notice?: string;
  /** Targets that used at least LOW_SHARE of their 7-day budget, or all of it (#1274). */
  low?: LowTarget[];
  /** Targets that used at least BURN_SHARE of their 7-day budget in the last day, not yet low (#1520). */
  burning?: BurningTarget[];
  /** Targets one bad event from a used-up budget, not yet low (#1527). */
  edge?: EdgeTarget[];
  /** Targets whose budget is used up at the 24-hour mark as old events leave the window, not yet low (#2154). */
  shrink?: ShrinkTarget[];
  /** Targets that running stories which already needed help would use up if they end as bad (#2036). */
  pending?: PendingTarget[];
  /** Pending stories cannot be judged now (an unreadable or unloaded run, missing evidence of an open story): no pending finding opens or closes (#2036). */
  pendingUnsure?: boolean;
  /** Targets whose records could not be read in full: that such a target is not in `low` says nothing (#1274). */
  unknown?: TargetId[];
  /** When the records were read (ISO); a later answer is newer (#1274). */
  readAt?: string;
}

export function budgetOf(repo: string, targets: SpentTarget[], override: RepoBudget["override"], now: Date): RepoBudget {
  const held = override && Date.parse(override.until) > now.getTime() ? override : undefined;
  return { repo, active: targets.length > 0 && !held, targets, ...(held ? { override: held } : {}), ...(targets.length ? { notice: noticeText(repo, targets) } : {}) };
}

/** A feature story may not start while the budget holds reliability work first and such work waits. */
export function holdsFeature(b: RepoBudget | undefined, reliabilityWaiting: boolean): boolean {
  return !!b?.active && reliabilityWaiting;
}
