import { repoIdsOf } from "../auth/repos.js";
import type { Detector } from "../monitor/detectors.js";
import type { FindingInput } from "../monitor/findings.js";
import { nextStep } from "../next-step.js";
import type { TurnSource } from "../your-turn.js";
import { allEntries, openProposal, readWatches, ROLLBACK_DETECTOR, type RollbackInput } from "./watch-store.js";

/**
 * What the watch shows outside the repository page (#1793): the monitor finding `rollback-proposed` and the Your turn items. Both name
 * only the repository, the environment, two commits and the failing path or workflow file; never a person or text from the app.
 * A rollback finding is never a bug story: the person decides on the repository page (report.ts refuses a story for it).
 */

export { ROLLBACK_DETECTOR };

const short = (sha: string): string => sha.slice(0, 7);

export const rollbackProposed: Detector = {
  name: ROLLBACK_DETECTOR,
  repair: "ask",
  ask: "Roll the environment back to the earlier good deploy, or dismiss the proposal, on the repository page.",
  description: "The checks of an environment failed twice in a row after a deploy, so the Foundry proposes a rollback to the last good deploy. It changes nothing until a person approves it on the repository page.",
  run({ rollbacks }): FindingInput[] {
    return (rollbacks ?? []).map((r): FindingInput => ({
      detector: ROLLBACK_DETECTOR,
      fingerprint: `${ROLLBACK_DETECTOR}|${r.repo}|${r.environment}|${r.id}`,
      severity: "major",
      summary: `The checks of ${r.environment} of ${r.repo} failed twice in a row after the deploy of ${short(r.from.commit)}; a rollback to ${short(r.to.commit)} waits for a person.`,
      evidence: { repos: [r.repo], times: [r.at], commit: r.from.commit, lines: [`${r.environment}: ${r.failing ?? "the app"} failed`], counts: { failed: 2 } },
      about: "project",
      repo: r.repo,
    }));
  },
  // the proposals were read: one that is not listed is over
  clears: (input) => input.rollbacks !== undefined,
};

const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The Your turn items of the open proposals, one each, linking to the repository page. Never throws (an error gives none). */
export function rollbackTurns(watcher?: string): TurnSource[] {
  try {
    const out: (TurnSource & { at: string })[] = [];
    for (const x of allEntries(readWatches())) {
      if (x.e === "unreadable") continue;
      const p = openProposal(x.e.watch);
      const w = x.e.watch;
      const repoId = repoIdsOf(x.githubRepo)[0];
      if (!w || !p || !repoId) continue;
      const failing = p.failing;
      const next = nextStep(
        "monitor_needs_you",
        { repo: x.githubRepo, title: `Rollback of ${w.environment}` },
        { reason: `rollback of ${w.environment} proposed`, rollback: { environment: w.environment, repoId, from: short(p.from.commit), to: short(p.to.commit), ...(failing ? { failing } : {}) } },
      );
      out.push({ key: `rollback|${p.id}`, next, since: p.at, stamp: p.at, dismissable: false, ...(watcher !== undefined ? { watcher } : {}), at: p.at });
    }
    return out.sort((a, b) => byTime(a.at, b.at) || byTime(a.key, b.key)).map(({ at: _at, ...t }) => t);
  } catch {
    return [];
  }
}

export type { RollbackInput };
