import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

// The gates of issue-gitflow that decide how much review a story gets. Each one is a shell step, so each case runs the
// step alone with the harness (no pipeline, no fake claude): about 0.1 s instead of a story run of 9 s or more.
// tests/gitflow.test.ts keeps one end-to-end case for the wiring of each gate.
let home: string;
let tools: string;
let toolsRoot: string;
beforeAll(() => {
  toolsRoot = mkdtempSync(join(tmpdir(), "review-gates-tools-"));
  tools = join(toolsRoot, "tools");
  mkdirSync(tools);
  for (const e of readdirSync(resolve("tools"))) if (e !== "story") symlinkSync(resolve("tools", e), join(tools, e));
  writeFileSync(join(tools, "story"), 'process.stdin.resume();\nprocess.stdin.on("end", () => console.log("https://example.invalid/acme/app/issues/5#issuecomment-1"));\n');
});
afterAll(() => rmSync(toolsRoot, { recursive: true, force: true }));
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "review-gates-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const flow = () => parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));

/** Runs the step alone; `goto` is where its routes would send the run (the engine takes the first route whose `if` matches). */
async function gate(stepId: string, outputs: Array<[string, string]>, vars: Record<string, string> = {}) {
  const f = flow();
  // risk_gate posts the plan with the story tool, and a post that fails now fails the step: it gets a quick stand-in for
  // that tool (tests/plan-security.test.ts drives the real tool against the fake gh).
  const r = await runShellStepAlone({
    flow: f, stepId, workspace: home, runDir: home, runId: "r-1", outputs,
    vars: { github_repo: "acme/app", issue: "5", ...vars }, env: { FACTORY_TOOLS: tools },
  });
  const step = f.steps.find((s) => s.id === stepId)!;
  const goto = r.ok ? step.routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto : undefined;
  return { ok: r.ok, output: r.output, goto, next: step.on_success };
}

const plan = (risk: number) => `## Goal\nx\nRISK_SCORE: ${risk}\nPLAN_STATUS: READY`;
const codex = (risk: number) => `Use the existing helper.\nRISK_SCORE: ${risk}\nVERDICT: CHANGES`;
const revise = (planRisk: number, codexRisk: number, vars: Record<string, string> = {}) =>
  gate("revise_gate", [["plan", plan(planRisk)], ["plan_review", codex(codexRisk)]], vars);

describe("revise_gate", () => {
  it("skips the revision for a low-risk plan: Codex's notes go to the coder", async () => {
    const r = await revise(20, 20);
    expect(r.ok).toBe(true);
    expect(r.goto).toBeUndefined();
    expect(r.output).toContain("risk 20 (≤ 75)");
  });

  it("also skips it at 60, and exactly at the limit", async () => {
    expect((await revise(60, 20)).goto).toBeUndefined();
    expect((await revise(75, 75)).goto).toBeUndefined();
  });

  it("revises above 75, by the higher of the planner's and Codex's score", async () => {
    expect((await revise(80, 20)).goto).toBe("revise_plan");
    expect((await revise(20, 80)).goto).toBe("revise_plan");
    expect((await revise(76, 76)).output).toContain("risk 76: revise the plan");
  });

  it("revises when the planner gave no score (it is taken as 100)", async () => {
    const r = await gate("revise_gate", [["plan", "## Goal\nx\nPLAN_STATUS: READY"], ["plan_review", ""]]);
    expect(r.goto).toBe("revise_plan");
  });

  it("follows revise_above_risk", async () => {
    expect((await revise(40, 20, { revise_above_risk: "30" })).goto).toBe("revise_plan");
    expect((await revise(80, 20, { revise_above_risk: "90" })).goto).toBeUndefined();
  });
});

// review_gate is gone from issue-gitflow (#1755): the confirm review runs after every fix pass, so review_twice_above_risk has no
// effect there. The variable stays declared, so a saved setting still loads.
describe("review_gate (removed)", () => {
  it("is not a step of issue-gitflow, and review_twice_above_risk is still declared", () => {
    const f = flow();
    expect(f.steps.map((s) => s.id)).not.toContain("review_gate");
    expect(f.vars).toHaveProperty("review_twice_above_risk");
  });
});

describe("risk_gate: lines that ask for a refused action (#1087)", () => {
  const refusedPlan = "## Acceptance criteria\n- [ ] with 16 busy CPU loops running, the test passes\n## Tests\n- a case\nRISK_SCORE: 20\nPLAN_STATUS: READY";
  const clean = "## Acceptance criteria\n- [ ] `npm test` passes\n## Tests\n- a case\nRISK_SCORE: 20\nPLAN_STATUS: READY";

  it("sends the plan back to the planner once, with the lines and the plan", async () => {
    const r = await gate("risk_gate", [["plan", refusedPlan]]);
    expect(r.ok).toBe(true);
    expect(r.goto).toBe("plan_rewrite");
    expect(r.output).toMatch(/^PLAN_REFUSED\nREFUSED: 1\n- Acceptance criteria: .*busy CPU loops.*\(agents may never make CPU or memory load\)/);
    expect(r.output).toContain("=== THE PLAN ===\n## Acceptance criteria");
  });

  it("does not send a clean plan back", async () => {
    const r = await gate("risk_gate", [["plan", clean]]);
    expect(r.goto).not.toBe("plan_rewrite");
    expect(r.output).not.toContain("PLAN_REFUSED");
  });

  it("goes on after the rewrite, with the rewrite as the plan", async () => {
    const r = await gate("risk_gate", [["plan", refusedPlan], ["plan_rewrite", clean]]);
    expect(r.goto).not.toBe("plan_rewrite");
    expect(r.output).not.toContain("PLAN_REFUSED");
  });

  it("marks a line that still matches after the rewrite", async () => {
    const r = await gate("risk_gate", [["plan", refusedPlan], ["plan_rewrite", refusedPlan]]);
    expect(r.goto).not.toBe("plan_rewrite");
    expect(r.output).toContain("- [ ] with 16 busy CPU loops running, the test passes — a person checks this");
  });
});

describe("the skill line of a revised plan", () => {
  const line = (reason: string, extra = ',"evidence":["path:src/a.ts"]') => `SKILL_REQUEST: {"version":1,"skills":[{"id":"typescript","reason":"${reason}"${extra}}]}`;
  const ready = (skill: string) => `## Goal\nx\nRISK_SCORE: 20\nPLAN_STATUS: READY\n${skill}`;
  const risk = (draft: string, revised: string) =>
    gate("risk_gate", [["plan", ready(draft)], ["plan_review", ""], ["revise_plan", ready(revised)]], { risk_threshold: "75" });

  it.each([
    ["a dropped key", line("From the revision.", "")],
    ["a backtick", line("Narrows `unknown`.")],
  ])("falls back to the draft's line after %s", async (_name, revised) => {
    const r = await risk(line("From the draft."), revised);
    expect(r.ok).toBe(true);
    expect(r.goto).not.toBe("plan_rewrite");
    expect(r.output).toContain('"reason":"From the draft."');
  });

  it("sends it back once when the draft's line is not valid either", async () => {
    const r = await risk(line("Draft `x`."), line("Revised `y`."));
    expect(r.ok).toBe(true);
    expect(r.goto).toBe("plan_rewrite");
  });
});

describe("risk_gate: a skill line that cannot be read (#1413)", () => {
  const ready = (skill: string) => `## Goal\nx\nRISK_SCORE: 20\nPLAN_STATUS: READY\n${skill}`;
  const line = (reason: string) => `SKILL_REQUEST: {"version":1,"skills":[{"id":"typescript","reason":"${reason}","evidence":["path:src/a.ts"]}]}`;
  const bad = ready(line("Narrows `unknown`."));

  it("sends the plan back, with the problem and the plan", async () => {
    const r = await gate("risk_gate", [["plan", bad]]);
    expect(r.ok).toBe(true);
    expect(r.goto).toBe("plan_rewrite");
    expect(r.output).toMatch(/^PLAN_REFUSED\n/);
    expect(r.output).toContain("SKILL LINE: skill 1: bad reason\n=== THE PLAN ===\n## Goal");
  });

  it("names a missing key", async () => {
    const r = await gate("risk_gate", [["plan", ready('SKILL_REQUEST: {"version":1,"skills":[{"id":"typescript","reason":"r"}]}')]]);
    expect(r.output).toContain('SKILL LINE: missing key "evidence"');
  });

  it("gives one answer for a refused line and a broken skill line", async () => {
    const r = await gate("risk_gate", [["plan", `## Acceptance criteria\n- [ ] with 16 busy CPU loops running, the test passes\n${bad}`]]);
    expect(r.goto).toBe("plan_rewrite");
    expect(r.output).toContain("REFUSED: 1");
    expect(r.output).toContain("SKILL LINE: skill 1: bad reason");
  });

  it("uses a rewritten line that is valid", async () => {
    const r = await gate("risk_gate", [["plan", bad], ["plan_rewrite", ready(line("Rewritten."))]]);
    expect(r.ok).toBe(true);
    expect(r.goto).not.toBe("plan_rewrite");
    expect(r.output).toContain('"reason":"Rewritten."');
  });

  it("fails when the rewritten line is still broken", async () => {
    const r = await gate("risk_gate", [["plan", bad], ["plan_rewrite", bad]]);
    expect(r.ok).toBe(false);
    expect(r.output.trimEnd().split("\n").at(-1)).toBe("planning failed: the skill request of the plan is not valid");
  });

  it("accepts a plan without a request line", async () => {
    const r = await gate("risk_gate", [["plan", ready("")]]);
    expect(r.ok).toBe(true);
    expect(r.goto).not.toBe("plan_rewrite");
  });

  it("tells plan_rewrite how to write the line", () => {
    const step = flow().steps.find((s) => s.id === "plan_rewrite");
    const text = step?.type === "claude" ? step.prompt : "";
    expect(text).toContain("SKILL LINE");
    expect(text).toContain("Write the whole plan again");
    expect(text).toContain('SKILL_REQUEST: {"version":1');
  });
});
