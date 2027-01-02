import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { missing, newerClarity, parseClarity, sampleState, summarize, emptyClarity, type Candidate, type ClarityState, type ClaritySummary, type SampleItem } from "../clarity.js";
import { factoryHome } from "../home.js";
import { trackingWatcher } from "../next-step.js";
import { hiddenRuns } from "../release/superseded.js";
import { runOrigin } from "../your-turn.js";
import type { User } from "../auth/users.js";
import type { RunBrief } from "../engine/state.js";
import { seesName } from "./access-scope.js";
import { boardFor } from "./board.js";
import { send } from "./http.js";
import { indexReady, knownRuns, nextFor, watcherProblem } from "./next.js";
import type { ApiContext, Route } from "./server.js";
import { evalRunIds, turnFor, turnKey } from "./your-turn.js";
import { compareCodeUnits } from "../code-unit-order.js";

const DAY = 86_400_000;
/** A failed run started by hand is a candidate for this long (Your turn shows it longer; the edge is not a miss). */
const CANDIDATE_RECENT_MS = DAY;

const file = () => join(process.env.FACTORY_HOME ?? factoryHome(), "clarity.json");

/** The saved state, or undefined when the file is from a newer version (then it is left alone). A missing or broken file reads as empty. */
function readState(): ClarityState | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file(), "utf8"));
  } catch {
    return emptyClarity();
  }
  return newerClarity(raw) ? undefined : parseClarity(raw);
}

function writeState(s: ClarityState) {
  const f = file();
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, f);
}

const storyOf = (b: { githubRepo?: string; issue?: string }): string | undefined =>
  b.githubRepo && b.issue ? `${b.githubRepo.toLowerCase()}#${b.issue}` : undefined;

/**
 * For a failed or stopped run: is its story being retried or done since? True when the run itself is queued or active (a resume),
 * when a job of the story is queued or active, or when a later run of the story is running, waiting or succeeded.
 */
export function retriedLater(
  briefs: Pick<RunBrief, "runId" | "status" | "startedAt" | "githubRepo" | "issue">[],
  queue: { pending: { runId: string; githubRepo?: string; issue?: string }[]; active: { runId: string }[] },
): (b: Pick<RunBrief, "runId" | "startedAt" | "githubRepo" | "issue">) => boolean {
  const busy = new Set([...queue.active.map((a) => a.runId), ...queue.pending.map((p) => p.runId)]);
  const newest = new Map<string, number>();
  const raise = (story: string | undefined, at: number) => {
    if (story && at > (newest.get(story) ?? -Infinity)) newest.set(story, at);
  };
  for (const p of queue.pending) raise(storyOf(p), Infinity);
  for (const b of briefs) {
    const started = Date.parse(b.startedAt);
    if (busy.has(b.runId)) raise(storyOf(b), Infinity);
    else if (b.status === "running" || b.status === "waiting" || b.status === "succeeded") raise(storyOf(b), Number.isNaN(started) ? -Infinity : started);
  }
  return (b) => {
    if (busy.has(b.runId)) return true;
    const story = storyOf(b);
    if (!story) return false;
    const own = Date.parse(b.startedAt);
    return (newest.get(story) ?? -Infinity) > (Number.isNaN(own) ? -Infinity : own);
  };
}

/** Everything that needs the user, as the Board, the watchers and the runs know it: Your turn must list each of them. */
export function candidatesFor(ctx: ApiContext, now = new Date()): Candidate[] {
  const cfg = ctx.config();
  const out: Candidate[] = [];

  for (const repo of boardFor(ctx, now).repos) {
    for (const col of repo.columns) for (const card of col.cards) out.push({ next: card.next, watcher: card.watcher });
  }

  const tracked = ctx.watchers.tracked();
  for (const t of tracked) {
    const problem = watcherProblem(t.watcher, t.status, now.getTime());
    if (problem && !(problem.kind === "watcher_stale" && ctx.restart)) {
      out.push({ next: problem, key: problem.kind === "watcher_error" ? `error|${t.watcher.id}` : turnKey(problem), watcher: t.watcher.id });
    }
    for (const h of t.status.holds ?? []) if (!h.issue) out.push({ next: h.next, watcher: t.watcher.id });
  }

  // An issue closed on GitHub while its run is busy (also a queued run): no Board card is actionable for it.
  const q = ctx.scheduler.queue();
  const busy = new Set([...q.active.map((a) => a.runId), ...q.pending.map((p) => p.runId)]);
  for (const t of tracked) {
    for (const h of t.status.holds ?? []) {
      const id = h.next.runId;
      if (h.next.kind !== "closed_elsewhere" || !id) continue;
      if (busy.has(id) || ctx.scheduler.statusOf(id) === "waiting") out.push({ next: h.next, watcher: t.watcher.id });
    }
  }

  const list = knownRuns(ctx);
  const next = nextFor(ctx, list);
  let evalIds: Set<string> | undefined;
  const briefs = ctx.scheduler.briefs();
  const later = retriedLater(briefs, q);
  for (const b of briefs) {
    const recent = now.getTime() - Date.parse(b.finishedAt ?? b.startedAt) <= CANDIDATE_RECENT_MS;
    if (!(b.status === "waiting" || ((b.status === "failed" || b.status === "stopped") && recent))) continue;
    // a newer run or a resume of the story is queued, running or waiting, or a later one succeeded (#2186)
    if (b.status !== "waiting" && later(b)) continue;
    const origin = runOrigin(b.source);
    if (origin === "eval" || origin === "refinement") continue;
    if (origin === "unknown" && (evalIds ??= evalRunIds()).has(b.runId)) continue;
    const run = list.find((r) => r.runId === b.runId) ?? ctx.scheduler.slimOf(b.runId);
    if (!run) continue;
    // A run its watcher shows: the watcher's list is only known after a good check.
    const w = origin === "hand" ? undefined : trackingWatcher(cfg.watchers, run);
    if (w && !tracked.find((t) => t.watcher.id === w.id)?.status.lastOk) continue;
    out.push({ next: next(run), watcher: w?.id });
  }
  const hidden = hiddenRuns(briefs);
  return out.filter((c) => !c.next.runId || !hidden.has(c.next.runId));
}

/** Takes one sample and saves it. Returns the new state; undefined when the file is from a newer version (not touched). */
export function sampleClarity(ctx: ApiContext, now = new Date(), turn: Pick<ReturnType<typeof turnFor>, "all" | "data" | "unbuilt"> = turnFor(ctx, now)): ClarityState | undefined {
  const prev = readState();
  if (!prev) return undefined;
  const acted = new Set((turn.data.continuing ?? []).map((i) => i.key));
  const shown = new Set(turn.data.groups.flatMap((g) => g.items.map((i) => i.key)));
  const items: SampleItem[] = turn.all.map((i) => ({
    key: i.key, repo: i.repo, issue: i.next.issue, kind: i.next.kind, since: i.since, stamp: i.stamp, watcher: i.watcher,
    acted: acted.has(i.key), dismissed: !acted.has(i.key) && !shown.has(i.key),
  }));
  const unsettled = new Set(ctx.watchers.tracked().filter((t) => !t.status.lastOk).map((t) => t.watcher.id));
  const state = sampleState(prev, { items, missing: missing(candidatesFor(ctx, now), [...turn.all, ...turn.unbuilt]), unsettled }, now);
  writeState(state);
  return state;
}

export interface ClarityAnswer extends ClaritySummary {
  /** Items on Your turn now, and since when the oldest waits. */
  waitingNow: number;
  oldestSince?: string;
  /** False until the first sample. */
  sampled: boolean;
}

/** GET /api/clarity. */
export function clarityFor(ctx: ApiContext, now = new Date(), viewer?: Pick<User, "id" | "role">): ClarityAnswer {
  const state = readState() ?? emptyClarity();
  const turn = turnFor(ctx, now, viewer).data;
  const since = turn.groups.flatMap((g) => g.items.map((i) => i.since)).filter((s): s is string => !!s && !Number.isNaN(Date.parse(s))).sort(compareCodeUnits);
  const summary = summarize(state, now);
  // the id of a miss starts with the repository name when it is about one (#1710)
  const sees = (id: string): boolean => {
    const name = /^([\w.-]+\/[\w.-]+)#/.exec(id)?.[1];
    return !viewer || name === undefined || seesName(viewer, name);
  };
  return { ...summary, misses: summary.misses.filter((m) => sees(m.id)), waitingNow: turn.count, ...(since[0] ? { oldestSince: since[0] } : {}), sampled: !!state.updatedAt };
}

export const clarityRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "clarity" || seg[1] || method !== "GET") return false;
  if (!(await indexReady(ctx, res))) return true;
  return send(res, 200, clarityFor(ctx, new Date(), user)), true;
};

/** Takes a sample every minute while the server runs. */
export class ClarityRecorder {
  private timer?: NodeJS.Timeout;
  private warned = false;

  constructor(private ctx: ApiContext, private deps: { log?: (m: string) => void } = {}) {}

  start(everyMs = 60_000) {
    if (everyMs <= 0 || this.timer) return;
    this.timer = setInterval(() => this.check(), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  check(now = new Date()) {
    try {
      if (!this.ctx.scheduler.runIndexReady()) return; // no sample from a half-built index
      if (sampleClarity(this.ctx, now) === undefined && !this.warned) {
        this.warned = true;
        this.deps.log?.("clarity.json is from a newer version — left as it is");
      }
    } catch (e) {
      this.deps.log?.(`! clarity sample failed: ${(e as Error).message}`);
    }
  }
}
