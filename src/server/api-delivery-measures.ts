import { existsSync } from "node:fs";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { githubNameOf } from "../auth/repo-url.js";
import { listAllRepos, listRepos, type RepoRecord } from "../auth/repos.js";
import { computeDeliveryMeasures, deliveryEventsOf, leftOutSentence, NOTHING_LEFT_OUT, type DeliveryMeasures, type LeadStory } from "../delivery-measures.js";
import type { RunBrief, StepRecord } from "../engine/state.js";
import { environmentsOf } from "../environments/config.js";
import { checkBudget, developCommitOf, mirrorGitDir, sharedAncestryChecks, type AncestryChecks, type CheckBudget } from "../environments/deployed.js";
import { runOrigin } from "../your-turn.js";
import { seesRun } from "./access-scope.js";
import { visibleBriefs } from "./api-outcomes.js";
import { guardedRepos } from "./api-repos.js";
import { MAX_SAFE_RUNS } from "./api-safe-points.js";
import { HttpError, send } from "./http.js";
import type { Route } from "./server.js";
import { callerWorkspaces, scopedRepos } from "./workspace-scope.js";

/**
 * `GET /api/delivery-measures?days=7|30&repo=owner/name` (#1794): lead time, deploys per day, change failure rate and time to restore
 * of each visible repository's production environment. A user sees their own repositories, an admin all. Nothing calls GitHub: the
 * events are stored records, and git is asked only through the shared ancestry checker. One time limit covers the whole request;
 * repositories it does not reach are named in the answer.
 */

export const DELIVERY_MS = 20_000;
const DAY_MS = 86_400_000;
const HISTORY_DAYS = 150;
const BATCH = 50;
const NAME_MAX = 200;
const ISSUE = /^[1-9]\d{0,8}$/;
/** A `commit` step whose output says that it made no commit. */
const NO_COMMIT = /already committed|nothing is committed|there is nothing to commit|RISKY_RECHECK/;
const DAYS_TEXT = "days must be 7 or 30";

export interface DeliveryQuery { days: 7 | 30; repo?: string }

/** Reads the query. Throws HttpError 400 for a `days` other than 7 or 30 and for an empty or too long `repo`. Unknown parameters are ignored. */
export function parseDeliveryQuery(params: URLSearchParams): DeliveryQuery {
  const days = params.get("days");
  let n: 7 | 30 = 30;
  if (days !== null) {
    if (days === "7") n = 7;
    else if (days !== "30") throw new HttpError(400, DAYS_TEXT);
  }
  const repo = params.get("repo");
  if (repo !== null && (repo === "" || [...repo].length > NAME_MAX)) throw new HttpError(400, "invalid repo");
  return { days: n, ...(repo !== null ? { repo } : {}) };
}

export type SlimSteps = { history: Pick<StepRecord, "id" | "ok" | "output" | "startedAt" | "durationMs">[] };
const timeOf = (b: RunBrief): number => Date.parse(b.finishedAt ?? b.startedAt) || 0;

/** The end time of the first `commit` step that made a commit (a step that says it made none does not count), or undefined. */
export function firstCommitAt(run: SlimSteps): number | undefined {
  let first: number | undefined;
  for (const s of run.history) {
    if (!s.ok || (s.id.split("/").at(-1) ?? "") !== "commit" || NO_COMMIT.test(s.output ?? "")) continue;
    const at = Date.parse(s.startedAt) + (Number.isFinite(s.durationMs) ? s.durationMs : 0);
    if (Number.isFinite(at) && (first === undefined || at < first)) first = at;
  }
  return first;
}

/**
 * The stories of one repository that pushed a commit, in push order. A story's first-commit time is the earliest one over all its
 * runs; without one, `startMs` is undefined. Local tests, evals and refinement runs are ignored. `cut` is true when the budget or
 * the cap stopped the scan.
 */
export async function storiesOf(
  briefs: readonly RunBrief[],
  githubRepo: string,
  slimOf: (dirName: string) => SlimSteps | undefined,
  o: { now: number; budget?: Pick<CheckBudget, "passed"> },
): Promise<{ stories: LeadStory[]; cut: boolean }> {
  const repo = githubRepo.toLowerCase();
  const since = o.now - HISTORY_DAYS * DAY_MS;
  const mine = briefs
    .filter(
      (b) =>
        !b.localTest && b.githubRepo?.toLowerCase() === repo && b.issue !== undefined && ISSUE.test(b.issue)
        && !["eval", "refinement"].includes(runOrigin(b.source)) && timeOf(b) >= since,
    )
    .sort((a, b) => timeOf(a) - timeOf(b) || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  const byIssue = new Map<string, { commit?: string; pushedAt: number; startMs?: number }>();
  let cut = mine.length > MAX_SAFE_RUNS;
  for (const [i, b] of mine.slice(-MAX_SAFE_RUNS).entries()) {
    if (o.budget?.passed()) {
      cut = true;
      break;
    }
    if (i > 0 && i % BATCH === 0) await yieldLoop();
    let run: SlimSteps | undefined;
    try {
      run = slimOf(b.dirName);
    } catch {
      run = undefined;
    }
    if (!run || b.issue === undefined) continue;
    const cur = byIssue.get(b.issue) ?? { pushedAt: 0 };
    const commit = developCommitOf(run);
    if (commit) {
      cur.commit = commit;
      cur.pushedAt = timeOf(b);
    }
    const at = firstCommitAt(run);
    if (at !== undefined && (cur.startMs === undefined || at < cur.startMs)) cur.startMs = at;
    byIssue.set(b.issue, cur);
  }
  const stories: LeadStory[] = [];
  for (const s of [...byIssue.values()].sort((a, b) => a.pushedAt - b.pushedAt)) {
    if (s.commit) stories.push({ commit: s.commit, ...(s.startMs !== undefined ? { startMs: s.startMs } : {}) });
  }
  return { stories, cut };
}

export interface DeliveryRepoAnswer { repo: string; environment: string; measures: DeliveryMeasures; leftOut: string }

/** The measures of one repository: its production environment, its stories and the deploys. Never calls GitHub. */
export async function measureRepo(o: {
  owner: string | undefined;
  name: string;
  environment: string;
  days: number;
  briefs: readonly RunBrief[];
  slimOf: (dirName: string) => SlimSteps | undefined;
  now: number;
  budget: CheckBudget;
  checker?: Pick<AncestryChecks, "check">;
}): Promise<DeliveryRepoAnswer> {
  const events = deliveryEventsOf(o.name, o.environment);
  const { stories, cut } = await storiesOf(o.briefs, o.name, o.slimOf, { now: o.now, budget: o.budget });
  const dir = mirrorGitDir(o.owner, o.name);
  const checker = o.checker ?? sharedAncestryChecks();
  const contains = async (story: string, deploy: string): Promise<boolean | null> => (dir && existsSync(dir) ? checker.check(dir, story, deploy) : null);
  const measures = await computeDeliveryMeasures({ now: o.now, days: o.days, events, stories, contains, budget: o.budget });
  // a scan that stopped early (the time limit or the run cap) may have missed stories: the answer says so
  const base = leftOutSentence(measures);
  const leftOut = cut
    ? [base === NOTHING_LEFT_OUT ? "" : base, "The scan of runs stopped early, so stories may be missing."].filter(Boolean).join(" ")
    : base;
  return { repo: o.name, environment: o.environment, measures, leftOut };
}

/** GET /api/delivery-measures. */
export const deliveryMeasureRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "delivery-measures" || seg.length !== 1 || method !== "GET") return false;
  const admin = user.role === "admin";
  const q = parseDeliveryQuery(new URL(req.url ?? "/", "http://x").searchParams);
  const recs = guardedRepos(ctx, () => scopedRepos(user, admin ? listAllRepos() : listRepos(user.id)));
  const seen = new Set<string>();
  const targets: { rec: RepoRecord; name: string; environment: string }[] = [];
  let found = q.repo === undefined;
  for (const rec of recs) {
    const name = rec.method === "local" ? undefined : githubNameOf(rec.url);
    if (!name || seen.has(name.toLowerCase())) continue;
    if (q.repo !== undefined && name.toLowerCase() !== q.repo.toLowerCase()) continue;
    seen.add(name.toLowerCase());
    found = true;
    const list = guardedRepos(ctx, () => environmentsOf(rec));
    const prod = list && "environments" in list ? list.environments.find((e) => e.production === true) : undefined;
    if (prod) targets.push({ rec, name, environment: prod.name });
  }
  if (!found) throw new HttpError(404, "no such repository");
  targets.sort((a, b) => a.name.localeCompare(b.name));
  const repos: DeliveryRepoAnswer[] = [];
  const notReached: string[] = [];
  const budget = checkBudget(DELIVERY_MS);
  try {
    if (targets.length > 0) {
      await Promise.race([ctx.scheduler.whenIndexReady(), budget.late]);
      const all = budget.passed() ? [] : await Promise.race([ctx.scheduler.briefsAsync(), budget.late.then((): RunBrief[] => [])]);
      const names = new Set(targets.map((t) => t.name.toLowerCase()));
      const briefs = visibleBriefs(all, { owner: admin ? undefined : user.id, repos: names, workspaces: callerWorkspaces(user) }).filter((b) => seesRun(user, b));
      const now = Date.now();
      for (const t of targets) {
        if (budget.passed()) {
          notReached.push(t.name);
          continue;
        }
        repos.push(await measureRepo({ owner: t.rec.owner, name: t.name, environment: t.environment, days: q.days, briefs, slimOf: (d) => ctx.scheduler.slimOf(d), now, budget }));
      }
    }
  } finally {
    budget.stop();
  }
  send(res, 200, {
    window: { days: q.days },
    repos,
    leftOut: notReached.length ? `The time ran out before these repositories were measured: ${notReached.join(", ")}.` : "Nothing is left out.",
  });
  return true;
};
