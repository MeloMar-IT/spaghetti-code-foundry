// The chain behind "Runs failed in a row" (postmortem #1796, issue #1797): the reliability loop of issue-gitflow,
// risky_check → reliability_review → risky_round → address_reliability → run_tests_3 → risky_check. Six runs failed in it, each with a
// reviewer that kept asking for changes, and no test drove the whole loop with a reviewer and a coder.
// Real: the engine, risky_check and run_tests_3 (their real scripts and tools, in a real git repository), reliability_review (the
// reviewer runs on Codex), risky_round with tools/risky-findings.mjs, and address_reliability (the coder, resuming `implement`).
// Fake: the agents (tests/fixtures/fake-codex.mjs, fake-claude.mjs) and the test runner the scripts call (`vitest`, a program on PATH).
// Stubs with the real control fields: fix_chain, fix_tests_3, risky_approve. How the loop behaves is #1786; this file only shows it.
// test-budget: the one end-to-end case runs the real risky_check three times and the real run_tests_3 twice (about 15 to 25 s); the
// other two cases take about a second. Their scripts are the point of the case, so they are not stubbed.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      StepSchema.parse({ id: "implement", type: "claude", prompt: "Implement GitHub issue below\n# #6: a story", on_success: "risky_check" }),
      keep("risky_check"), keep("reliability_review"), keep("risky_round"), keep("address_reliability"), keep("run_tests_3"),
      stub("fix_chain", "echo fixed chain"), stub("fix_tests_3", "echo fixed tests"), stub("risky_approve", "echo 'NEXT: docs'"),
      plain("docs", "echo docs"),
    ];
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: VARS, config });

    expect(s.status).toBe("failed");
    expect(s.reason).toBe('step "risky_round" exceeded max_visits (2)');
    expect(explainError(s.reason).why).toBe("it used all its attempts");
    const round = ["risky_check", "reliability_review", "risky_round", "address_reliability", "run_tests_3"];
    expect(s.history.map((h) => h.id)).toEqual(["implement", ...round, ...round, "risky_check", "reliability_review"]);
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
  it("the real review routes an approval to risky_approve, and a blocking finding to risky_round", () => {
    const routes = claudeRoutes("reliability_review");
    const goto = (text: string) => routes.find((r) => new RegExp(r.if, "m").test(text))?.goto;
    expect(goto(CHANGES)).toBe("risky_round");
    expect(goto(APPROVE)).toBe("risky_approve");
    expect(goto("[high] [untouched] x\nVERDICT: APPROVE")).toBe("risky_approve");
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
    expect(approve.output).toContain("NEXT: docs");
  });
});
