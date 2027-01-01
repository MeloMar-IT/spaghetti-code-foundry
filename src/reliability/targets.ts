// The reliability targets (#1031): a few clear targets the Foundry measures itself, each with a value over 7 and 30 days
// and an error budget. Pure: the inputs are plain data that src/reliability/input.ts reads from the records the Foundry keeps.
// Every target is a share of good events (or good minutes) with an objective; the budget is how many bad ones it may still have.
import { isRefinementRun } from "../auth/run-owner.js";
import type { RunSummary } from "../engine/state.js";
import type { Finding } from "../monitor/findings.js";
import { wholeResumesBy } from "../monitor/healing.js";
import type { Incident } from "../monitor/incidents.js";
import type { OutcomeFacts } from "../outcome-facts.js";
import { healingOf, healingReadInFull, healingRunOf, linkedCaseOf, openCase } from "../monitor/healing.js";
import { endOfRun, firstDeliveries, round4 } from "../outcomes.js";
import { downBetween, upMinutes, type ReleaseRecord, type UpRecord } from "./record.js";

export const TARGET_IDS = ["stories_unaided", "release_installed", "branches_green", "fault_found", "health_up"] as const;
export type TargetId = (typeof TARGET_IDS)[number];
export const WINDOW_DAYS = [7, 30] as const;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** A red branch becomes an incident after this long (src/monitor/incidents.ts), so a shorter limit cannot be measured. */
export const RED_LIMIT_MS = HOUR;

/** The settings (`reliability` in config.yaml): the objective of each target (a share from 0 to 1) and the two limits an admin can move. */
export interface ReliabilitySettings {
  stories_unaided: number;
  release_installed: number;
  branches_green: number;
  fault_found: number;
  health_up: number;
  /** A release counts as installed in time within this many hours of when the self-update first saw it. */
  release_hours: number;
  /** A fault counts as found in time within this many minutes of when it could first be found. */
  found_minutes: number;
}
export const DEFAULT_SETTINGS: ReliabilitySettings = { stories_unaided: 0.9, release_installed: 0.95, branches_green: 0.99, fault_found: 0.9, health_up: 0.995, release_hours: 24, found_minutes: 60 };

export interface TargetDefinition {
  id: TargetId;
  label: string;
  /** What one counted thing is. */
  counts: "stories" | "releases" | "minutes" | "faults";
  /** The key of the objective in the settings. */
  setting: `reliability.${TargetId}`;
  owner: "admin";
  definition: string;
  exclusions: string;
}

/** The day the rule of "stories done without help" changed: the Foundry's own resumes are no help (#2139, #2169). */
export const STORIES_RULE_SINCE = "2027-01-01";

export const TARGET_DEFINITIONS: readonly TargetDefinition[] = [
  {
    id: "stories_unaided", label: "Stories done without help", counts: "stories", setting: "reliability.stories_unaided", owner: "admin",
    definition: "The share of stories (GitHub issues the Foundry worked on) that reached done with no help: delivered by a run, with no earlier run of the story that failed, was cancelled or was stopped (a run that failed and that the Foundry started again by itself as a new run, after the network, a usage limit or a failure before the work, is no help, as its record of repairs shows; a restart by a person, or a record that cannot be read in full, counts as help), and no help by a person in any of its runs: a resume or restart by a person, an approval or a rejection, or an answer to a question. A resume the Foundry made by itself is no help, whatever the reason: a wait for a code area, a restart or update, a usage or time limit, a network failure, or dependencies that are done. A resume whose maker is not recorded (runs of older versions) counts as help; the weekly report says how many stories that is. A story that ended failed counts as not done. Counted by when it was delivered or failed. This rule holds since 1 January 2027.",
    exclusions: "Stories still in progress, cancelled or stopped. Refinement runs. Runs without readable evidence cannot show a delivery.",
  },
  {
    id: "release_installed", label: "Release installed in time", counts: "releases", setting: "reliability.release_installed", owner: "admin",
    definition: "The share of commits of main that the self-update installed within the limit (24 hours by default) after it first saw them. An installed version holds every earlier commit of main, so it ends their wait too.",
    exclusions: "Commits that are not installed yet and are still within the limit. Commits seen before this record began. Nothing is counted while the self-update is off.",
  },
  {
    id: "branches_green", label: "develop and main not red", counts: "minutes", setting: "reliability.branches_green", owner: "admin",
    definition: "The share of minutes in which no watched repository had a develop or main branch that was red for more than 1 hour. Minutes after the first hour of a red branch are bad, until it is green again.",
    exclusions: "A branch that is red for less than 1 hour (no incident is made for it). Time when the Foundry did not watch.",
  },
  {
    id: "fault_found", label: "Fault found in time", counts: "faults", setting: "reliability.fault_found", owner: "admin",
    definition: "The share of faults that the monitor found within the limit (60 minutes by default) of when it could first be found: when its detector's limit was passed, the N-th event happened or the event that makes it a fault happened, else its newest evidence. The finding is the check that first saw it.",
    exclusions: "Faults with no such time, among them faults found before this measure changed (#1989). Faults whose wait until they were found holds a minute in which the server, and so its monitor, was not running (#1916).",
  },
  {
    id: "health_up", label: "Server answers its health route", counts: "minutes", setting: "reliability.health_up", owner: "admin",
    definition: "The share of minutes in which the server was running and its heartbeat, the same loop that answers the health route, was written at least once.",
    exclusions: "Minutes before the first record. The current minute.",
  },
];

export interface ErrorBudget {
  /** How many bad events (or minutes) the objective allows in this window: (1 - objective) × counted. */
  allowed: number;
  used: number;
  /** allowed - used; below 0 when it is overspent. */
  left: number;
  /** left ÷ allowed (below 0 when overspent, 1 when none is used); null when nothing is allowed. */
  leftShare: number | null;
}
export interface TargetWindow {
  days: number;
  /** good ÷ counted; null when nothing was counted. */
  value: number | null;
  good: number;
  bad: number;
  counted: number;
  /** Items that did not count (still open, no evidence). */
  left_out: number;
  budget: ErrorBudget;
  /** Whether the target is met; null when nothing was counted. */
  met: boolean | null;
  /** Stories counted as helped only because a resume of their runs has no recorded maker (#2169). Set only when above 0. */
  assumed?: number;
}
export interface TargetResult {
  id: TargetId;
  label: string;
  objective: number;
  /** The limit in words, where there is one ("24 hours"). */
  limit?: string;
  counts: TargetDefinition["counts"];
  windows: TargetWindow[];
}

/** One event of a target: when it happened, whether it was good, or that it did not count. */
interface Event { at: number; good: boolean; /** Bad only because a resume has no recorded maker (#2169). */ assumed?: true }
interface Counted { events: Event[]; leftOut: number }

export interface ReliabilityInput {
  now: Date;
  /** Every run that may matter (ended in the longest window, or the earlier runs of the same stories), with the facts of settled ones. */
  runs: readonly RunSummary[];
  facts: ReadonlyMap<string, OutcomeFacts>;
  releases: readonly ReleaseRecord[];
  incidents: readonly Pick<Incident, "kind" | "start" | "end">[];
  findings: readonly Pick<Finding, "firstSeen" | "detectableAt">[];
  up: UpRecord;
  /** The minutes the server, and so its monitor, ran, for fault_found of every repository (#1916). Missing: up. */
  monitorUp?: UpRecord;
}

const stamp = (t: string | undefined): number => (typeof t === "string" ? Date.parse(t) : Number.NaN);

/** The resumes of a run that count as help (#2139): made by a person, or by a maker that cannot be told. A resume the
 *  Foundry made itself (healer "rule": a restart, an update, a limit, an outage) is no help. Without a whole record of
 *  the run's resumes, the larger of the observed and the recorded count counts, so lost records never make a story look better. */
export function helpResumes(r: RunSummary, f: OutcomeFacts | undefined): { help: number; unknown: number } {
  if (f && typeof f.personResumes === "number" && f.evidence?.read && !f.evidence.incomplete) {
    const help = whole(f.personResumes);
    return { help, unknown: Math.min(f.unknownResumes === undefined ? help : whole(f.unknownResumes), help) };
  }
  // No whole evidence (#2169): what run.json records says which resumes the Foundry made itself. Resumes it does not cover count as help.
  // a counter that is present but not a number cannot say "none": it counts as one resume of an unknown maker
  const malformed = r.resumes !== undefined && r.resumes !== null && (typeof r.resumes !== "number" || !Number.isFinite(r.resumes) || r.resumes < 0);
  const total = Math.max(whole(f?.resumes), whole(r.resumes), malformed ? 1 : 0);
  const log = Array.isArray(r.resumeLog) ? r.resumeLog.filter((e) => !!e && typeof e === "object") : [];
  // #2163: resumesBy counts who made each resume, when it covers them all
  const made = wholeResumesBy(r);
  const rule = Math.min(total, Math.max(whole(r.resumesByRule), log.filter((e) => e.by === "rule").length, made?.rule ?? 0));
  // a person's resume in the record is kept even when the counter lost it
  const owner = Math.max(whole(r.resumesByOwner), log.filter((e) => e.by === "owner").length, made?.owner ?? 0);
  const help = Math.max(total - rule, owner);
  return { help, unknown: Math.max(0, help - owner) };
}

/** A count from a stored record: a whole number of 0 or more, else 0. */
function whole(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Whether a story needed help from a person, or only has resumes whose maker is not recorded, over its runs so far. */
function helpOf(list: readonly RunSummary[], fx: (r: RunSummary) => OutcomeFacts | undefined, delivered: RunSummary | undefined, endedOnly: boolean): { person: boolean; unknown: boolean } {
  const ended = (r: RunSummary) => Number.isFinite(endOfRun(r));
  // #2174: a failed run is no help when the Foundry took up its failure again by itself as a new run
  let person = list.some((r) => (!endedOnly || ended(r)) && r !== delivered && r.status !== "succeeded" && failureNeededHelp(r, list));
  let unknown = false;
  for (const r of list) {
    const h = helpResumes(r, fx(r));
    if (h.help - h.unknown > 0) person = true;
    if (h.unknown > 0) unknown = true;
    if ((!endedOnly || ended(r)) && (fx(r)?.approvals.decided ?? 0) > 0) person = true;
    if (Array.isArray(r.answers) && r.answers.length > 0) person = true;
  }
  return { person, unknown };
}

/**
 * Whether an earlier run that did not succeed means the story needed help (#2174). A failed run is no help when a later
 * run of the story took up its open failure case with a start by a rule and no copy of the case has a start by a person.
 * Anything else, and anything that cannot be read in full, is help. Pure, never throws.
 */
export function failureNeededHelp(failed: RunSummary, story: readonly RunSummary[]): boolean {
  try {
    if (failed.status !== "failed") return true;
    if (!story.every((r) => healingReadInFull(r.healing))) return true;
    const open = openCase(healingOf(failed.healing));
    const endedAt = Date.parse(failed.finishedAt ?? "");
    if (!open || !Number.isFinite(endedAt)) return true;
    const linked = linkedCaseOf(story.map((r) => healingRunOf(r)), open.id);
    if (!linked || linked.c.owner !== undefined) return true;
    return !story.some((r) => linked.runs.has(r.runId) && Date.parse(r.startedAt) >= endedAt && startedByRule(r, linked.ids));
  } catch {
    return true;
  }
}

/** Whether a run holds a start by a fixed rule on the case: in a copy of it, or an unlinked start that the figures linked to it. */
function startedByRule(r: RunSummary, ids: ReadonlySet<string>): boolean {
  const h = healingOf(r.healing);
  if (!h) return false;
  return h.cases.some((c) => ids.has(c.id) && (c.rules ?? 0) > 0) || (h.unlinked?.starts.some((s) => s.by === "rule") ?? false);
}

/** The stories of the runs, each with the time it was delivered or failed and whether it needed help. Pure. */
export function storyEvents(runsIn: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>): Counted {
  const runs = runsIn.filter((r) => !!r && typeof r === "object" && !isRefinementRun(r.source));
  const fx = (r: RunSummary) => facts.get(r.runId);
  const { byKey, first } = firstDeliveries(runs, fx);
  const events: Event[] = [];
  let leftOut = 0;
  for (const [key, list] of byKey) {
    if (!key.includes("#issue:")) continue;
    const delivered = first.get(key);
    if (delivered) {
      const end = endOfRun(delivered);
      const before = list.filter((r) => Number.isFinite(endOfRun(r)) && endOfRun(r) <= end);
      const { person, unknown } = helpOf(before, fx, delivered, false);
      events.push({ at: end, good: !(person || unknown), ...(!person && unknown ? { assumed: true as const } : {}) });
      continue;
    }
    const ended = list.filter((r) => Number.isFinite(endOfRun(r))).sort((a, b) => endOfRun(b) - endOfRun(a));
    const newest = ended[0];
    if (newest && newest.status === "failed" && list.every((r) => Number.isFinite(endOfRun(r)))) events.push({ at: endOfRun(newest), good: false });
    else leftOut++;
  }
  return { events, leftOut };
}

/** The stories that are still running but already needed help (#2036). `failed` is true when this could not be worked out. */
export interface PendingStories { count: number; issues: number[]; failed?: true }
/** The pending stories, and the work keys of every undelivered story with a run that has not ended: their delivery decides it (#2036). */
export interface PendingAnalysis extends PendingStories { openKeys: string[] }

/**
 * Undelivered stories that already needed help and still have a run that has not ended (#2036): the stories `storyEvents`
 * leaves out for now, but that would count as bad if they end badly. Pure, never throws: on an error `failed` is set, so
 * the caller does not take it for "nothing pending".
 */
export function pendingAnalysis(runsIn: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>): PendingAnalysis {
  try {
    const runs = runsIn.filter((r) => !!r && typeof r === "object" && !isRefinementRun(r.source));
    const fx = (r: RunSummary) => facts.get(r.runId);
    const { byKey, first } = firstDeliveries(runs, fx);
    let count = 0;
    const issues: number[] = [];
    const openKeys: string[] = [];
    for (const [key, list] of byKey) {
      const at = key.indexOf("#issue:");
      if (at < 0 || first.has(key)) continue;
      const ended = (r: RunSummary) => Number.isFinite(endOfRun(r));
      if (list.every(ended)) continue;
      openKeys.push(key);
      const h = helpOf(list, fx, undefined, true);
      if (!h.person && !h.unknown) continue;
      count++;
      const suffix = key.slice(at + 7);
      const n = /^\d+$/.test(suffix) ? Number.parseInt(suffix, 10) : Number.NaN;
      if (Number.isSafeInteger(n) && n > 0) issues.push(n);
    }
    issues.sort((a, b) => a - b);
    return { count, issues, openKeys };
  } catch {
    return { count: 0, issues: [], openKeys: [], failed: true };
  }
}

/** The pending stories only (see pendingAnalysis). */
export function pendingBadStories(runs: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>): PendingStories {
  const a = pendingAnalysis(runs, facts);
  return a.failed ? { count: a.count, issues: a.issues, failed: true } : { count: a.count, issues: a.issues };
}

/** The releases that count: installed (late or in time), or not installed and past the limit. */
export function releaseEvents(releases: readonly ReleaseRecord[], now: Date, limitMs: number): Counted {
  const events: Event[] = [];
  let leftOut = 0;
  for (const r of releases) {
    const seen = stamp(r.seenAt);
    if (!Number.isFinite(seen)) continue;
    const installed = stamp(r.installedAt);
    if (Number.isFinite(installed)) events.push({ at: seen, good: installed - seen <= limitMs });
    else if (now.getTime() - seen > limitMs) events.push({ at: seen, good: false });
    else leftOut++;
  }
  return { events, leftOut };
}

/** The faults with a time from when they could first be found (#1989), good when found within the limit. */
export function faultEvents(findings: ReliabilityInput["findings"], limitMs: number, up?: UpRecord): Counted {
  const events: Event[] = [];
  let leftOut = 0;
  for (const f of findings) {
    const found = stamp(f.firstSeen);
    const detectable = stamp(f.detectableAt);
    if (!Number.isFinite(found) || !Number.isFinite(detectable)) {
      leftOut++;
      continue;
    }
    // the monitor cannot find a fault while the server is not running (#1916)
    if (up && downBetween(up, detectable, found) === true) {
      leftOut++;
      continue;
    }
    events.push({ at: found, good: Math.max(0, found - detectable) <= limitMs });
  }
  return { events, leftOut };
}

/** The bad time of the red branches: each incident is bad from one hour after its start to its end (or now). Merged, so two branches do not count twice. */
export function redIntervals(incidents: ReliabilityInput["incidents"], now: Date): [number, number][] {
  const spans: [number, number][] = [];
  for (const i of incidents) {
    if (i.kind !== "red-branch") continue;
    const start = stamp(i.start) + RED_LIMIT_MS;
    const end = i.end ? stamp(i.end) : now.getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) spans.push([start, end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

const clip = (spans: [number, number][], from: number, to: number): number => spans.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);

/** The budget of a window: what the objective allows of `counted`, what is used and what is left. */
export function budgetOf(objective: number, bad: number, counted: number): ErrorBudget {
  const allowed = Math.round((1 - objective) * counted * 100) / 100;
  const left = Math.round((allowed - bad) * 100) / 100;
  return { allowed, used: bad, left, leftShare: allowed > 0 ? round4(left / allowed) : null };
}

function windowOf(days: number, objective: number, good: number, bad: number, leftOut: number): TargetWindow {
  const counted = good + bad;
  return { days, value: counted ? round4(good / counted) : null, good, bad, counted, left_out: leftOut, budget: budgetOf(objective, bad, counted), met: counted ? bad <= (1 - objective) * counted + 1e-9 : null };
}

const eventsWindow = (c: Counted, from: number, to: number, days: number, objective: number): TargetWindow => {
  const inside = c.events.filter((e) => e.at >= from && e.at <= to);
  const w = windowOf(days, objective, inside.filter((e) => e.good).length, inside.filter((e) => !e.good).length, c.leftOut);
  const assumed = inside.filter((e) => e.assumed).length;
  return assumed > 0 ? { ...w, assumed } : w;
};

const hoursText = (ms: number) => `${Math.round((ms / HOUR) * 10) / 10} hours`;

/** The five targets over 7 and 30 days. Never throws: a target that cannot be worked out has no value. */
export function computeReliability(input: ReliabilityInput, settings: ReliabilitySettings = DEFAULT_SETTINGS, windowDays: readonly number[] = WINDOW_DAYS): TargetResult[] {
  const to = input.now.getTime();
  const limits = { release: settings.release_hours * HOUR, found: settings.found_minutes * MIN };
  const sources: Record<TargetId, () => Counted | undefined> = {
    stories_unaided: () => storyEvents(input.runs, input.facts),
    release_installed: () => releaseEvents(input.releases, input.now, limits.release),
    fault_found: () => faultEvents(input.findings, limits.found, input.monitorUp ?? input.up),
    branches_green: () => undefined,
    health_up: () => undefined,
  };
  const red = redIntervals(input.incidents, input.now);
  return TARGET_DEFINITIONS.map((def): TargetResult => {
    const objective = settings[def.id];
    const counted = sources[def.id]();
    const windows = windowDays.map((days): TargetWindow => {
      const from = to - days * DAY;
      try {
        if (def.id === "branches_green") {
          const total = Math.floor((to - from) / MIN);
          const bad = Math.min(total, Math.round(clip(red, from, to) / MIN));
          return windowOf(days, objective, total - bad, bad, 0);
        }
        if (def.id === "health_up") {
          const { up, total } = upMinutes(input.up, new Date(from), input.now);
          return windowOf(days, objective, up, total - up, 0);
        }
        return eventsWindow(counted ?? { events: [], leftOut: 0 }, from, to, days, objective);
      } catch {
        return windowOf(days, objective, 0, 0, 0);
      }
    });
    const limit = def.id === "release_installed" ? hoursText(limits.release) : def.id === "fault_found" ? `${settings.found_minutes} minutes` : undefined;
    return { id: def.id, label: def.label, objective, ...(limit ? { limit } : {}), counts: def.counts, windows };
  });
}
