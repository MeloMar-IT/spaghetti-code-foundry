// A complete failed run record for the gap tests: every required field is set, so the type checks the fixture.
import type { RunSummary, StepRecord } from "../../src/engine/state.js";
import { FlowSchema } from "../../src/flow/schema.js";

export function failedRun(o: { runId: string; step: string; error: string; at: string; output?: string }): RunSummary {
  const history: StepRecord[] = [{ id: o.step, type: "shell", visit: 1, ok: false, output: o.output ?? "", error: o.error }];
  return {
    runId: o.runId,
    flow: "test-flow",
    flowDef: FlowSchema.parse({ name: "test-flow", steps: [{ id: o.step, type: "shell", run: "true" }] }),
    task: "fix the tests",
    vars: { github_repo: "acme/app" },
    repo: "acme/app",
    status: "failed",
    runDir: "runs/test",
    startedAt: o.at,
    finishedAt: o.at,
    totalCostUsd: 0,
    history,
    state: { next: null, steps: {}, visits: {} },
  };
}
