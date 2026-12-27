import { githubKey, RepoError } from "../auth/repo-url.js";
import { isLocalRepoName } from "../auth/local-name.js";
import type { ServerResponse } from "node:http";
import { getRepo, listAllRepos, listRepos } from "../auth/repos.js";
import { StoreError } from "../auth/store.js";
import { getUser, type User } from "../auth/users.js";
import { platformAllows, preparePlatformAccess, type Need, type PlatformTarget } from "./platform-access.js";
import { stepProgress } from "../board.js";
import { storyRunsOf } from "../campaigns/control.js";
import { fileDryRun, type FilingDeps } from "../campaigns/filing.js";
import { flowRetired } from "../run-gate.js";
import { storeFor } from "../stories/store.js";
import { reportNoteOf } from "../campaigns/notes.js";
import { campaignNext, campaignSpend, storyKey, type CampaignSweepDeps, type SweepProgress } from "../campaigns/sweep.js";
import { existsSync } from "node:fs";
import type { WatcherConfig } from "../config.js";
import { loadRun, progressFromRuns, spentByStory } from "../engine/state.js";
import { envRestart, restartCause } from "../queue/env-restart.js";
import { dependencyRetryDue } from "../failure.js";
import {
  CampaignInputError,
  DRY_RUN,
  dryRunTargets,
  parseApproveBody,
  parseCampaignBody,
  parseStartBody,
  selectByNames,
  selectBySearch,
  summaryOf,
  type Campaign,
  type CampaignRepo,
  type CampaignSummary,
  type CampaignView,
  type Pick_,
} from "../campaigns/model.js";
import { progressOf, pullRequestOf, type RepoProgress } from "../campaigns/progress.js";
import { requestFingerprint } from "../campaigns/request-keys.js";
import { approveCampaign, beginDryRun, campaignRecord, createCampaign, deleteCampaign, listCampaigns, MAX_CAMPAIGNS_PER_OWNER, readCampaign, recordFiling, scanCampaigns, updateCampaign, type DamagedFile } from "../campaigns/store.js";
import type { NextStep } from "../next-step.js";
import { isBot } from "../github.js";
import { knownWorkspace } from "../workspaces/index.js";
import { GH_TIMEOUT_MS } from "./api-refinement-import.js";
import { boardSources } from "./board.js";
import { HttpError, readJson, send } from "./http.js";
import { ownRecord } from "./next.js";
import { ACCESS_DENIED, askWhileOpen, needsAccessAnswer, placesOfCampaign, seesCampaign } from "./access-check.js";
import { allowedAt } from "./access-scope.js";
import { asOwnedProject, stillOwnsProject } from "./repo-sign-in.js";
import type { ApiContext, Route } from "./server.js";
import { userRecord } from "./user-view.js";
import { callerWorkspaces, findScopedProject, inWorkspaces, ownScopedRepos, runInScope, scopedRepos, userWorkspaces } from "./workspace-scope.js";

/** Campaigns (#1761, #1762): GET and POST campaigns, GET, PATCH and DELETE campaigns/:id, POST campaigns/:id/start. The request logic is in the functions below. */

type Who = Pick<User, "id" | "role">;
type Log = ((m: string) => void) | undefined;
export type ProgressOf = (c: Campaign) => Map<string, RepoProgress>;

/**
 * The campaign as the API shows it. A repository that was filed adds where its story stands; one that was not watched or failed shows
 * that as its `state`. A filed repository the progress does not know yet is queued.
 */
export function viewWith(c: Campaign, progress?: Map<string, RepoProgress>, mayShowNote?: (r: CampaignRepo) => boolean): CampaignView {
  // the lease of the sweep is never shown
  const { version: _v, sweep: _s, ...rest } = c;
  const next = campaignNext(c);
  return {
    ...rest,
    ...(next ? { next } : {}),
    // a note (#1765) is shown only when the caller can check that the repository is still the owner's
    repos: c.repos.map(({ note, ...r0 }) => {
      const r: CampaignRepo = note !== undefined && mayShowNote?.(r0) === true ? { ...r0, note } : r0;
      if (r.filing === "filed") {
        // A saved end is final: the board's "queued" default for a story it no longer shows does not hide it.
        const live = progress?.get(r.repoId) ?? { state: "queued" };
        return { ...r, ...live, ...(r.outcome !== undefined ? { state: r.outcome } : {}) };
      }
      if (r.filing !== undefined) return { ...r, state: r.filing };
      return r;
    }),
  };
}

/** The same answer for an unknown campaign, another account's and one outside the caller's workspaces. */
export const NO_CAMPAIGN = "no such campaign";

/** True when the GitHub login of the account (platform access, #1711) may `need` every repository of the campaign that has a record. */
function platformReaches(user: Who, c: Campaign, need: Need): boolean {
  return c.repos.every((r) => platformAllows(user, targetOfCampaignRepo(r), need));
}

/** The record of a campaign's repository, or its stored name when the record is gone: a GitHub name then fails closed (#1711). */
function targetOfCampaignRepo(r: { repoId: string; name: string }): PlatformTarget {
  const rec = getRepo(r.repoId);
  return rec ? { rec } : { name: r.name };
}

/**
 * An admin sees every campaign; a user the ones they own that are in their workspaces, and, with platform access on, whose
 * repositories their GitHub login may `need`: read to open one, write to change or start it.
 */
export function canSeeCampaign(user: Who, c: Campaign, need: Need = "read"): boolean {
  return user.role === "admin" || (c.owner === user.id && inWorkspaces(callerWorkspaces(user), c.workspace) && platformReaches(user, c, need));
}

/** Makes the repository lookup of a body. The store runs it inside its lock. The GitHub login of the owner needs write access. */
function pickResolver(owner: Who, pick: Pick_): () => CampaignRepo[] {
  if ("repos" in pick) return () => selectByNames(pick.repos, (name) => findScopedProject(owner, name, "write"));
  return () => selectBySearch(pick.search, ownScopedRepos(owner, listRepos(owner.id)).filter((r) => platformAllows(owner, { rec: r }, "write")));
}

/** The check of every change of a campaign, made again under the store's lock: the caller's own scope, and the kept answers of the access decider (#1710). */
export const mayWriteCampaign = (user: Who) => (c: Campaign): boolean => canSeeCampaign(user, c, "write") && allowedAt(user, "start-work", () => placesOfCampaign(c));

/** `pickResolver` for a change by `user`: under the lock a repository that the access decider did not allow is refused. */
function pickFor(user: Who, owner: Who, pick: Pick_, workspace: string | undefined): () => CampaignRepo[] {
  const resolve = pickResolver(owner, pick);
  return () => {
    const repos = resolve();
    if (!allowedAt(user, "start-work", () => placesOfCampaign({ owner: owner.id, workspace, repos }))) throw new HttpError(403, ACCESS_DENIED);
    return repos;
  };
}

/**
 * Asks the access decider (#1710) before a campaign is changed or started: in its workspace and at every repository it holds. 404 first
 * for a campaign the caller does not see. False when the caller disconnected: nothing may change then.
 */
export async function askCampaign(res: ServerResponse, user: User, id: string): Promise<boolean> {
  return !needsAccessAnswer() || askWhileOpen(res, user, ["start-work"], placesOfCampaign(visibleCampaign(user, id)));
}

/** The same for the workspace and the repositories that a body names. */
async function askPick(res: ServerResponse, user: User, owner: Who, body: Record<string, unknown>, mode: "create" | "edit"): Promise<boolean> {
  if (!needsAccessAnswer()) return true;
  const input = parseCampaignBody(body, mode);
  const workspace = mode === "create" ? workspaceFor(user, input.workspace) : undefined;
  if (mode === "edit" && !input.pick) return true;
  const repos = input.pick ? pickResolver(owner, input.pick)() : [];
  return askWhileOpen(res, user, ["start-work"], mode === "create" ? placesOfCampaign({ owner: owner.id, workspace, repos }) : repos.flatMap((r) => placesOfCampaign({ owner: owner.id, repos: [r] }).slice(1)));
}

export const unlockLogger = (log: Log) => (e: StoreError) => log?.(`campaigns: unlock ${e.kind}`);

/** What an admin is told about a damaged campaign file: no path; the server log names the id and the reason. */
export const DAMAGED_CAMPAIGN = "this campaign's file is damaged; it is kept as it is; see the server log";

const REPORTED_MAX = 1000;
const reportedDamage = new Set<string>();
let reportedAll = false;

/** Logs a damaged file once per process, by id and reason only (never the path). At the cap one notice is logged and no more. */
function reportDamage(log: Log, f: DamagedFile): void {
  if (reportedDamage.has(f.id)) return;
  if (reportedDamage.size >= REPORTED_MAX) {
    if (!reportedAll) log?.(`campaigns: more than ${REPORTED_MAX} damaged files; the rest are not named`);
    reportedAll = true;
    return;
  }
  reportedDamage.add(f.id);
  log?.(`campaigns: damaged file ${f.id} (${f.why}), kept as it is`);
}

export function visibleCampaign(user: Who, id: string, need: Need = "read", log?: Log): Campaign {
  const r = campaignRecord(id);
  if (r.kind === "damaged") {
    reportDamage(log, { id, why: r.why });
    // the owner of a damaged file cannot be trusted: a user gets the answer of an unknown campaign
    throw user.role === "admin" ? new HttpError(500, DAMAGED_CAMPAIGN) : new HttpError(404, NO_CAMPAIGN);
  }
  if (r.kind !== "ok" || !canSeeCampaign(user, r.campaign, need)) throw new HttpError(404, NO_CAMPAIGN);
  return r.campaign;
}

/** A valid `Idempotency-Key` header (#1781): undefined when it is missing; 8 to 200 visible ASCII characters, sent once. */
export function idempotencyKeyOf(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new HttpError(400, "send the Idempotency-Key header once");
  if (!/^[\x21-\x7e]{8,200}$/.test(v)) throw new HttpError(400, "the Idempotency-Key header must be 8 to 200 visible ASCII characters");
  return v;
}

/** A campaign answer (#1764): the rows the caller may see, `hiddenRepos` when some were dropped, `spentUsd` when a cap is set and the spend can be read. */
export type CampaignAnswer = CampaignView & { spentUsd?: number; hiddenRepos?: number };
export type CampaignListItem = CampaignSummary & { hiddenRepos?: number };

/**
 * undefined: an admin, no filter. A user: the ids of their own repository records that are in their workspaces. With an access decider
 * (#1710) only the records it allows, for an admin too. Read once per request.
 */
export function visibleRepoIds(user: Who): ReadonlySet<string> | undefined {
  if (user.role === "admin") return needsAccessAnswer() ? new Set(scopedRepos(user, listAllRepos()).map((r) => r.id)) : undefined;
  return new Set(scopedRepos(user, listRepos(user.id)).map((r) => r.id));
}

/** Splits the repositories of a campaign into the rows the caller may see and a count of the others. A record that is gone is hidden (fail closed). */
export function rowsFor<T extends { repoId: string }>(ids: ReadonlySet<string> | undefined, repos: readonly T[]): { rows: T[]; hidden: number } {
  if (ids === undefined) return { rows: [...repos], hidden: 0 };
  const rows = repos.filter((r) => ids.has(r.repoId));
  return { rows, hidden: repos.length - rows.length };
}

const SPEND_CACHE_MS = 60_000;
const spendCache = new Map<string, { at: number; byStory: Map<string, number> }>();

/**
 * The spend of a campaign with a cap (the same total the sweep compares with the cap), rounded to cents. undefined without a cap or when
 * the run files cannot be read. The scan of the run files is kept in memory for a minute per runs folder; nothing is stored.
 */
export function spendFor(runsDir: string, c: Campaign, now: number = Date.now()): number | undefined {
  if (c.capUsd === undefined) return undefined;
  try {
    let hit = spendCache.get(runsDir);
    if (!hit || now - hit.at >= SPEND_CACHE_MS || now < hit.at) {
      hit = { at: now, byStory: spentByStory(runsDir) };
      spendCache.set(runsDir, hit);
    }
    return Math.round(campaignSpend(c, hit.byStory) * 100) / 100;
  } catch {
    return undefined;
  }
}

function answerFor(user: Who, c: Campaign, progress?: Map<string, RepoProgress>, spentUsd?: number, stillOwned?: FilingDeps["stillOwned"], ids = visibleRepoIds(user)): CampaignAnswer {
  const { rows, hidden } = rowsFor(ids, c.repos);
  return {
    ...viewWith({ ...c, repos: rows }, progress, stillOwned && ((r) => stillOwned(c.owner, r))),
    ...(spentUsd !== undefined ? { spentUsd } : {}),
    ...(hidden > 0 ? { hiddenRepos: hidden } : {}),
  };
}

/** The campaigns the caller sees. An admin also gets `damaged`: how many campaign files cannot be read (named in the server log). */
export function listFor(user: Who, log?: Log): { campaigns: CampaignListItem[]; damaged?: number } {
  const ids = visibleRepoIds(user);
  const admin = user.role === "admin";
  const found = admin ? scanCampaigns() : scanCampaigns({ owner: user.id });
  for (const f of found.damaged) reportDamage(log, f);
  return {
    campaigns: found.campaigns.filter((c) => canSeeCampaign(user, c) && seesCampaign(user, c)).map((c) => {
      const { rows, hidden } = rowsFor(ids, c.repos);
      return { ...summaryOf({ ...c, repos: rows }), ...(hidden > 0 ? { hiddenRepos: hidden } : {}) };
    }),
    ...(admin && found.damaged.length > 0 ? { damaged: found.damaged.length } : {}),
  };
}

export function getFor(user: Who, id: string, progress?: ProgressOf, stillOwned?: FilingDeps["stillOwned"], spend?: (c: Campaign) => number | undefined, log?: Log): CampaignAnswer {
  const c = visibleCampaign(user, id, "read", log);
  if (!seesCampaign(user, c)) throw new HttpError(404, NO_CAMPAIGN);
  return answerFor(user, c, progress && c.repos.some((r) => r.filing === "filed") ? progress(c) : undefined, spend?.(c), stillOwned);
}

function workspaceFor(user: Who, given: string | undefined): string {
  if (user.role === "admin") {
    if (given === undefined) return "default";
    if (!knownWorkspace(given)) throw new CampaignInputError("there is no workspace with that id");
    return given;
  }
  const mine = [...userWorkspaces(user.id)];
  if (given !== undefined) {
    if (!mine.includes(given)) throw new CampaignInputError("that is not one of your workspaces");
    return given;
  }
  const first = mine[0];
  if (first === undefined) throw new HttpError(503, "the workspaces of your account cannot be read; try again later");
  return first;
}

export function createFor(user: Who, body: Record<string, unknown>, log?: Log, key?: string): CampaignAnswer {
  const input = parseCampaignBody(body, "create");
  const workspace = workspaceFor(user, input.workspace);
  const request = requestFingerprint({ title: input.title, text: input.text, pick: input.pick, workspace: input.workspace ?? null });
  const made = createCampaign({ title: input.title!, text: input.text!, owner: user.id, workspace }, pickFor(user, user, input.pick!, workspace), {
    onUnlockFailed: unlockLogger(log),
    ...(key !== undefined ? { key: { key, request } } : {}),
  });
  if (!made.ok) {
    if (made.why === "key-reused") throw new HttpError(422, "this Idempotency-Key was used for another request; use a new one");
    throw new HttpError(409, `you have ${MAX_CAMPAIGNS_PER_OWNER} campaigns; delete one first`);
  }
  // a repeat the caller can no longer see (a workspace change) is an unknown campaign
  if (made.replayed && !(canSeeCampaign(user, made.campaign) && seesCampaign(user, made.campaign))) throw new HttpError(404, NO_CAMPAIGN);
  return answerFor(user, made.campaign);
}

const ownerOfCampaign = (user: Who, c: Campaign): Who => (c.owner === user.id ? user : { id: c.owner, role: "user" });

export function editFor(user: Who, id: string, body: Record<string, unknown>, log?: Log): CampaignAnswer {
  visibleCampaign(user, id, "write", log);
  const input = parseCampaignBody(body, "edit");
  const pick = input.pick;
  // The repositories are checked against the owner, so a campaign only ever holds repositories its owner owns.
  const resolve = pick ? (c: Campaign) => pickFor(user, ownerOfCampaign(user, c), pick, c.workspace)() : undefined;
  const change = { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.text !== undefined ? { text: input.text } : {}) };
  const done = updateCampaign(id, change, resolve, mayWriteCampaign(user), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw refusal(done.why, "changed");
  return answerFor(user, done.campaign);
}

export function deleteFor(user: Who, id: string, log?: Log): { deleted: string } {
  visibleCampaign(user, id, "write", log);
  const done = deleteCampaign(id, mayWriteCampaign(user), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw refusal(done.why, "deleted");
  return { deleted: id };
}

const refusal = (why: "missing" | "not-draft", verb: string): HttpError =>
  why === "missing" ? new HttpError(404, NO_CAMPAIGN) : new HttpError(409, `only a draft campaign can be ${verb}`);

/** What a start does, in order: the claim (a draft becomes `dry_run`), then one story per target, each result saved as it is known. */
export async function startFor(user: Who, id: string, body: Record<string, unknown>, deps: Omit<FilingDeps, "record">, log?: Log): Promise<CampaignAnswer> {
  const first = visibleCampaign(user, id, "write", log);
  const input = parseStartBody(body);
  // A marker in the text could be taken for the Foundry's own, in the story and in the lookup.
  if (isBot({ body: first.text })) throw new HttpError(400, "the text of the campaign holds a Foundry marker; remove it before starting");
  const claim = beginDryRun(id, input.dryRun, mayWriteCampaign(user), { onUnlockFailed: unlockLogger(log) });
  if (!claim.ok) throw claim.why === "missing" ? new HttpError(404, NO_CAMPAIGN) : new HttpError(409, "this campaign was started already");
  const c = claim.campaign;
  // A failed save is not caught: the answer is 500 and the campaign stays `dry_run` with the repositories not filed.
  await fileDryRun(c, dryRunTargets(c), { ...deps, stillFiling: () => readCampaign(id)?.state === DRY_RUN, record: (repoId, rec) => void recordFiling(id, repoId, rec, { onUnlockFailed: unlockLogger(log) }) });
  return answerFor(user, readCampaign(id) ?? c);
}

/**
 * Approves a campaign (#1763): `running` with `parallel` and `capUsd`, who approved and when. Calling it again changes the limits (a
 * higher cap lets a campaign that reached its cap go on). The sweep acts on it at its next tick.
 */
export function approveFor(user: Who, id: string, body: Record<string, unknown>, log?: Log): CampaignAnswer {
  visibleCampaign(user, id, "write", log);
  const input = parseApproveBody(body);
  const done = approveCampaign(id, input, user.id, mayWriteCampaign(user), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw done.why === "missing" ? new HttpError(404, NO_CAMPAIGN) : new HttpError(409, "only a campaign that waits for approval, runs or reached its cap can be approved");
  return answerFor(user, done.campaign);
}

/**
 * Does the watcher still restart the failed run `runId` by itself (the network failed, it failed before the work, or it hit a usage limit,
 * with tries left, its flow is not retired, and its workspace is there)? Then the story is not over. A run that cannot be read counts as still restarting: the slot
 * is kept rather than freed on a guess.
 */
function restartPending(runsDir: string, story: string, runId: string, watchers: readonly WatcherConfig[], now: number): boolean {
  const repo = githubKey(story.slice(0, story.lastIndexOf("#")));
  const tracking = watchers.filter((w) => w.enabled && w.source === "issues" && githubKey(w.github_repo) === repo);
  if (!tracking.length) return false;
  try {
    const run = loadRun(runsDir, runId);
    if (!run) return false;
    // The container service did not answer (#1600): the watcher resumes the run once when it answers again, whatever the
    // environment-restart flag says. Open until that one retry has been made (dependencyRetriedAt).
    if (dependencyRetryDue(run)) return true;
    if (!tracking.some((w) => w.restart_on_environment_failure)) return false;
    // The watcher refuses to restart a run whose flow is retired (its envPlan), so the story is over (#1848).
    if (flowRetired(run)) return false;
    const plan = envRestart(run, now);
    if (plan.kind !== "wait" && plan.kind !== "due") return false;
    return restartCause(run) === "setup" || (!!run.workdir && existsSync(run.workdir));
  } catch {
    return true;
  }
}

/** progressFromRuns, but a failed run that the watcher will restart by itself stays open until its restarts are used up (#1763). */
export function campaignStoryProgress(runsDir: string, watchers: readonly WatcherConfig[], now: number): Map<string, { state: "done" | "failed" | "open"; runId: string }> {
  const out = new Map<string, { state: "done" | "failed" | "open"; runId: string }>();
  for (const [story, p] of progressFromRuns(runsDir)) {
    out.set(story, { state: p.state === "failed" && restartPending(runsDir, story, p.runId, watchers, now) ? "open" : p.state, runId: p.runId });
  }
  return out;
}

/**
 * What the sweep reads: the stories' state and cost from the persisted run records (not the board, which drops a Done run after a
 * week), and the filing tools of a start. The records are read again on every call.
 */
export function campaignSweepDeps(ctx: ApiContext, off: () => boolean, log: (m: string) => void): CampaignSweepDeps {
  return {
    list: () => listCampaigns(),
    progress: (c) => {
      const byStory = campaignStoryProgress(ctx.opts.runsDir, ctx.config().watchers, Date.now());
      const out: SweepProgress = new Map();
      for (const r of c.repos) {
        const key = storyKey(r);
        const p = key === undefined ? undefined : byStory.get(key);
        if (p) out.set(r.repoId, p);
      }
      return out;
    },
    // loadRun throws when a run file cannot be read: the sweep then saves the outcome with no note
    noteOf: (runId, r) => {
      const run = loadRun(ctx.opts.runsDir, runId);
      return run ? reportNoteOf(run, r) : { none: "unreadable" };
    },
    storySpend: () => spentByStory(ctx.opts.runsDir),
    // the sweep checks no platform access, like a watcher: a cold cache would mark repositories as not the owner's for good (#1711)
    filing: () => startDeps(ctx, false),
    log,
    off,
    ready: () => ctx.scheduler.whenIndexReady(),
    // the live state of a filed story's issue, read with the owner's sign-in (#1848)
    issueState: (c, r, issue) => {
      const f = startDeps(ctx, false);
      return f.asOwner(c.owner, r.name, () => storeFor(r.name).state(issue, { timeoutMs: f.timeoutMs }));
    },
    storyHasRuns: (name, issue) => storyHasRunsIn(ctx.scheduler, name, issue),
  };
}

/** Does the scheduler know a run or a queued job of the story? True also when its run index is not complete (no verdict). */
function storyHasRunsIn(sch: ApiContext["scheduler"], name: string, issue: number): boolean {
  if (!sch.runIndexComplete()) return true;
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const s = storyRunsOf(name, issue, {
    briefs: sch.briefs().map((b) => ({ runId: b.runId, status: String(b.status), githubRepo: b.githubRepo, issue: b.issue })),
    pending: sch.queue().pending.map((p) => ({ runId: p.runId, githubRepo: text(p.githubRepo), issue: text(p.issue) })),
    active: (id) => sch.isActive(id),
    prLink: () => undefined,
  });
  return s.started || s.cancel.length > 0 || s.running.length > 0;
}

/** The role of an account; "user" when it cannot be read (the narrower one). */
function roleOf(id: string): "admin" | "user" {
  try {
    return getUser(id)?.role ?? "user";
  } catch {
    return "user";
  }
}

/**
 * Before an admin changes or starts another account's campaign, the owner's GitHub access is read, so the owner's repositories are
 * checked with the owner's link (#1711). The caller's own campaign needs nothing here: the request already prepared it.
 */
async function prepareOwner(user: Who, id: string): Promise<void> {
  const c = readCampaign(id);
  if (c && c.owner !== user.id) await preparePlatformAccess({ id: c.owner, role: roleOf(c.owner) });
}

/** What filing needs from the server: the watchers, the owner's sign-in for each repository and the ownership checks. */
export function startDeps(ctx: ApiContext, platform = true): Omit<FilingDeps, "record"> {
  return {
    watchers: ctx.config().watchers,
    asOwner: (owner, name, fn) => asOwnedProject(ctx, owner, name, () => fn()),
    // the owner's own role and, unless `platform` is false (a display, the background sweep), the write access of their GitHub login (#1711)
    stillOwned: (owner, r) => findScopedProject({ id: owner, role: roleOf(owner) }, r.name, platform ? "write" : "unchecked")?.id === r.repoId,
    guardFor: (owner, name) => (isLocalRepoName(name) ? () => stillOwnsProject(owner, name) : undefined),
    timeoutMs: ctx.opts.ghTimeoutMs ?? GH_TIMEOUT_MS,
  };
}

/**
 * Where the story of each filed repository stands, by `repoId`. From the watchers' records and the runs only (as the epics view): no call
 * to GitHub. The record of a story is the one with the lowest rank among the runs the caller may see.
 */
export function progressFor(ctx: ApiContext, user: Who, c: Campaign, now = new Date()): Map<string, RepoProgress> {
  const wanted = new Map(c.repos.flatMap((r) => (r.filing === "filed" && r.issue !== undefined ? [[`${r.name}#${r.issue}`.toLowerCase(), r] as const] : [])));
  const admin = user.role === "admin";
  const ws = callerWorkspaces(user);
  const runVisible = (runId: string | undefined) => runId === undefined || inWorkspaces(ws, ctx.scheduler.workspaceOf(runId));
  const picked = new Map<string, { rank: number; next: NextStep; phase: ReturnType<typeof stepProgress>; runId: string | undefined }>();
  for (const s of boardSources(ctx, now, !admin).sources) {
    const key = `${s.next.repo}#${s.next.issue}`.toLowerCase();
    if (s.next.issue === undefined || !wanted.has(key) || !runVisible(s.next.runId)) continue;
    const have = picked.get(key);
    const rank = s.rank ?? 1;
    if (have && rank >= have.rank) continue;
    const next = admin ? s.next : userRecord(ownRecord(s.next, (runId) => runInScope(ctx, user, runId)));
    picked.set(key, { rank, next, phase: stepProgress(s.run), runId: s.next.runId ?? s.runId });
  }
  const out = new Map<string, RepoProgress>();
  for (const [key, r] of wanted) {
    const p = picked.get(key);
    const link = p?.runId ? pullRequestOf(ctx.scheduler.slimOf(p.runId)?.outputs?.pull_request, r.name) : undefined;
    out.set(r.repoId, progressOf(p?.next, { ...(p?.phase ? { phase: p.phase.phase } : {}), ...(link !== undefined ? { pullRequest: link } : {}) }));
  }
  return out;
}

function answerOf(e: unknown, log: Log): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof CampaignInputError || e instanceof RepoError) throw new HttpError(400, e.message);
  if (e instanceof StoreError) {
    if (e.kind === "locked") throw new HttpError(503, "the data folder is busy; try again");
    log?.(`campaigns: ${e.kind}`);
    throw new HttpError(500, "the campaigns could not be read or saved; see the server log");
  }
  throw e;
}

/** Runs `fn` and turns the errors of the campaigns into answers. No file path is ever in an answer. */
export function guardedCampaigns<T>(log: Log, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    return answerOf(e, log);
  }
}

export async function guardedCampaignsAsync<T>(log: Log, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    return answerOf(e, log);
  }
}

export const campaignRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "campaigns" || seg.length > 3 || (seg.length === 3 && ((seg[2] !== "start" && seg[2] !== "approve") || method !== "POST"))) return false;
  const log = ctx.diagLog;
  if (seg.length === 3) {
    const body = await readJson(req);
    if (!(await guardedCampaignsAsync(log, () => askCampaign(res, user, seg[1]!)))) return true;
    if (seg[2] === "approve") return send(res, 200, guardedCampaigns(log, () => approveFor(user, seg[1]!, body, log))), true;
    await prepareOwner(user, seg[1]!);
    return send(res, 200, await guardedCampaignsAsync(log, () => startFor(user, seg[1]!, body, startDeps(ctx), log))), true;
  }
  if (seg.length === 1) {
    if (method === "GET") return send(res, 200, guardedCampaigns(log, () => listFor(user, log))), true;
    if (method !== "POST") return false;
    const body = await readJson(req);
    if (!(await guardedCampaignsAsync(log, () => askPick(res, user, user, body, "create")))) return true;
    return send(res, 201, guardedCampaigns(log, () => createFor(user, body, log, idempotencyKeyOf(req.headers["idempotency-key"])))), true;
  }
  const id = seg[1]!;
  if (method === "GET") {
    await ctx.scheduler.whenIndexReady();
    return send(res, 200, guardedCampaigns(log, () => getFor(user, id, (c) => progressFor(ctx, user, c), startDeps(ctx, false).stillOwned, (c) => spendFor(ctx.opts.runsDir, c), log))), true;
  }
  if ((method === "DELETE" || method === "PATCH") && !(await guardedCampaignsAsync(log, () => askCampaign(res, user, id)))) return true;
  if (method === "DELETE") return send(res, 200, guardedCampaigns(log, () => deleteFor(user, id, log))), true;
  if (method !== "PATCH") return false;
  const body = await readJson(req);
  await prepareOwner(user, id);
  if (!(await guardedCampaignsAsync(log, () => askPick(res, user, ownerOfCampaign(user, visibleCampaign(user, id)), body, "edit")))) return true;
  return send(res, 200, guardedCampaigns(log, () => editFor(user, id, body, log))), true;
};
