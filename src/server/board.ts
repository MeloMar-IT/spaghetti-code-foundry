import { buildBoard, ticketTitle, type Board, type BoardSource, DONE_WEEK_MS } from "../board.js";
import type { RunSummary } from "../engine/state.js";
import { trackingWatcher } from "../next-step.js";
import { runOrigin } from "../your-turn.js";
import { send } from "./http.js";
import { collectNext, indexReady, jobNext, knownRuns, ownerInfo, runSince } from "./next.js";
import type { User } from "../auth/users.js";
import type { ApiContext, Route } from "./server.js";
import { seesWork } from "./workspace-scope.js";
import { evalRunIds } from "./your-turn.js";

/** The story a run is about: a repository and an issue number. `owner/repo` is the placeholder of the forms, not a repository. */
function storyOf(run: RunSummary): { repo: string; issue: number } | undefined {
  const repo = run.vars?.github_repo;
  const issue = run.vars?.issue;
  if (!repo || repo === "owner/repo" || !issue || !/^\d+$/.test(issue)) return undefined;
  return { repo, issue: Number(issue) };
}

/** Every story the server knows, in columns. With `viewer` only what the access decider (#1710) lets that account see. */
export function boardFor(ctx: ApiContext, now = new Date(), viewer?: Pick<User, "id" | "role">): Board {
  const { sources, repos } = boardSources(ctx, now);
  if (!viewer) return buildBoard(sources, { now, repos });
  return buildBoard(
    sources.filter((s) => seesWork(ctx, viewer, { repo: s.next.repo, runId: s.next.runId ?? s.runId })),
    { now, repos: repos.filter((r) => seesWork(ctx, viewer, { repo: r })) },
  );
}

/**
 * One source per story: the watchers' records, newer live runs taking a stale snapshot over, runs no watcher speaks
 * for, and queued jobs without a run file. `forUser` gives the words of a user (no amounts, no admin pages).
 */
export function boardSources(ctx: ApiContext, now = new Date(), forUser = false): { sources: BoardSource[]; repos: string[] } {
  const cfg = ctx.config();
  const list = knownRuns(ctx);
  const c = collectNext(ctx, list, forUser);
  const q = ctx.scheduler.queue();
  const byRun = new Map(list.map((r) => [r.runId, r]));
  const ownerOf = ownerInfo(ctx, list);

  const sources: BoardSource[] = [];
  const covered = new Map<string, number>(); // story → index of its source
  for (const i of c.issues) {
    covered.set(i.key.toLowerCase(), sources.length);
    const id = i.next.runId;
    sources.push({
      next: i.next, run: id ? byRun.get(id) ?? ctx.scheduler.slimOf(id) : undefined,
      runId: i.runId, since: i.since, rank: i.rank, watcher: i.watcher, goesFirst: i.priority,
    });
  }

  // A run a tracked listing names is that listing's to show: the record chosen for the story keeps its decision.
  const listed = new Set(ctx.watchers.tracked().flatMap((t) => t.issues.map((i) => i.runId)).filter((id): id is string => !!id));
  // A live run newer than what the watcher last saw takes the story over (its snapshot is stale until its next check).
  const takesOver = (key: string, runId: string) => {
    if (listed.has(runId)) return false;
    const at = covered.get(key);
    const have = at === undefined ? undefined : sources[at];
    return !!have && have.rank !== 0 && have.next.runId !== runId && have.runId !== runId;
  };

  // Runs that no tracked issue speaks for: the newest per story, a live one first.
  const liveIds = new Set([...q.active.map((a) => a.runId), ...q.pending.map((p) => p.runId)]);
  const chosen = new Map<string, { run: RunSummary; live: boolean }>();
  let evalIds: Set<string> | undefined;
  for (const b of ctx.scheduler.briefs()) {
    const live = liveIds.has(b.runId) || b.status === "running";
    // Only Done expires. An old succeeded run that is loaded can still wait for the scheduled release, so it is classified first.
    const old = !live && b.status !== "waiting" && !(now.getTime() - Date.parse(b.finishedAt ?? b.startedAt) <= DONE_WEEK_MS);
    if (old && !(b.status === "succeeded" && byRun.has(b.runId))) continue;
    const origin = runOrigin(b.source);
    if (origin === "eval") continue;
    const run = byRun.get(b.runId) ?? ctx.scheduler.slimOf(b.runId);
    const story = run && storyOf(run);
    if (!run || !story) continue;
    const key = `${story.repo}#${story.issue}`.toLowerCase();
    if (covered.has(key) && !(live && takesOver(key, run.runId))) continue;
    const have = chosen.get(key);
    if (have && (have.live || !live)) continue;
    if (origin === "unknown" && (evalIds ??= evalRunIds()).has(b.runId)) continue; // an eval run of an older version
    if (origin !== "hand" && !live && trackingWatcher(cfg.watchers, run) && run.status !== "succeeded") continue; // its watcher shows it
    chosen.set(key, { run, live });
  }
  for (const [key, { run }] of chosen) {
    const next = c.next(run);
    const at = covered.get(key);
    if (at !== undefined) {
      const old = sources[at]!;
      sources[at] = { next: { ...next, title: old.next.title || ticketTitle(run) || next.title }, run, runId: run.runId, since: runSince(run), rank: 0, watcher: old.watcher, goesFirst: old.goesFirst };
      continue;
    }
    covered.set(key, sources.length);
    sources.push({ next: { ...next, title: ticketTitle(run) || next.title }, run, since: runSince(run), rank: 3 });
  }

  // Queued jobs that have no run file yet.
  for (const p of q.pending) {
    const n = p.issue && /^\d+$/.test(p.issue) ? Number(p.issue) : undefined;
    if (p.kind !== "run" || !p.githubRepo || p.githubRepo === "owner/repo" || n === undefined) continue;
    const key = `${p.githubRepo}#${n}`.toLowerCase();
    if (ctx.scheduler.slimOf(p.runId)) continue;
    const at = covered.get(key);
    // the board is an admin view: a budget hold names the amount
    const budget = !forUser && p.limit === "budget" ? ctx.scheduler.userDailyBudget(ownerOf(p.runId).owner ?? "") : undefined;
    if (at === undefined) { covered.set(key, sources.length); sources.push({ next: jobNext(p, forUser, budget), rank: 3, goesFirst: p.priority }); continue; }
    if (takesOver(key, p.runId)) {
      const next = jobNext(p, forUser, budget);
      sources[at] = { next: { ...next, title: sources[at]!.next.title || next.title }, rank: 0, watcher: sources[at]!.watcher, goesFirst: sources[at]!.goesFirst };
    }
  }

  const repos = cfg.watchers.filter((w) => w.enabled && w.source === "issues").map((w) => w.github_repo);
  const who = ownerInfo(ctx, list);
  for (const s of sources) Object.assign(s, who(s.next.runId ?? s.runId));
  return { sources, repos };
}

export const boardRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "board" || seg[1] || method !== "GET") return false;
  if (!(await indexReady(ctx, res))) return true;
  return send(res, 200, boardFor(ctx, new Date(), user)), true;
};
