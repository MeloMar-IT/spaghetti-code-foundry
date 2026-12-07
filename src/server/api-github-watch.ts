import { botPrsOf } from "../auth/repo-settings.js";
import { tryParseRepoUrl } from "../auth/repo-url.js";
import { getRepo } from "../auth/repos.js";
import type { User } from "../auth/users.js";
import { botPrsView, type BotPrsView } from "../bot-prs.js";
import { ciView, ciWatchFile, type CiView } from "../ci-watch.js";
import { guardedRepos } from "./api-repos.js";
import { HttpError, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

export type CiAnswer = Omit<CiView, "botPrs"> & { botPrs?: BotPrsView };

/** The GitHub CI of one repository as the Foundry last read it. Throws 404 for a repository the caller may not see. */
export function ciFor(ctx: ApiContext, user: User, repoId: string): CiAnswer {
  const rec = guardedRepos(ctx, () => getRepo(repoId));
  if (!rec || (rec.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
  const parsed = rec.method === "local" ? undefined : tryParseRepoUrl(rec.url);
  if (!parsed?.github) return { watched: false, branches: [] };
  const { botPrs, ...view } = ciView(ciWatchFile(ctx.opts.runsDir), parsed.key);
  return { ...view, botPrs: botPrsView(botPrs, botPrsOf(rec.settings)) };
}

/** GET repos/:id/ci — read-only, from the stored state; never asks GitHub. */
export const githubWatchRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "repos" || seg[2] !== "ci" || method !== "GET" || seg.length !== 3) return false;
  return send(res, 200, ciFor(ctx, user, seg[1]!)), true;
};
