import type { RunSummary } from "../engine/state.js";
import { readBaseStop, type BaseStop, type LiveRed } from "../red-base.js";
import { ownerRepo } from "./detectors.js";

/** A baseline stop record with the repository of its run. */
export interface RunStop { repo: string; stop: BaseStop }

/** The stop records (baseline-stop.json) of the failed runs that have one; `readBaseStop` checks them and never throws. */
export function baseStopsOf(runs: RunSummary[]): RunStop[] {
  const out: RunStop[] = [];
  for (const run of runs) {
    const repo = ownerRepo(run);
    const stop = repo ? readBaseStop(run) : undefined;
    if (repo && stop) out.push({ repo, stop });
  }
  return out;
}

/**
 * The runs whose baseline stop the red-base handling took over. Only the watcher's recorded red state counts as
 * that handling: a stop is covered when a live state (`liveReds`, read from red-base.json) names the same repository,
 * branch and commit and lists every failing test of the stop. Without a state (no record, a failed save, a head that
 * could not be read, or an unreadable state file: `reds` undefined), nothing is covered and every stop stays counted.
 */
export function redStopRuns(stops: RunStop[], reds: readonly LiveRed[] | undefined): Set<string> {
  const covered = new Set<string>();
  if (!reds) return covered;
  for (const { repo, stop } of stops) {
    if (stop.gate) continue;
    const failing = reds.find((r) => r.repo === repo && r.branch === stop.branch && r.commit === stop.commit)?.failing;
    if (failing && stop.failing.every((t) => failing.includes(t))) covered.add(stop.runId);
  }
  return covered;
}
