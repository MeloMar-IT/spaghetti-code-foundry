import type { WatcherConfig } from "../config.js";
import { listRunBriefs, loadRun, type RunBrief, type RunSummary } from "../engine/state.js";
import { dependencyRetryDue } from "../failure.js";
import { trackingWatcher } from "../next-step.js";
import { dependencyTriesFor } from "../queue/dependency-tries.js";
import type { Scheduler } from "../queue/scheduler.js";
import { hiddenRuns } from "../release/superseded.js";
import { runOrigin } from "../your-turn.js";

/** How often the server looks for runs that failed because the run container service did not answer (#1600). */
export const DEPENDENCY_SWEEP_MS = 60_000;

export interface DependencySweepDeps {
  scheduler: Pick<Scheduler, "isActive" | "isQueued" | "submit">;
  runsDir: string;
  watchers: () => WatcherConfig[];
  /** Asks the container service now: true when it and Docker answer. */
  containersUp: () => Promise<boolean>;
  log: (msg: string) => void;
  /** True: do nothing (a retired install, #1044, or a stopped sweep). */
  off?: () => boolean;
  /** The clock of the waits between two tries of one run (#1630). */
  now?: () => number;
  /** Failed runs found not due, with the time of their run file then: they are not read again on every tick. */
  notDue?: Map<string, string>;
}

/** The run, when the sweep may retry it now. A run that cannot be read is none. */
function candidate(deps: DependencySweepDeps, { runId, updatedAt }: Pick<RunBrief, "runId" | "updatedAt">): RunSummary | undefined {
  // a run records its retry only when it starts: one that could not start is queued again only after a wait
  if (!dependencyTriesFor(deps.scheduler).mayTry(runId, (deps.now ?? Date.now)()) || deps.notDue?.get(runId) === updatedAt || deps.scheduler.isActive(runId) || deps.scheduler.isQueued(runId)) return undefined;
  try {
    const run = loadRun(deps.runsDir, runId);
    if (!run || run.movedFrom || !dependencyRetryDue(run)) {
      deps.notDue?.set(runId, updatedAt);
      return undefined;
    }
    const origin = runOrigin(run.source);
    // an eval is over, and a refinement session asks its architect again itself
    if (origin === "eval" || origin === "refinement") return undefined;
    // an issues watcher resumes its own runs: the labels of the issue go with it
    return origin !== "hand" && trackingWatcher(deps.watchers(), run) ? undefined : run;
  } catch {
    return undefined;
  }
}

/**
 * Queues one resume of each run that failed because the run container service did not answer and that no issues watcher
 * handles, once the service answers again. Returns the ids it queued. The service is asked only when a run waits for it.
 */
export async function resumeDependencyFailed(deps: DependencySweepDeps): Promise<string[]> {
  const tries = dependencyTriesFor(deps.scheduler);
  tries.prune(deps.runsDir);
  const briefs = listRunBriefs(deps.runsDir);
  const failed = briefs.filter((b) => b.status === "failed" && !b.archived);
  if (!failed.some((b) => candidate(deps, b))) return [];
  if (!(await deps.containersUp().catch(() => false)) || deps.off?.()) return [];
  const hidden = hiddenRuns(briefs);
  const queued: string[] = [];
  for (const b of failed) {
    // read again: a run may have been archived, parked or resumed while the service was asked
    const run = hidden.has(b.runId) ? undefined : candidate(deps, b);
    if (!run) continue;
    try {
      deps.scheduler.submit({ kind: "resume", runId: b.runId, dependencyRetry: true, healer: "rule" }, { source: run.source, owner: run.owner });
      const n = tries.queued(b.runId, (deps.now ?? Date.now)());
      if (n > 1) deps.log(`run container service: run ${b.runId} did not start its retry: queued again (try ${n} of ${tries.max})`);
      queued.push(b.runId);
    } catch (e) {
      // the retry is not used up: the next look tries again
      deps.log(`! run container service: run ${b.runId} could not be queued (${e instanceof Error ? e.message : "error"})`);
    }
  }
  return queued;
}

/**
 * A timer that runs resumeDependencyFailed now and then every `everyMs`; `kick` runs it at once. Never two at a time.
 * Errors are logged once in a row; the timer is unref'd. After `stop`, a look that is still out queues nothing.
 */
export function startDependencySweep(deps: DependencySweepDeps, everyMs = DEPENDENCY_SWEEP_MS): { stop: () => void; kick: () => Promise<void> } {
  let stopped = false;
  let told = false;
  let running: Promise<void> | undefined;
  const off = () => stopped || !!deps.off?.();
  const mine: DependencySweepDeps = { ...deps, notDue: deps.notDue ?? new Map(), off };
  const look = async () => {
    try {
      const queued = await resumeDependencyFailed(mine);
      if (queued.length) deps.log(`run container service: ${queued.length} failed run(s) go on once`);
      told = false;
    } catch (e) {
      if (told) return;
      told = true;
      deps.log(`! run container service sweep: ${e instanceof Error ? e.name : "error"}`);
    }
  };
  const kick = (): Promise<void> => {
    if (off()) return Promise.resolve();
    running ??= look().finally(() => {
      running = undefined;
    });
    return running;
  };
  void kick();
  const timer = setInterval(() => void kick(), everyMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    kick,
  };
}
