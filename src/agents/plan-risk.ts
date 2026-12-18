import type { RunSummary } from "../engine/state.js";
import { planGateRecord } from "../skills/request.js";

const RISK_PREFIX = "RISK:";
const RISK_VALUE = /^RISK: (\d{1,3})\s*$/;

/**
 * The plan risk score the run's `risk_gate` decided on: the last "RISK: <n>" line of its final, accepted record.
 * undefined when there is none (not scored yet, planned again, refused, not readable, or a flow without a plan).
 * It is read from the stored history each time, so a resumed run gets the same score. The gate's provenance (the
 * skill request tool) does not matter here, so no `flowDef` is passed on.
 */
export function planRiskScore(run: Pick<RunSummary, "history">): number | undefined {
  const gate = planGateRecord({ history: run.history });
  if (gate?.id !== "risk_gate") return undefined;
  // The last RISK: line decides, and its whole value must be valid: an earlier valid line never stands in for a broken last one.
  const line = [...gate.output.split("\n")].reverse().find((l) => l.startsWith(RISK_PREFIX));
  const match = line === undefined ? null : RISK_VALUE.exec(line);
  if (!match) return undefined;
  const score = Number.parseInt(match[1] ?? "", 10);
  return score <= 100 ? score : undefined;
}
