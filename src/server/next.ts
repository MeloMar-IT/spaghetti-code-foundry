import { readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { stepLogFile } from "../engine/execute.js";
import { isCantReachGitHub } from "../errors.js";
import { askedFor, healPending, readHealView, type HealCandidateStep, type HealPendingFacts, type HealView } from "../help/self-heal.js";
import { readActs, type ActEntry } from "../help/self-heal-acts.js";
import { ALONE_FLOWS, healActOn, healCandidate, healTarget, previousStoryRun, selfHealOn } from "../help/self-heal-runs.js";
import { spentToday } from "../help/store.js";
import type { Config } from "../config.js";
import { buildHistory, runProgress, runTiming, withWaitLeft, type DurationHistory } from "../estimate.js";
import { answerRoom, isUserBudgetStop, type RunSummary } from "../engine/state.js";
import { issueRank, issueRecord } from "../issue-record.js";
import { runIssueState } from "../issue-states.js";
import { honestHold } from "../queue/wait-reason.js";
import { DEVELOP_LOCK_STEPS, nextStep, queuedNext, releaseAtFor, runNextStep, trackingWatcher, type AreaWait, type NextStep } from "../next-step.js";
import { flowExists, flowRetired } from "../run-gate.js";
import { needsUser } from "../your-turn.js";
import { labelNames, parseInterval, type Hold, type WatcherStatus } from "../queue/watcher.js";
import type { WatcherConfig } from "../config.js";
import { DELETED_OWNER, ownerNames } from "../auth/run-owner.js";
import { statusName, watcherState, type WatcherState } from "../words.js";
import { send } from "./http.js";
import { answerBlock, userRecord, userTask } from "./user-view.js";
import { inWorkspaces, jobInScope, seesRunId, seesWork, userWorkspaces } from "./workspace-scope.js";
import type { ApiContext, Route } from "./server.js";

/** Why the server waits to restart, and since when. */
export interface RestartState { why: "new_version" | "data_folder" | "settings" | "health"; since: string }

/** The run waits for a code area: the last line of the claim_areas log says which run holds it. */
export function areaWait(run: RunSummary): { runId: string; areas: string } | undefined {
  // Stepped aside (stopped at wait_for_area): the claim's output names the run it waits for.
  if (run.status === "stopped" && /stopped at step "wait_for_area"/.test(run.reason ?? "")) {
    const out = [...run.history].reverse().find((h) => h.id === "claim_areas")?.output ?? "";
    const m = /^waiting for run (\S+) \((.*)\)$/m.exec(out);
    return m ? { runId: m[1]!, areas: m[2]! } : undefined;
  }
  if (run.status !== "running" || run.state?.next !== "claim_areas") return undefined;
  try {
    const log = readFileSync(stepLogFile(join(run.runDir, "logs"), run.history.length, "claim_areas"), "utf8");
    const last = log.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
    const m = /^waiting for run (\S+) \((.*)\)$/.exec(last);
    return m ? { runId: m[1]!, areas: m[2]! } : undefined;
  } catch {
    return undefined;
  }
}

/** area-wait.json counts as written by a live wait for this long (the same as AREA_WAIT_FRESH_MS in stuck-runs.ts, which imports this file). */
const DEVELOP_WAIT_FRESH_MS = 90_000;

/**
 * The run waits in wait_develop / wait_back (older runs: merge_develop / merge_back) for the `@develop` lock: area-lock writes <run dir>/area-wait.json
 * while it waits (who holds it, that run's issue, since when). Never throws.
 */
export function developWait(run: RunSummary, now = Date.now()): AreaWait | undefined {
  if (run.status !== "running" || !DEVELOP_LOCK_STEPS.includes(run.state?.next ?? "")) return undefined;
  try {
    const file = join(run.runDir, "area-wait.json");
    if (now - statSync(file).mtimeMs > DEVELOP_WAIT_FRESH_MS) return undefined;
    const w = JSON.parse(readFileSync(file, "utf8")) as { waitingFor?: unknown; areas?: unknown; issue?: unknown; since?: unknown };
    if (typeof w.waitingFor !== "string" || !/^[\w.-]{1,100}$/.test(w.waitingFor)) return undefined;
    if (!Array.isArray(w.areas) || !w.areas.includes("@develop")) return undefined;
    const issue = typeof w.issue === "number" && Number.isInteger(w.issue) && w.issue >= 1 && w.issue <= 1e9 ? w.issue : undefined;
    const since = typeof w.since === "string" && !Number.isNaN(Date.parse(w.since)) ? w.since : undefined;
    return { runId: w.waitingFor, areas: "@develop", ...(issue ? { issue } : {}), ...(since ? { since } : {}) };
  } catch {
    return undefined;
  }
}

/** Adds the note that the issue could not be checked: unfinished runs only. */
function unchecked(rec: NextStep, run: RunSummary): NextStep {
  if (run.status === "running" || run.status === "succeeded" || rec.kind === "done" || rec.kind === "superseded" || rec.kind === "issue_closed") return rec;
  return runIssueState(run) === "unknown" ? { ...rec, issueUnchecked: true } : rec;
}

/** The watcher's "closed on GitHub, run still busy" record for a run. */
function closedHold(tracked: { status: WatcherStatus }[], runId: string): NextStep | undefined {
  return tracked.flatMap((t) => t.status.holds ?? []).find((h) => h.next.kind === "closed_elsewhere" && h.next.runId === runId)?.next;
}

const HISTORY_RUNS = 500;
const HISTORY_TTL_MS = 5 * 60_000;
const histories = new WeakMap<ApiContext, { at: number; history: DurationHistory }>();

/** Durations of the newest runs; built at most every 5 minutes (it walks 500 slim runs; no run file is read). */
export function historyFor(ctx: ApiContext): DurationHistory {
  const have = histories.get(ctx);
  if (have && Date.now() - have.at < HISTORY_TTL_MS) return have.history;
  const history = buildHistory(ctx.scheduler.slimRuns(HISTORY_RUNS));
  histories.set(ctx, { at: Date.now(), history });
  return history;
}

export function forgetHistory(ctx: ApiContext): void {
  histories.delete(ctx);
}

/** Adds "(about N min left)" to `until` when every run the record waits for is running and has an estimate. */
function waitLeftFor(ctx: ApiContext): (rec: NextStep) => NextStep {
  return (rec) => {
    const ids = rec.kind === "dependency"
      ? (rec.blockers ?? []).flatMap((b) => (b.next?.kind === "running" && b.next.runId ? [b.next.runId] : []))
      : rec.afterRun ? [rec.afterRun] : [];
    if (!ids.length) return rec;
    if (ids.length < (rec.kind === "dependency" ? (rec.blockers ?? []).length : 1)) return rec;
    if (ids.some((id) => !ctx.scheduler.isActive(id))) return rec;
    // Jobs behind the same run wait for each other too: only the first one can say how long.
    if (rec.kind === "one_at_a_time" && rec.runId) {
      const pending = ctx.scheduler.queue().pending;
      const mine = pending.findIndex((p) => p.runId === rec.runId);
      if (pending.slice(0, Math.max(mine, 0)).some((p) => p.waitingFor === rec.afterRun)) return rec;
    }
    const lefts = ids.map((id) => {
      const run = ctx.scheduler.get(id);
      return run && !areaWait(run) ? runTiming(run, historyFor(ctx))?.leftMs : undefined;
    });
    if (lefts.some((l) => l === undefined)) return rec;
    return withWaitLeft(rec, Math.max(...(lefts as number[])));
  };
}

/** What a run or a queued new-run job works on, as in `supersededRuns` (stats.ts): issue, else pull request, else CI run. */
function workKey(repo?: string, issue?: string, pr?: string, ciRun?: string): string | undefined {
  if (!repo) return undefined;
  if (issue) return `${repo}#issue:${issue}`;
  if (pr) return `${repo}#pr:${pr}`;
  if (ciRun) return `${repo}#ci:${ciRun}`;
  return undefined;
}

type RepeatRun = Pick<RunSummary, "runId" | "flow" | "status" | "startedAt" | "vars" | "source" | "task" | "repo" | "owner">;

/**
 * What a run without an issue, pull request or CI run repeats: a background check of one watcher, or else the same task
 * on the same folder. Undefined when it cannot be told.
 */
function repeatKey(r: RepeatRun): string | undefined {
  const v = r.vars ?? {};
  if (v.issue || v.pr || v.ci_run) return undefined;
  const watcher = /^watcher (\S+)/.exec(r.source ?? "")?.[1];
  if (watcher) return JSON.stringify([r.flow, v.github_repo ?? r.repo, watcher]);
  return r.task ? JSON.stringify([r.flow, v.github_repo ?? r.repo, r.owner ?? "", r.task]) : undefined;
}

/**
 * Failed runs that a newer run of the same repeated work replaced. Nobody needs to look at them: the newest run shows how
 * that work is now. Only failed runs: a run that waits for an approval or an answer stays.
 */
export function replacedRepeats(runs: RepeatRun[]): Set<string> {
  const newest = new Map<string, string>();
  for (const r of runs) {
    const k = repeatKey(r);
    if (k && r.startedAt > (newest.get(k) ?? "")) newest.set(k, r.startedAt);
  }
  return new Set(runs.filter((r) => r.status === "failed" && (newest.get(repeatKey(r) ?? "") ?? "") > r.startedAt).map((r) => r.runId));
}

/** Every run for `replacedRepeats`, however old: the slim runs of the whole index (no run file is read) and the runs passed in (they win on the same id). */
function repeatRuns(ctx: ApiContext, runs: RunSummary[] = []): RepeatRun[] {
  const all = ctx.scheduler.slimRuns(Infinity);
  if (!runs.length) return all;
  const ids = new Set(runs.map((r) => r.runId));
  return [...runs, ...all.filter((r) => !ids.has(r.runId))];
}

/** "Is this run's flow retired?", with the "flow file exists" answers (not the results) kept per repository folder and flow name. */
function retiredCheck(): (run: RunSummary) => boolean {
  const seen = new Map<string, boolean>();
  const exists = (flow: string, repo: string): boolean => {
    const key = `${repo}\n${flow}`;
    let hit = seen.get(key);
    if (hit === undefined) seen.set(key, (hit = flowExists(flow, repo)));
    return hit;
  };
  return (run) => flowRetired(run, exists);
}

/**
 * What `healPending` needs besides the run: whether self-healing is on with a model, and the limits a claim would check,
 * as the poller (`server/help-self-heal.ts`) builds them. Reads the spending of Ask Foundry only when self-healing is on.
 */
function healFacts(cfg: Config, view: HealView, now: Date): Omit<HealPendingFacts, "lookInto"> {
  const found = healTarget(cfg);
  const target = "target" in found ? found.target : undefined;
  const on = selfHealOn(cfg) && !!target;
  const { per_run_usd: perRunUsd, per_day_usd: perDayUsd } = cfg.help.self_heal;
  const base = { on, since: view.since, done: view.done, now };
  // the shared daily budget of Ask Foundry applies with cost limits on and a target that is not free
  const daily = on && target && cfg.cost_limits && !target.free ? cfg.help.daily_budget_usd : undefined;
  if (daily === undefined) return { ...base, limits: { perRunUsd, perDayUsd } };
  try {
    return { ...base, limits: { perRunUsd, perDayUsd, helpLeftUsd: daily - spentToday({ now: () => now }) } };
  } catch {
    // the spending cannot be read: whether a look may claim is not known, so the failure stays the person's
    return { ...base, on: false, limits: { perRunUsd, perDayUsd } };
  }
}

/** Kinds whose watcher hold says "resume" and so must be replaced by the run's own record when the flow is retired. */
const RETIRED_REPLACES = new Set<NextStep["kind"]>(["failed", "interrupted", "cancelled", "stopped"]);

/**
 * Builds the record of any run. Reads the context when called, so do not keep the returned
 * function across requests or events.
 */
export function nextFor(ctx: ApiContext, runs?: RunSummary[], forUser = false): (run: RunSummary) => NextStep {
  const cfg = ctx.config();
  const liveQueue = ctx.scheduler.queue();
  const pending = liveQueue.pending;
  const tracked = ctx.watchers.tracked();
  let list = runs;
  const load = () => (list ??= ctx.scheduler.slimRuns(200));
  // The newest run per issue, pull request or CI run, from the briefs of every run (no run.json is read again).
  let newest: Map<string, { runId: string; startedAt: string }> | undefined;
  const newestOf = () => {
    if (newest) return newest;
    const map = (newest = new Map());
    for (const b of ctx.scheduler.briefs()) {
      const k = workKey(b.githubRepo, b.issue, b.pr, b.ciRun);
      const cur = k ? map.get(k) : undefined;
      if (k && (!cur || b.startedAt > cur.startedAt)) map.set(k, b);
    }
    return map;
  };
  // A queued new run has no run file yet (#2181): it is the newest work of its issue, pull request or CI run.
  let queuedWork: Map<string, { runId: string; enqueuedAt: string }> | undefined;
  const queuedOf = () => {
    if (queuedWork) return queuedWork;
    const map = (queuedWork = new Map<string, { runId: string; enqueuedAt: string }>());
    const str = (x: unknown) => (typeof x === "string" && x ? x : undefined);
    for (const p of pending) {
      if (p.kind !== "run" || typeof p.enqueuedAt !== "string") continue;
      const k = workKey(str(p.githubRepo), str(p.issue), str(p.pr), str(p.ciRun));
      const cur = k ? map.get(k) : undefined;
      if (k && (!cur || p.enqueuedAt > cur.enqueuedAt)) map.set(k, { runId: p.runId, enqueuedAt: p.enqueuedAt });
    }
    return map;
  };
  let repeats: Set<string> | undefined;
  const waitLeft = waitLeftFor(ctx);
  const isRetired = retiredCheck();
  const budgetOf = (id?: string) => (id ? ctx.scheduler.userDailyBudget(id) : undefined);
  /** The record of self-healing and of its actions, read once each, and only when a failed run asks for them. */
  let view: HealView | undefined;
  let acts: ActEntry[] | undefined;
  let base: Omit<HealPendingFacts, "lookInto"> | undefined;
  /** Whether a run would be looked into, per run: a slim run has a cut flow, so the full run is read once. */
  const candidates = new Map<string, HealCandidateStep | undefined>();
  const candidateOf = (run: RunSummary): HealCandidateStep | undefined => {
    if (candidates.has(run.runId)) return candidates.get(run.runId);
    let found: HealCandidateStep | undefined;
    if (ALONE_FLOWS.includes(run.flow)) {
      let full: RunSummary | undefined;
      try {
        full = ctx.scheduler.get(run.runId);
      } catch {
        full = undefined;
      }
      // the previous run of the story is looked for only when acting alone is on
      const actOn = healActOn(cfg);
      found = full ? healCandidate(full, undefined, { actOn, previous: actOn ? previousStoryRun(ctx.scheduler, full) : undefined }) : undefined;
    }
    candidates.set(run.runId, found);
    return found;
  };
  /** Self-healing looks into this failed run, is looking into it, or repaired it: the Foundry's turn. */
  const healing = (run: RunSummary): boolean => {
    view ??= readHealView();
    acts ??= readActs();
    base ??= healFacts(cfg, view, new Date());
    return healPending(view.entries, acts, run, { ...base, lookInto: () => candidateOf(run) });
  };
  return (run) => {
    const v = run.vars ?? {};
    const queued = pending.find((p) => p.runId === run.runId);
    const w = trackingWatcher(cfg.watchers, run);
    const hasWork = !!v.github_repo && !!(v.issue || v.pr || v.ci_run);
    let superseded = false;
    if (run.status !== "running" && !queued && hasWork) {
      const key = workKey(v.github_repo, v.issue, v.pr, v.ci_run)!;
      const n = newestOf().get(key);
      const q = queuedOf().get(key);
      superseded = (!!q && q.runId !== run.runId && q.enqueuedAt >= run.startedAt) || (!!n && n.runId !== run.runId && n.startedAt >= run.startedAt);
    } else if (run.status === "failed" && !queued) {
      superseded = (repeats ??= replacedRepeats(repeatRuns(ctx, runs))).has(run.runId);
    }
    // A job of the same story that waits in the queue has no run file yet: the newest run above cannot know it.
    if (!superseded && run.status === "failed" && !queued && v.github_repo && v.issue) {
      superseded = pending.some((p) => p.runId !== run.runId && p.kind === "run" && p.githubRepo === v.github_repo && p.issue === v.issue);
    }
    const title = tracked.flatMap((t) => t.issues.filter(() => t.watcher.github_repo === v.github_repo)).find((i) => String(i.issue) === v.issue)?.title;
    // The same test as `canAnswer` (api-runs.ts): the answer box is on the user's run page only.
    const answerHere = forUser && !answerBlock(run, cfg.watchers) && answerRoom(run) > 0;
    const state = queued ? undefined : runIssueState(run);
    // The amount is for an administrator only.
    const budgetUsd = !forUser && (queued?.limit === "budget" || (!queued && run.status === "stopped" && isUserBudgetStop(run.reason)))
      ? budgetOf(run.owner ?? ctx.scheduler.ownerOf(run.runId))
      : undefined;
    const rec = runNextStep(run, {
      budgetUsd,
      issueClosed: state === "closed",
      queued: queued ? { waitingFor: queued.waitingFor, behindPriority: queued.behindPriority, limit: queued.limit, capped: queued.capped, draining: queued.draining, stuck: queued.stuck, afterChore: queued.afterChore } : undefined,
      superseded: superseded && !answerHere,
      answerHere,
      watched: !!w,
      autoDefaults: w?.auto_defaults,
      failedLabel: w && labelNames(w).failed,
      releaseAt: run.status === "succeeded" ? releaseAtFor(cfg.watchers, run, load()) : undefined,
      title,
      areaWait: areaWait(run) ?? developWait(run),
      forUser,
      retired: isRetired(run),
      asked: run.status === "failed" ? askedFor((view ??= readHealView()).entries, run) : undefined,
      healing: run.status === "failed" && !queued && !(superseded && !answerHere) && healing(run) ? true : undefined,
    });
    // A closed issue whose run is still busy: the watcher's record says so.
    if (queued || run.status === "running" || run.status === "waiting") {
      const closed = closedHold(tracked, run.runId);
      if (closed) return closed;
    }
    if (rec.kind === "issue_closed") return rec;
    // A story held by a red base branch: no failed card with a Retry, the watcher's hold says it waits for a new commit.
    if (rec.kind === "failed") {
      const waits = tracked.flatMap((t) => t.status.holds ?? []).find((h) => h.next.kind === "red_base" && h.next.runId === run.runId);
      if (waits) return waits.next;
    }
    // The watcher's hold for the same run and reason knows more (pull request, question count).
    // A hold of a limit or a failure carries the administrator's wording: a user keeps the record of the run; so does a run that is answered on its page.
    // A healing run keeps its own record: a watcher's hold of a failure would give it back to the person.
    const found = rec.healing || rec.kind === "user_limit" || forUser && (rec.kind === "daily_budget" || rec.kind === "usage_limit" || rec.kind === "failed" || (rec.kind === "planner_questions" && answerHere))
      ? undefined
      : tracked.flatMap((t) => t.status.holds ?? []).find((h) => h.next.runId === run.runId && (h.next.kind === rec.kind || (h.next.kind === "owner_action" && rec.kind === "planner_questions") ||
        // "A bug story goes first" holds a stopped run that the watcher would resume: only while the run still is stopped.
        ((h.next.kind === "bug_first" || h.next.kind === "held_unknown") && !queued && rec.kind !== "superseded" && (run.status === "stopped" || run.status === "cancelled" || rec.kind === "interrupted"))));
    // A hold for a bug story is checked against the queue now (see honestHold).
    const hold = found && honestHold(found, liveQueue);
    // A retired run keeps its own record (it says "start a new run"), not a hold that says "resume"; any other hold only gets the flag.
    let picked = hold?.next ?? rec;
    // The run's own facts about a failure stay when a watcher hold is shown instead.
    if (picked !== rec && picked.kind === "failed" && rec.kind === "failed") {
      picked = { ...picked, ...(rec.issueClosed ? { issueClosed: true as const } : {}), ...(rec.splitMade ? { splitMade: rec.splitMade } : {}), ...(rec.asked ? { asked: rec.asked } : {}) };
    }
    const out = waitLeft(rec.retired && !picked.retired ? (RETIRED_REPLACES.has(picked.kind) && RETIRED_REPLACES.has(rec.kind) ? rec : { ...picked, retired: true as const }) : picked);
    if (out.kind === "done" || out.kind === "superseded") return out;
    const timing = out.kind === "running" && run.status === "running" ? runTiming(run, historyFor(ctx)) : runProgress(run);
    const withTiming = timing ? { ...out, timing } : out;
    const res = queued ? withTiming : unchecked(withTiming, run);
    return w && !res.watched ? { ...res, watched: true as const } : res;
  };
}

type Queue = ReturnType<ApiContext["scheduler"]["queue"]>;
export type PendingJob = Queue["pending"][number];

/** The record of a queued job that has no run yet. */
export function jobNext(p: PendingJob, forUser = false, budgetUsd?: number): NextStep {
  const issue = p.issue && /^\d+$/.test(p.issue) ? Number(p.issue) : undefined;
  const qn = queuedNext(p);
  return nextStep(qn.kind, { repo: p.githubRepo ?? p.repo, issue, title: (p.task ?? "").split("\n")[0], runId: p.runId }, { blockingRun: p.waitingFor, userLimit: p.limit, forUser, budgetUsd, ...qn.data });
}

const watcherError = (repo: string, reason: string): NextStep => nextStep("watcher_error", { repo }, { reason });

/** Failed checks in a row before "can't reach GitHub" shows as a notice. */
export const WATCHER_NOTICE_CHECKS = 3;

/** A watcher's own record: its error, or (enabled, no error) no finished check for more than 3× its interval. */
export function watcherProblem(w: WatcherConfig, status: WatcherStatus | undefined, now = Date.now()): NextStep | undefined {
  // "Can't reach GitHub" is shown only after WATCHER_NOTICE_CHECKS failed checks in a row (the watcher tries again by itself).
  if (status?.lastError && !(isCantReachGitHub(status.lastError) && (status.errorCount ?? 1) < WATCHER_NOTICE_CHECKS)) return watcherError(w.github_repo, status.lastError);
  if (!w.enabled || !status) return undefined;
  let every: number;
  try {
    every = parseInterval(w.every);
  } catch (e) {
    return watcherError(w.github_repo, (e as Error).message);
  }
  const last = status.lastTick ?? status.startedAt;
  if (last && now - Date.parse(last) > 3 * every) return nextStep("watcher_stale", { repo: w.github_repo }, { lastCheck: last });
  return undefined;
}

/** GET /api/queue: the queue, each pending job with its record as `next`. */
export interface OwnerInfo { owner?: string; ownerName?: string }

/** The owner of a run and its name ("deleted account" when the account is gone); {} without a run or an owner. Admin views only. */
export function ownerInfo(ctx: ApiContext, list: RunSummary[] = []): (runId?: string) => OwnerInfo {
  const byRun = new Map(list.map((r) => [r.runId, r]));
  let names: Map<string, string> | undefined;
  return (id) => {
    if (!id) return {};
    const owner = byRun.get(id)?.owner ?? ctx.scheduler.ownerOf(id);
    if (!owner) return {};
    return { owner, ownerName: (names ??= ownerNames()).get(owner) ?? DELETED_OWNER };
  };
}

export function queueWithNext(ctx: ApiContext, forUser = false): Omit<Queue, "pending"> & { pending: (PendingJob & { next: NextStep; ownerName?: string })[] } {
  const q = ctx.scheduler.queue();
  const next = nextFor(ctx, undefined, forUser);
  const job = queuedJobNext(ctx, forUser);
  const who = forUser ? undefined : ownerInfo(ctx);
  return { ...q, pending: q.pending.map((p) => {
    const run = ctx.scheduler.get(p.runId);
    const ownerName = who?.(p.runId).ownerName;
    return { ...p, next: run ? next(run) : job(p), ...(ownerName ? { ownerName } : {}) };
  }) };
}

/** The record of a queued job that has no run folder yet, as GET /api/queue shows it. `timeLeft: false` leaves out "(about N min left)" and reads no run file. */
export function queuedJobNext(ctx: ApiContext, forUser = false, timeLeft = true): (p: PendingJob) => NextStep {
  const tracked = ctx.watchers.tracked();
  const waitLeft = timeLeft ? waitLeftFor(ctx) : (rec: NextStep) => rec;
  const who = forUser ? undefined : ownerInfo(ctx);
  return (p) => closedHold(tracked, p.runId) ?? waitLeft(jobNext(p, forUser, !forUser && p.limit === "budget" ? ctx.scheduler.userDailyBudget(who!(p.runId).owner ?? "") : undefined));
}

/** A record for a user: another account's run is not named, linked or described. */
export function ownRecord(rec: NextStep, mine: (runId: string) => boolean): NextStep {
  let out = rec;
  if (out.afterRun && !mine(out.afterRun)) {
    const { afterRun: _gone, ...rest } = out;
    out = { ...rest, where: { label: "Runs page", url: "#/runs" } };
    // The wait for develop names the holder's run and issue in its words: say "another run" only.
    if (out.kind === "area_lock" && out.status === statusName("area_lock", { develop: true })) {
      const again = nextStep("area_lock", { repo: out.repo, issue: out.issue, title: out.title, runId: out.runId }, { areaWait: { runId: "", areas: "@develop" } });
      out = { ...out, why: again.why, text: again.text };
    }
  }
  if (out.blockers) {
    // Every blocker is cut to its issue number (and repository): what it waits for in turn may be another account's run.
    const blockers = out.blockers.map((b) => ({ issue: b.issue, ...(b.repo ? { repo: b.repo } : {}), ...(b.notPlanned ? { notPlanned: true as const } : {}), ...(b.noSignIn ? { noSignIn: true as const } : {}) }));
    const again = nextStep("dependency", { repo: out.repo, issue: out.issue, title: out.title, runId: out.runId }, { blockers });
    // nextStep builds the url of a blocker of another repository again, from the checked name: a stored one is never copied.
    out = { ...out, blockers: again.blockers ?? blockers, why: again.why, text: again.text };
  }
  return out;
}

/**
 * Logs and step output say "waiting for run <id> (areas)" while a run waits for a code area. For a user, the id of a run
 * that is not theirs is taken out, wherever it appears (log lines, step output, reasons, transcripts).
 */
export function hideForeign<T>(value: T, mine: (runId: string) => boolean): T {
  const text = JSON.stringify(value);
  if (text === undefined || !text.includes("waiting for run ")) return value;
  return JSON.parse(text.replace(/waiting for run ([\w-]+)/g, (all, id: string) => (mine(id) ? all : "waiting for another run"))) as T;
}

/** What a user sees of a queued job: not the folder, the source, the locks or how many runs work at once. */
export interface OwnJob { runId: string; kind: string; enqueuedAt: string; waitingFor?: string; flow?: string; githubRepo?: string; issue?: string; task?: string; priority?: true; next: NextStep; ahead: number }

/** GET /api/queue for a user: their own queued jobs, each with the number of other accounts' jobs in front of it. */
export function ownQueue(ctx: ApiContext, userId: string): { pending: OwnJob[]; active: { runId: string }[] } {
  const q = queueWithNext(ctx, true);
  const ws = userWorkspaces(userId);
  // Their own jobs in their own workspaces only (#817).
  const mine = (id: string) => ctx.scheduler.ownerOf(id) === userId && inWorkspaces(ws, ctx.scheduler.workspaceOf(id)) && seesRunId(ctx, { id: userId, role: "user" }, id);
  const pending: OwnJob[] = [];
  let ahead = 0;
  // platform access (#1711): a job of a repository the GitHub login may not read is not shown (a queued job may have no run file yet)
  const who = { id: userId, role: "user" as const };
  const readable = (repo: string | undefined) => jobInScope(who, repo);
  const repoOfRun = (runId: string): string | undefined => {
    try {
      return ctx.scheduler.repoOf(runId);
    } catch {
      return "unknown/unknown"; // fails closed
    }
  };
  for (const p of q.pending) {
    if (!mine(p.runId) || !readable(p.githubRepo)) {
      ahead++;
      continue;
    }
    pending.push({
      runId: p.runId, kind: p.kind, enqueuedAt: p.enqueuedAt,
      ...(p.waitingFor && mine(p.waitingFor) ? { waitingFor: p.waitingFor } : {}),
      ...(p.flow !== undefined ? { flow: p.flow } : {}),
      ...(p.githubRepo !== undefined ? { githubRepo: p.githubRepo } : {}),
      ...(p.issue !== undefined ? { issue: p.issue } : {}),
      ...(p.task !== undefined ? { task: userTask(p.flow, p.source, p.task) } : {}),
      ...(p.priority ? { priority: true as const } : {}),
      next: userRecord(ownRecord(p.next, mine)), ahead,
    });
  }
  return { pending, active: q.active.filter((a) => mine(a.runId) && readable(repoOfRun(a.runId))).map((a) => ({ runId: a.runId })) };
}

/** GET /api/watchers: each watcher carries its own `state` (words for active, error, disabled); one with a problem also has its record as `status.next`. Holds are copies that may say how long the run they wait for still needs. */
export function watchersWithNext(ctx: ApiContext): (WatcherConfig & { state: WatcherState; status?: WatcherStatus & { next?: NextStep } })[] {
  const waitLeft = waitLeftFor(ctx);
  return ctx.watchers.statuses().map((w) => {
    const next = w.status ? watcherProblem(w, w.status) : undefined;
    const state = watcherState(!w.enabled ? "disabled" : next?.kind === "watcher_error" ? "error" : "active");
    if (!w.status) return { ...w, state };
    const holds = w.status.holds?.map((h) => ({ ...h, next: waitLeft(h.next) }));
    return { ...w, state, status: { ...w.status, ...(holds ? { holds } : {}), ...(next ? { next } : {}) } };
  });
}

/** A record and what the Your turn page needs to know about it. */
export interface Entry {
  next: NextStep;
  /** A real time it waits since (from GitHub or the run). */
  since?: string;
  /** When this server first saw it (no real time known). */
  seen?: string;
  watcher?: string;
  prTitle?: string;
}

/** Kinds whose watcher hold has the administrator's wording. */
const USER_REPLACES = new Set<NextStep["kind"]>(["usage_limit", "daily_budget", "user_limit", "failed", "decision"]);

/** A hold in the words of a user: the kind and the rest of the hold stay, the sentences are built again without admin facts. */
export function userWords(n: NextStep): NextStep {
  const w = nextStep(n.kind, { repo: n.repo, issue: n.issue, title: n.title, runId: n.runId }, { forUser: true, cause: n.cause, ...(n.signIn ? { userLimit: "sign_in" as const } : {}) });
  const { change: _change, ...rest } = n;
  return { ...(n.kind === "decision" ? rest : n), status: w.status, help: w.help, why: w.why, action: w.action, text: w.text };
}

/** The time a run's record is about: since when it waits, or when it ended. */
export const runSince = (run: RunSummary): string => run.waiting?.since ?? run.finishedAt ?? run.startedAt;

export type IssueEntry = Entry & { key: string; rank: number; runId?: string; priority?: boolean; extra?: true };

/** One entry per issue (repository case ignored): an ordinary listing before an extra, then one that needs you, else the first watcher's. Keeps the place of the first. */
export function oneIssueEach<T extends { key: string; next: NextStep; extra?: true }>(list: T[]): T[] {
  const out: T[] = [];
  const at = new Map<string, number>();
  for (const e of list) {
    const k = e.key.toLowerCase();
    const i = at.get(k);
    if (i === undefined) {
      at.set(k, out.length);
      out.push(e);
      continue;
    }
    const have = out[i]!;
    const better = !!e.extra !== !!have.extra ? !e.extra : needsUser(e.next) && !needsUser(have.next);
    if (better) out[i] = e;
  }
  return out;
}

/**
 * Every record the server knows: itself, the watchers, every tracked issue (once) and a function for the runs. `list` is the loaded runs.
 */
export function collectNext(ctx: ApiContext, list: RunSummary[], forUser = false) {
  const next = nextFor(ctx, list, forUser);
  const waitLeft = waitLeftFor(ctx);
  const q = ctx.scheduler.queue();
  const tracked = ctx.watchers.tracked();
  const restartWhy = ctx.restart?.why;
  const isRetired = retiredCheck();

  const server = ctx.restart ? [nextStep("restart", {}, { restartWhy })] : [];

  const holdEntry = (t: (typeof tracked)[number], held: Hold): Entry => {
    const h = honestHold(held, q);
    const by = t.status.pausedBy;
    // A hold about a run is as old as the run's wait; "seen" starts again after a restart.
    const run = h.next.runId ? list.find((r) => r.runId === h.next.runId) : undefined;
    return { next: waitLeft(h.next), since: h.since ?? (run ? runSince(run) : undefined), seen: h.seen, watcher: t.watcher.id, prTitle: by && by.url === h.next.where.url ? by.title : undefined };
  };
  const watchers: Entry[] = [];
  for (const t of tracked) {
    const problem = watcherProblem(t.watcher, t.status);
    // Drained watchers are stopped on purpose while the server waits to restart.
    if (problem && !(problem.kind === "watcher_stale" && ctx.restart)) {
      watchers.push({ next: problem, since: problem.kind === "watcher_error" ? t.status.errorSince : t.status.lastOk ?? t.status.startedAt, watcher: t.watcher.id });
    }
    for (const h of t.status.holds ?? []) if (!h.issue) watchers.push(holdEntry(t, h));
  }

  const byRun = new Map(list.map((r) => [r.runId, r]));
  // A watcher's hold about a run is out of date when the run has succeeded, or when a queued new run replaces it (#2181): the run's own record wins then.
  const outOfDate = (h: { next: NextStep }): boolean => {
    const r = h.next.runId ? byRun.get(h.next.runId) : undefined;
    return !!r && (r.status === "succeeded" || next(r).kind === "superseded");
  };
  const live = new Set([...q.active.map((a) => a.runId), ...q.pending.map((p) => p.runId)]);
  const issues: IssueEntry[] = [];
  for (const t of tracked) {
    for (const i of t.issues) {
      const base = { repo: t.watcher.github_repo, issue: i.issue, title: i.title, runId: i.runId };
      const run = i.runId ? byRun.get(i.runId) : undefined;
      const isLive = !!i.runId && live.has(i.runId);
      const watcherHold = (t.status.holds ?? []).find((h) => h.issue === i.issue);
      // A watcher's hold about a run that has since succeeded is out of date (its reconcile may not have run yet): the run wins.
      const rawHold = watcherHold && outOfDate(watcherHold) ? undefined : watcherHold;
      const hold = rawHold && honestHold(rawHold, q);
      const data = { watched: true, issueUrl: `https://github.com/${t.watcher.github_repo}/issues/${i.issue}` };
      let e: Entry;
      const queuedJob = i.runId ? q.pending.find((p) => p.runId === i.runId) : undefined;
      const rec = issueRecord({ base, data, run, live: isLive, queuedJob, hold: hold?.next, done: i.done, restart: !!ctx.restart, restartWhy, nextOf: next });
      if (rec.source === "live" || rec.source === "run") e = { next: rec.next, since: runSince(run!) };
      else if (rec.source === "queued") e = { next: waitLeft(rec.next) };
      // A hold of a limit or a failure carries the administrator's wording: a user gets the same hold in the words of a user.
      else if (rec.source === "hold") {
        e = holdEntry(t, hold!);
        if (forUser && USER_REPLACES.has(hold!.next.kind)) e = { ...e, next: userWords(e.next) };
      }
      else e = { next: rec.next };
      // A watcher's hold of a failure is stale when the run is healing, or a job of its story waits in the queue (the
      // watcher has not reconciled yet): the run's own record replaces it. Another watcher's newer run does not: that
      // decision stays for the person (see next-dedupe.test.ts).
      if (rec.source === "hold" && e.next.kind === "failed" && e.next.runId) {
        const failedRun = byRun.get(e.next.runId);
        const own = failedRun && !live.has(failedRun.runId) ? next(failedRun) : undefined;
        const story = (r: { runId: string; vars?: Record<string, string> }) => r.runId !== failedRun?.runId && !!failedRun?.vars?.issue && r.vars?.github_repo === failedRun?.vars?.github_repo && r.vars?.issue === failedRun?.vars?.issue;
        const jobWaits = q.pending.some((p) => p.kind === "run" && story({ runId: p.runId, vars: { github_repo: p.githubRepo ?? "", issue: p.issue ?? "" } }));
        const newerDone = list.some((r) => r.status === "succeeded" && story(r) && r.startedAt >= (failedRun?.startedAt ?? ""));
        if (own && (own.healing || (own.kind === "superseded" && (jobWaits || newerDone)))) e = { ...e, next: own };
      }
      if (run && !isLive && e.next.runId === run.runId) e = { ...e, next: unchecked(e.next, run) };
      // A hold chosen over the run's record knows nothing of a retired flow: the run's own record replaces it.
      if (run && !isLive && e.next.runId === run.runId && !e.next.retired && e.next.kind !== "issue_closed" && e.next.kind !== "closed_elsewhere" && isRetired(run)) {
        const fresh = RETIRED_REPLACES.has(e.next.kind) ? next(run) : undefined;
        e = { ...e, next: fresh?.retired ? fresh : { ...e.next, retired: true as const } };
      }
      issues.push({ ...e, watcher: t.watcher.id, runId: i.runId, key: `${base.repo}#${i.issue}`, rank: issueRank(isLive, !!i.done), priority: i.priority, ...(i.extra ? { extra: true as const } : {}) });
    }
  }

  const runs = () => {
    const out = list.map(next);
    for (const p of q.pending) {
      if (byRun.has(p.runId) || p.kind !== "run") continue;
      out.push(closedHold(tracked, p.runId) ?? waitLeft(jobNext(p)));
    }
    return out;
  };

  return { server, watchers, issues: oneIssueEach(issues), runs, next };
}

/** The newest runs plus the run of every tracked issue. */
export function knownRuns(ctx: ApiContext, limit = 200): RunSummary[] {
  const list = [...ctx.scheduler.slimRuns(limit)];
  const loaded = new Set(list.map((r) => r.runId));
  for (const t of ctx.watchers.tracked()) {
    for (const i of t.issues) {
      const run = i.runId && !loaded.has(i.runId) ? ctx.scheduler.slimOf(i.runId) : undefined;
      if (run) list.push(run), loaded.add(run.runId);
    }
  }
  return list;
}

/** Records for the server, the watchers, every tracked issue and every run. */
export function allNext(ctx: ApiContext): { server: NextStep[]; watchers: NextStep[]; issues: NextStep[]; runs: NextStep[] } {
  const c = collectNext(ctx, ctx.scheduler.slimRuns(Infinity)); // every record, not just the newest runs
  // collectNext keeps one record per issue already; the rank pick stays: a running one first, a finished one last; the first watcher wins a tie.
  const picked = new Map<string, { rank: number; rec: NextStep }>();
  for (const i of c.issues) {
    const have = picked.get(i.key);
    if (!have || i.rank < have.rank) picked.set(i.key, { rank: i.rank, rec: i.next });
  }
  return { server: c.server, watchers: c.watchers.map((w) => w.next), issues: [...picked.values()].map((p) => p.rec), runs: c.runs() };
}

/** Waits for the run index. False (and a 503 sent) when the build did not finish: these answers never fall back to reading every run file. */
export async function indexReady(ctx: ApiContext, res: ServerResponse): Promise<boolean> {
  await ctx.scheduler.whenIndexReady();
  if (ctx.scheduler.runIndexReady()) return true;
  send(res, 503, { error: "The run index is not ready yet; try again in a moment." });
  return false;
}

export const nextRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "next" || seg[1] || method !== "GET") return false;
  if (!(await indexReady(ctx, res))) return true;
  const all = allNext(ctx);
  // the access decider (#1710) must allow each record; the server's own records are about no repository
  const seen = (list: NextStep[]): NextStep[] => list.filter((n) => seesWork(ctx, user, n));
  return send(res, 200, { server: all.server, watchers: seen(all.watchers), issues: seen(all.issues), runs: seen(all.runs) }), true;
};
