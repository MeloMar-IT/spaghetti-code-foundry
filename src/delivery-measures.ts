import { median, percentile } from "./analyst/compare.js";
import { readDeliveryHistory, type DeliveryEvent } from "./environments/delivery-history.js";
import { readRepos as readDeploys, recordOf } from "./environments/deploy-store.js";
import { checksOf, readChecks } from "./environments/smoke-store.js";
import { entryOf, readWatches } from "./environments/watch-store.js";

/**
 * The delivery measures of one environment (#1794): lead time, deploys per day, change failure rate and time to restore, over 7 or 30
 * days. The pure functions work on millisecond times; `deliveryEventsOf` collects the events from the delivery history and the
 * stored records. Nothing here calls GitHub. Git is asked only through the injected `contains`, within the request's time budget.
 */

export const ENOUGH_DEPLOYS = 3;
export const MAX_LEAD_CHECKS = 300;
const DAY_MS = 86_400_000;

/** `approximate`: the deploy has no recorded completion (only its start is known), so its time is the start. */
export interface DeployEv { id: string; at: number; commit: string; state: "succeeded" | "failed" | "unknown"; approximate?: true }
export interface CheckEv { id: string; deployId: string; at: number; state: "passed" | "failed" }
export interface RollbackEv { id: string; deployId: string; rollbackDeployId: string; at: number }

export interface DeliveryEvents {
  deploys: DeployEv[];
  checks: CheckEv[];
  rollbacks: RollbackEv[];
  /** When the events start (the first record): earlier deploys are not known. */
  since?: number;
  /** Events at or before this time were dropped by the cap. */
  cutAt?: number;
  /** The history file could not be read; only the stored records were used. */
  unreadable?: true;
}

/** A story's change: the commit it pushed and the time of its first commit (undefined: not known). */
export interface LeadStory { commit: string; startMs?: number }

/** Is the change in the deploy? true, false, or null when git cannot tell. */
export type Contains = (storyCommit: string, deployCommit: string) => Promise<boolean | null>;

/** The request's time limit (`checkBudget` of src/environments/deployed.ts). */
export interface LeadBudget { late: Promise<void>; passed(): boolean }

export interface LeadTimeValue { medianMs: number | null; p90Ms: number | null; count: number; notMatched: number; noStart: number }
export interface DeliveryMeasures {
  days: number;
  /** Final deploys (succeeded, failed or unknown) in the window. */
  deploys: number;
  /** At least 3 final deploys. */
  enough: boolean;
  leadTime: LeadTimeValue;
  deployFrequency: { perDay: number; count: number };
  changeFailureRate: { value: number | null; failed: number; count: number };
  timeToRestore: { medianMs: number | null; count: number; open: number };
  /** The start of what is known, when it is later than the start of the window. */
  since: string | null;
  /** Events inside the window were dropped because there were too many. */
  partial: boolean;
  unreadable: boolean;
  /** Final deploys of the window whose time is their start, not a recorded completion. */
  approximate: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const byNumber = (a: number, b: number): number => a - b;
const byTime = (a: { at: number }, b: { at: number }): number => a.at - b.at;

/** The final deploys that started in the window, oldest first. */
function inWindow(events: DeliveryEvents, from: number, to: number): DeployEv[] {
  return events.deploys.filter((d) => d.at >= from && d.at <= to).sort(byTime);
}

/** Successful deploys per day of the window. */
export function deployFrequency(events: DeliveryEvents, from: number, to: number, days: number): { perDay: number; count: number } {
  const count = inWindow(events, from, to).filter((d) => d.state === "succeeded").length;
  return { perDay: round2(count / days), count };
}

/** Deploys of the window followed by a failed check or a rollback, of all final deploys of the window. A deploy counts once. */
export function changeFailureRate(events: DeliveryEvents, from: number, to: number): { value: number | null; failed: number; count: number } {
  const deploys = inWindow(events, from, to);
  const bad = new Set<string>();
  for (const c of events.checks) if (c.state === "failed") bad.add(c.deployId);
  for (const r of events.rollbacks) bad.add(r.deployId);
  const failed = deploys.filter((d) => bad.has(d.id)).length;
  return { value: deploys.length ? failed / deploys.length : null, failed, count: deploys.length };
}

/**
 * From a failed check to the next passing check or successful rollback deploy. Failed checks in a row are one episode. An episode
 * that started in the window and has no recovery is `open` and is left out of the median.
 */
export function timeToRestore(events: DeliveryEvents, from: number, to: number): { medianMs: number | null; count: number; open: number } {
  const timeline: { at: number; fail: boolean }[] = [];
  for (const c of events.checks) timeline.push({ at: c.at, fail: c.state === "failed" });
  // a rollback recovers at the start of its own deploy, and only when that deploy succeeded
  for (const d of events.deploys) {
    if (d.state === "succeeded" && events.rollbacks.some((r) => r.rollbackDeployId === d.id)) timeline.push({ at: d.at, fail: false });
  }
  timeline.sort((a, b) => a.at - b.at || Number(b.fail) - Number(a.fail));
  const times: number[] = [];
  let open = 0;
  let startedAt: number | undefined;
  for (const t of timeline) {
    if (t.fail) {
      startedAt ??= t.at;
    } else if (startedAt !== undefined) {
      if (startedAt >= from && startedAt <= to) times.push(t.at - startedAt);
      startedAt = undefined;
    }
  }
  if (startedAt !== undefined && startedAt >= from && startedAt <= to) open++;
  times.sort(byNumber);
  return { medianMs: median(times), count: times.length, open };
}

const LATE: unique symbol = Symbol("late");

/**
 * The time from each story's first commit to the first successful deploy that contains its change, for the deploys in the window.
 * Deploys are tried in time order until one contains the change. The same commit needs no call; a `null` answer, a passed budget
 * or the cap on calls leaves the story in `notMatched`.
 */
export async function leadTimes(
  stories: readonly LeadStory[],
  events: DeliveryEvents,
  o: { from: number; to: number; contains: Contains; budget?: LeadBudget; maxChecks?: number },
): Promise<{ times: number[]; notMatched: number; noStart: number }> {
  const cap = o.maxChecks ?? MAX_LEAD_CHECKS;
  const ok = events.deploys.filter((d) => d.state === "succeeded").sort(byTime);
  const times: number[] = [];
  let notMatched = 0;
  let noStart = 0;
  let calls = 0;
  for (const s of stories) {
    const start = s.startMs;
    if (start === undefined || !Number.isFinite(start)) {
      noStart++;
      continue;
    }
    let found: DeployEv | undefined;
    let stopped = false;
    for (const d of ok) {
      if (d.at < start) continue;
      if (d.commit === s.commit) {
        found = d;
        break;
      }
      if (calls >= cap || o.budget?.passed()) {
        stopped = true;
        break;
      }
      calls++;
      const asked = o.contains(s.commit, d.commit).catch((): null => null);
      const r = o.budget ? await Promise.race<boolean | null | typeof LATE>([asked, o.budget.late.then((): typeof LATE => LATE)]) : await asked;
      if (r === true) {
        found = d;
        break;
      }
      if (r !== false) {
        stopped = true;
        break;
      }
    }
    if (stopped) notMatched++;
    else if (found && found.at >= o.from && found.at <= o.to) times.push(Math.max(0, found.at - start));
  }
  return { times: times.sort(byNumber), notMatched, noStart };
}

export interface ComputeInput {
  now: number;
  days: number;
  events: DeliveryEvents;
  stories: readonly LeadStory[];
  contains: Contains;
  budget?: LeadBudget;
  maxChecks?: number;
}

/** The four measures over the last `days` days. */
export async function computeDeliveryMeasures(i: ComputeInput): Promise<DeliveryMeasures> {
  const from = i.now - i.days * DAY_MS;
  const to = i.now;
  const lead = await leadTimes(i.stories, i.events, { from, to, contains: i.contains, ...(i.budget ? { budget: i.budget } : {}), ...(i.maxChecks !== undefined ? { maxChecks: i.maxChecks } : {}) });
  const deploys = inWindow(i.events, from, to).length;
  const known = Math.max(i.events.since ?? Number.NEGATIVE_INFINITY, i.events.cutAt ?? Number.NEGATIVE_INFINITY);
  return {
    days: i.days,
    deploys,
    enough: deploys >= ENOUGH_DEPLOYS,
    leadTime: { medianMs: median(lead.times), p90Ms: percentile(lead.times, 0.9), count: lead.times.length, notMatched: lead.notMatched, noStart: lead.noStart },
    deployFrequency: deployFrequency(i.events, from, to, i.days),
    changeFailureRate: changeFailureRate(i.events, from, to),
    timeToRestore: timeToRestore(i.events, from, to),
    since: Number.isFinite(known) && known > from ? new Date(known).toISOString() : null,
    partial: i.events.cutAt !== undefined && i.events.cutAt >= from,
    unreadable: i.events.unreadable === true,
    approximate: inWindow(i.events, from, to).filter((d) => d.approximate === true).length,
  };
}

export const NOTHING_LEFT_OUT = "Nothing is left out.";
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What is left out of a value, in fixed sentences (no text from git or GitHub). */
export function leftOutSentence(m: DeliveryMeasures): string {
  const parts: string[] = [];
  if (m.unreadable) parts.push("The delivery history could not be read, so only the newest records are used.");
  if (m.approximate > 0) parts.push(`${plural(m.approximate, "deploy has", "deploys have")} no recorded completion time; the start time is used for ${m.approximate === 1 ? "it" : "them"}.`);
  if (m.partial && m.since) parts.push(`There were too many events: the oldest were dropped and the numbers count from ${m.since.slice(0, 10)}.`);
  else if (m.since) parts.push(`Deploys before ${m.since.slice(0, 10)} are not counted: the Foundry did not record them.`);
  if (m.leadTime.notMatched > 0) parts.push(`${plural(m.leadTime.notMatched, "story", "stories")} could not be matched to a deploy (no local copy of the repository, git could not tell, or the time ran out).`);
  if (m.leadTime.noStart > 0) parts.push(`${plural(m.leadTime.noStart, "story has", "stories have")} no known first-commit time.`);
  if (m.timeToRestore.open > 0) parts.push(`${plural(m.timeToRestore.open, "failure is", "failures are")} not restored yet and left out of time to restore.`);
  return parts.length ? parts.join(" ") : NOTHING_LEFT_OUT;
}

const toMs = (iso: string): number => Date.parse(iso);

function fromHistory(events: readonly DeliveryEvent[], out: DeliveryEvents): void {
  for (const e of events) {
    if (e.kind === "deploy") out.deploys.push({ id: e.id, at: toMs(e.at), commit: e.commit, state: e.state });
    else if (e.kind === "check") out.checks.push({ id: e.id, deployId: e.deployId, at: toMs(e.at), state: e.state });
    else out.rollbacks.push({ id: e.id, deployId: e.deployId, rollbackDeployId: e.rollbackDeployId, at: toMs(e.at) });
  }
}

/**
 * The events of one environment: the delivery history, plus what `deploys.json`, `environment-checks.json` and `deploy-watch.json`
 * still hold (deploys made before the history, gaps), without duplicates (the history wins). A store that cannot be read is skipped.
 */
export function deliveryEventsOf(githubRepo: string, env: string): DeliveryEvents {
  const out: DeliveryEvents = { deploys: [], checks: [], rollbacks: [] };
  const h = readDeliveryHistory(githubRepo, env);
  if (h) {
    fromHistory(h.events, out);
    if (h.startedAt) out.since = toMs(h.startedAt);
    if (h.cutAt) out.cutAt = toMs(h.cutAt);
  } else out.unreadable = true;
  const deploys = new Set(out.deploys.map((d) => d.id));
  const checks = new Set(out.checks.map((c) => c.id));
  try {
    const rec = recordOf(readDeploys(), githubRepo, env);
    if (rec && (rec.state === "succeeded" || rec.state === "failed" || rec.state === "unknown") && !deploys.has(rec.id)) {
      // not in the history: its completion was never recorded, so the start time stands in for it and the answer says so
      out.deploys.push({ id: rec.id, at: toMs(rec.startedAt), commit: rec.commit, state: rec.state, approximate: true });
    }
  } catch {
    // deploys.json cannot be read: the history alone is used
  }
  try {
    for (const c of checksOf(readChecks(), githubRepo, env)) {
      if (c.source !== "deploy" || (c.state !== "passed" && c.state !== "failed") || checks.has(c.id)) continue;
      checks.add(c.id);
      out.checks.push({ id: c.id, deployId: c.sourceId, at: toMs(c.checkedAt), state: c.state });
    }
  } catch {
    // environment-checks.json cannot be read
  }
  try {
    const e = entryOf(readWatches(), githubRepo, env);
    const w = e && e !== "unreadable" ? e.watch : undefined;
    if (w) {
      for (const r of w.rounds) {
        if ((r.state !== "passed" && r.state !== "failed") || checks.has(r.id)) continue;
        checks.add(r.id);
        out.checks.push({ id: r.id, deployId: w.deployId, at: toMs(r.at), state: r.state });
      }
    }
  } catch {
    // deploy-watch.json cannot be read
  }
  // a rollback whose deploy was never saved (a reservation that failed after its link was written) is no rollback
  const saved = new Set(out.deploys.map((d) => d.id));
  out.rollbacks = out.rollbacks.filter((r) => saved.has(r.rollbackDeployId));
  const firstAt = [...out.deploys, ...out.checks].reduce((m, e) => Math.min(m, e.at), Number.POSITIVE_INFINITY);
  if (out.since === undefined && Number.isFinite(firstAt)) out.since = firstAt;
  return out;
}
