import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { ClaudeStep, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanup, project } from "./helpers/risky.js";

afterAll(cleanup);

const FLOWS = ["issue-gitflow", "issue-code-daily", "issue-deliver"];
const load = (name: string) =>
  name === "issue-deliver" ? loadFlow(resolve("tests/fixtures/flows/issue-deliver.yaml"), process.cwd()).flow : loadFlow(name, process.cwd()).flow;
const stepOf = (name: string, id: string) => {
  const s = load(name).steps.find((x) => x.id === id);
  if (!s) throw new Error(`${name} has no ${id}`);
  return s;
};
const idsOf = (name: string) => load(name).steps.map((s) => s.id);

describe("the risky-area steps in the story flows", () => {
  it.each(FLOWS)("%s: risky_check sits directly after run_tests_2/fix_tests_2 and before docs", (name) => {
    const ids = idsOf(name);
    const at = ids.indexOf("risky_check");
    expect(ids[ids.indexOf("fix_tests_2") + 1]).toBe("risky_check");
    expect(ids.indexOf("run_tests_2")).toBeLessThan(at);
    expect(ids.slice(at, ids.indexOf("docs"))).toEqual(["risky_check", "risky_round", "reliability_review", "fix_chain", "address_reliability", "run_tests_3", "fix_tests_3", "risky_approve"]);
  });

  it.each(FLOWS)("%s: the reviews go to risky_check, not to docs", (name) => {
    for (const id of ["review_1", "review_2"]) {
      expect((stepOf(name, id) as ClaudeStep).routes).toEqual([{ if: "^VERDICT: APPROVE\\s*$", goto: "risky_check" }]);
    }
    if (name === "issue-gitflow") expect((stepOf(name, "review_gate") as ShellStep).routes).toEqual([{ if: "^DONE\\s*$", goto: "risky_check" }]);
  });

  it.each(FLOWS)("%s: the control fields of the steps", (name) => {
    const check = stepOf(name, "risky_check") as ShellStep;
    expect(check.timeout_sec).toBeGreaterThan(7200);
    // no verdict ends the run, and says so: no retry repeats the check (#1380)
    expect(check.on_failure).toBe("fail");
    expect(check.on_success).toBe("docs");
    // 3 passes for the story's own rounds, 3 more for rechecks after the code changed again (#1130)
    expect(check.max_visits).toBe(6);
    expect(check.routes?.map((r) => r.goto)).toEqual(["reliability_review", "risky_approve", "risky_round"]);
    const round = stepOf(name, "risky_round") as ShellStep;
    expect(round).toMatchObject({ max_visits: 2, jump_only: true, on_success: "address_reliability" });
    expect(round.routes?.map((r) => r.goto)).toEqual(["fix_chain"]);
    const review = stepOf(name, "reliability_review") as ClaudeStep;
    expect(review).toMatchObject({ agent_role: "reviewer", permission_mode: "dontAsk", allowed_tools: ["Read", "Glob", "Grep"], on_success: "risky_round" });
    // the reviewer role gives Codex unless roles.reviewer says otherwise (#1388): no fixed agent on the step
    expect(review.agent).toBeUndefined();
    expect(review.on_failure).toBeUndefined();
    expect(review.skill_role).toBeUndefined();
    expect(review.routes?.map((r) => r.goto)).toEqual(["risky_round", "risky_approve"]);
    expect(review.max_visits).toBe(6);
    for (const id of ["fix_chain", "address_reliability"]) expect(stepOf(name, id)).toMatchObject({ resume: "implement", on_success: "run_tests_3" });
    expect(stepOf(name, "run_tests_3")).toMatchObject({ on_failure: "fix_tests_3", on_success: "risky_check" });
    expect(stepOf(name, "fix_tests_3")).toMatchObject({ on_success: "run_tests_3" });
  });

  it("the reliability_review prompt holds the full checklist, read from the skill", () => {
    const checklist = readFileSync("skills/reliability-checklist/REVIEW.md", "utf8").trim();
    for (const name of FLOWS) expect((stepOf(name, "reliability_review") as ClaudeStep).prompt).toContain(checklist);
  });

  it("only a [high] line of the changed behaviour blocks, and only a VERDICT: APPROVE line passes", () => {
    const [block, pass] = (stepOf("issue-gitflow", "reliability_review") as ClaudeStep).routes!.map((r) => new RegExp(r.if, "m"));
    for (const yes of ["[high] a.ts:1 x", "  [High] [changed] x", "- [HIGH] x", "**[high]** x", "1. [high] x", "ok\n[high] x"]) expect(block!.test(yes), yes).toBe(true);
    for (const no of ["[medium] x", "[high] [untouched] x", "[low] x", "no [high] problems", "SEVERITY: high", "VERDICT: APPROVE"]) expect(block!.test(no), no).toBe(false);
    expect(pass!.test("text\nVERDICT: APPROVE")).toBe(true);
    expect(pass!.test("VERDICT: CHANGES")).toBe(false);
  });

  it.each(FLOWS)("%s: the three fix prompts tell the coder never to remove areas or chain tests", (name) => {
    for (const id of ["fix_chain", "address_reliability", "fix_tests_3"]) {
      const prompt = (stepOf(name, id) as ClaudeStep).prompt;
      expect(prompt, id).toContain("Never remove an area, a path or a chain test from `risky_paths`");
      expect(prompt, id).toContain("never delete, disable, skip, rename or weaken a chain test");
    }
    expect((stepOf(name, "fix_tests_2") as ClaudeStep).prompt).not.toContain("risky_paths");
  });

  it("gitflow: run_tests_3 runs the static gate and fix_tests_3 has the static note", () => {
    expect((stepOf("issue-gitflow", "run_tests_3") as ShellStep).run).toBe((stepOf("issue-gitflow", "run_tests_2") as ShellStep).run);
    expect((stepOf("issue-gitflow", "fix_tests_3") as ClaudeStep).prompt).toContain("A failed static check (type check, lint) counts as a failing test");
    expect((stepOf("issue-code-daily", "fix_tests_3") as ClaudeStep).prompt).not.toContain("static check");
    expect((stepOf("issue-gitflow", "reliability_review") as ClaudeStep).prompt).toContain("git diff origin/{{vars.develop_branch}}...HEAD");
  });
});

// The generated risky_check script, in a real shell and a real git repository (the harness uses the engine's own rendering).
describe.concurrent("the generated risky_check script", () => {
  const passing = `printf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`;
  const exec = async (script: string, o: { config?: string } = {}) => {
    const p = project({ runner: ["vitest", script], ...o });
    // {{run.dir}}/../../test-slots must be inside the temporary folder
    const runDir = join(p.root, "runs", "r-1");
    mkdirSync(runDir, { recursive: true });
    const r = await runShellStepAlone({
      flow: load("issue-gitflow"), stepId: "risky_check", workspace: p.dir, runDir, fakeTools: p.bin,
      vars: { test_cmd: "npx vitest run", test_slots: "0", develop_branch: "develop" },
    });
    return { ...r, last: r.output.trimEnd().split("\n").at(-1) };
  };

  it("exits 0 with RISKY: ok when the chain tests passed", async () => {
    const r = await exec(passing);
    expect([r.exitCode, r.last]).toEqual([0, "RISKY: ok"]);
    expect(r.runFiles).not.toContain("risky-step.out");
    expect(r.runFiles).not.toContain("risky-step.out.code");
  });

  it("exits 0 with RISKY: missing when a chain test failed", async () => {
    const r = await exec("exit 1");
    expect([r.exitCode, r.last]).toEqual([0, "RISKY: missing"]);
  });

  it("exits 0 with RISKY: none when there are no risky paths", async () => {
    const r = await exec(passing, { config: "vars: {}\n" });
    expect([r.exitCode, r.last]).toEqual([0, "RISKY: none"]);
  });

  it("exits 1 for cannot-check, and says so", async () => {
    const r = await exec("exit 0");
    expect(r.output).toContain("RISKY: cannot-check");
    expect(r.last).toMatch(/the chain tests could not be checked/);
    expect(r.exitCode).toBe(1);
  });

  it("exits 1 when the tool crashes without a verdict, and when the exit code and the line do not match", () => {
    const p = project({ runner: ["vitest", "exit 0"] });
    const tools = join(p.root, "tools");
    mkdirSync(tools);
    const runDir = join(p.root, "runs", "r-1");
    mkdirSync(runDir, { recursive: true });
    const step = load("issue-gitflow").steps.find((s) => s.id === "risky_check") as ShellStep;
    const script = step.run.replaceAll("{{run.dir}}", runDir);
    const withTool = (body: string) => {
      writeFileSync(join(tools, "risky-check.mjs"), body);
      writeFileSync(join(tools, "detect-commands"), "#!/bin/sh\necho true\n");
      chmodSync(join(tools, "detect-commands"), 0o755);
      try {
        return { status: 0, out: execFileSync("sh", ["-c", script], { cwd: p.dir, env: { ...process.env, FACTORY_TOOLS: tools, FACTORY_VAR_TEST_CMD: "true" }, encoding: "utf8", stdio: "pipe" }) };
      } catch (e) {
        const err = e as { status: number; stdout: string };
        return { status: err.status, out: err.stdout };
      }
    };
    const crash = withTool("process.exitCode = 1; console.log('boom');");
    expect(crash.status).toBe(1);
    expect(crash.out).toContain("the check gave no verdict (exit 1)");
    // exit 1 for a line that says ok, and exit 0 for a line that says missing
    expect(withTool("console.log('RISKY: ok'); process.exitCode = 1;").status).toBe(1);
    expect(withTool("console.log('RISKY: missing'); process.exitCode = 0;").status).toBe(1);
    expect(withTool("console.log('RISKY: ok');").status).toBe(0);
  });
});
