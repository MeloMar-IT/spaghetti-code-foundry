import { existsSync } from "node:fs";
import { actorOf } from "../evidence/record.js";
import type { HealedBy } from "../monitor/healing.js";
import { CANNOT_READ, redactedJson } from "../credentials/redact.js";
import { supersededRuns } from "../stats.js";
import { dirname, resolve } from "node:path";
import { checkIssueLimitBody, issueKey, issueLimitState, issueOfRun, setIssueLimit } from "../engine/issue-limit.js";
import { workspaceSkillsDir } from "../home.js";
import { runDiff } from "../engine/diff.js";
import { readTranscript } from "../engine/transcript.js";
import { runContextView } from "./context-view.js";
import { runEvidenceView } from "./evidence-view.js";
import { runTestTimesView } from "./test-times-view.js";
import { auditAction } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import { briefInScope, callerWorkspaces, findScopedRunRepo, inWorkspaces, runInScope, seesRunId, userWorkspaces } from "./workspace-scope.js";
import { DELETED_OWNER, isRefinementRun, ownerNames } from "../auth/run-owner.js";
import { isRefinementFlow } from "../flow/usage.js";
import { platformHostOf } from "../code-platforms/project.js";
import { AnswerRefused, effectiveVars } from "../engine/runner.js";
import { heldMessage, RunHeldError } from "../engine/run-driver.js";
import { ANSWER_MAX_CHARS, answerRoom, runDirOf, RUN_IN_ARCHIVE, WORKSPACE_REMOVED, type RunSummary } from "../engine/state.js";
import { CHECK_MARKS, addRunCheck, checkMarksOf, checksRevision, cleanCheckPart, publicChecks, setRunCheckMark, type CheckMarkValue } from "../engine/plan-checks.js";
import { parseFlow, readFlowText, resolveFlowPath } from "../flow/load.js";
import { isPublished, userVars } from "../flow/publish.js";
import { isVarName, type Flow } from "../flow/schema.js";
import { guardedRepos } from "./api-repos.js";
import { adminOrGranted, checkReleaseRef, isReleaseBuildFlow, publishedFlows } from "./permissions.js";
import { requirePermission, targetOfRepo } from "./role-check.js";
import { getRepo, listAllRepos } from "../auth/repos.js";
import type { GrantTarget } from "../auth/roles.js";
import { askWhileOpen, needsAccessAnswer } from "./access-check.js";
import { placesOfName, seesRun } from "./access-scope.js";
import { workspaceForJob } from "../workspaces/index.js";
import { HttpError, NAME_RE, readJson, send, str } from "./http.js";
import { hideForeign, nextFor, ownQueue, ownRecord, queueWithNext, runSince } from "./next.js";
import { asideCheck, putAside, withNotNow } from "./your-turn.js";
import { approvalNote, refuseOwnApproval } from "./four-eyes.js";
import { adminRun, answerBlock, hidePaths, refinementSessionOf, storyOf, userLogLine, userRecord, userRun, type Criterion } from "./user-view.js";
import type { NextStep } from "../next-step.js";
import { cachedSkillRegistryAt } from "../skills/registry.js";
import { runSkillView, type RunSkillView } from "./skill-view.js";
import type { JobMeta, RunEvent } from "../queue/scheduler.js";
import { pausedSince } from "../steps/slot-waits.js";
import { gateRun } from "../run-gate.js";
import { matchesRun, parseRunFilter, runFilterValues, type RunFilter } from "./run-filter.js";
import type { ApiContext, Route } from "./server.js";

const NEXT_RECHECK_MS = 2_000;

export const CHANGES_ADMIN_ONLY = "only an admin can see the changes of a run that works in the server's folder";

/** Whether the changes of a run are kept from this account: a run in the server's own folder shows them to an admin only. */
export const changesHidden = (s: RunSummary, admin: boolean): boolean => !admin && (s.flowDef?.workspace === "inplace" || (s.workdir !== undefined && s.workdir === s.repo));

/** A run loaded by folder name. With an owner, the runId and owner inside the file must agree with it. A run.json that cannot be read gives undefined. */
export function readRun(scheduler: ApiContext["scheduler"], dirName: string, owner?: string): RunSummary | undefined {
  try {
    const s = scheduler.get(dirName);
    return s && (!owner || (s.runId === dirName && s.owner === owner)) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** A run by folder name as a slim run (the run index); the same checks as readRun. Any error gives undefined. */
export function slimRow(scheduler: ApiContext["scheduler"], dirName: string, owner?: string): RunSummary | undefined {
  try {
    const s = scheduler.slimOf(dirName);
    return s && s.runId === dirName && (!owner || s.owner === owner) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Like readRun, but the runId inside the file must always agree with the folder name. */
export function checkedRun(scheduler: ApiContext["scheduler"], dirName: string, owner?: string): RunSummary | undefined {
  const s = readRun(scheduler, dirName, owner);
  return s && s.runId === dirName ? s : undefined;
}

/** Like checkedRun, but the run.json is read with fs/promises. Any error gives undefined. */
export async function checkedRunAsync(scheduler: ApiContext["scheduler"], dirName: string, owner?: string): Promise<RunSummary | undefined> {
  try {
    const s = await scheduler.getAsync(dirName);
    return s && s.runId === dirName && (!owner || s.owner === owner) ? s : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The newest 200 runs of one archive state (of one account when `owner` is given), the list the records are built from.
 * An `owner` is always a user account: only its runs in its own workspaces are listed (#817).
 */
export function runsListFor(ctx: ApiContext, owner?: string, archived = false): RunSummary[] {
  const ws = owner === undefined ? undefined : userWorkspaces(owner);
  return ctx.scheduler.briefs()
    .filter((b) => (owner === undefined || (b.owner === owner && inWorkspaces(ws, b.workspace))) && !!b.archived === archived)
    .slice(0, 200)
    .flatMap((b) => slimRow(ctx.scheduler, b.dirName, owner) ?? []);
}

/**
 * The rows of `GET /api/runs` for one account: the newest 200 runs that match the filter. For a user the owner is
 * always the account itself, whatever the filter says. The run index must be ready (`whenIndexReady`).
 */
export function runsFor(ctx: ApiContext, user: User, filter: RunFilter): RunSummary[] {
  const want = user.role === "admin" ? filter.owner : user.id;
  const wanted = { ...filter, owner: want };
  const ws = callerWorkspaces(user);
  // The archive choice, the owner and q, repo, flow, status and since are applied before the cap. Loaded by folder name;
  // with an owner, the runId and owner inside the file must agree with it, else the run is left out.
  // The rows are slim runs from the run index (the full file is read only for one named run, see GET /api/runs/:id).
  return ctx.scheduler.briefs()
    .filter((b) => matchesRun(b, wanted) && briefInScope(user, ws, b))
    .slice(0, 200)
    .flatMap((b) => slimRow(ctx.scheduler, b.dirName, want) ?? []);
}

/**
 * Every place a new run works in (#1710), whoever owns it: the repository of its final variables, the local project they name, and the
 * connected local project whose folder it uses. Without any of them the workspace the job gets.
 */
function placesOfStart(user: User, flow: Flow, folder: string, vars: Record<string, string>, host?: string): GrantTarget[] {
  const name = vars.github_repo || undefined;
  const project = vars.repo_id ? getRepo(vars.repo_id) : undefined;
  const connected = flow.workspace === "empty" ? [] : listAllRepos().filter((r) => r.method === "local" && resolve(r.url) === folder);
  const projects = [...(project ? [project] : []), ...connected].map(targetOfRepo);
  if (name === undefined && projects.length) return projects;
  return [...placesOfName(name, user.id, workspaceForJob({ githubRepo: name, owner: user.id, host }), host), ...projects];
}

export type ResumeAction ="resume" | "approve" | "reject";

/** The lock key and the place of a bug story, for a job that resumes a run. */
export function jobMetaFor(ctx: ApiContext, user: Pick<User, "id">, s: RunSummary, source: string): JobMeta {
  const vars = s.vars ?? {};
  const lockKey = vars.github_repo && (vars.issue || vars.pr) ? `${vars.github_repo}#${vars.issue || vars.pr}` : undefined;
  // A bug story keeps its place at the front: its watcher saw the label at its last check.
  const story = ctx.watchers.tracked().flatMap((t) => t.issues).find((i) => i.runId === s.runId && i.priority);
  return { lockKey, source, queuedBy: user.id, ...(story ? { priority: true, storyAt: story.createdAt } : {}) };
}

/** 409 with the held message for a run that a process outside this scheduler drives. */
function refuseHeld(scheduler: ApiContext["scheduler"], id: string): void {
  const holder = scheduler.heldBy(id);
  if (holder) throw new HttpError(409, heldMessage(holder));
}

/** The checks of a resume, approve or reject in the route's order: 404 run, 400 from, 403 from for a non-admin, 403 four-eyes (approve), 409 refinement, gate 409, 409 not waiting. Changes nothing. */
export async function checkResume(ctx: ApiContext, user: Pick<User, "id" | "role" | "kind">, id: string, action: ResumeAction, body: Record<string, unknown>, gate: typeof gateRun = gateRun): Promise<{ run: RunSummary; from?: string }> {
  const s = ctx.scheduler.get(id);
  if (!s) throw new HttpError(404, "run not found");
  if (ctx.scheduler.inRunsArchive(id)) throw new HttpError(409, RUN_IN_ARCHIVE);
  // before the state checks and the look at GitHub: a run another process drives says so
  if (!ctx.scheduler.isQueued(id)) refuseHeld(ctx.scheduler, id);
  const from = str(body, "from", false) || undefined;
  if (from && user.role !== "admin") throw new HttpError(403, "only an admin can restart a run from a step");
  // Four-eyes (#1703): before the gate, so a refused call makes no request to GitHub.
  if (action === "approve") refuseOwnApproval(ctx.config(), user, s.owner ?? ctx.scheduler.ownerOf(id));
  // The one-read-at-a-time rules live in the session: an architect run is continued from there, for every role.
  if (isRefinementRun(s.source)) throw new HttpError(409, "this run belongs to a refinement session; ask the architect again from that session");
  // One live look at the issue; a closed one is not continued (see run-gate.ts).
  const g = await gate(s, ctx.config());
  if (!g.ok) throw new HttpError(409, g.message);
  if (action !== "resume" && s.status !== "waiting") throw new HttpError(409, "run is not waiting for approval");
  return { run: s, from };
}

/** Synchronous: 400 when the run is active or queued, then submit and audit. */
export function startResume(ctx: ApiContext, user: Pick<User, "id">, id: string, run: RunSummary, action: ResumeAction, opts: { from?: string; body?: Record<string, unknown>; source?: string; healer?: HealedBy } = {}): void {
  const { scheduler } = ctx;
  // The same answer for both roles; any other failure of submit is unexpected (and generic for a user).
  if (scheduler.isActive(id) || scheduler.isQueued(id)) throw new HttpError(400, `run ${id} is already queued or running`);
  try {
    scheduler.submit(
      action === "resume"
        ? { kind: "resume", runId: id, from: opts.from, ...(opts.healer ? { healer: opts.healer } : {}) }
        : { kind: "resume", runId: id, decision: { approved: action === "approve", by: "ui", note: str(opts.body ?? {}, "note", false) || undefined } },
      jobMetaFor(ctx, user, run, opts.source ?? `ui ${action}`),
    );
  } catch (e) {
    if (e instanceof RunHeldError) throw new HttpError(409, e.message);
    throw e;
  }
  auditAction(ctx.diagLog, user.id, `run-${action}`, id);
}

/** Cancels a run or takes its job out of the queue. May throw (persist). */
export function cancelRun(ctx: ApiContext, user: User, id: string): boolean {
  const cancelled = ctx.scheduler.cancel(id, actorOf(undefined, user.id));
  if (cancelled) auditAction(ctx.diagLog, user.id, "run-cancel", id);
  return cancelled;
}

export const runRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const { opts, scheduler } = ctx;
  const admin = user.role === "admin";
  // What a user sees of a record: another account's run is not named in it.
  const mine = (rid: string) => runInScope(ctx, user, rid);
  const ws = callerWorkspaces(user);
  const view = admin ? (n: NextStep) => n : (n: NextStep) => userRecord(ownRecord(n, mine));
  // What a user sees of a run: no costs and no setup (see user-view.ts).
  const base: (r: RunSummary & { next?: NextStep; superseded?: boolean; ownerName?: string; canAnswer?: boolean; skillView?: RunSkillView; paused?: { since: string }; issueTitle?: string; criteria?: Criterion[] }) => unknown = admin ? adminRun : userRun;
  // Four-eyes (#1703): a run this account may not approve says why (display only; the route refuses too).
  const refusedOf = (r: RunSummary): string => approvalNote(ctx.config(), user, { status: r.status, owner: r.owner ?? ctx.scheduler.ownerOf(r.runId) }).approveRefused ?? "";
  const shape: typeof base = (r) => {
    const why = refusedOf(r);
    const out = base(r);
    return why && typeof out === "object" && out !== null ? { ...out, approveRefused: why } : out;
  };
  // A running run whose test runs are paused by the load governor: since when (a fresh pause record of the step, see slot-waits.ts).
  const pausedOf = (r: RunSummary): { paused?: { since: string } } => {
    const since = r.status === "running" ? pausedSince(r.runDir, Date.now()) : undefined;
    return since === undefined ? {} : { paused: { since: new Date(since).toISOString() } };
  };
  const hide = <T,>(v: T): T => (admin ? v : hideForeign(v, mine));
  // The skills of a run for its page (see skill-view.ts); the list of runs does not carry it. The registry is the one-minute cache health uses.
  const withSkills = <T extends RunSummary>(r: T): T & { skillView?: RunSkillView } => {
    const skillView = runSkillView(r, { admin, registry: () => cachedSkillRegistryAt(ctx.config().skills, Date.now(), undefined, { repo: opts.repo, skillsDir: workspaceSkillsDir(r.workspace) }) });
    return skillView ? { ...r, skillView } : r;
  };
  // Present only when an answer sent now would be accepted. The active check is left out on purpose: finish() sends its last update while the run is still active.
  const answerable = (r: RunSummary) => (!scheduler.isQueued(r.runId) && !answerBlock(r, ctx.config().watchers) && answerRoom(r) > 0 ? { canAnswer: true as const } : {});
  if (seg[0] === "queue" && method === "GET") {
    // A queued architect read says which refinement session it is for; the source itself stays with the admin.
    const sessionOf = new Map(scheduler.queue().pending.flatMap((p) => (refinementSessionOf(p.source) ? [[p.runId, refinementSessionOf(p.source)!] as const] : [])));
    const own = admin ? queueWithNext(ctx) : ownQueue(ctx, user.id);
    // the access decider (#1710) must allow each job, also for an admin
    const seen = <T extends { runId: string }>(jobs: T[]): T[] => jobs.filter((j) => seesRunId(ctx, user, j.runId));
    const q = { ...own, pending: seen<(typeof own.pending)[number]>(own.pending), active: seen<(typeof own.active)[number]>(own.active) };
    return send(res, 200, { ...q, pending: q.pending.map((p) => (sessionOf.has(p.runId) ? { ...p, refinement: sessionOf.get(p.runId) } : p)) }), true;
  }
  if (seg[0] === "run-owners" && !seg[1] && method === "GET") {
    const counts = new Map<string, number>();
    for (const b of scheduler.briefs()) if (b.owner && seesRun(user, b)) counts.set(b.owner, (counts.get(b.owner) ?? 0) + 1);
    const names = ownerNames();
    const owners = [...counts].map(([oid, runs]) => ({ id: oid, name: names.get(oid) ?? DELETED_OWNER, runs }));
    return send(res, 200, owners.sort((a, b) => a.name.localeCompare(b.name))), true;
  }
  if (seg[0] === "run-filters" && !seg[1] && method === "GET") {
    // A user gets the values of their own runs only.
    return send(res, 200, runFilterValues(scheduler.briefs().filter((b) => briefInScope(user, ws, b)))), true;
  }
  if (seg[0] !== "runs") return false;
  const id = seg[1];

  if (!id && method === "GET") {
    const parsed = parseRunFilter(new URL(req.url ?? "/", "http://x").searchParams, admin);
    await scheduler.whenIndexReady();
    const runs = runsFor(ctx, user, parsed);
    const replaced = supersededRuns(runs);
    const next = nextFor(ctx, runs, !admin);
    const aside = asideCheck();
    const names = admin ? ownerNames() : undefined;
    return send(res, 200, runs.map((r) => hide(shape({
      ...r,
      ...answerable(r),
      ...(replaced.has(r.runId) ? { superseded: true } : {}),
      ...(names && r.owner ? { ownerName: names.get(r.owner) ?? DELETED_OWNER } : {}),
      next: view(withNotNow(next(r), runSince(r), aside)),
    })))), true;
  }
  if (!id && method === "POST") {
    const body = await readJson(req);
    if (body.likeUser !== undefined && typeof body.likeUser !== "boolean") throw new HttpError(400, "likeUser must be true or false");
    // An admin who asks for it starts under the rules of a user.
    const asUser = !admin || body.likeUser === true;
    // What a user may never do is refused first, before any other field is looked at.
    if (asUser) {
      if (body.yaml !== undefined) throw new HttpError(403, "only an admin can run a flow that is not saved");
      if (body.repo !== undefined && body.repo !== null && body.repo !== "") throw new HttpError(403, "only an admin can choose the folder");
    }
    const task = str(body, "task", false).trim();
    const vars: Record<string, string> = {};
    for (const [k, v] of Object.entries((body.vars as Record<string, unknown>) ?? {})) {
      if (!isVarName(k) || typeof v !== "string") throw new HttpError(400, `invalid var "${k}"`);
      vars[k] = v;
    }
    let flow: Flow;
    let repo: string;
    let runVars = vars;
    if (!asUser) {
      repo = resolve(str(body, "repo", false) || opts.repo);
      if (!existsSync(repo)) throw new HttpError(400, `repo not found: ${repo}`);
      flow = typeof body.yaml === "string"
        ? parseFlow(body.yaml)
        : parseFlow(readFlowText(resolveFlowPath(str(body, "flow"), opts.repo)));
    } else {
      // A user (or an admin who starts like one) starts a published, saved flow in the server's default folder, on one of their own repositories.
      const name = str(body, "flow");
      if (!NAME_RE.test(name)) throw new HttpError(400, "invalid flow name");
      // The architect's flows are started from a refinement session only, also when an admin published a copy of them.
      if (isRefinementFlow(name)) throw new HttpError(404, "flow not found");
      const listing = publishedFlows(opts.repo).find((f) => f.name === name);
      if (!listing) throw new HttpError(404, "flow not found");
      try {
        flow = parseFlow(readFlowText(listing.path), listing.path);
      } catch {
        throw new HttpError(404, "flow not found"); // the message of a failure holds a file path
      }
      if (!isPublished(flow) || isRefinementFlow(flow.name)) throw new HttpError(404, "flow not found");
      if (flow.workspace === "inplace") throw new HttpError(403, "this flow works directly in the server's folder; only an admin can start it");
      if (flow.workspace === "worktree") throw new HttpError(403, "this flow works in a branch of the server's folder; only an admin can start it");
      repo = resolve(opts.repo);
      if (!existsSync(repo)) throw new HttpError(400, "the server's folder was not found");
      // The folder's own settings are read now and kept with the job; the user may fill in the published inputs only.
      const set = userVars(flow, effectiveVars(flow, repo, {}, (m) => opts.log?.(m)), vars);
      if (!set.ok) throw new HttpError(set.status, set.error);
      runVars = set.vars;
      const given = vars.github_repo;
      if (given === undefined) {
        // A repository from the flow or the folder is fine only when it is one of the user's own.
        const dflt = runVars.github_repo;
        if (dflt !== undefined && !guardedRepos(ctx, () => findScopedRunRepo(user, dflt, ctx.config()) !== undefined)) {
          const input = flow.publish?.vars.github_repo?.mode === "input";
          throw new HttpError(403, input ? 'set the var "github_repo" to one of your repositories' : "this flow works on a repository that is not one of yours");
        }
      } else if (given === "" || given.toLowerCase() === "owner/repo") {
        throw new HttpError(403, 'set the var "github_repo" to one of your repositories');
      } else if (!guardedRepos(ctx, () => findScopedRunRepo(user, given, ctx.config()) !== undefined)) {
        throw new HttpError(403, `"${given}" is not one of your repositories`);
      }
      // release-build: a user builds the default branch only (the repository's mainBranch setting, else main).
      if (isReleaseBuildFlow(flow)) {
        const repoName = runVars.github_repo ?? "";
        const dflt = guardedRepos(ctx, () => findScopedRunRepo(user, repoName, ctx.config())?.settings?.mainBranch) ?? "main";
        runVars = checkReleaseRef(flow, vars, runVars, dflt);
      }
      // The roles granted to the account (#1702): start-work, and release for a release build, on the repository the run works on.
      // A repository lookup that fails answers a sanitized 500: the run does not start.
      if (user.grants?.length) {
        const name = runVars.github_repo;
        const rec = name === undefined ? undefined : guardedRepos(ctx, () => findScopedRunRepo(user, name, ctx.config()));
        // without a repository the run is in the workspace of the job, so the workspace grants still apply
        const target = rec ? targetOfRepo(rec) : { workspace: workspaceForJob({ githubRepo: name, owner: user.id, host: platformHostOf(ctx.config(), name)?.host }) };
        requirePermission(ctx, user, isReleaseBuildFlow(flow) ? ["start-work", "release"] : ["start-work"], target);
      }
    }
    // The access decider (#1710) is asked for the permissions this start needs, where the run really works (the route rule could only
    // name the workspace level): start-work, and release for a release build. The own checks above have passed.
    let frozen = asUser;
    if (needsAccessAnswer()) {
      if (!frozen) {
        // the repository can come from the flow or the folder's settings: they are applied now, and what was asked about is what runs
        runVars = effectiveVars(flow, repo, vars, (m) => opts.log?.(m));
        frozen = true;
      }
      const places = guardedRepos(ctx, () => placesOfStart(user, flow, repo, runVars, platformHostOf(ctx.config(), runVars.github_repo)?.host));
      // a request that disconnects while the decider is asked is not submitted (its slot is released when the decider settles)
      if (!(await askWhileOpen(res, user, isReleaseBuildFlow(flow) ? ["start-work", "release"] : ["start-work"], places))) return true;
    }
    const lockKey = runVars.github_repo && (runVars.issue || runVars.pr) ? `${runVars.github_repo}#${runVars.issue || runVars.pr}` : undefined;
    const runId = scheduler.submit(
      { kind: "run", flow, task, repo, vars: runVars, ...(frozen ? { frozenVars: true } : {}) },
      { lockKey, source: "ui", owner: user.id, queuedBy: user.id },
    );
    auditAction(ctx.diagLog, user.id, "run-start", runId);
    return send(res, 201, { runId, queued: scheduler.isQueued(runId) }), true;
  }

  if (!id || !/^[\w-]+$/.test(id)) throw new HttpError(400, "invalid run id");
  const action = seg[2];

  if ((action === "archive" || action === "unarchive") && method === "POST") {
    const archived = action === "archive";
    const result = scheduler.setArchived(id, archived, user.id);
    if (result === "missing") throw new HttpError(404, "run not found");
    if (result === "removed") throw new HttpError(409, WORKSPACE_REMOVED);
    if (result === "stored") throw new HttpError(409, RUN_IN_ARCHIVE);
    if (result === "busy") throw new HttpError(409, "only a finished run can be archived; this run is running, waiting or queued");
    auditAction(ctx.diagLog, user.id, archived ? "run-archive" : "run-unarchive", id);
    return send(res, 200, { runId: id, archived }), true;
  }
  if (action === "not-now" && method === "POST") {
    const s = scheduler.get(id);
    if (!s) throw new HttpError(404, "run not found");
    const rec = nextFor(ctx, undefined, !admin)(s);
    if (rec.kind !== "failed") throw new HttpError(409, "only work that got stuck can be put aside");
    putAside(rec, runSince(s));
    return send(res, 200, { runId: id, notNow: true }), true;
  }
  if (action === "cancel" && method === "POST") {
    const cancelled = cancelRun(ctx, user, id);
    return send(res, 200, { cancelled }), true;
  }

  if (action === "answer" && method === "POST") {
    const body = await readJson(req);
    let s = scheduler.get(id);
    if (!s) throw new HttpError(404, "run not found");
    const text = str(body, "text"); // not trimmed: the text is kept as sent
    if ([...text].length > ANSWER_MAX_CHARS) throw new HttpError(400, `the answer can have at most ${ANSWER_MAX_CHARS} characters`);
    if (text.includes("\u0000")) throw new HttpError(400, "the answer has characters that are not allowed");
    if (isRefinementRun(s.source)) throw new HttpError(409, "this run belongs to a refinement session; ask the architect again from that session");
    // A run in its finish window (the notify command runs) is still active, but its last update said "stopped".
    if (scheduler.isActive(id) && !scheduler.isQueued(id) && s.status !== "running") {
      await scheduler.wait(id);
      s = scheduler.get(id);
      if (!s) throw new HttpError(404, "run not found");
    }
    // Everything from here on is synchronous, so two calls cannot both pass.
    if (scheduler.isActive(id) || scheduler.isQueued(id)) throw new HttpError(400, `run ${id} is already queued or running`);
    refuseHeld(scheduler, id);
    const block = answerBlock(s, ctx.config().watchers);
    if (block) throw new HttpError(409, block);
    try {
      scheduler.answer(id, text, user.id, jobMetaFor(ctx, user, s, "ui answer"));
    } catch (e) {
      if (e instanceof RunHeldError) throw new HttpError(409, e.message);
      if (e instanceof AnswerRefused) throw new HttpError(e.kind === "state" ? 409 : e.kind === "secrets" ? 500 : 400, e.message);
      throw e;
    }
    auditAction(ctx.diagLog, user.id, "run-answer", id);
    return send(res, 202, { runId: id }), true;
  }

  if ((action === "resume" || action === "approve" || action === "reject") && method === "POST") {
    const body = await readJson(req);
    const { run, from } = await checkResume(ctx, user, id, action, body);
    startResume(ctx, user, id, run, action, { from, body });
    return send(res, 202, { runId: id }), true;
  }

  if (action === "events" && method === "GET") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    // What a viewer sees of the record, sent last.
    const shown = (n: NextStep) => [n.kind, n.issueUnchecked ? "unchecked" : "", n.retired ? "retired" : "", n.text, n.until, n.timing?.progress, n.timing?.estimate, n.timing?.note].join("\n");
    const first = scheduler.get(id);
    let last = first ? shown(view(nextFor(ctx, undefined, !admin)(first))) : "";
    let lastCan = false;
    let lastPaused = first ? (pausedOf(first).paused?.since ?? "") : "";
    let lastRefused = first ? refusedOf(first) : "";
    // The folders of the run, to take out of what a user reads.
    let known = admin ? undefined : scheduler.get(id);
    const write = (e: RunEvent) => {
      let out: unknown = e;
      if (e.type === "update") {
        known = admin ? undefined : e.summary;
        const next = view(nextFor(ctx, undefined, !admin)(e.summary));
        last = shown(next);
        const can = answerable(e.summary);
        lastCan = "canAnswer" in can;
        const paused = pausedOf(e.summary);
        lastPaused = paused.paused?.since ?? "";
        lastRefused = refusedOf(e.summary);
        out = { type: "update", summary: shape({ ...withSkills(e.summary), ...storyOf(e.summary), ...can, ...paused, next }) };
      } else if (!admin) {
        const line = userLogLine(e.line);
        if (line === undefined) return;
        out = { type: "log", line: hidePaths(line, known) };
      }
      const data = redactedJson(hide(out));
      if (data === undefined) return void res.write(`event: log\ndata: ${JSON.stringify({ type: "log", line: CANNOT_READ })}\n\n`);
      res.write(`event: ${e.type}\ndata: ${data}\n\n`);
    };
    const unsubscribe = scheduler.subscribe(id, write);
    // A wait for a code area shows up in the step log only, without an update event: look again now and then.
    const recheck = setInterval(() => {
      const s = scheduler.get(id);
      if (!s) return;
      // A queued, dropped or cancelled resume sends no update: also look at whether an answer would be accepted.
      if (shown(view(nextFor(ctx, undefined, !admin)(s))) !== last || ("canAnswer" in answerable(s)) !== lastCan || (pausedOf(s).paused?.since ?? "") !== lastPaused || refusedOf(s) !== lastRefused) write({ type: "update", summary: s });
    }, NEXT_RECHECK_MS);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      clearInterval(recheck);
      unsubscribe();
    });
    return true;
  }

  if (action === "checks" && seg[3] === "add" && !seg[4] && method === "POST") {
    const body = await readJson(req);
    const found = scheduler.get(id);
    if (!found) throw new HttpError(404, "run not found");
    const text = { try: cleanCheckPart(body.try), expect: cleanCheckPart(body.expect) };
    if (!text.try || !text.expect) throw new HttpError(400, "write what to try and what to expect");
    if (scheduler.inRunsArchive(id)) throw new HttpError(409, RUN_IN_ARCHIVE);
    const rev = body.rev;
    if (rev !== undefined && typeof rev !== "string") throw new HttpError(400, "rev must be text");
    if (found.status !== "waiting" || scheduler.isActive(id) || scheduler.isQueued(id)) throw new HttpError(409, "only a change that waits for your check can get a check");
    const dir = runDirOf(opts.runsDir, id);
    const r = dir ? addRunCheck(dir, text, { by: user.id, at: new Date().toISOString() }, rev) : "refused";
    if (r === "full") throw new HttpError(409, "a change keeps at most 4 checks of your own");
    if (r === "refused") throw new HttpError(409, "this change moved on; load it again");
    const now = scheduler.get(id) ?? found;
    return send(res, 200, { runId: id, id: r.id, checks: publicChecks(now.checks), checksRev: checksRevision(now.checks), checkMarks: checkMarksOf(now) }), true;
  }

  if (action === "checks" && !seg[3] && method === "POST") {
    const body = await readJson(req);
    const found = scheduler.get(id);
    if (!found) throw new HttpError(404, "run not found");
    const check = body.check;
    if (typeof check !== "string" || !(found.checks ?? []).some((c) => c.id === check)) throw new HttpError(400, "there is no such check on this change");
    if (scheduler.inRunsArchive(id)) throw new HttpError(409, RUN_IN_ARCHIVE);
    const mark = body.mark;
    if (mark !== null && !(CHECK_MARKS as readonly unknown[]).includes(mark)) throw new HttpError(400, 'mark must be "works", "not-quite" or null');
    const rev = body.rev;
    if (rev !== undefined && typeof rev !== "string") throw new HttpError(400, "rev must be text");
    if (found.status !== "waiting" || scheduler.isActive(id) || scheduler.isQueued(id)) throw new HttpError(409, "only a change that waits for your check can be marked");
    const dir = runDirOf(opts.runsDir, id);
    const r = dir ? setRunCheckMark(dir, check, mark as CheckMarkValue | null, { by: user.id, at: new Date().toISOString() }, rev) : "refused";
    if (r === "refused") throw new HttpError(409, "this change moved on; load it again");
    return send(res, 200, { runId: id, checkMarks: checkMarksOf(scheduler.get(id) ?? found) }), true;
  }

  const s = scheduler.get(id);
  if (!s) throw new HttpError(404, "run not found");
  if (!action && method === "GET") return send(res, 200, hide(shape({ ...withSkills(s), ...storyOf(s), ...answerable(s), ...pausedOf(s), next: view(nextFor(ctx, undefined, !admin)(s)) }))), true;
  if (action === "diff" && method === "GET") {
    if (changesHidden(s, admin)) throw new HttpError(403, CHANGES_ADMIN_ONLY);
    return send(res, 200, runDiff(s)), true;
  }
  if (action === "evidence" && !seg[3] && method === "GET") return send(res, 200, hide(runEvidenceView(s, admin))), true;
  if (action === "context" && !seg[3] && method === "GET") return send(res, 200, hide(runContextView(s, admin, new Date().toISOString()))), true;
  if (action === "test-times" && !seg[3] && method === "GET") return send(res, 200, hide(runTestTimesView(s, admin))), true;
  if (action === "transcript" && method === "GET") {
    const n = Number(seg[3]);
    const rec = s.history[n];
    if (!Number.isInteger(n) || !rec) throw new HttpError(404, "no such step");
    if (!rec.logFile.startsWith(s.runDir)) throw new HttpError(400, "bad log path");
    return send(res, 200, hide({ step: rec.id, type: rec.type, events: readTranscript(rec.logFile) })), true;
  }
  if (action === "issue-limit" && !seg[3] && (method === "GET" || method === "PUT")) {
    if (!admin && !adminOrGranted(user)) throw new HttpError(403, "only an admin can see or change the spending limit of an issue");
    const home = dirname(opts.runsDir);
    const ref = issueOfRun(s);
    if (!ref) throw new HttpError(404, "this run has no issue");
    let usd: number | null | undefined;
    if (method === "PUT") {
      try {
        usd = checkIssueLimitBody(await readJson(req));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
    }
    try {
      const config = ctx.config();
      if (usd !== undefined) {
        const state = issueLimitState(opts.runsDir, s, config, home);
        const key = issueKey({ project: ref.project, issue: state?.root ?? ref.issue });
        if (setIssueLimit(key, usd, user.id, home).changed) auditAction(ctx.diagLog, user.id, "limits-change", key, usd === null ? "issue limit: cleared" : `issue limit: $${usd}`);
      }
      return send(res, 200, issueLimitState(opts.runsDir, s, config, home)), true;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, "the spending of this issue could not be read");
    }
  }
  return false;
};
