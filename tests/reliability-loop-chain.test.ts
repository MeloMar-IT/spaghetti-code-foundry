// The chain behind "Runs failed in a row" (postmortem #1796, issue #1797): the reliability loop of issue-gitflow,
// risky_check → reliability_review → risky_round → address_reliability → run_tests_3 → risky_check. Six runs failed in it, each with a
// reviewer that kept asking for changes, and no test drove the whole loop with a reviewer and a coder.
// Real: the engine, risky_check and run_tests_3 (their real scripts and tools, in a real git repository), reliability_review (the
// reviewer runs on Codex), risky_round with tools/risky-findings.mjs, and address_reliability (the coder, resuming `implement`).
// Fake: the agents (tests/fixtures/fake-codex.mjs, fake-claude.mjs) and the test runner the scripts call (`vitest`, a program on PATH).
// Stubs with the real control fields: fix_chain, fix_tests_3, risky_approve. How the loop behaves is #1786; this file only shows it.
// test-budget: the one end-to-end case runs the real risky_check three times and the real run_tests_3 twice (about 15 to 25 s); the
// other two cases take about a second. Their scripts are the point of the case, so they are not stubbed.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { explainError } from "../src/errors.js";
import { loadFlow } from "../src/flow/load.js";
import { StepSchema, type ClaudeStep, type Flow, type Step } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanup, project } from "./helpers/risky.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const real = loadFlow("issue-gitflow", process.cwd()).flow;
const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
const VARS = {
  develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0",
  test_cmd: "npx vitest run", quick_test_cmd: "off", static_check_cmd: "off",
};
const FINDING = "[high] [changed] src/story.ts:3 a crash loses the queue file; write it to a temporary file first";
const CHANGES = `${FINDING}\nSEVERITY: high\nVERDICT: CHANGES`;
const APPROVE = "looks fine\nSEVERITY: none\nVERDICT: APPROVE";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "reliability-loop-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
  cleanup();
  cleanupStory();
});

const CONTROL = ["routes", "on_success", "on_failure", "jump_only", "max_visits", "timeout_sec"];
function realStep(id: string): Step {
  const step = real.steps.find((s) => s.id === id);
  if (!step) throw new Error(`issue-gitflow has no step "${id}"`);
  return step;
}
/** A step of the real flow, as it is. */
const keep = (id: string): Step => StepSchema.parse(structuredClone(realStep(id)));
/** A shell step with the control fields of the real step. */
const stub = (id: string, run: string): Step =>
  StepSchema.parse({ id, type: "shell", run, ...Object.fromEntries(Object.entries(realStep(id)).filter(([k]) => CONTROL.includes(k))) });
/** A step of the real flow without repository access (the test has no GitHub sign-in to give). */
const withoutRepo = (id: string): Step => {
  const copy: Record<string, unknown> = structuredClone(realStep(id));
  delete copy.repo_access;
  return StepSchema.parse(copy);
};
const plain = (id: string, run: string, on_success?: string): Step => StepSchema.parse({ id, type: "shell", run, ...(on_success ? { on_success } : {}) });
/** The routes of a claude step of the real flow. */
function claudeRoutes(id: string): NonNullable<ClaudeStep["routes"]> {
  const step = realStep(id);
  if (step.type !== "claude") throw new Error(`issue-gitflow step "${id}" is not a claude step`);
  return step.routes ?? [];
}

const ROUND_1 = ["risky_check", "reliability_review"] as const;
const outputsOfRound = (output: string): Array<[string, string]> => ROUND_1.map((id) => [id, id === "risky_check" ? "RISKY: ok" : output]);

describe("risky_round alone (the step that decides)", () => {
  it("a reviewer that repeats the same [high] finding: round 2 lists it in both rounds, still blocking, and sends it to address_reliability again", async () => {
    const runDir = join(tmp, "run");
    const ws = join(tmp, "ws");
    mkdirSync(runDir);
    mkdirSync(ws);
    const r1 = await runShellStepAlone({ flow: real, stepId: "risky_round", workspace: ws, runDir, vars: VARS, outputs: outputsOfRound(CHANGES) });
    const r2 = await runShellStepAlone({
      flow: real, stepId: "risky_round", workspace: ws, runDir, vars: VARS,
      outputs: [
        ...outputsOfRound(CHANGES), ["risky_round", r1.output], ["address_reliability", "fixed"], ["run_tests_3", "tests pass"],
        ["risky_check", "RISKY: ok"], ["reliability_review", CHANGES],
      ],
    });
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r2.output).toContain("NEXT: address_reliability");
    expect(r2.output).toContain("Round 1:");
    expect(r2.output).toContain("Round 2:");
    expect(r2.output.split(`${FINDING}  <- blocks`).length - 1).toBe(2);
    const saved: { rounds: Array<{ findings: Array<{ blocking: boolean }> }> } = JSON.parse(readFileSync(join(runDir, "reliability-findings.json"), "utf8"));
    expect(saved.rounds).toHaveLength(2);
    expect(saved.rounds.map((r) => r.findings[0]?.blocking)).toEqual([true, true]);
  });
});

describe("the reliability loop of issue-gitflow", () => {
  it("a reviewer that keeps asking for changes: two fix rounds, then the run stops at risky_round with a clear reason", async () => {
    // a real git repository with a risky path; the test runner is a program on PATH that logs each call and the fixes made by then
    const calls = "../vitest-calls";
    const p = project({
      runner: ["vitest", `echo "$* fixes=$(cat reliability-fix.txt 2>/dev/null | wc -l | tr -d ' ')" >> ${calls}\nprintf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`],
    });
    vi.stubEnv("PATH", `${p.bin}${delimiter}${process.env.PATH ?? ""}`);
    const reviews = join(tmp, "reviews.jsonl");
    const fixes = join(tmp, "fixes.jsonl");
    vi.stubEnv("FAKE_CODEX_RELIABILITY", CHANGES.replaceAll("\n", "\\n"));
    vi.stubEnv("FAKE_CODEX_RELIABILITY_CAPTURE", reviews);
    vi.stubEnv("FAKE_RELIABILITY_FIX_CAPTURE", fixes);
    const steps = [
      StepSchema.parse({ id: "implement", type: "claude", prompt: "Implement GitHub issue below\n# #6: a story", on_success: "recheck" }),
      // a recheck (#1755): a step asked for it, so risky_collect sends a blocked review to risky_round, as the loop did before
      plain("recheck", 'echo final_guard > "{{run.dir}}/risky-return"', "risky_check"),
      keep("risky_check"), keep("reliability_review"), keep("risky_collect"), keep("risky_round"), keep("address_reliability"), keep("run_tests_3"),
      stub("fix_chain", "echo fixed chain"), stub("fix_tests_3", "echo fixed tests"), stub("risky_approve", "echo 'NEXT: docs'"),
      plain("docs", "echo docs"),
    ];
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: VARS, config });

    expect(s.status).toBe("failed");
    expect(s.reason).toBe('step "risky_round" exceeded max_visits (2)');
    expect(explainError(s.reason).why).toBe("it used all its attempts");
    const round = ["risky_check", "reliability_review", "risky_collect", "risky_round", "address_reliability", "run_tests_3"];
    expect(s.history.map((h) => h.id)).toEqual(["implement", "recheck", ...round, ...round, "risky_check", "reliability_review", "risky_collect"]);
    // the reviewer ran on Codex, the coder was called twice
    for (const h of s.history.filter((x) => x.id === "reliability_review")) expect(h.agent ?? "", "the reviewer ran on Codex").toMatch(/^codex/);
    expect(readFileSync(join(p.dir, "reliability-fix.txt"), "utf8")).toBe("fixed\nfixed\n");

    // the findings of every round reach the next review
    const prompts = (file: string): string[] => readFileSync(file, "utf8").trim().split("\n").map((l) => String(JSON.parse(l).prompt));
    const [r1, r2, r3] = prompts(reviews);
    expect(prompts(reviews)).toHaveLength(3);
    expect(r1).toContain("Earlier findings (empty in round 1):\n\n");
    expect(r2).toContain("Round 1:");
    expect(r2).toContain(`${FINDING}  <- blocks`);
    expect(r3).toContain("Round 2:");
    // the coder is given the finding it has to fix, both times
    const coder = prompts(fixes);
    expect(coder).toHaveLength(2);
    for (const prompt of coder) expect(prompt).toContain(FINDING);

    // the real run_tests_3 ran the whole suite after each of the two fixes (the chain tests of risky_check name a test file)
    const suite = readFileSync(join(p.root, "vitest-calls"), "utf8").trim().split("\n").filter((l) => !l.includes("a.test.js"));
    expect(suite.map((l) => l.replace(/^.*(fixes=\d+)$/, "$1"))).toEqual(["fixes=1", "fixes=2"]);
    expect(readFileSync(join(p.root, "vitest-calls"), "utf8").trim().split("\n").filter((l) => l.includes("a.test.js"))).toHaveLength(3);
  }, 60_000);

});

describe("the approval after the first fix round (no second end-to-end run)", () => {
  it("the real risky_collect of a recheck routes an approval to risky_approve, and a blocked or unclear review to risky_round", async () => {
    expect(claudeRoutes("reliability_review")).toEqual([]);
    const runDir = join(tmp, "run");
    mkdirSync(runDir);
    writeFileSync(join(runDir, "risky-return"), "final_guard\n");
    const goto = async (review: string): Promise<string | undefined> => {
      const r = await runShellStepAlone({ flow: real, stepId: "risky_collect", workspace: tmp, runDir, vars: VARS, outputs: [["risky_check", "RISKY: ok"], ["reliability_review", review]] });
      expect(r.exitCode).toBe(0);
      return realStep("risky_collect").routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto;
    };
    expect(await goto(CHANGES)).toBe("risky_round");
    expect(await goto(APPROVE)).toBe("risky_approve");
    expect(await goto("[high] [untouched] x\nVERDICT: APPROVE")).toBe("risky_approve");
    expect(await goto("a review that never says its verdict")).toBe("risky_round");
  });

  it("the real risky_approve, after the findings of the first fix round, records the approval and goes on to docs", async () => {
    const st = story();
    // round 1: the real risky_round records the blocking finding of the review
    const round1 = await runShellStepAlone({
      flow: real, stepId: "risky_round", workspace: st.dir, runDir: st.runDir, vars: VARS,
      outputs: [["risky_check", "RISKY: ok"], ["reliability_review", CHANGES]],
    });
    expect(round1.exitCode).toBe(0);
    // the approval after the fix round: the review approves in round 2
    const approve = await runShellStepAlone({
      flow: real, stepId: "risky_approve", workspace: st.dir, runDir: st.runDir, vars: VARS,
      outputs: [
        ["risky_check", "RISKY: ok"], ["reliability_review", CHANGES], ["risky_round", round1.output], ["address_reliability", "fixed"],
        ["run_tests_3", "tests pass"], ["risky_check", "RISKY: ok"], ["reliability_review", APPROVE],
      ],
    });
    expect(approve.exitCode).toBe(0);
    expect(approve.output).toContain("RELIABILITY_FINDINGS: 1 fixed, 0 to a follow-up story, 2 review round(s)");
    // reached from risky_check in the first pass of the story (no recheck): the list step of the pass comes next
    expect(approve.output).toContain("NEXT: findings_list");
  });

  it("risky_approve after the list steps of the pass goes on to docs, and a recheck goes back to where it came from", async () => {
    const st = story();
    const outputs: Array<[string, string]> = [["risky_check", "RISKY: none"], ["findings_list", "FINDINGS: 0 (0 block)"]];
    const approve = await runShellStepAlone({ flow: real, stepId: "risky_approve", workspace: st.dir, runDir: st.runDir, vars: VARS, outputs });
    expect(approve.exitCode).toBe(0);
    expect(approve.output).toContain("NEXT: docs");
    writeFileSync(join(st.runDir, "risky-return"), "final_guard\n");
    const back = await runShellStepAlone({ flow: real, stepId: "risky_approve", workspace: st.dir, runDir: st.runDir, vars: VARS, outputs });
    expect(back.output).toContain("NEXT: final_guard");
  });
});

describe("the one pass of issue-gitflow (#1755)", () => {
  it("tests fail and the reviews find a [high] point: one fix step, every check again, and the run stops with the list when a blocker is left", async () => {
    const p = project({
      runner: ["vitest", `printf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`],
    });
    vi.stubEnv("PATH", `${p.bin}${delimiter}${process.env.PATH ?? ""}`);
    const reviews = join(tmp, "reviews.jsonl");
    const fixes = join(tmp, "fixes.jsonl");
    vi.stubEnv("FAKE_CODEX_RELIABILITY", CHANGES.replaceAll("\n", "\\n"));
    vi.stubEnv("FAKE_CODEX_RELIABILITY_CAPTURE", reviews);
    vi.stubEnv("FAKE_FIX_FINDINGS_CAPTURE", fixes);
    const steps = [
      StepSchema.parse({ id: "implement", type: "claude", prompt: "Implement GitHub issue below\n# #6: a story", on_success: "run_tests" }),
      // the first pass: failing tests do not send the story back; the review says what is wrong (stubs keep the real control fields)
      stub("run_tests", 'echo "result: FAILED (exit 1)"; exit 1'),
      stub("test_budget_1", "echo ok"),
      stub("review_1", "echo '[high] src/story.ts:9 the queue is not flushed'; echo 'VERDICT: CHANGES'"),
      keep("risky_check"),
      keep("reliability_review"), keep("risky_collect"), withoutRepo("findings_list"), keep("fix_findings"),
      // the confirm pass: the tests pass now, the review is happy, the reliability blocker is still there
      stub("run_tests_1", "echo 'result: PASSED'"), stub("test_budget_2", "echo ok"),
      stub("review_2", "echo 'VERDICT: APPROVE'"), withoutRepo("findings_confirm"),
      plain("docs", "echo docs"),
    ];
    // review_1 and review_2 would go to the security gate: the stub goes straight to the risky check
    for (const id of ["review_1", "review_2"]) steps.find((x) => x.id === id)!.on_success = "risky_check";
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: VARS, config });

    expect(s.status).toBe("failed");
    expect(s.history.map((h) => h.id), String(s.reason)).toEqual([
      "implement", "run_tests", "test_budget_1", "review_1", "risky_check", "reliability_review", "risky_collect", "findings_list", "fix_findings",
      "run_tests_1", "test_budget_2", "review_2", "risky_check", "reliability_review", "risky_collect", "findings_confirm",
    ]);
    expect(s.history.filter((h) => h.id === "fix_findings")).toHaveLength(1);
    const list = s.history.find((h) => h.id === "findings_list")!;
    expect(list.output).toContain("FINDINGS: 3 (2 block)");
    expect(list.output).toContain("ROUND_CAUSE: tests");
    expect(list.output).toContain("NEXT: fix");
    const confirm = s.history.find((h) => h.id === "findings_confirm")!;
    expect(confirm.ok).toBe(false);
    expect(confirm.output).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(confirm.output).toContain("no second fix pass");
    // the file of the run folder has both passes, and the coder was given the file and the list once
    const saved = JSON.parse(readFileSync(join(s.runDir, "findings.json"), "utf8")) as { collect: { findings: unknown[] }; confirm: { findings: Array<{ ref?: string }> } };
    expect(saved.collect.findings).toHaveLength(3);
    expect(saved.confirm.findings.map((f) => f.ref)).toEqual(["F1"]);
    const coder = readFileSync(fixes, "utf8").trim().split("\n").map((l) => String(JSON.parse(l).prompt));
    expect(coder).toHaveLength(1);
    expect(coder[0]).toContain(`${s.runDir}/findings.json`);
    expect(coder[0]).toContain("BLOCKS");
    // the reliability review of the confirm pass is told which findings came before, and the coder's answer
    const prompts = readFileSync(reviews, "utf8").trim().split("\n").map((l) => String(JSON.parse(l).prompt));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Round 1:");
    expect(prompts[1]).toContain("- fixed the findings of the list");
  }, 90_000);

  it("a long ledger: the engine keeps only the tail of what risky_collect prints, and the list still has every blocker (#1755)", async () => {
    const p = project({
      runner: ["vitest", `printf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`],
    });
    vi.stubEnv("PATH", `${p.bin}${delimiter}${process.env.PATH ?? ""}`);
    // 2 blockers first, then 54 points that do not block: the printed ledger is far over 20,000 characters, so its head is cut away
    const point = (i: number, tag: string) => `[${tag}] [changed] src/p${i}.ts:1 problem ${i} ${"x".repeat(430)}`;
    const long = [...[0, 1].map((i) => point(i, "high")), ...Array.from({ length: 54 }, (_, i) => point(i + 2, "medium")), "VERDICT: CHANGES"];
    vi.stubEnv("FAKE_CODEX_RELIABILITY", long.join("\n").replaceAll("\n", "\\n"));
    const steps = [
      StepSchema.parse({ id: "implement", type: "claude", prompt: "Implement GitHub issue below\n# #6: a story", on_success: "run_tests" }),
      stub("run_tests", "echo 'result: PASSED'"), stub("test_budget_1", "echo ok"), stub("review_1", "echo 'VERDICT: APPROVE'"),
      keep("risky_check"), keep("reliability_review"), keep("risky_collect"), withoutRepo("findings_list"),
      // the end of the run: what the list holds is the point of the case
      plain("fix_findings", "echo fixed"),
    ];
    steps.find((x) => x.id === "review_1")!.on_success = "risky_check";
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: VARS, config });

    expect(s.history.map((h) => h.id), String(s.reason)).toEqual(["implement", "run_tests", "test_budget_1", "review_1", "risky_check", "reliability_review", "risky_collect", "findings_list", "fix_findings"]);
    const printed = s.history.find((h) => h.id === "risky_collect")!.output;
    // the cut happened: the head of the ledger (its title, "Round 1:" and the blockers) is not in the stored output
    expect(printed.length).toBeLessThanOrEqual(20_000);
    expect(printed).not.toContain("Round 1:");
    expect(printed).not.toContain("src/p0.ts");
    const list = s.history.find((h) => h.id === "findings_list")!.output;
    expect(list).toContain("FINDINGS: 56 (2 block)");
    expect(list.split("\n").slice(1, 3).every((l) => l.startsWith("- BLOCKS"))).toBe(true);
    const saved = JSON.parse(readFileSync(join(s.runDir, "findings.json"), "utf8")) as { collect: { findings: Array<{ ref?: string; blocking: boolean; file?: string }> } };
    expect(saved.collect.findings.filter((f) => f.blocking).map((f) => f.file)).toEqual(["src/p0.ts", "src/p1.ts"]);
  }, 90_000);
});
