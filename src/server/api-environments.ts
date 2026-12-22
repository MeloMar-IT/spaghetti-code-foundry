import { getRepo } from "../auth/repos.js";
import { idsOfRecord } from "../containers/run-docker.js";
import { checkEnvironmentsInput, EnvironmentsAuditPending, setRepoEnvironments } from "../environments/config.js";
import { guardedRepos } from "./api-repos.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

const AUDIT_PENDING = "the environments are saved, but their audit line is not written yet; it is written at the next change to them";

/** `PUT /api/admin/repos/:id/environments` (#1812): the environments of a repository, admin only. */
export const environmentRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (!(seg.length === 4 && seg[0] === "admin" && seg[1] === "repos" && seg[3] === "environments" && method === "PUT")) return false;
  const rec = guardedRepos(ctx, () => getRepo(seg[2]!));
  if (!rec) throw new HttpError(404, "no such repository");
  const body = await readJson(req);
  const list = guardedRepos(ctx, () => checkEnvironmentsInput(body));
  const r = guardedRepos(ctx, () => {
    try {
      return setRepoEnvironments({ id: rec.id, all: idsOfRecord(rec) }, list, user.id);
    } catch (e) {
      if (!(e instanceof EnvironmentsAuditPending)) throw e;
      ctx.diagLog?.("environments: an audit line is pending");
      throw new HttpError(500, AUDIT_PENDING);
    }
  });
  send(res, 200, { environments: r.environments });
  return true;
};
