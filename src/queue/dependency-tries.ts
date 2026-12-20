import { loadRun } from "../engine/state.js";
import { dependencyRetryDue } from "../failure.js";

/**
 * The waits before the one retry after a container service outage is queued again, when its job ended and the run did not
 * record the retry: it did not start, for example because the run could not be saved (#1630).
 */
export const DEPENDENCY_TRY_WAITS_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 45 * 60_000];

/**
 * How often and when this process queued that retry, per run. In memory only, so a full disk cannot block it; a restart of
 * the server starts the count again. The caller checks that the run is due and that no job of it waits or runs.
 */
export class DependencyTries {
  private readonly runs = new Map<string, { tries: number; at: number }>();

  /** All tries allowed for one run. */
  readonly max = DEPENDENCY_TRY_WAITS_MS.length + 1;

  /** True: never queued, or the wait for its next try has passed and a try is left. */
  mayTry(runId: string, now: number): boolean {
    const run = this.runs.get(runId);
    if (!run) return true;
    const wait = DEPENDENCY_TRY_WAITS_MS[run.tries - 1];
    return wait !== undefined && now - run.at >= wait;
  }

  /** The retry job of the run was queued. Returns the number of this try (1 is the first). */
  queued(runId: string, now: number): number {
    const tries = (this.runs.get(runId)?.tries ?? 0) + 1;
    this.runs.set(runId, { tries, at: now });
    return tries;
  }

  /** Forgets the runs that no longer wait for this retry: it was recorded, or the run is gone, archived, parked and so on. */
  prune(runsDir: string): void {
    for (const runId of this.runs.keys()) {
      try {
        const run = loadRun(runsDir, runId);
        if (!run || run.movedFrom || !dependencyRetryDue(run)) this.runs.delete(runId);
      } catch {
        // cannot be read now: keep the count
      }
    }
  }
}

const shared = new WeakMap<object, DependencyTries>();

/**
 * The tries that belong to one scheduler. The sweep and all watchers of a server share them, also a watcher that is made
 * again after its settings changed.
 */
export function dependencyTriesFor(scheduler: object): DependencyTries {
  let tries = shared.get(scheduler);
  if (!tries) {
    tries = new DependencyTries();
    shared.set(scheduler, tries);
  }
  return tries;
}
