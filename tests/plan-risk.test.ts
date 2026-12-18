import { describe, expect, it } from "vitest";
import { planRiskScore } from "../src/agents/plan-risk.js";
import type { StepRecord } from "../src/engine/state.js";

const rec = (id: string, output: string, over: Partial<StepRecord> = {}) => ({ id, output, ok: true, ...over }) as StepRecord;
const score = (...history: StepRecord[]) => planRiskScore({ history });

describe("planRiskScore", () => {
  it("reads the RISK line of the final risk_gate record", () => {
    expect(score(rec("plan", "x"), rec("risk_gate", "plan\nRISK: 42\nGATE: no"))).toBe(42);
    expect(score(rec("risk_gate", "RISK: 0"))).toBe(0);
    expect(score(rec("risk_gate", "RISK: 100"))).toBe(100);
  });

  it("takes the gate's own line, the last one", () => {
    expect(score(rec("risk_gate", "RISK: 5\nplan text\nRISK: 80\nGATE: yes"))).toBe(80);
  });

  it("needs no skill request tool in the gate, and later coding steps change nothing", () => {
    const history = [rec("risk_gate", "RISK: 20"), rec("implement", "RISK: 99"), rec("review_1", "ok")];
    const flowDef = { steps: [{ id: "risk_gate", type: "shell", run: "echo" }] };
    expect(planRiskScore({ history, flowDef } as never)).toBe(20);
  });

  it("gives the same score after the run is saved and read back", () => {
    const run = { history: [rec("risk_gate", "RISK: 33")] };
    expect(planRiskScore(JSON.parse(JSON.stringify(run)))).toBe(33);
  });

  it.each<[string, StepRecord[]]>([
    ["no history", []],
    ["no gate", [rec("plan", "RISK: 1")]],
    ["a refused plan", [rec("risk_gate", "PLAN_REFUSED\nRISK: 1")]],
    ["a plan that is made again", [rec("risk_gate", "RISK: 1"), rec("plan", "x")]],
    ["another gate", [rec("post_plan", "RISK: 1")]],
    ["a failed gate", [rec("risk_gate", "RISK: 1", { ok: false })]],
    ["no RISK line", [rec("risk_gate", "GATE: no")]],
    ["a value above 100", [rec("risk_gate", "RISK: 150")]],
    ["an unreadable value", [rec("risk_gate", "RISK: low")]],
    ["a broken last line after a valid one", [rec("risk_gate", "RISK: 5\nRISK: unreadable")]],
    ["a valid line followed by a value above 100", [rec("risk_gate", "RISK: 5\nRISK: 150")]],
    ["a RISK line without a space before its value", [rec("risk_gate", "RISK:5")]],
    ["only a sub-flow's gate", [rec("risk_gate", "RISK: 1", { parent: "sub" } as Partial<StepRecord>)]],
  ])("has no score with %s", (_name, history) => {
    expect(score(...history)).toBeUndefined();
  });
});
