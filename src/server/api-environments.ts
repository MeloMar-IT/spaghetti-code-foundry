import { getRepo } from "../auth/repos.js";
import { idsOfRecord } from "../containers/run-docker.js";
import { checkEnvironmentsInput, environmentsOf, EnvironmentsAuditPending, setRepoEnvironments } from "../environments/config.js";
import { clearEnvironmentReads, repoEnvironments } from "../environments/read.js";
import { guardedRepos } from "./api-repos.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

const AUDIT_PENDING = "the environments are saved, but their audit line is not written yet; it is written at the next change to them";

/**
 * `PUT /api/admin/repos/:id/environments` (#1812): the environments of a repository, admin only; a save clears the cached reads.
 * `GET /api/repos/:id/environments` (#1813): the list with what GitHub's deployments say is live in each; the owner and admins.
 */
export const environmentRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg.length === 3 && seg[0] === "repos" && seg[2] === "environments" && method === "GET") {
    const found = guardedRepos(ctx, () => getRepo(seg[1]!));
    if (!found || (found.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
    const entry = guardedRepos(ctx, () => environmentsOf(found));
    send(res, 200, await repoEnvironments(found, entry, { config: ctx.config }));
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
