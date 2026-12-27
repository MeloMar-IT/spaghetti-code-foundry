import { auditAction, auditRequired } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import {
  markStopCleaned, markTakeBackCleaned, newlyFiled, planFingerprint, reconcileEnded, removeTriggerLabels, RunInfoUnavailable, settleUnknown, storyRunsOf, takeBackPlan, takeBackStories,
  type ControlDeps, type LabelResult, type QueuedFacts, type RunFacts, type StoryOutcome, type StoryRuns, type TakeBackPlan,
} from "../campaigns/control.js";
import {
  AWAITING_APPROVAL, CAP_REACHED, DRAFT, DRY_RUN, FINISHED, PAUSED, parseNoFields, parseTakeBackBody, RUNNING, STOPPED, TAKEN_BACK,
  type Campaign, type CampaignView,
} from "../campaigns/model.js";
import { readCampaign, setCampaignState } from "../campaigns/store.js";
import { actorOf } from "../evidence/record.js";
import { publishGrantsOf, type PublishBinding, type PublishGrants, type PublishReason } from "../repos/publish-grants.js";
import { askCampaign, canSeeCampaign, guardedCampaigns, guardedCampaignsAsync, mayWriteCampaign, NO_CAMPAIGN, startDeps, unlockLogger, viewWith, visibleCampaign } from "./api-campaigns.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

/** Pause, resume, stop and take back a campaign (#1766): POST campaigns/:id/pause|resume|stop|take-back. */

type Who = Pick<User, "id" | "role">;
type Log = ((m: string) => void) | undefined;

/** How long a request waits for the run index before it answers 503. */
export const RUN_INFO_WAIT_MS = 30_000;

/** The sentences of a refusal of take-back. Each says that nothing was taken back. */
export const TAKE_BACK_WORDS = {
  needed: "Nothing was taken back: look at the preview first ({ \"dryRun\": true }), then confirm it",
  used: "Nothing was taken back: the confirmation is used up or has expired; look at the preview again",
  mismatch: "Nothing was taken back: the confirmation was made for another request; look at the preview again",
  changed: "Nothing was taken back: the campaign filed more since you looked; look at the preview again",
} as const;

const STARTED = [DRY_RUN, AWAITING_APPROVAL, RUNNING, CAP_REACHED, PAUSED] as const;
const NOT_STARTED = "a draft campaign has filed nothing; delete it instead";
const BUSY = "this campaign is being stopped or taken back; try again in a moment";
const NO_AUDIT = "the audit log cannot be written, so nothing was done; try again";

/** Campaigns being stopped or taken back now: a second call at the same time is refused. */
const busy = new Set<string>();

const wrongState = (text: string): HttpError => new HttpError(409, text);
const mayOf = mayWriteCampaign;
const lines = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * A state change of pause or resume (#1766). The line is required: it is written before the state moves, and a failure refuses the
 * change. A line that says `no change` is written for a repeat. A 409 is answered before any line, so a refused call leaves none.
 */
function gated(user: Who, id: string, o: { from: readonly string[]; to: string; already: readonly string[] }, action: "campaign-pause" | "campaign-resume", text: string, log: Log): Campaign {
  const first = visibleCampaign(user, id, "write", log);
  if (!o.already.includes(first.state) && !o.from.includes(first.state)) throw wrongState(text);
  accept(user, action, id, o.already.includes(first.state) ? "no change" : "accepted");
  return move(user, id, o, text, log).campaign;
}

function move(user: Who, id: string, o: { from: readonly string[]; to: string; already?: readonly string[] }, text: string, log: Log) {
  const done = setCampaignState(id, o, mayOf(user), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw done.why === "missing" ? new HttpError(404, NO_CAMPAIGN) : wrongState(text);
  return done;
}

export function pauseFor(user: Who, id: string, body: Record<string, unknown>, log?: Log): CampaignView {
  visibleCampaign(user, id, "write", log);
  parseNoFields(body);
  return viewWith(gated(user, id, { from: [RUNNING, CAP_REACHED], to: PAUSED, already: [PAUSED] }, "campaign-pause", "only a running campaign, or one that reached its cap, can be paused", log));
}

export function resumeFor(user: Who, id: string, body: Record<string, unknown>, log?: Log): CampaignView {
  visibleCampaign(user, id, "write", log);
  parseNoFields(body);
  return viewWith(gated(user, id, { from: [PAUSED], to: RUNNING, already: [RUNNING, CAP_REACHED] }, "campaign-resume", "only a paused campaign can be resumed", log));
}

/** An accept line that must be written before the first remote write (or before a state change): a failure refuses the action. */
function accept(user: Who, action: "campaign-pause" | "campaign-resume" | "campaign-stop" | "campaign-take-back", id: string, detail: string): void {
  try {
    auditRequired(user.id, action, id, detail);
  } catch {
    throw new HttpError(503, NO_AUDIT);
  }
}

/** The plan from the records; incomplete run information is a 503. */
function planOrRefuse(c: Campaign, deps: ControlDeps): TakeBackPlan {
  try {
    return takeBackPlan(c, deps);
  } catch (e) {
    if (e instanceof RunInfoUnavailable) throw new HttpError(503, e.message);
    throw e;
  }
}

/** Runs `fn` for one campaign at a time; the run information missing is a 503. */
async function exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(id)) throw wrongState(BUSY);
  busy.add(id);
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RunInfoUnavailable) throw new HttpError(503, e.message);
    throw e;
  } finally {
    busy.delete(id);
  }
}

export async function stopFor(user: Who, id: string, body: Record<string, unknown>, deps: ControlDeps, log?: Log): Promise<{ campaign: CampaignView; stories: LabelResult[]; unknown: string[] }> {
  const first = visibleCampaign(user, id, "write", log);
  parseNoFields(body);
  const stopText = "only a started campaign that is not finished or taken back can be stopped";
  if (first.state !== STOPPED && !(STARTED as readonly string[]).includes(first.state)) throw wrongState(stopText);
  return exclusive(id, async () => {
    takeBackPlan(first, deps); // the run information must be complete before anything is written
    accept(user, "campaign-stop", id, "accepted");
    move(user, id, { from: STARTED, to: STOPPED }, stopText, log);
    const a = await settleUnknown(readCampaign(id) ?? first, deps);
    const stories = await removeTriggerLabels(a.campaign, deps);
    // a story a second lookup finds gets the same treatment, in the same answer
    const b = await settleUnknown(a.campaign, deps);
    const late = newlyFiled(a.campaign, b.campaign);
    if (late.length) stories.push(...(await removeTriggerLabels({ ...b.campaign, repos: late }, deps)));
    // a story is marked only when its step went through: a failed one stays for the sweep
    markStopCleaned(readCampaign(id) ?? b.campaign, stories);
    const removed = stories.filter((s) => s.label === "removed").length;
    auditAction(log, user.id, "campaign-stop", id, lines(removed, "trigger label removed", "trigger labels removed"));
    return { campaign: viewWith(readCampaign(id) ?? b.campaign), stories, unknown: b.unknown };
  });
}

export interface TakeBackPreview extends TakeBackPlan {
  id: string;
  title: string;
  notReverted: string;
  confirm: { token: string; expiresAt: number };
}
export interface TakeBackDone { campaign: CampaignView; stories: StoryOutcome[]; merged: string[] }

export const NOT_REVERTED = "Merged pull requests are listed, not reverted.";

export async function takeBackFor(user: Who, id: string, body: Record<string, unknown>, deps: ControlDeps, grants: PublishGrants, log?: Log): Promise<TakeBackPreview | TakeBackDone> {
  const first = visibleCampaign(user, id, "write", log);
  const input = parseTakeBackBody(body);
  if (first.state === DRAFT) throw wrongState(NOT_STARTED);
  const bind: PublishBinding = { owner: user.id, repoId: id, kind: "take-back", request: id };
  if ("dryRun" in input) {
    const plan = planOrRefuse(first, deps);
    return { id, title: first.title, ...plan, notReverted: NOT_REVERTED, confirm: grants.issue(bind, planFingerprint(first)) };
  }
  return exclusive(id, async () => {
    takeBackPlan(first, deps); // the run information must be complete before the token is used up
    const t = grants.take(input.confirm, bind);
    if (!t.ok) throw new HttpError(409, TAKE_BACK_WORDS[t.reason satisfies PublishReason]);
    const fresh = readCampaign(id);
    if (!fresh || !canSeeCampaign(user, fresh)) throw new HttpError(404, NO_CAMPAIGN);
    if (t.grant.what !== planFingerprint(fresh)) throw new HttpError(409, TAKE_BACK_WORDS.changed);
    accept(user, "campaign-take-back", id, "accepted");
    move(user, id, { from: [...STARTED, STOPPED, FINISHED], to: TAKEN_BACK }, NOT_STARTED, log);
    const { stories, merged, last } = await takeBackAll(readCampaign(id) ?? fresh, deps);
    markTakeBackCleaned(readCampaign(id) ?? last.campaign, stories);
    const closed = stories.filter((s) => s.story === "closed").length;
    const prs = stories.reduce((n, s) => n + s.pullRequests.filter((p) => p.state === "closed").length, 0);
    const runs = stories.reduce((n, s) => n + s.cancelled.length, 0);
    auditAction(log, user.id, "campaign-take-back", id, `${lines(closed, "story", "stories")} closed, ${lines(prs, "pull request", "pull requests")} closed, ${lines(runs, "run", "runs")} cancelled, ${lines(merged.length, "merged pull request", "merged pull requests")} left`);
    return { campaign: viewWith(readCampaign(id) ?? last.campaign), stories, merged };
  });
}

const LATE_ROUNDS = 3;

/**
 * Take-back over every filed story. A story that a lookup finds while take-back runs (a create that finished late) is taken back in
 * the same answer: up to `LATE_ROUNDS` more rounds. A create still in flight after the last round is closed by a repeat.
 */
async function takeBackAll(c: Campaign, deps: ControlDeps): Promise<{ stories: StoryOutcome[]; merged: string[]; last: { campaign: Campaign; unknown: string[] } }> {
  let cur = await settleUnknown(c, deps);
  const pass = await takeBackStories(cur.campaign, deps);
  const stories = [...pass.stories];
  const merged = [...pass.merged];
  for (let round = 0; round < LATE_ROUNDS; round++) {
    const next = await settleUnknown(cur.campaign, deps);
    const late = newlyFiled(cur.campaign, next.campaign);
    cur = next;
    if (late.length === 0) break;
    const more = await takeBackStories({ ...next.campaign, repos: late }, deps);
    stories.push(...more.stories);
    merged.push(...more.merged);
  }
  for (const name of cur.unknown) if (!stories.some((s) => s.name === name)) stories.push({ name, story: "unknown", reason: "the filing of this repository is not known", pullRequests: [], cancelled: [], running: [] });
  return { stories, merged, last: cur };
}

/**
 * What stop and take-back read from the scheduler: one snapshot of the runs and the queue for the plan, a fresh read just before each
 * story's cancel (#1887), and the live status at the time of each cancel (queue membership first).
 */
export function controlDeps(ctx: ApiContext, user: Who): ControlDeps {
  const sch = ctx.scheduler;
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const snapshot = (): { briefs: RunFacts[]; pending: QueuedFacts[] } => ({
    briefs: sch.briefs().map((b) => ({ runId: b.runId, status: String(b.status), githubRepo: b.githubRepo, issue: b.issue })),
    pending: sch.queue().pending.map((p) => ({ runId: p.runId, githubRepo: text(p.githubRepo), issue: text(p.issue) })),
  });
  const lookup = (s: { briefs: RunFacts[]; pending: QueuedFacts[] }, name: string, issue: number): StoryRuns | { unavailable: string } =>
    sch.runIndexComplete()
      ? storyRunsOf(name, issue, { ...s, active: (id) => sch.isActive(id), prLink: (id) => sch.slimOf(id)?.outputs?.pull_request })
      : { unavailable: "run information is not available yet; try again in a moment" };
  const first = snapshot();
  return {
    filing: startDeps(ctx),
    runs: (name, issue) => lookup(first, name, issue),
    liveRuns: (name, issue) => lookup(snapshot(), name, issue),
    cancel: (runId) => sch.cancel(runId, actorOf(undefined, user.id)),
    runStatus: (runId) => {
      const active = sch.isActive(runId);
      // a job in the queue of a run that is not active counts as queued, whatever the saved status (a resume of a failed run)
      if (!active && sch.isQueued(runId)) return { status: "queued", active: false };
      const status = sch.statusOf(runId);
      return status === undefined ? undefined : { status, active };
    },
  };
}

/** Waits for the run index, at most `ms`. 503 when it is not complete: an incomplete index is never read as "no run". */
export async function runInfoReady(ctx: ApiContext, ms = RUN_INFO_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([ctx.scheduler.whenIndexReady(), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!ctx.scheduler.runIndexComplete()) throw new HttpError(503, new RunInfoUnavailable().message);
}

/**
 * The sweep's cleanup of a stopped or taken-back campaign with a filing not settled: a story that a late create made is closed or loses
 * its label, and an attempt no create can be running for is settled. It waits for the run information and tries again at the next pass.
 */
export async function endedCampaignCleanup(ctx: ApiContext, c: Campaign, log: (m: string) => void): Promise<void> {
  if (busy.has(c.id)) return;
  try {
    await runInfoReady(ctx);
  } catch {
    return;
  }
  busy.add(c.id);
  try {
    const r = await reconcileEnded(c, controlDeps(ctx, { id: c.owner, role: "user" }), new Date());
    if (r.found > 0 || r.abandoned > 0 || r.cleaned > 0) {
      const detail = `late: ${lines(r.found, "story", "stories")} found, ${lines(r.cleaned, "story", "stories")} cleaned up, ${lines(r.abandoned, "attempt", "attempts")} ended`;
      auditAction(log, c.owner, c.state === TAKEN_BACK ? "campaign-take-back" : "campaign-stop", c.id, detail);
      log(`campaigns: ${detail} (${c.state})`);
    }
  } catch (e) {
    if (!(e instanceof RunInfoUnavailable)) throw e;
  } finally {
    busy.delete(c.id);
  }
}

const ACTIONS: readonly string[] = ["pause", "resume", "stop", "take-back"];

export const campaignControlRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "campaigns" || seg.length !== 3 || method !== "POST" || !ACTIONS.includes(seg[2]!)) return false;
  const log = ctx.diagLog;
  const id = seg[1]!;
  const body = await readJson(req);
  if (!(await guardedCampaignsAsync(log, () => askCampaign(res, user, id)))) return true;
  if (seg[2] === "pause") return send(res, 200, guardedCampaigns(log, () => pauseFor(user, id, body, log))), true;
  if (seg[2] === "resume") return send(res, 200, guardedCampaigns(log, () => resumeFor(user, id, body, log))), true;
  const answer = await guardedCampaignsAsync(log, async () => {
    visibleCampaign(user, id, "read", log); // 404 first, also for a campaign of another account
    await runInfoReady(ctx);
    const deps = controlDeps(ctx, user);
    return seg[2] === "stop" ? stopFor(user, id, body, deps, log) : takeBackFor(user, id, body, deps, publishGrantsOf(ctx), log);
  });
  return send(res, 200, answer), true;
};
