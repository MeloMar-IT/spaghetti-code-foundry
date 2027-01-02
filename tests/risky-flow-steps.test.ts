import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { ClaudeStep, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanup, project, temp } from "./helpers/risky.js";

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
    expect(ids[ids.indexOf("security_settle") + 1]).toBe("risky_check");
    expect(ids.indexOf("run_tests_2")).toBeLessThan(at);
    const risky = ["risky_check", "wait_for_test_slot", "risky_round", "reliability_review", "reliability_question", "reliability_reread", "reliability_pass_over", "fix_chain", "address_reliability", "run_tests_3", "fix_tests_3", "risky_approve"];
    // issue-gitflow (#1755): risky_collect follows the review; the list, the one fix step and the confirm pass follow the approval
    const gitflow = ["risky_check", "wait_for_test_slot", "risky_round", "reliability_review", "risky_collect", "reliability_question", "reliability_reread", "reliability_pass_over", "fix_chain", "address_reliability", "run_tests_3", "fix_tests_3", "risky_approve",
      "findings_list", "rule_fix", "fix_findings", "run_tests_1", "test_budget_2", "review_2", "findings_confirm"];
    expect(ids.slice(at, ids.indexOf("docs"))).toEqual(name === "issue-gitflow" ? gitflow : risky);
  });

  it.each(FLOWS)("%s: reliability_question asks the owner and stops; reliability_reread goes back to the review", (name) => {
    const ask = stepOf(name, "reliability_question") as ShellStep;
    expect(ask).toMatchObject({ type: "shell", jump_only: true, max_visits: 6, repo_access: true, on_success: "stop" });
    expect(ask.routes).toEqual([{ if: "^NEXT: risky_round\\s*$", goto: "risky_round" }]);
    // gitflow lost its area locks when the run stopped: it resumes at claim_areas, which goes on to the reread
    expect(ask.resume_from).toBe(name === "issue-gitflow" ? "claim_areas" : "reliability_reread");
    expect(stepOf(name, "reliability_reread")).toMatchObject({ type: "shell", jump_only: true, repo_access: true, on_success: "reliability_review" });
    // the answers reach the reviewer and the coder
    for (const id of ["reliability_review", "address_reliability"]) expect((stepOf(name, id) as ClaudeStep).prompt, id).toContain("{{steps.reliability_reread.output}}");
    // the hotfix recheck is unchanged: no question there
    if (name === "issue-gitflow") expect((stepOf(name, "reliability_review_back") as ClaudeStep).prompt).not.toContain("reliability_reread");
  });

  it("gitflow: claim_areas goes on to the reread when a reliability question is open", () => {
    const claim = stepOf("issue-gitflow", "claim_areas") as ShellStep;
    expect(claim.run).toContain('[ -f "{{run.dir}}/reliability-asked" ] && echo "RESUME: reliability_reread"');
    expect(claim.routes).toEqual([{ if: "^WAIT_AREA\\s*$", goto: "wait_for_area" }, { if: "^RESUME: reliability_reread\\s*$", goto: "reliability_reread" }]);
    expect(stepOf("issue-gitflow", "wait_for_area")).toMatchObject({ resume_from: "claim_areas" });
  });

  it.each(FLOWS)("%s: the reviews go to the security gate, not to docs", (name) => {
    for (const id of ["review_1", "review_2"]) {
      // issue-gitflow (#1755): no route; whatever the review says, the list of findings decides what happens next
      if (name === "issue-gitflow") {
        expect(stepOf(name, id)).toMatchObject({ on_success: "security_gate" });
        expect((stepOf(name, id) as ClaudeStep).routes).toBeUndefined();
      } else expect((stepOf(name, id) as ClaudeStep).routes).toEqual([{ if: "^VERDICT: APPROVE\\s*$", goto: "security_gate" }]);
    }
    if (name === "issue-gitflow") expect(load(name).steps.map((s) => s.id)).not.toContain("review_gate");
  });

  it("only the hotfix recheck sets a short wait for slots", () => {
    const back = (stepOf("issue-gitflow", "risky_check_back") as ShellStep).run;
    expect(back).toContain("FACTORY_RISKY_CHECK_WAIT_SEC:-600");
    expect(back).toContain("FACTORY_RISKY_CHECK_SEC:-1800");
    for (const name of FLOWS) expect((stepOf(name, "risky_check") as ShellStep).run).not.toContain("FACTORY_RISKY_CHECK_WAIT_SEC");
  });

  it.each(FLOWS)("%s: the control fields of the steps", (name) => {
    const check = stepOf(name, "risky_check") as ShellStep;
    expect(check.timeout_sec).toBeGreaterThan(7200);
    // no verdict ends the run, and says so: no retry repeats the check (#1380)
    expect(check.on_failure).toBe("fail");
    expect(check.on_success).toBe("docs");
    // 3 passes for the story's own rounds, 3 more for rechecks after the code changed again (#1130)
    expect(check.max_visits).toBe(6);
    expect(check.routes?.map((r) => r.goto)).toEqual(name === "issue-gitflow" ? ["risky_round", "wait_for_test_slot", "reliability_review", "risky_approve", "reliability_review"] : ["wait_for_test_slot", "reliability_review", "risky_approve", "risky_round"]);
    // no test slot: the run steps aside and goes on with the chain tests later (#2133)
    expect(stepOf(name, "wait_for_test_slot")).toMatchObject({ type: "shell", jump_only: true, on_success: "stop", on_failure: "fail", resume_from: "risky_check" });
    const round = stepOf(name, "risky_round") as ShellStep;
    expect(round).toMatchObject({ max_visits: 2, jump_only: true, on_success: "address_reliability" });
    expect(round.routes?.map((r) => r.goto)).toEqual(["fix_chain"]);
    const review = stepOf(name, "reliability_review") as ClaudeStep;
    expect(review).toMatchObject({ agent_role: "reviewer", permission_mode: "dontAsk", allowed_tools: ["Read", "Glob", "Grep"], on_success: name === "issue-gitflow" ? "risky_collect" : "reliability_question" });
    // the reviewer role gives Codex unless roles.reviewer says otherwise (#1388): no fixed agent on the step
    expect(review.agent).toBeUndefined();
    expect(review.on_failure).toBeUndefined();
    expect(review.skill_role).toBeUndefined();
    expect(review.routes?.map((r) => r.goto)).toEqual(name === "issue-gitflow" ? undefined : ["reliability_question", "risky_approve"]);
    expect(review.max_visits).toBe(6);
    for (const id of ["fix_chain", "address_reliability"]) expect(stepOf(name, id)).toMatchObject({ resume: "implement", on_success: "run_tests_3" });
    expect(stepOf(name, "run_tests_3")).toMatchObject({ on_failure: "fix_tests_3", on_success: "risky_check" });
    expect(stepOf(name, "fix_tests_3")).toMatchObject({ on_success: "run_tests_3" });
  });

  // the loop itself runs through the engine in tests/security-review-flow.test.ts
  it.each(FLOWS)("%s: the security review steps sit between fix_tests_2 and risky_check", (name) => {
    const ids = idsOf(name);
    const SEC = ["security_gate", "security_review", "security_round", "address_security", "run_tests_security", "fix_tests_security", "security_settle"];
    // issue-gitflow (#1755): the fix loop of the security review is gone, the one fix step comes after the list
    const gitflow = name === "issue-gitflow";
    expect(ids.slice(ids.indexOf(gitflow ? "review_1" : "fix_tests_2") + 1, ids.indexOf("risky_check"))).toEqual(gitflow ? ["security_gate", "security_review", "security_round", "security_settle"] : SEC);
    expect(stepOf(name, "security_settle")).toMatchObject({ on_success: "risky_check", jump_only: true });
    const gate = stepOf(name, "security_gate") as ShellStep;
    expect(gate.on_success).toBe("security_review");
    expect(gate.routes).toEqual([{ if: "^SECURITY: skip\\b", goto: "security_settle" }]);
    const review = stepOf(name, "security_review") as ClaudeStep;
    expect(review).toMatchObject({ agent_role: "reviewer", permission_mode: "dontAsk", allowed_tools: ["Read", "Glob", "Grep"], max_visits: 3, on_success: "security_round" });
    expect(review.skill_role).toBeUndefined();
    expect(review.routes?.map((r) => r.goto)).toEqual(["security_round", "security_settle"]);
    const round = stepOf(name, "security_round") as ShellStep;
    expect(round).toMatchObject({ max_visits: 3, jump_only: true, on_success: gitflow ? "risky_check" : "address_security" });
    expect(round.routes).toEqual([{ if: "^NEXT: settle\\s*$", goto: "security_settle" }]);
    if (gitflow) return;
    expect(stepOf(name, "address_security")).toMatchObject({ resume: "implement", on_success: "run_tests_security" });
    if (name !== "issue-deliver") expect((stepOf(name, "address_security") as ClaudeStep).allow_commands).toEqual(["images", "project_scripts", "read_only"]);
    expect(stepOf(name, "run_tests_security")).toMatchObject({ on_failure: "fix_tests_security", on_success: "security_review" });
    expect(stepOf(name, "fix_tests_security")).toMatchObject({ on_success: "run_tests_security" });
  });

  it("the security_review prompt holds the full checks of the security skill, in the block and in every flow", () => {
    const checks = readFileSync("skills/security/REVIEW.md", "utf8").trim();
    const block = readFileSync("blocks/security-review.yaml", "utf8")
      .split("\n")
      .map((l) => l.replace(/^ {6}/, ""))
      .join("\n");
    expect(block).toContain(checks);
    for (const name of FLOWS) {
      const prompt = (stepOf(name, "security_review") as ClaudeStep).prompt;
      expect(prompt, name).toContain(checks);
      expect(prompt, name).toContain("{{steps.security_gate.output}}");
      expect(prompt, name).toContain("{{steps.security_round.output}}");
      expect(prompt, name).toContain("Repeat every still-open");
    }
    expect((stepOf("issue-gitflow", "security_review") as ClaudeStep).prompt).toContain("git diff origin/{{vars.develop_branch}}...HEAD");
  });

  it("the security review blocks on [high] and [medium] only", () => {
    const routes = (stepOf("issue-gitflow", "security_review") as ClaudeStep).routes!;
    const [block, pass] = routes.map((r) => new RegExp(r.if, "m"));
    // the BLOCKING_FINDING text of scripts/build-flows.mjs
    expect(routes[0]!.if).toBe("^\\s*(?:[-*]\\s+|\\d+[.)]\\s+)?(?:\\*\\*)?\\[(?:[Hh][Ii][Gg][Hh]|[Mm][Ee][Dd][Ii][Uu][Mm])\\]");
    for (const yes of ["[medium] x", "- [HIGH] x"]) expect(block!.test(yes), yes).toBe(true);
    for (const no of ["[low] x", "VERDICT: APPROVE"]) expect(block!.test(no), no).toBe(false);
    expect(pass!.test("VERDICT: APPROVE")).toBe(true);
  });

  it.each(FLOWS)("%s: the commit holds the open findings, the report lists them", (name) => {
    const commit = (stepOf(name, "commit") as ShellStep).run;
    expect(commit).toContain("security-open.txt");
    expect(commit).toContain('git commit -q "$@"');
    expect((stepOf(name, "report") as ShellStep).run).toContain("security-review.md");
  });

  it("the reliability_review prompt holds the full checklist, read from the skill", () => {
    const checklist = readFileSync("skills/reliability-checklist/REVIEW.md", "utf8").trim();
    for (const name of FLOWS) expect((stepOf(name, "reliability_review") as ClaudeStep).prompt).toContain(checklist);
  });

  it("only a [high] line of the changed behaviour blocks, and only a VERDICT: APPROVE line passes", () => {
    const [block, pass] = (stepOf("issue-code-daily", "reliability_review") as ClaudeStep).routes!.map((r) => new RegExp(r.if, "m"));
    for (const yes of ["[high] a.ts:1 x", "  [High] [changed] x", "- [HIGH] x", "**[high]** x", "1. [high] x", "ok\n[high] x"]) expect(block!.test(yes), yes).toBe(true);
    for (const no of ["[medium] x", "[high] [untouched] x", "[low] x", "no [high] problems", "SEVERITY: high", "VERDICT: APPROVE"]) expect(block!.test(no), no).toBe(false);
    expect(pass!.test("text\nVERDICT: APPROVE")).toBe(true);
    expect(pass!.test("VERDICT: CHANGES")).toBe(false);
  });

  it.each(FLOWS)("%s: address_reliability works only on the newest round's blocking findings (#1836)", (name) => {
    const prompt = (stepOf(name, "address_reliability") as ClaudeStep).prompt;
    expect(prompt).toContain("the findings of the newest round");
    expect(prompt).toContain("marked `<- blocks`");
    expect(prompt).toContain("do not work on it again");
    expect(prompt).toContain("If the list is empty or has no such block, use the [high]");
    expect(prompt).toContain("Add no tests for other");
    expect(prompt).not.toContain("Where a failure is covered only by fakes or not at all, add a test of the");
    expect(prompt).toContain("A reliability review of your change found the problems below");
    expect(prompt).toContain("DISAGREE F<n>: ");
    expect(prompt).toContain("{{steps.risky_round.output}}");
    expect(prompt).toContain("{{steps.reliability_review.output}}");
    expect((stepOf(name, "fix_chain") as ClaudeStep).prompt).toContain("write it as a real test of the whole chain");
  });

  it.each(FLOWS)("%s: the three fix prompts tell the coder never to remove areas or chain tests", (name) => {
    for (const id of name === "issue-gitflow" ? ["fix_chain", "address_reliability", "fix_tests_3", "fix_findings"] : ["fix_chain", "address_reliability", "fix_tests_3"]) {
      const prompt = (stepOf(name, id) as ClaudeStep).prompt;
      expect(prompt, id).toContain("Never remove an area, a path or a chain test from `risky_paths`");
      expect(prompt, id).toContain("never delete, disable, skip, rename or weaken a chain test");
    }
    if (name !== "issue-gitflow") expect((stepOf(name, "fix_tests_2") as ClaudeStep).prompt).not.toContain("risky_paths");
  });

  it("gitflow: run_tests_3 runs the static gate and fix_tests_3 has the static note", () => {
    // the rechecks keep the gate that stops at a failed static check; the two passes of the story record it and run the tests (#1755)
    const stops = (id: string) => (stepOf("issue-gitflow", id) as ShellStep).run;
    expect(stops("run_tests_3")).toContain("static checks FAILED (exit $scode) — the tests of this loop did not run");
    expect(stops("run_tests_3")).not.toContain("static-failed");
    for (const id of ["run_tests", "run_tests_1"]) {
      expect(stops(id), id).toContain('> "{{run.dir}}/static-failed"');
      expect(stops(id), id).not.toContain("static checks FAILED (exit $scode) — the tests of this loop did not run");
      // the dependency check (#1716) still stops the step
      expect(stops(id), id).toContain("dependency check FAILED");
    }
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

  it.each(FLOWS)("%s: a check that only lacked a test slot goes to wait_for_test_slot (#2133)", async (name) => {
    const dir = temp();
    const tools = join(dir, "tools");
    const runDir = join(dir, "runs", "r-1");
    const workspace = join(dir, "work");
    mkdirSync(tools, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(workspace);
    const step = stepOf(name, "risky_check") as ShellStep;
    // a fake tool folder (FACTORY_TOOLS): the wrapper reads the tool's line and exit code, and the harness runs the step alone
    const withTool = (body: string) => {
      writeFileSync(join(tools, "risky-check.mjs"), body);
      return runShellStepAlone({ flow: load(name), stepId: "risky_check", workspace, runDir, vars: { test_cmd: "true", test_slots: "0", develop_branch: "develop" }, env: { FACTORY_TOOLS: tools } });
    };
    const wait = await withTool("console.log('RISKY_WAIT: x'); console.log('RISKY: cannot-check'); process.exitCode = 3;");
    expect(wait.exitCode).toBe(0);
    expect(wait.output).toMatch(/^WAIT_TEST_SLOT: /m);
    // the first route that matches the output goes to the wait step
    expect(step.routes?.find((r) => new RegExp(r.if, "m").test(wait.output))?.goto).toBe("wait_for_test_slot");
    // without the wait line, no verdict still fails the run and goes nowhere
    const plain = await withTool("console.log('RISKY: cannot-check'); process.exitCode = 3;");
    expect(plain.exitCode).toBe(1);
    expect(plain.output).not.toContain("WAIT_TEST_SLOT");
    // a wait line with a verdict that is not cannot-check is no wait
    const ok = await withTool("console.log('RISKY_WAIT: x'); console.log('RISKY: ok');");
    expect(ok.exitCode).toBe(0);
    expect(ok.output).not.toContain("WAIT_TEST_SLOT");
  });

  it("gitflow: the hotfix recheck does not wait for a test slot", () => {
    const back = stepOf("issue-gitflow", "risky_check_back") as ShellStep;
    expect(back.run).not.toContain("WAIT_TEST_SLOT");
    expect(back.routes?.map((r) => r.goto)).not.toContain("wait_for_test_slot");
  });
});
