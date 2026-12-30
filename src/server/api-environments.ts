import { getRepo, projectRecord } from "../auth/repos.js";
import { validBranchName } from "../auth/repo-settings.js";
import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import { idsOfRecord } from "../containers/run-docker.js";
import { isImportPaused } from "../data/import-pause.js";
import { projectOfVars } from "../engine/state.js";
import { checkEnvironmentsInput, environmentsOf, EnvironmentsAuditPending, EnvironmentsBusy, setRepoEnvironments } from "../environments/config.js";
import { developCommitOf, mirrorGitDir, NO_COMMIT, whereDeployed, type RunEnvironmentsAnswer } from "../environments/deployed.js";
import { PreviewEnvService, type PreviewCandidate } from "../environments/preview.js";
import { readRepos, recordOf } from "../environments/deploy-store.js";
import {
  allRecords, checkPreviewEnvironment, isHttpsUrl, isPreviewVerified, previewEnvironmentOf, previewIdOf, previewOf, readPreviews, recordPreviewIntent, settlePreviewIntent, type PreviewView,
} from "../environments/preview-store.js";
import { clearEnvironmentReads, repoEnvironments } from "../environments/read.js";
import { SmokeService, type SmokeTarget } from "../environments/smoke-service.js";
import { allQueued, readChecks, smokeFinder, smokeSettingsOf, WINDOW_MS, type SmokeSettings, type SmokeView } from "../environments/smoke-store.js";
import { factoryHome } from "../home.js";
import { COMMENT_KINDS } from "../next-step.js";
import { runOrigin } from "../your-turn.js";
import { guardedRepos } from "./api-repos.js";
import { runBranch } from "./api-preview.js";
import { issuesParam, storyEnvironments, withChecks } from "./environment-stories.js";
import { HttpError, readJson, send } from "./http.js";
import { nextFor } from "./next.js";
import type { ApiContext, Route } from "./server.js";
import { callerWorkspaces } from "./workspace-scope.js";

const AUDIT_PENDING = "the environments are saved, but their audit line is not written yet; it is written at the next change to them";
const ENVIRONMENTS_BUSY = "the environments are not saved: an earlier change is still being checked; try again in a moment";
const PREVIEW_PENDING = "the environments are saved, but the preview environment is not set yet; it is set when the server starts again";
const MAX_WAITING_LOOKED_AT = 200;

/** The end of the newest save of each record id; it never rejects. */
const saving = new Map<string, Promise<void>>();

/** Runs `fn` after the saves of the same record id before it have finished. */
async function inOrder<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (saving.get(id) ?? Promise.resolve()).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  saving.set(id, tail);
  try {
    return await run;
  } finally {
    if (saving.get(id) === tail) saving.delete(id);
  }
}

/** The answer to a list save that failed (the file may have changed). */
function throwSaveFailure(ctx: ApiContext, e: unknown): never {
  clearEnvironmentReads();
  if (e instanceof EnvironmentsAuditPending) {
    ctx.diagLog?.("environments: an audit line is pending");
    throw new HttpError(500, AUDIT_PENDING);
  }
  if (e instanceof EnvironmentsBusy) {
    ctx.diagLog?.("environments: a pending audit line could not be checked");
    throw new HttpError(503, ENVIRONMENTS_BUSY);
  }
  guardedRepos(ctx, () => {
    throw e;
  });
  throw e;
}
/** Where the next scan starts, per server: each call looks at the next window, so every waiting run is looked at in turn. */
const scanStart = new WeakMap<ApiContext, number>();

/**
 * The runs that wait for a check now (#1791): `waiting` or `stopped`, the next step is a question or an approval for a person,
 * the repository of the run's owner names a preview environment, and the run's branch is a feature branch. (That the branch is on
 * GitHub is asked by the service.) Each call looks at the next window of at most 200 runs, so no run is left out for good. Never throws.
 */
export function previewCandidates(ctx: ApiContext): PreviewCandidate[] {
  const out: PreviewCandidate[] = [];
  try {
    const waiting = ctx.scheduler
      .briefs()
      .filter((b) => (b.status === "waiting" || b.status === "stopped") && !b.localTest && !!b.githubRepo && !!b.issue && /^[1-9]\d{0,8}$/.test(b.issue))
      .filter((b) => !["eval", "refinement"].includes(runOrigin(b.source)));
    const from = waiting.length ? (scanStart.get(ctx) ?? 0) % waiting.length : 0;
    scanStart.set(ctx, from + MAX_WAITING_LOOKED_AT);
    const briefs = [...waiting.slice(from), ...waiting.slice(0, from)].slice(0, MAX_WAITING_LOOKED_AT);
    if (briefs.length === 0) return out;
    const next = nextFor(ctx, undefined, true);
    for (const b of briefs) {
      try {
        const run = ctx.scheduler.get(b.runId);
        const githubRepo = b.githubRepo;
        if (!run || !run.owner || !githubRepo || !validGithubName(githubRepo)) continue;
        const rec = projectRecord({ githubRepo }, run.owner);
        if (!rec || rec.owner !== run.owner) continue;
        const name = previewEnvironmentOf(rec);
        if (!name) continue;
        const step = next(run);
        if (step.who !== "You" || !(COMMENT_KINDS as readonly string[]).includes(step.kind)) continue;
        const branch = runBranch(run);
        if (!branch || !validBranchName(branch) || branch === (rec.settings?.developBranch ?? "develop") || branch === (rec.settings?.mainBranch ?? "main")) continue;
        const entry = environmentsOf(rec);
        const environment = entry && !("error" in entry) ? entry.environments.find((e) => e.name === name) : undefined;
        out.push({
          runId: run.runId, owner: run.owner, githubRepo, issue: Number.parseInt(b.issue!, 10), branch, name,
          ...(environment ? { environment: { name: environment.name, github_environment: environment.github_environment, ...(environment.workflow ? { workflow: environment.workflow } : {}) } } : {}),
        });
      } catch {
        // one run that cannot be read does not stop the others
      }
    }
  } catch {
    return out;
  }
  return out;
}

const previewServices = new WeakMap<ApiContext, PreviewEnvService>();

/** The previews of this server: one service, one sweep. */
export function previewServiceOf(ctx: ApiContext, off?: () => boolean): PreviewEnvService {
  let s = previewServices.get(ctx);
  if (!s) {
    const home = process.env.FACTORY_HOME ?? factoryHome();
    s = new PreviewEnvService({ candidates: () => previewCandidates(ctx), home, log: ctx.diagLog, paused: () => isImportPaused(home), ...(off ? { off } : {}) });
    previewServices.set(ctx, s);
  }
  return s;
}

/**
 * What the checks of the running app may look at now (#1933): deploys that succeeded (queued when they did, and the environment's newest),
 * and ready previews, each within the last 24 hours and only where the environment has `smoke` settings. Queued ones come first, so a
 * later deploy of the same environment cannot hide an earlier one. Each source is looked up on its own: one that fails is left out. Never throws.
 */
export function smokeTargets(now: number = Date.now()): SmokeTarget[] {
  const out: SmokeTarget[] = [];
  const seen = new Set<string>();
  const settings = new Map<string, SmokeSettings>();
  const settingsOf = (githubRepo: string, environment: string): SmokeSettings => {
    const k = `${githubRepo.toLowerCase()}\u0000${environment}`;
    if (!settings.has(k)) settings.set(k, smokeSettingsOf(githubRepo, environment));
    return settings.get(k) ?? { state: "unreadable" };
  };
  const add = (t: Omit<SmokeTarget, "smoke">): void => {
    if (seen.has(t.sourceId) || !(now - t.doneAt < WINDOW_MS)) return;
    // an unreadable setting is not "no smoke": the source is left for a later sweep, when the setting can be read
    const s = settingsOf(t.githubRepo, t.environment);
    if (s.state !== "set") return;
    seen.add(t.sourceId);
    out.push({ ...t, smoke: { paths: s.paths, ...(s.workflow ? { workflow: s.workflow } : {}) } });
  };
  try {
    for (const { githubRepo, env, q } of allQueued(readChecks())) {
      add({ source: "deploy", sourceId: q.sourceId, githubRepo, env, environment: q.environment, githubEnvironment: q.githubEnvironment, commit: q.commit, ref: q.ref, by: q.by, doneAt: Date.parse(q.at) });
    }
  } catch {
    // the queue cannot be read now: the next sweep tries again
  }
  try {
    const deploys = readRepos();
    for (const githubRepo of Object.keys(deploys)) {
      for (const env of Object.keys(deploys[githubRepo] ?? {})) {
        const d = recordOf(deploys, githubRepo, env);
        if (!d || d.state !== "succeeded") continue;
        add({
          source: "deploy", sourceId: d.id, githubRepo, env, environment: d.environment, githubEnvironment: d.githubEnvironment, commit: d.commit, ref: d.workflowRef, by: d.by,
          doneAt: Date.parse(d.checkedAt ?? d.startedAt),
        });
      }
    }
  } catch {
    // the deploys cannot be read now: the next sweep tries again
  }
  try {
    for (const { githubRepo, rec } of allRecords(readPreviews())) {
      if (rec.state !== "ready" || !rec.commit || !isHttpsUrl(rec.url) || !isPreviewVerified(rec.id)) continue;
      add({
        source: "preview", sourceId: rec.id, githubRepo, env: rec.githubEnvironment, environment: rec.environment, githubEnvironment: rec.githubEnvironment, commit: rec.commit,
        ref: rec.branch, by: rec.by, doneAt: Date.parse(rec.checkedAt), address: rec.url, issue: rec.issue, runId: rec.runId,
      });
    }
  } catch {
    // the previews cannot be read now: the next sweep tries again
  }
  return out;
}

const smokeServices = new WeakMap<ApiContext, SmokeService>();

/** The checks of the running app on this server: one service, one sweep. */
export function smokeServiceOf(ctx: ApiContext, off?: () => boolean): SmokeService {
  let s = smokeServices.get(ctx);
  if (!s) {
    const home = process.env.FACTORY_HOME ?? factoryHome();
    s = new SmokeService({ targets: (n) => smokeTargets(n), home, log: ctx.diagLog, paused: () => isImportPaused(home), ...(off ? { off } : {}) });
    smokeServices.set(ctx, s);
  }
  return s;
}

/**
 * `PUT /api/admin/repos/:id/environments` (#1812): the environments of a repository, admin only; a save clears the cached reads.
 * `GET /api/repos/:id/environments` (#1813): the list with what GitHub's deployments say is live in each; the owner and admins.
 *   With `?issues=1,2` (#1815, at most 50) it adds `stories`: per issue the commit of its newest merged run and where it is deployed.
 * `GET /api/runs/:id/environments` (#1814): is the run's commit in each environment; read with the run owner's own record only.
 */
export const environmentRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg.length === 3 && seg[0] === "repos" && seg[2] === "environments" && method === "GET") {
    const found = guardedRepos(ctx, () => getRepo(seg[1]!));
    if (!found || (found.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
    // the 404 check comes first: another user learns nothing about `issues`
    const issues = issuesParam(new URL(req.url ?? "/", "http://x").searchParams);
    const entry = guardedRepos(ctx, () => environmentsOf(found));
    const preview_environment = guardedRepos(ctx, () => previewEnvironmentOf(found)) ?? null;
    if (!issues) {
      send(res, 200, { ...(await repoEnvironments(found, entry, { config: ctx.config })), preview_environment });
      return true;
    }
    const name = found.method === "local" ? undefined : githubNameOf(found.url);
    const checks = smokeFinder();
    const { answer, ...stories } = await storyEnvironments({
      runs: ctx.scheduler,
      rec: found,
      workspaces: callerWorkspaces(user),
      issues,
      read: () => repoEnvironments(found, entry, { config: ctx.config }),
      list: entry && !("error" in entry) ? entry.environments : [],
      gitDir: () => (name ? mirrorGitDir(found.owner, name) : undefined),
      ...(name && preview_environment ? { previewOf: (issue: number) => previewOf(name, issue, { by: found.owner }) } : {}),
      ...(name
        ? {
            checkOf: (g: string, commit: string) => checks.deploy(name, g, commit),
            previewCheckOf: (issue: number) => {
              const pid = previewIdOf(name, issue, { by: found.owner });
              return pid ? checks.preview(name, pid) : undefined;
            },
          }
        : {}),
    });
    send(res, 200, { ...answer, ...stories, preview_environment });
    return true;
  }
  if (seg.length === 3 && seg[0] === "runs" && seg[2] === "environments" && method === "GET") {
    const id = seg[1] ?? "";
    const s = /^[\w-]+$/.test(id) ? ctx.scheduler.get(id) : undefined;
    if (!s) throw new HttpError(404, "run not found");
    const commit = developCommitOf(s);
    const p = projectOfVars(s.vars);
    const rec = p && s.owner ? guardedRepos(ctx, () => projectRecord(p, s.owner)) : undefined;
    // projectRecord ignores the owner for a local repository: a record of another owner gives nothing here
    if (!p || !rec || rec.owner !== s.owner) {
      send(res, 200, { commit: commit ?? null, environments: [] } satisfies RunEnvironmentsAnswer);
      return true;
    }
    const entry = guardedRepos(ctx, () => environmentsOf(rec));
    const a = await repoEnvironments(rec, entry, { config: ctx.config });
    // the preview of the run's own branch, started by a run of the same owner (#1791)
    const issue = Number.parseInt(s.vars?.issue ?? "", 10);
    const branch = runBranch(s);
    // the branch's commit as the last check saw it (a branch that went back to an older commit shows that commit's preview)
    const head = p.githubRepo && branch && Number.isSafeInteger(issue) && issue > 0 ? previewServices.get(ctx)?.headOf(p.githubRepo, issue, branch) : undefined;
    const preview = p.githubRepo && branch && Number.isSafeInteger(issue) && issue > 0 ? previewOf(p.githubRepo, issue, { branch, by: s.owner, ...(head ? { commit: head } : {}) }) : undefined;
    const checks = smokeFinder();
    const previewId = p.githubRepo && branch && Number.isSafeInteger(issue) && issue > 0 ? previewIdOf(p.githubRepo, issue, { branch, by: s.owner, ...(head ? { commit: head } : {}) }) : undefined;
    const previewCheck = p.githubRepo && previewId ? checks.preview(p.githubRepo, previewId) : undefined;
    const shownCheck = previewCheck ? { previewCheck } : {};
    if (!commit) {
      send(res, 200, {
        commit: null,
        environments: a.environments.map((e) => ({ name: e.name, github_environment: e.github_environment, production: e.production, deployed: null, reason: NO_COMMIT })),
        ...(a.readAt ? { readAt: a.readAt } : {}),
        ...(a.error ? { error: a.error } : {}),
        ...(preview ? { preview } : {}),
        ...shownCheck,
      } satisfies RunEnvironmentsAnswer & { preview?: PreviewView; previewCheck?: SmokeView });
      return true;
    }
    const owner = s.owner;
    const githubRepo = p.githubRepo;
    const where = await whereDeployed(commit, a, () => (githubRepo ? mirrorGitDir(owner, githubRepo) : undefined));
    const environments = withChecks(where.environments, commit, githubRepo ? (g, c) => checks.deploy(githubRepo, g, c) : undefined);
    send(res, 200, { ...where, environments, ...(preview ? { preview } : {}), ...shownCheck });
    return true;
  }
  if (!(seg.length === 4 && seg[0] === "admin" && seg[1] === "repos" && seg[3] === "environments" && method === "PUT")) return false;
  const rec = guardedRepos(ctx, () => getRepo(seg[2]!));
  if (!rec) throw new HttpError(404, "no such repository");
  const body = await readJson(req);
  const list = guardedRepos(ctx, () => checkEnvironmentsInput(body));
  // both values are checked before anything is written, so a bad one never half-applies (#1791)
  const hasPreview = typeof body === "object" && body !== null && Object.hasOwn(body, "preview_environment");
  const previewName = hasPreview ? guardedRepos(ctx, () => checkPreviewEnvironment((body as { preview_environment?: unknown }).preview_environment, list)) : undefined;
  const ids = { id: rec.id, all: idsOfRecord(rec) };
  // one save at a time per repository: the intent, the list and the settling of one request finish before the next starts
  const r = await inOrder(rec.id, async () => {
    // the intent is saved first, so a save that is cut off is finished or dropped when the server starts (#1914)
    const intent = hasPreview ? guardedRepos(ctx, () => recordPreviewIntent(ids, list, previewName ?? null, user.id)) : undefined;
    const saved = await setRepoEnvironments(ids, list, user.id).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    if (intent) {
      try {
        // nothing was saved when the save was busy; every other failure is decided by what the list file holds
        settlePreviewIntent(ids.id, intent.op, saved.ok || !(saved.e instanceof EnvironmentsBusy));
      } catch {
        ctx.diagLog?.("environments: the preview environment is not set yet");
        if (saved.ok) {
          clearEnvironmentReads();
          throw new HttpError(500, PREVIEW_PENDING);
        }
      }
    }
    if (!saved.ok) throwSaveFailure(ctx, saved.e);
    return saved.v;
  });
  clearEnvironmentReads();
  send(res, 200, { environments: r.environments, preview_environment: guardedRepos(ctx, () => previewEnvironmentOf(rec)) ?? null });
  return true;
};
