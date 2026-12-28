import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Scope } from "../engine/execute.js";

// Whether the agent test gate may run the quick tests (`quick_test_cmd`) instead of an agent's full test run. The phase
// of a story is known here (flow, step, history, vars); the rules about the call itself are in tools/agent-bin/_quick.mjs.

/** Agent steps that work on the merged develop: they keep full runs. */
export const AFTER_DEVELOP_STEPS: ReadonlySet<string> = new Set(["fix_develop", "fix_develop_extra", "resolve_back", "fix_back"]);
/** Written by issue-gitflow's feature_branch step in the run folder (scripts/build-flows.mjs). */
export const HOTFIX_FILE = "hotfix";

/**
 * `cmd`: swap to this command, run in `dir` (`auto`: the gate picks the affected tests with `pick`). `note`: keep the full
 * run, and say why. Undefined: no test tiers here.
 */
export type AgentQuickTests = { cmd: string; dir: string; pick?: { base: string; suite: string; runDir: string } } | { note: string } | undefined;

export function agentQuickTests(o: { stepId: string; flowStepIds: string[]; ranSteps: string[]; vars: Record<string, string | undefined>; hotfix: boolean; workdir: string; runDir?: string }): AgentQuickTests {
  if (!o.flowStepIds.includes("test_develop")) return undefined;
  if (AFTER_DEVELOP_STEPS.has(o.stepId) || o.ranSteps.includes("test_develop")) return { note: "this step comes after test_develop: the full suite runs here" };
  if (o.hotfix) return { note: "a hotfix is tested in full on main" };
  if (o.vars.agent_quick_tests?.trim().toLowerCase() === "no") return { note: "agent_quick_tests is off for this repository" };
  const cmd = (o.vars.quick_test_cmd ?? "").trim();
  if (["", "off", "no", "none"].includes(cmd)) return { note: "no quick test command is set (quick_test_cmd)" };
  if (cmd !== "auto") return { cmd, dir: o.workdir };
  const base = (o.vars.develop_branch ?? "").trim();
  if (!base || !o.runDir) return { note: "quick_test_cmd is auto, but no develop branch is set to see what changed" };
  return { cmd, dir: o.workdir, pick: { base, suite: (o.vars.test_cmd ?? "").trim(), runDir: o.runDir } };
}

export function stepQuickTests(scope: Scope, stepId: string, runDir: string, workdir: string): AgentQuickTests {
  return agentQuickTests({
    stepId,
    flowStepIds: scope.flow.steps.map((s) => s.id),
    ranSteps: Object.keys(scope.ctx.steps),
    vars: scope.ctx.vars,
    hotfix: existsSync(join(runDir, HOTFIX_FILE)),
    workdir,
    runDir,
  });
}

/** Always all the names, so a value inherited by the server never reaches the gate. */
export function quickTestEnv(q: AgentQuickTests): Record<`FACTORY_AGENT_QUICK_TEST_${"CMD" | "DIR" | "NOTE" | "BASE" | "SUITE" | "RUN_DIR"}`, string> {
  const run = q && "cmd" in q ? q : undefined;
  return {
    FACTORY_AGENT_QUICK_TEST_CMD: run?.cmd ?? "",
    FACTORY_AGENT_QUICK_TEST_DIR: run?.dir ?? "",
    FACTORY_AGENT_QUICK_TEST_NOTE: q && "note" in q ? q.note : "",
    FACTORY_AGENT_QUICK_TEST_BASE: run?.pick?.base ?? "",
    FACTORY_AGENT_QUICK_TEST_SUITE: run?.pick?.suite ?? "",
    FACTORY_AGENT_QUICK_TEST_RUN_DIR: run?.pick?.runDir ?? "",
  };
}
