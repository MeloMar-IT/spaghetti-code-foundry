import { getRepo, projectRecord } from "../auth/repos.js";
import { idsOfRecord } from "../containers/run-docker.js";
import { projectOfVars } from "../engine/state.js";
import { checkEnvironmentsInput, environmentsOf, EnvironmentsAuditPending, setRepoEnvironments } from "../environments/config.js";
import { developCommitOf, mirrorGitDir, NO_COMMIT, whereDeployed, type RunEnvironmentsAnswer } from "../environments/deployed.js";
import { clearEnvironmentReads, repoEnvironments } from "../environments/read.js";
import { githubNameOf } from "../auth/repo-url.js";
import { guardedRepos } from "./api-repos.js";
import { issuesParam, storyEnvironments } from "./environment-stories.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";
import { callerWorkspaces } from "./workspace-scope.js";

const AUDIT_PENDING = "the environments are saved, but their audit line is not written yet; it is written at the next change to them";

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
    if (!issues) {
      send(res, 200, await repoEnvironments(found, entry, { config: ctx.config }));
      return true;
    }
    const name = found.method === "local" ? undefined : githubNameOf(found.url);
    const { answer, ...stories } = await storyEnvironments({
      runs: ctx.scheduler,
      rec: found,
      workspaces: callerWorkspaces(user),
      issues,
      read: () => repoEnvironments(found, entry, { config: ctx.config }),
      list: entry && !("error" in entry) ? entry.environments : [],
      gitDir: () => (name ? mirrorGitDir(found.owner, name) : undefined),
    });
    send(res, 200, { ...answer, ...stories });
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
    if (!commit) {
      send(res, 200, {
        commit: null,
        environments: a.environments.map((e) => ({ name: e.name, github_environment: e.github_environment, production: e.production, deployed: null, reason: NO_COMMIT })),
        ...(a.readAt ? { readAt: a.readAt } : {}),
        ...(a.error ? { error: a.error } : {}),
      } satisfies RunEnvironmentsAnswer);
      return true;
    }
    const owner = s.owner;
    const githubRepo = p.githubRepo;
    send(res, 200, await whereDeployed(commit, a, () => (githubRepo ? mirrorGitDir(owner, githubRepo) : undefined)));
    return true;
  }
  if (!(seg.length === 4 && seg[0] === "admin" && seg[1] === "repos" && seg[3] === "environments" && method === "PUT")) return false;
  const rec = guardedRepos(ctx, () => getRepo(seg[2]!));
  if (!rec) throw new HttpError(404, "no such repository");
  const body = await readJson(req);
  const list = guardedRepos(ctx, () => checkEnvironmentsInput(body));
  const r = guardedRepos(ctx, () => {
    try {
      return setRepoEnvironments({ id: rec.id, all: idsOfRecord(rec) }, list, user.id);
    } catch (e) {
      clearEnvironmentReads(); // the file has changed
      if (!(e instanceof EnvironmentsAuditPending)) throw e;
      ctx.diagLog?.("environments: an audit line is pending");
      throw new HttpError(500, AUDIT_PENDING);
    }
  });
  clearEnvironmentReads();
  send(res, 200, { environments: r.environments });
  return true;
};
