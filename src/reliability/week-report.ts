// The weekly reliability report (#1035): each reliability target against last week, the incidents of the week with their
// postmortems (weekIncidents, #1135), the stories built for reliability, the slowest and most failing tests, and the cost of a
// finished story. Pure: the records go in, a report with short lines of Markdown comes out. The server reads the records
// (src/server/week-report-service.ts), saves the report once each Monday and the daily digest shows it.
import type { RunSummary } from "../engine/state.js";
import type { Incident } from "../monitor/incidents.js";
import type { OutcomeFacts } from "../outcome-facts.js";
import { endOfRun, firstDeliveries } from "../outcomes.js";
import { weekIncidents, WEEK_MS, type StoryStateOf, type WeekIncidents } from "./week-incidents.js";
import { computeReliability, STORIES_RULE_SINCE, type ReliabilityInput, type ReliabilitySettings, type TargetResult } from "./targets.js";

export const REPORT_VERSION = 1;
/** At most this many of each list (stories, slow tests, failing tests) are shown; the report says how many more there are. */
export const MAX_ROWS = 5;
const MAX_TEXT = 100;

/** A story the Foundry made for a reliability problem (a gap story of a postmortem, a bug story of a finding). */
export interface StoryRef { repo: string; issue: number }
export interface SlowTest { repo: string; file: string; seconds: number }
export interface FailingTest { test: string; failedIn: number }

export interface WeekReportInput {
  now: Date;
  settings: ReliabilitySettings;
  /** The records of the targets, with at least 14 days of history (this week and last week). */
  input: ReliabilityInput;
  incidents: readonly Incident[];
  /** The GitHub state of a gap story, as far as the Foundry knows it. */
  stateOf?: StoryStateOf;
  /** The stories made for reliability problems; the report counts those that a run delivered this week. */
  reliabilityStories?: readonly StoryRef[];
  slowTests?: readonly SlowTest[];
  failingTests?: readonly FailingTest[];
}

export interface TargetRow {
  id: string;
  label: string;
  objective: number;
  counts: TargetResult["counts"];
  /** This week (the last 7 days); null when nothing was counted. */
  value: number | null;
  /** The 7 days before; null when nothing was counted. */
  previous: number | null;
  /** Whether this week met the objective; null when nothing was counted. */
  met: boolean | null;
  /** What is left of the error budget this week: bad events allowed minus used; null when nothing was counted. */
  budgetLeft: number | null;
  budgetAllowed: number | null;
}
export interface FinishedStory extends StoryRef { cost: number; at: string }
export interface CostRow {
  /** Stories first delivered this week and last week. */
  stories: number;
  previousStories: number;
  /** The cost in USD of all runs of those stories divided by their number; null when none was delivered. */
  perStory: number | null;
  previousPerStory: number | null;
}
export interface WeekReport {
  version: typeof REPORT_VERSION;
  at: string;
  from: string;
  to: string;
  /** The Monday of the week the report was made for, local date "YYYY-MM-DD". */
  day: string;
  targets: TargetRow[];
  incidents: WeekIncidents;
  /** Reliability stories delivered this week. */
  stories: StoryRef[];
  slowTests: SlowTest[];
  slowTestsMore: number;
  failingTests: FailingTest[];
  failingTestsMore: number;
  cost: CostRow;
  lines: string[];
}

const round = (n: number, digits = 1): number => Math.round(n * 10 ** digits) / 10 ** digits;
const clean = (v: string): string => v.replace(/[^\w./:@#+ -]/g, "").slice(0, MAX_TEXT);
const percent = (v: number | null): string => (v === null ? "no data" : `${round(v * 100)}%`);
const usd = (v: number | null): string => (v === null ? "no data" : `$${v.toFixed(2)}`);

/** The local date of the Monday on or before `d` ("YYYY-MM-DD"): the key of a week's report. */
export function mondayOf(d: Date): string {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}-${String(m.getDate()).padStart(2, "0")}`;
}

/** The stories (a GitHub issue each) whose first delivery ended in [from, to), with what all their runs cost. Pure. */
export function finishedStories(runs: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>, from: number, to: number): FinishedStory[] {
  const { byKey, first } = firstDeliveries(runs, (r) => facts.get(r.runId));
  const out: FinishedStory[] = [];
  for (const [key, d] of first) {
    if (!key.includes("#issue:")) continue;
    const end = endOfRun(d);
    if (!(end >= from && end < to)) continue;
    const repo = d.vars?.github_repo;
    const issue = Number(d.vars?.issue);
    if (typeof repo !== "string" || !Number.isSafeInteger(issue)) continue;
    const cost = (byKey.get(key) ?? []).reduce((n, r) => n + (Number.isFinite(r.totalCostUsd) ? r.totalCostUsd : 0), 0);
    out.push({ repo, issue, cost, at: new Date(end).toISOString() });
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

const perStory = (list: readonly FinishedStory[]): number | null => (list.length ? round(list.reduce((n, s) => n + s.cost, 0) / list.length, 4) : null);

function targetRows(now: Date, input: ReliabilityInput, settings: ReliabilitySettings): { rows: TargetRow[]; storiesAssumed: { now: number; before: number } } {
  const before = computeReliability({ ...input, now: new Date(now.getTime() - WEEK_MS) }, settings);
  const prev = new Map(before.map((t) => [t.id, t.windows.find((w) => w.days === 7)?.value ?? null]));
  const current = computeReliability(input, settings);
  const assumedOf = (list: readonly TargetResult[]): number => list.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7)?.assumed ?? 0;
  const rows = current.map((t): TargetRow => {
    const w = t.windows.find((x) => x.days === 7);
    return {
      id: t.id, label: t.label, objective: t.objective, counts: t.counts,
      value: w?.value ?? null, previous: prev.get(t.id) ?? null, met: w?.met ?? null,
      budgetLeft: w && w.counted ? w.budget.left : null, budgetAllowed: w && w.counted ? w.budget.allowed : null,
    };
  });
  return { rows, storiesAssumed: { now: assumedOf(current), before: assumedOf(before) } };
}

/** The note of the stories line (#2169): the date the rule changed, when the two weeks span it, and the stories that count as helped only because a resume has no recorded maker. */
export function storiesNote(from: number, to: number, assumed: { now: number; before: number }): string {
  const since = Date.parse(STORIES_RULE_SINCE);
  const spans = from - WEEK_MS < since && since <= to;
  if (!spans && assumed.now === 0 && assumed.before === 0) return "";
  const unknown = assumed.now > 0 || assumed.before > 0
    ? `; ${assumed.now} this week and ${assumed.before} last week count as helped only because their runs do not record who resumed them`
    : "";
  return ` Counted by the rule of ${STORIES_RULE_SINCE}: a resume the Foundry made by itself is no help${unknown}.`;
}

/** "last week 98%, up 1.1 points", "…, the same", or "last week: no data" when one week has no data. */
export function changeText(value: number | null, previous: number | null): string {
  if (value === null || previous === null) return "last week: no data";
  const d = round((value - previous) * 100);
  return d === 0 ? `last week ${percent(previous)}, the same` : `last week ${percent(previous)}, ${d > 0 ? "up" : "down"} ${Math.abs(d)} ${Math.abs(d) === 1 ? "point" : "points"}`;
}

function budgetText(t: TargetRow): string {
  if (t.budgetLeft === null || t.budgetAllowed === null) return "no budget to show";
  return t.budgetLeft < 0 ? `error budget overspent by ${round(-t.budgetLeft)}` : `error budget ${round(t.budgetLeft)} of ${round(t.budgetAllowed)} left`;
}

/** The report for `now`. Never throws for a record that cannot be read: that part is empty. */
export function weekReport(i: WeekReportInput): WeekReport {
  const to = i.now.getTime();
  const from = to - WEEK_MS;
  const { rows: targets, storiesAssumed } = targetRows(i.now, i.input, i.settings);
  const incidents = weekIncidents(i.incidents, i.now, i.stateOf);
  const done = finishedStories(i.input.runs, i.input.facts, from, to);
  const last = finishedStories(i.input.runs, i.input.facts, from - WEEK_MS, from);
  const wanted = new Set((i.reliabilityStories ?? []).map((s) => `${s.repo.toLowerCase()}#${s.issue}`));
  const stories = done.filter((s) => wanted.has(`${s.repo.toLowerCase()}#${s.issue}`)).map(({ repo, issue }) => ({ repo, issue }));
  const slow = (i.slowTests ?? []).slice(0, MAX_ROWS);
  const failing = (i.failingTests ?? []).slice(0, MAX_ROWS);
  const cost: CostRow = { stories: done.length, previousStories: last.length, perStory: perStory(done), previousPerStory: perStory(last) };

  const lines: string[] = [];
  lines.push("Targets, the last 7 days against the 7 days before:");
  for (const t of targets) {
    lines.push(`- ${t.label}: ${percent(t.value)} (objective ${percent(t.objective)}, ${t.met === null ? "no data" : t.met ? "met" : "missed"}), ${changeText(t.value, t.previous)}; ${budgetText(t)}.${t.id === "stories_unaided" ? storiesNote(from, to, storiesAssumed) : ""}`);
  }
  lines.push("Incidents:", ...incidents.lines.map((l) => (l.startsWith("-") || l.startsWith(" ") ? l : `- ${l}`)));
  lines.push(
    stories.length
      ? `Stories built for reliability: ${stories.length} delivered (${stories.slice(0, MAX_ROWS).map((s) => `${clean(s.repo)}#${s.issue}`).join(", ")}${stories.length > MAX_ROWS ? `, and ${stories.length - MAX_ROWS} more` : ""}).`
      : "Stories built for reliability: none delivered this week.",
  );
  lines.push(
    slow.length
      ? `Slowest tests: ${slow.map((t) => `${clean(t.file)} (${clean(t.repo)}, ${round(t.seconds)} s)`).join("; ")}.`
      : "Slowest tests: no test times this week.",
  );
  lines.push(
    failing.length
      ? `Most failing tests: ${failing.map((t) => `${clean(t.test)} (failed in ${t.failedIn} ${t.failedIn === 1 ? "story" : "stories"})`).join("; ")}.`
      : "Most failing tests: none named this week.",
  );
  lines.push(
    cost.perStory === null
      ? `Cost per finished story: no story was finished this week (last week ${usd(cost.previousPerStory)}).`
      : `Cost per finished story: ${usd(cost.perStory)} over ${cost.stories} ${cost.stories === 1 ? "story" : "stories"} (last week ${usd(cost.previousPerStory)}).`,
  );

  return {
    version: REPORT_VERSION, at: i.now.toISOString(), from: new Date(from).toISOString(), to: i.now.toISOString(), day: mondayOf(i.now),
    targets, incidents, stories,
    slowTests: slow.map((t) => ({ ...t })), slowTestsMore: Math.max(0, (i.slowTests?.length ?? 0) - slow.length),
    failingTests: failing.map((t) => ({ ...t })), failingTestsMore: Math.max(0, (i.failingTests?.length ?? 0) - failing.length),
    cost, lines,
  };
}

/** True from Monday 06:00 (this machine's clock): the report of the week is due then, before the digest at 07:30. */
export function reportDue(now: Date, savedDay: string | undefined): boolean {
  return savedDay !== mondayOf(now) && (now.getDay() !== 1 || now.getHours() >= 6);
}
