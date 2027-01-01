import { getRepo, type RepoRecord } from "../auth/repos.js";
import { githubNameOf } from "../auth/repo-url.js";
import { environmentsOf } from "../environments/config.js";
import { deployBody, DeployRefused, DeployService } from "../environments/deploy.js";
import { NOT_GITHUB } from "../environments/deploy-text.js";
import { dismissRollback, startRollback } from "../environments/rollback.js";
import { queueDeployCheckLocked } from "../environments/smoke-store.js";
import { rollbackViews } from "../environments/watch-store.js";
import { guardedRepos } from "./api-repos.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

const services = new WeakMap<ApiContext, DeployService>();
const ENV_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;

/** The deploys of this server: one service, one follower per open deploy. */
export function deploysOf(ctx: ApiContext, off?: () => boolean): DeployService {
  let s = services.get(ctx);
  if (!s) {
    s = new DeployService({ log: ctx.diagLog, onSucceeded: queueDeployCheckLocked, ...(off ? { off } : {}) });
    services.set(ctx, s);
  }
  return s;
}

function ownRepo(ctx: ApiContext, id: string, userId: string, admin: boolean): RepoRecord {
  const rec = guardedRepos(ctx, () => getRepo(id));
  // not the owner and not an admin: the same answer as for a repository that does not exist
  if (!rec || (rec.owner !== userId && !admin)) throw new HttpError(404, "no such repository");
  return rec;
}

/**
 * `POST /api/repos/:id/environments/:env/deploy` (#1790): deploy `{ ref }` (develop, main or a commit on one of them) to an environment;
 *   with `dryRun: true` only the checks run and the commit is answered. The owner and admins; a service account never.
 * `POST /api/repos/:id/environments/:env/rollback` (#1793): `{ deploymentId }` approves the rollback proposal of the environment: the earlier
 *   commit it names is deployed through the environment's workflow (202 `{ deploy }`). 409 when there is no such proposal, it is being
 *   started, or a newer deploy exists. `…/rollback/dismiss` with the same body ends the proposal (200 `{ rollbacks }`). Owner and admins only.
 * `GET /api/repos/:id/deploys`: the newest deploy of each environment, as stored (no call to GitHub), and `rollbacks`, the open
 *   proposals (null when they cannot be read). 503 when the stored deploys cannot be read.
 */
export const deployRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const admin = user.role === "admin";
  if (seg.length === 3 && seg[0] === "repos" && seg[2] === "deploys" && method === "GET") {
    const rec = ownRepo(ctx, seg[1] ?? "", user.id, admin);
    const name = rec.method === "local" ? undefined : githubNameOf(rec.url);
    try {
      // `rollbacks`: the open proposals after a deploy (#1793); null when they cannot be read
      send(res, 200, { deploys: name ? deploysOf(ctx).list(name) : [], rollbacks: name ? (rollbackViews(name) ?? null) : [] });
    } catch (e) {
      if (e instanceof DeployRefused) throw new HttpError(e.status, e.message);
      throw e;
    }
    return true;
  }
  const isRollback = seg.length === 5 && seg[4] === "rollback";
  const isDismiss = seg.length === 6 && seg[4] === "rollback" && seg[5] === "dismiss";
  const isDeploy = seg.length === 5 && seg[4] === "deploy";
  if (!(seg[0] === "repos" && seg[2] === "environments" && method === "POST" && (isDeploy || isRollback || isDismiss))) return false;
  const env = seg[3] ?? "";
  if (!ENV_NAME.test(env)) throw new HttpError(404, "no such environment");
  const rec = ownRepo(ctx, seg[1] ?? "", user.id, admin);
  const body: unknown = await readJson(req);
  const entry = guardedRepos(ctx, () => environmentsOf(rec));
  const service = deploysOf(ctx);
  const ask = { rec, entry, env, body, by: user.id };
  try {
    if (isRollback) {
      send(res, 202, { deploy: await startRollback(service, ask, ctx.diagLog) });
      return true;
    }
    if (isDismiss) {
      const name = rec.method === "local" ? undefined : githubNameOf(rec.url);
      if (!name) throw new DeployRefused(409, NOT_GITHUB);
      send(res, 200, { rollbacks: dismissRollback(name, env, body, user.id) });
      return true;
    }
    if (deployBody(body).dryRun) {
      send(res, 200, { dryRun: true, ...(await service.check(ask)) });
      return true;
    }
    send(res, 202, { deploy: await service.start(ask) });
    return true;
  } catch (e) {
    if (e instanceof DeployRefused) throw new HttpError(e.status, e.message);
    throw e;
  }
};
