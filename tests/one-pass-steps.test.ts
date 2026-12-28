import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

// The one pass of issue-gitflow (#1755): the shell steps that decide, each run alone (no pipeline, no fake agent), and the wiring of
// the generated flow. The merge rules are in tests/findings-list.test.ts; one run of the real engine is in
// tests/reliability-loop-chain.test.ts.
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "one-pass-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const load = (name: string): Flow => parseFlow(readFileSync(flowPath(name), "utf8"), flowPath(name));
const flow = load("issue-gitflow");
const stepOf = (f: Flow, id: string): Step => {
  const s = f.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};

type Outputs = Array<[string, string]>;
/** Runs the step alone; `goto` is where its routes send the run, else `next` is its on_success. The history is `outputs`, in order. */
async function run(stepId: string, outputs: Outputs, env: Record<string, string> = {}, extra: { fakeTools?: string } = {}) {
  const r = await runShellStepAlone({ flow, stepId, workspace: home, runDir: home, runId: "r-1", outputs, env, vars: { test_cmd: "npx vitest run" }, ...extra });
  const step = stepOf(flow, stepId) as Step & { routes?: Array<{ if: string; goto: string }>; on_success?: string };
  const goto = r.ok ? step.routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto : undefined;
  return { ...r, goto, next: r.ok ? (goto ?? step.on_success) : undefined };
}

const FAILED = " FAIL  a.test.ts > one\nresult: FAILED (exit 1)";
const first = (tests: string, review: string): Outputs => [["run_tests", tests], ["test_budget_1", "ok"], ["review_1", review]];
const APPROVE = "fine\nVERDICT: APPROVE";
const HIGH = "[high] src/a.ts:12 a crash on empty input\nVERDICT: CHANGES";
const LEDGER_ENTRY = { id: "F1", severity: "high", scope: "changed", causedByFix: false, text: "[high] [changed] src/queue.ts:10 a crash loses the queue", blocking: true };

describe("findings_list", () => {
  it("with nothing found, writes the file and goes straight to docs", async () => {
    const r = await run("findings_list", first("result: PASSED", APPROVE));
    expect(r.ok).toBe(true);
    expect(r.output).toContain("NEXT: none");
    expect(r.next).toBe("docs");
    expect(JSON.parse(readFileSync(join(home, "findings.json"), "utf8")).collect.findings).toEqual([]);
  });

  it("with failing tests and a [high] review point, goes on to rule_fix (then the one fix step), and the file has both", async () => {
    const r = await run("findings_list", first(FAILED, HIGH), { FACTORY_FAILED_RUN_TESTS: "1" });
    expect(r.ok).toBe(true);
    expect(r.next).toBe("rule_fix");
    expect(r.output).toContain("FINDINGS: 2 (1 block)");
    expect(r.output).toContain("ROUND_CAUSE: tests");
    const saved = JSON.parse(readFileSync(join(home, "findings.json"), "utf8")) as { collect: { findings: Array<{ sources: string[]; blocking: boolean; file?: string }> } };
    expect(saved.collect.findings.map((f) => [f.sources[0], f.blocking, f.file])).toEqual([["tests", true, undefined], ["review", false, "src/a.ts"]]);
  });

  it("a review point alone gives the cause review", async () => {
    const r = await run("findings_list", first("result: PASSED", HIGH));
    expect(r.output).toContain("ROUND_CAUSE: review");
    expect(r.next).toBe("rule_fix");
  });

  it("when the file cannot be written, exits 1, does not route on, and keeps the earlier file", async () => {
    await run("findings_list", first("result: PASSED", APPROVE));
    const before = readFileSync(join(home, "findings.json"), "utf8");
    mkdirSync(join(home, "findings.json.tmp"));
    const r = await run("findings_list", first(FAILED, HIGH), { FACTORY_FAILED_RUN_TESTS: "1" });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.next).toBeUndefined();
    expect(readFileSync(join(home, "findings.json"), "utf8")).toBe(before);
  });

  it("approves the code only when the reliability review ran and the list is empty", () => {
    const run_ = (stepOf(flow, "findings_list") as { run: string }).run;
    expect(run_).toContain('risky-approval.mjs" approve');
    expect(run_).toContain('[ "${FACTORY_RAN_RISKY_COLLECT:-0}" -gt 0 ]');
    expect(run_.indexOf("NEXT: none")).toBeLessThan(run_.indexOf("risky-approval.mjs"));
  });
});

describe("findings_confirm", () => {
  /** The history of a story that went through the fix step. */
  const second = (tests: string, review: string, more: Outputs = []): Outputs => [
    ...first(FAILED, HIGH), ["findings_list", "FINDINGS: 2"], ["fix_findings", "fixed"], ["run_tests_1", tests], ["test_budget_2", "ok"], ["review_2", review], ...more,
  ];
  const collectFirst = () => run("findings_list", first(FAILED, HIGH), { FACTORY_FAILED_RUN_TESTS: "1" });

  /** The history of a story whose first fix round left a blocker. */
  const third = (tests: string, review: string): Outputs => [
    ...second(FAILED, APPROVE), ["findings_confirm", "NEXT: fix"], ["fix_findings", "fixed"], ["run_tests_1", tests], ["test_budget_2", "ok"], ["review_2", review],
  ];

  it("goes back to the fix step once when the tests still fail after the first fix", async () => {
    await collectFirst();
    const r = await run("findings_confirm", second(FAILED, APPROVE), { FACTORY_FAILED_RUN_TESTS_1: "1" });
    expect(r.ok).toBe(true);
    expect(r.next).toBe("fix_findings");
  });

  it("goes on to docs when the second fix repaired the blocker", async () => {
    await collectFirst();
    const r = await run("findings_confirm", third("result: PASSED", APPROVE));
    expect(r.output).toContain("FINDINGS_LEFT: 0 (0 block)");
    expect(r.next).toBe("docs");
  });

  it("fails the run and prints the tests finding when the tests still fail after the second fix", async () => {
    await collectFirst();
    const r = await run("findings_confirm", third(FAILED, APPROVE), { FACTORY_FAILED_RUN_TESTS_1: "1" });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(r.output).toContain("BLOCKS");
    expect(r.output).toContain("after the last fix round");
    expect(r.output).toContain("no second fix pass");
    expect(r.output).toMatch(/^FINDINGS_STOP: story — /m);
    expect(r.output.trim().split("\n").at(-1)!.startsWith("FINDINGS_STOP: story — ")).toBe(true);
    expect(r.next).toBeUndefined();
  });

  it("a killed test run (a failed summary that names no test) stops the run as a check stop", async () => {
    await collectFirst();
    // after the last fix round (the history of `third`), so the step stops the run
    const r = await run("findings_confirm", third("result: FAILED (exit 1)", APPROVE), { FACTORY_FAILED_RUN_TESTS_1: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.output.trim().split("\n").at(-1)!.startsWith("FINDINGS_STOP: check — ")).toBe(true);
  });

  it("goes on to docs when only non-blocking findings are left (a [high] code-review point)", async () => {
    await collectFirst();
    const r = await run("findings_confirm", second("result: PASSED", HIGH));
    expect(r.ok).toBe(true);
    expect(r.output).toContain("FINDINGS_LEFT: 1 (0 block)");
    expect(r.next).toBe("docs");
  });

  it("fails the run when a reliability blocker is still there after the second fix", async () => {
    await collectFirst();
    // the findings come from the ledger file (round 10 = the reliability review's place in this history), not from what risky_collect printed
    writeFileSync(join(home, "reliability-findings.json"), JSON.stringify({ reviews: 11, rounds: [{ review: 11, findings: [LEDGER_ENTRY] }] }));
    const review = "[high] [changed] src/queue.ts:10 a crash loses the queue\nVERDICT: CHANGES";
    const r = await run("findings_confirm", second("result: PASSED", APPROVE, [["findings_confirm", "NEXT: fix"], ["risky_check", "RISKY: ok"], ["reliability_review", review], ["risky_collect", "cut"]]));
    expect(r.ok).toBe(false);
    expect(r.output).toContain("(F1)");
  });

  it("stops when the ledger has no round for the newest review, instead of passing", async () => {
    await collectFirst();
    const review = "[high] [changed] src/queue.ts:10 a crash loses the queue\nVERDICT: CHANGES";
    const r = await run("findings_confirm", second("result: PASSED", APPROVE, [["risky_check", "RISKY: ok"], ["reliability_review", review], ["risky_collect", "cut"]]));
    expect(r.ok).toBe(false);
    expect(r.output).toContain("could not be checked");
  });

  it("stops on a file that is not a findings file, and leaves it", async () => {
    writeFileSync(join(home, "findings.json"), "{}");
    const r = await run("findings_confirm", second("result: PASSED", APPROVE));
    expect(r.ok).toBe(false);
    expect(readFileSync(join(home, "findings.json"), "utf8")).toBe("{}");
  });
});

describe("risky_collect", () => {
  const checked: Outputs = [["risky_check", "RISKY: ok"]];
  const approved = "[medium] [changed] src/a.ts:3 a retry has no limit\nVERDICT: APPROVE";
  const blocked = "[high] [changed] src/a.ts:3 a hang\nVERDICT: CHANGES";

  it("a recheck: a blocked or unclear review goes to reliability_question (then risky_round), an approval to risky_approve", async () => {
    writeFileSync(join(home, "risky-return"), "final_guard\n");
    expect((await run("risky_collect", [...checked, ["reliability_review", blocked]])).next).toBe("reliability_question");
    expect((await run("risky_collect", [...checked, ["reliability_review", "no verdict"]])).next).toBe("reliability_question");
    expect((await run("risky_collect", [...checked, ["reliability_review", approved]])).next).toBe("risky_approve");
  });

  it("the first pass goes to the list, also when the review approved, and the review's points are kept for it", async () => {
    const r = await run("risky_collect", [...checked, ["reliability_review", approved]]);
    expect(r.next).toBe("findings_list");
    expect(r.output).toContain("RELIABILITY_VERDICT: approved");
    expect(r.output).toContain("- F1: [medium] [changed] src/a.ts:3 a retry has no limit  <- does not block");
  });

  it("after the fix step it goes to the confirm step, and tells the coder's DISAGREE line to the ledger", async () => {
    await run("risky_collect", [...checked, ["reliability_review", blocked]]);
    const r = await run("risky_collect", [
      ...checked, ["reliability_review", blocked], ["risky_collect", "x"], ["findings_list", "x"], ["fix_findings", "Done.\nDISAGREE F1: the loop ends by itself"],
      ["risky_check", "RISKY: ok"], ["reliability_review", blocked],
    ]);
    expect(r.next).toBe("findings_confirm");
    expect(r.output).toContain("THE CODER DISAGREES WITH");
    expect(r.output).toContain("- F1 (after round 1): the loop ends by itself");
  });

  it("a ledger that cannot be recorded stops the step, so no list is built without it (#1755 review)", async () => {
    const tools = join(home, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "findings-list.mjs"), "console.log('RELIABILITY: review'); console.log('RELIABILITY_VERDICT: blocked');\n");
    writeFileSync(join(tools, "risky-findings.mjs"), "console.log('reliability findings: not recorded (test)'); process.exitCode = 1;\n");
    const r = await run("risky_collect", [["risky_check", "RISKY: ok"], ["reliability_review", blocked]], { FACTORY_TOOLS: tools });
    expect(r.ok).toBe(false);
    expect(r.output).toContain("not recorded — the run stops here");
    expect(r.next).toBeUndefined();
  });

  it("says when the chain test has no proof", async () => {
    const r = await run("risky_collect", [["risky_check", "FAILED  tests/core.test.js — exit 1\nRISKY: missing"], ["reliability_review", approved]]);
    expect(r.output).toContain("RELIABILITY: chain");
  });
});

describe("risky_check after a missing chain proof", () => {
  /** The real step with a fake risky-check tool that says `missing`. */
  async function check(recheck: boolean) {
    const tools = join(home, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "risky-check.mjs"), "console.log('FAILED  a.test.js — exit 1'); console.log('RISKY: missing'); process.exitCode = 1;\n");
    writeFileSync(join(tools, "detect-commands"), "#!/bin/sh\necho true\n");
    chmodSync(join(tools, "detect-commands"), 0o755);
    if (recheck) writeFileSync(join(home, "risky-return"), "final_guard\n");
    return run("risky_check", [], { FACTORY_TOOLS: tools });
  }

  it("the story's own pass goes to the reliability review, which runs after it", async () => {
    const r = await check(false);
    expect(r.output).not.toContain("NEXT: risky_round");
    expect(r.next).toBe("reliability_review");
  });

  it("a recheck goes to risky_round, as it did before", async () => {
    const r = await check(true);
    expect(r.output).toContain("NEXT: risky_round");
    expect(r.next).toBe("risky_round");
  });
});

describe("the security review in the two passes", () => {
  it("the gate keeps the first review's findings after the fix step", async () => {
    const r = await run("security_gate", [["security_review", "[high] a.ts:1 x"], ["security_round", "x"], ["fix_findings", "fixed"]]);
    expect(r.output).toContain("SECURITY: confirm");
    expect(r.next).toBe("security_review");
  });

  it("the gate decides afresh in the first pass, and again when the first pass had no findings", async () => {
    for (const outputs of [[], [["security_review", "VERDICT: APPROVE"], ["security_settle", "x"], ["fix_findings", "fixed"]]] as Outputs[]) {
      const r = await run("security_gate", outputs);
      expect(r.output).not.toContain("SECURITY: confirm");
      expect(r.output).toMatch(/^SECURITY: (review|skip) /m);
    }
  });

  it("the round only records in the first pass, and ends the review after the fix step", async () => {
    writeFileSync(join(home, "security-review.json"), JSON.stringify({ version: 1, gate: { review: true, why: "x", reasons: [] }, reviews: 0, rounds: [] }));
    const one = await run("security_round", [["security_review", "[high] src/a.ts:1 a shell"]]);
    expect(one.output).toContain("NEXT: address_security");
    expect(one.next).toBe("risky_check");
    const two = await run("security_round", [["security_review", "[high] src/a.ts:1 a shell"], ["fix_findings", "fixed"], ["security_review", "[high] src/a.ts:1 a shell"]]);
    expect(two.next).toBe("security_settle");
  });
});

describe("the wiring of the generated flow", () => {
  const ids = (f: Flow) => f.steps.map((s) => s.id);
  const edges = (f: Flow, id: string): string[] => {
    const s = stepOf(f, id) as Step & { routes?: Array<{ goto: string }>; on_success?: string; on_failure?: string };
    return [...(s.routes ?? []).map((r) => r.goto), ...(s.on_success ? [s.on_success] : []), ...(s.on_failure ? [s.on_failure] : [])];
  };
  const REMOVED = ["fix_tests", "address_review_1", "fix_tests_1", "address_review_2", "run_tests_2", "fix_tests_2", "review_gate", "address_security", "run_tests_security", "fix_tests_security"];

  it("the first pass has no fix step between the tests, the budget, the review and the security gate", () => {
    expect(edges(flow, "run_tests").sort((a, b) => a.localeCompare(b))).toEqual(["test_budget_1", "test_budget_1"]);
    expect(edges(flow, "test_budget_1")).toContain("review_1");
    expect(edges(flow, "review_1")).toEqual(["security_gate"]);
  });

  it("the steps of the old loops are gone from issue-gitflow, and still there in issue-code-daily", () => {
    for (const id of REMOVED.filter((x) => x !== "review_gate")) {
      expect(ids(flow), id).not.toContain(id);
      expect(ids(load("issue-code-daily")), id).toContain(id);
    }
    expect(ids(flow)).not.toContain("review_gate");
  });

  it("fix_findings is the only fix step between the passes: it continues the coding session, runs at most twice, and reads the file", () => {
    const fix = stepOf(flow, "fix_findings");
    expect(fix).toMatchObject({ type: "claude", resume: "implement", max_visits: 2, on_success: "run_tests_1" });
    const prompt = (fix as { prompt: string }).prompt;
    expect(prompt).toContain("{{run.dir}}/findings.json");
    expect(prompt).toContain("{{steps.findings_list.output}}");
    expect(prompt).toContain("DISAGREE F<n>");
    expect(prompt).toContain("{{steps.rule_fix.output}}");
    expect(prompt).toContain("{{steps.findings_confirm.output}}");
    expect(edges(flow, "findings_list").sort((a, b) => a.localeCompare(b))).toEqual(["docs", "fail", "rule_fix"]);
    expect(edges(flow, "rule_fix").sort((a, b) => a.localeCompare(b))).toEqual(["docs", "fail", "fix_findings"]);
    expect(stepOf(flow, "rule_fix")).toMatchObject({ jump_only: true, max_visits: 1 });
    expect(ids(flow).filter((id) => /^(fix_|address_)/.test(id) && id !== "fix_findings" && !["fix_guard", "fix_chain", "address_reliability", "fix_tests_3", "fix_fixed_tests", "fix_develop", "fix_develop_extra", "fix_back", "fix_scan_gate"].includes(id))).toEqual([]);
  });

  it("only the end of the confirm pass leads back to the fix step", () => {
    for (const id of ["run_tests_1", "test_budget_2", "review_2"]) {
      for (const to of edges(flow, id)) expect(to, `${id} → ${to}`).not.toMatch(/^(fix_findings|fix_tests|address_)/);
    }
    expect(edges(flow, "run_tests_1")).toEqual(["test_budget_2", "test_budget_2"]);
    expect(edges(flow, "review_2")).toEqual(["security_gate"]);
    expect(edges(flow, "findings_confirm")).toEqual(["fix_findings", "docs", "fail"]);
    expect(stepOf(flow, "findings_confirm")).toMatchObject({ max_visits: 2 });
  });

  it("a static-check marker that cannot be written, and a ledger that cannot be recorded, stop the run", () => {
    for (const id of ["run_tests", "run_tests_1"]) {
      const text = (stepOf(flow, id) as { run: string }).run;
      expect(text, id).toContain("could not be recorded — the run stops here");
      expect(text, id).not.toContain('static-failed" || true');
    }
    expect((stepOf(flow, "risky_collect") as { run: string }).run).toContain("not recorded — the run stops here");
  });

  it("the reliability review goes to risky_collect, whatever it says", () => {
    expect(edges(flow, "reliability_review")).toEqual(["risky_collect"]);
    expect(stepOf(flow, "risky_collect")).toMatchObject({ jump_only: true, max_visits: 6 });
  });

  it("review_twice_above_risk stays declared, and review_2 is the confirm review", () => {
    expect(flow.vars).toHaveProperty("review_twice_above_risk");
    expect((stepOf(flow, "review_2") as { prompt: string }).prompt).toContain("confirm pass");
    expect((stepOf(flow, "review_2") as { prompt: string }).prompt).toContain("{{run.dir}}/findings.json");
  });
});
