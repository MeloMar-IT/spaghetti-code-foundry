import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { githubNameOf } from "../auth/repo-url.js";
import { localRepoName } from "../auth/local-name.js";
import { getRepo, listRepos } from "../auth/repos.js";
import { runDirOf, type RunBrief } from "../engine/state.js";
import { TEST_TIMES_DAYS, aggregateTestTimes, parseTestTimes, type TestTimeSample } from "../monitor/test-times.js";
import { guardedRepos } from "./api-repos.js";
import { send } from "./http.js";
import type { Route } from "./server.js";
import { callerWorkspaces, inWorkspaces, scopedRepos } from "./workspace-scope.js";

// GET /api/test-times: the slowest test files of the last 7 days per repository, only for what the caller may see.
// Every run of the window is read (no cap on their number, so no repository is left out), in batches with a turn between.

export const TEST_TIMES_MAX_BYTES = 8 * 1024 * 1024;
const BATCH = 25;
const DAY_MS = 86_400_000;
/** The key of a local project in a sample: a GitHub repository is its lower-case `owner/name`, which has a slash. */
const LOCAL_KEY = "local:";

export interface TestTimesDeps {
  /** The text of the run's test-times.json. undefined: the run has none. Throws when it cannot be read. */
  read(b: RunBrief): Promise<string | undefined>;
  yieldEvery?: number;
}
export interface CollectedTestTimes { samples: TestTimeSample[]; reports: number; unreadable: number }

const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * The key of the run's project (lower case, as aggregateTestTimes groups it), or undefined when it has neither a GitHub
 * repository nor a local one. Repository ids are made in lower case, so the key still finds the record.
 */
export function testTimeKeyOf(b: RunBrief): string | undefined {
  if (b.githubRepo) return b.githubRepo.toLowerCase();
  return b.repoId ? `${LOCAL_KEY}${b.repoId.toLowerCase()}` : undefined;
}

/** Reads the reports of the runs that changed in the 7 days up to `now`. Never throws for one bad run. */
export async function collectTestTimes(briefs: readonly RunBrief[], now: Date, deps: TestTimesDeps): Promise<CollectedTestTimes> {
  const to = now.getTime();
  const from = to - TEST_TIMES_DAYS * DAY_MS;
  const recent = briefs.filter((b) => {
    const at = Date.parse(b.updatedAt);
    return testTimeKeyOf(b) !== undefined && at >= from && at <= to;
  });
  const every = Math.max(1, deps.yieldEvery ?? BATCH);
  const samples: TestTimeSample[] = [];
  let unreadable = 0;
  for (const [i, b] of recent.entries()) {
    if (i > 0 && i % every === 0) await turn();
    let text: string | undefined;
    try {
      text = await deps.read(b);
    } catch {
      unreadable++;
      continue;
    }
    if (text === undefined) continue;
    const report = parseTestTimes(text);
    if (!report) {
      unreadable++;
      continue;
    }
    samples.push({ repo: testTimeKeyOf(b)!, runId: b.runId, at: report.at ?? Date.parse(b.updatedAt), files: report.files });
  }
  return { samples, reports: samples.length, unreadable };
}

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

/** The test-times.json of a run folder. A link, something that is no file or a file over the limit is not read. */
async function readReport(runDir: string): Promise<string | undefined> {
  const path = join(runDir, "test-times.json");
  try {
    const s = await lstat(path);
    if (!s.isFile() || s.size > TEST_TIMES_MAX_BYTES) throw new Error("not a readable report");
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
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
  const visible = admin ? all : visibleTestTimeBriefs(all, user.id, { names, ids, workspaces: callerWorkspaces(user) });
  const now = new Date();
  const { samples, reports, unreadable } = await collectTestTimes(visible, now, {
    read: async (b) => {
      const dir = runDirOf(ctx.opts.runsDir, b.dirName);
      return dir === undefined ? undefined : readReport(dir);
    },
  });
  const labels = new Map<string, string>();
  for (const s of samples) if (s.repo.startsWith(LOCAL_KEY) && !labels.has(s.repo)) labels.set(s.repo, localLabel(s.repo.slice(LOCAL_KEY.length)));
  const repos = aggregateTestTimes(samples, { now: now.getTime() }).map((r) => ({ ...r, repo: labels.get(r.repo) ?? r.repo }));
  send(res, 200, {
    window: { from: new Date(now.getTime() - TEST_TIMES_DAYS * DAY_MS).toISOString(), to: now.toISOString(), days: TEST_TIMES_DAYS },
    repos,
    reports,
    unreadable,
  });
  return true;
};
