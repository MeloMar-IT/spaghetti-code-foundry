import { githubNameOf } from "../auth/repo-url.js";
import { localRepoName } from "../auth/local-name.js";
import { getRepo, listRepos } from "../auth/repos.js";
import { runDirOf, type RunBrief } from "../engine/state.js";
import { TEST_TIMES_DAYS, TEST_TIME_LOCAL_KEY, aggregateTestTimes, collectTestTimes, readTestTimesFile } from "../monitor/test-times.js";
import { guardedRepos } from "./api-repos.js";
import { send } from "./http.js";
import type { Route } from "./server.js";
import { seesRun } from "./access-scope.js";
import { callerWorkspaces, inWorkspaces, scopedRepos } from "./workspace-scope.js";

// GET /api/test-times: the slowest test files of the last 7 days per repository, only for what the caller may see.
// Every run of the window is read (no cap on their number, so no repository is left out), in batches with a turn between.

const DAY_MS = 86_400_000;

export { collectTestTimes, testTimeKeyOf, TEST_TIMES_MAX_BYTES, type TestTimesDeps, type CollectedTestTimes } from "../monitor/test-times.js";

/**
 * The runs a user may see: their own runs (owner) on a GitHub repository in their scope (`names`, lower case), or on a
 * local project in their scope (`ids`), in their workspaces.
 */
export function visibleTestTimeBriefs(briefs: readonly RunBrief[], userId: string, scope: { names: ReadonlySet<string>; ids: ReadonlySet<string>; workspaces?: ReadonlySet<string> }): RunBrief[] {
  return briefs.filter((b) => {
    if (b.owner !== userId || !inWorkspaces(scope.workspaces, b.workspace)) return false;
    if (b.githubRepo) return scope.names.has(b.githubRepo.toLowerCase());
    return b.repoId !== undefined && scope.ids.has(b.repoId);
  });
}

/** The name shown for a local project: its folder name. A project that is gone is shown as "local project". */
function localLabel(id: string): string {
  const rec = getRepo(id);
  return rec ? localRepoName(rec) : "local project";
}

/** GET /api/test-times. */
export const testTimeRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "test-times" || seg.length !== 1 || method !== "GET") return false;
  const admin = user.role === "admin";
  const mine = admin ? [] : guardedRepos(ctx, () => scopedRepos(user, listRepos(user.id)));
  const names = new Set(mine.flatMap((r) => githubNameOf(r.url)?.toLowerCase() ?? []));
  const ids = new Set(mine.map((r) => r.id));
  await ctx.scheduler.whenIndexReady();
  const all = await ctx.scheduler.briefsAsync();
  const visible = (admin ? all : visibleTestTimeBriefs(all, user.id, { names, ids, workspaces: callerWorkspaces(user) })).filter((b) => seesRun(user, b));
  const now = new Date();
  const { samples, reports, unreadable } = await collectTestTimes(visible, now, {
    read: async (b) => {
      const dir = runDirOf(ctx.opts.runsDir, b.dirName);
      return dir === undefined ? undefined : readTestTimesFile(dir);
    },
  });
  const labels = new Map<string, string>();
  for (const s of samples) if (s.repo.startsWith(TEST_TIME_LOCAL_KEY) && !labels.has(s.repo)) labels.set(s.repo, localLabel(s.repo.slice(TEST_TIME_LOCAL_KEY.length)));
  const repos = aggregateTestTimes(samples, { now: now.getTime() }).map((r) => ({ ...r, repo: labels.get(r.repo) ?? r.repo }));
  send(res, 200, {
    window: { from: new Date(now.getTime() - TEST_TIMES_DAYS * DAY_MS).toISOString(), to: now.toISOString(), days: TEST_TIMES_DAYS },
    repos,
    reports,
    unreadable,
  });
  return true;
};
