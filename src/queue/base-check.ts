// The base check: before the first story starts on a commit of the base branch that has no test result, the watcher queues one
// `base-check` run for it and holds the stories until it ends. The decisions are pure (baseCheckNeed); this is the gate around them.
import { githubKey } from "../auth/repo-url.js";
import { redactText } from "../credentials/redact.js";
import { safeSentence } from "../failure.js";
import { baseCheckNeed, type BaseCheckRun, type BaseGreen, type BaseStop, type RedState } from "../red-base.js";
import { validCommit } from "../release/build-claims.js";
import { inOrder } from "./release-trigger.js";

/** The lock key of the base-check run of one repository and branch: one at a time. */
export const baseCheckLock = (repo: string, branch: string): string => `base-check:${githubKey(repo)}#${branch}`;

/** The stops of base checks, the newest first: one per commit (the newest). Older failures of other commits stay as evidence. */
export function newestStopPerCommit(stops: BaseStop[]): BaseStop[] {
  const seen = new Set<string>();
  return stops.filter((s) => !seen.has(s.commit) && !!seen.add(s.commit));
}

export interface BaseGate {
  repo: string;
  branch: string;
  /** Is a base-check job of this repository and branch queued or running (its lock key is taken)? */
  locked(): boolean;
  /** The newest commit of the branch. May reject. */
  head(): Promise<string>;
  cur(): RedState | undefined;
  greens(): BaseGreen[];
  stops(): BaseStop[];
  checks(): BaseCheckRun[];
  /** Queues the check of this commit and returns its run id. May throw, also after the job was accepted. */
  start(head: string): string;
  /** A stop that makes the commit red is known but not stored yet: the red check should look at it soon. */
  redSeen(): void;
  log(msg: string): void;
}

const shown = (text: string, max = 200): string => safeSentence(redactText(text), max);
const sha7 = (commit: string): string => commit.slice(0, 7);

/**
 * Should a story that is about to start wait for the base check? "wait": the check is queued, runs, or the red state is on its way.
 * "go": the commit is known, or the check cannot help (the head cannot be read, the run cannot be queued, it ended with no result).
 * The whole decision, including the queueing, runs in one chain per repository and branch, so two watchers cannot queue two checks.
 */
export function baseCheckGate(o: BaseGate): Promise<"wait" | "go"> {
  return inOrder(baseCheckLock(o.repo, o.branch), () => decide(o));
}

async function decide(o: BaseGate): Promise<"wait" | "go"> {
  if (o.locked()) return "wait";
  let head: string;
  try {
    head = await o.head();
  } catch (e) {
    o.log(`! base check: cannot read the head of ${shown(o.branch, 100)}: ${shown(String((e as Error)?.message ?? e))}`);
    return "go";
  }
  if (!validCommit(head)) {
    o.log(`! base check: cannot read the head of ${shown(o.branch, 100)}: no commit id`);
    return "go";
  }
  // the lock may have been taken while the head was read (the check of another watcher)
  if (o.locked()) return "wait";
  const need = baseCheckNeed({ cur: o.cur(), head, greens: o.greens(), stops: o.stops(), checks: o.checks() });
  switch (need) {
    case "running":
      return "wait";
    case "red":
      o.redSeen();
      return "wait";
    case "green":
      return "go";
    case "gave_up":
      o.log(`base check of ${shown(o.branch, 100)} at ${sha7(head)} ended with no result — stories go on`);
      return "go";
    case "start":
      try {
        const id = o.start(head);
        o.log(`base branch ${shown(o.branch, 100)} at ${sha7(head)} has no test result yet → base check run ${id}`);
      } catch (e) {
        // submit can throw after the job got in: when the lock is taken, the check is there and the stories wait for it
        if (o.locked()) return "wait";
        o.log(`! base check could not be queued: ${shown(String((e as Error)?.message ?? e))}`);
        return "go";
      }
      return "wait";
    default: {
      const never: never = need;
      return never;
    }
  }
}
