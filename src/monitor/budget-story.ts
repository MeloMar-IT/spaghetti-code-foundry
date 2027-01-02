// What the story of an `error-budget-low` finding says about its reliability target (#1510).
import { TARGET_DEFINITIONS, type TargetId } from "../reliability/targets.js";
import type { Finding } from "./findings.js";

/** Where to look for the bad events of each target. */
const WHERE: Record<TargetId, string> = {
  stories_unaided: "`storyEvents` in `src/reliability/targets.ts` (which stories count as needing help)",
  release_installed: "`releaseEvents` in `src/reliability/targets.ts` and the release record in `src/reliability/record.ts` (when a commit of main was seen and installed)",
  branches_green: "`redIntervals` in `src/reliability/targets.ts` and the red-branch incidents in `src/monitor/incidents.ts`",
  fault_found: "`faultEvents` in `src/reliability/targets.ts` and `detectableTime` in `src/monitor/findings.ts` (when a fault could first be found)",
  health_up: "`upMinutes` in `src/reliability/record.ts` (the minutes with a heartbeat)",
};

/**
 * The target of an `error-budget-low`, `error-budget-burn`, `error-budget-edge` or `error-budget-pending` finding, from the last part of its fingerprint.
 * The rest of the fingerprint names a repository, so only the exact id of a defined target is ever printed.
 */
export function budgetTargetOf(f: Pick<Finding, "detector" | "fingerprint">): { id: TargetId; evidence: string; where: string } | undefined {
  if ((f.detector !== "error-budget-low" && f.detector !== "error-budget-burn" && f.detector !== "error-budget-edge" && f.detector !== "error-budget-pending" && f.detector !== "error-budget-shrink") || typeof f.fingerprint !== "string") return undefined;
  const last = f.fingerprint.slice(f.fingerprint.lastIndexOf("|") + 1);
  const target = TARGET_DEFINITIONS.find((d) => d.id === last);
  if (!target) return undefined;
  return { id: target.id, evidence: `Target: ${target.label} (\`${target.id}\`)`, where: WHERE[target.id] };
}
