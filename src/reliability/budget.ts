// The error budget changes what is built first (#1032). When a reliability target has used its error budget over the last
// 7 days, the repository builds its reliability work (bug stories, stories of a reliability epic) before feature stories and
// starts no new feature story while such work waits. Pure rules here; the small record of the state is in budget-record.ts.
import { epicOf, isTrackingEpic } from "../queue/issue-list.js";
import { computeReliability, type ReliabilityInput, type ReliabilitySettings, type TargetId, type TargetResult } from "./targets.js";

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
  };
}

/** The spent targets of one repository. */
export function spentFor(input: ReliabilityInput, settings: ReliabilitySettings, repo: string, selfRepo: string | undefined): SpentTarget[] {
  return spentTargets(computeReliability(inputForRepo(input, repo, selfRepo), settings));
}

const countWord = (t: SpentTarget) => ({ stories: "stories", releases: "releases", minutes: "minutes", faults: "faults" })[t.counts];
const num = (n: number) => String(Math.round(n * 10) / 10);

/** One target in words: "Stories done without help: 4 bad stories, 1.5 allowed, 2.5 over". */
export function spentText(t: SpentTarget): string {
  return `${t.label}: ${num(t.used)} bad ${countWord(t)} in 7 days, ${num(t.allowed)} allowed, ${num(t.over)} over`;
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
}

export function budgetOf(repo: string, targets: SpentTarget[], override: RepoBudget["override"], now: Date): RepoBudget {
  const held = override && Date.parse(override.until) > now.getTime() ? override : undefined;
  return { repo, active: targets.length > 0 && !held, targets, ...(held ? { override: held } : {}), ...(targets.length ? { notice: noticeText(repo, targets) } : {}) };
}

/** A feature story may not start while the budget holds reliability work first and such work waits. */
export function holdsFeature(b: RepoBudget | undefined, reliabilityWaiting: boolean): boolean {
  return !!b?.active && reliabilityWaiting;
}
