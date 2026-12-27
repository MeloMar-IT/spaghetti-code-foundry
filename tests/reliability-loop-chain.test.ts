// The chain behind "Runs failed in a row" (postmortem #1796, issue #1797): the reliability loop of issue-gitflow,
// risky_check → reliability_review → risky_round → address_reliability → run_tests_3 → risky_check. Six runs failed in it, each with a
// reviewer that kept asking for changes, and no test drove the whole loop with a reviewer and a coder.
// Real: the engine, risky_check and run_tests_3 (their real scripts and tools, in a real git repository), reliability_review (the
// reviewer runs on Codex), risky_round with tools/risky-findings.mjs, and address_reliability (the coder, resuming `implement`).
// Fake: the agents (tests/fixtures/fake-codex.mjs, fake-claude.mjs) and the test runner the scripts call (`vitest`, a program on PATH).
// Stubs with the real control fields: fix_chain, fix_tests_3, risky_approve. How the loop behaves is #1786; this file only shows it.
// test-budget: the one end-to-end case runs the real risky_check three times and the real run_tests_3 twice (about 15 to 25 s); the
// other two cases take about a second. Their scripts are the point of the case, so they are not stubbed.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { asksQuestions, nextStepEnv } from "../src/next-step.js";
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
  it("a reviewer that keeps asking for changes: two fix rounds, then the owner is asked (#1896), and B files the open findings", async () => {
    // a real git repository with a risky path; the test runner is a program on PATH that logs each call and the fixes made by then
    const calls = "../vitest-calls";
    const p = project({
      runner: ["vitest", `echo "$* fixes=$(cat reliability-fix.txt 2>/dev/null | wc -l | tr -d ' ')" >> ${calls}\nprintf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`],
    });
    // the question and the follow-up issues go through the real story tool and the fake gh
    copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(p.bin, "gh"));
    chmodSync(join(p.bin, "gh"), 0o755);
    const ghLog = join(tmp, "gh.log");
    writeFileSync(ghLog, "");
    vi.stubEnv("FAKE_GH_LOG", ghLog);
    vi.stubEnv("FAKE_GH_COMMENTS_FROM_LOG", "1");
    vi.stubEnv("FAKE_GH_CLI_ISSUES", "1");
    vi.stubEnv("PATH", `${p.bin}${delimiter}${process.env.PATH ?? ""}`);
    const reviews = join(tmp, "reviews.jsonl");
    const fixes = join(tmp, "fixes.jsonl");
    vi.stubEnv("FAKE_CODEX_RELIABILITY", CHANGES.replaceAll("\n", "\\n"));
    vi.stubEnv("FAKE_CODEX_RELIABILITY_CAPTURE", reviews);
    vi.stubEnv("FAKE_RELIABILITY_FIX_CAPTURE", fixes);
    const steps = [
      StepSchema.parse({ id: "implement", type: "claude", prompt: "Implement GitHub issue below\n# #6: a story", on_success: "recheck" }),
      // a recheck (#1755): a step asked for it, so risky_collect sends a blocked review to reliability_question and the fix round, as the loop did before
      plain("recheck", 'echo final_guard > "{{run.dir}}/risky-return"', "risky_check"),
      keep("risky_check"), keep("reliability_review"), keep("risky_collect"), keep("reliability_question"), keep("reliability_reread"), keep("reliability_pass_over"),
      keep("risky_round"), keep("address_reliability"), keep("run_tests_3"),
      // the gitflow stop resumes at claim_areas first (a stub: the areas are free), then at the reread
      StepSchema.parse({ id: "claim_areas", type: "shell", run: "echo 'RESUME: reliability_reread'", routes: [{ if: "^RESUME: reliability_reread\\s*$", goto: "reliability_reread" }], on_success: "docs" }),
      stub("fix_chain", "echo fixed chain"), stub("fix_tests_3", "echo fixed tests"),
      // the real settle prints what was passed over; the approval itself is tested in risky-approval.test.ts
      stub("risky_approve", 'node "$FACTORY_TOOLS/risky-findings.mjs" settle "{{run.dir}}"\necho \'NEXT: docs\''),
      plain("docs", "echo docs"),
    ];
    // GitHub fails the first post of the question for a moment (HTTP 502): the step tries again itself, with no real wait
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue comment");
    vi.stubEnv("FAKE_GH_FAIL_TIMES", "1");
    vi.stubEnv("FAKE_GH_FAIL_TEXT", "HTTP 502: Bad Gateway");
    vi.stubEnv("FACTORY_GH_POST_WAITS", "0 0");
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: { ...VARS, github_repo: "o/r" }, config });

    // no DISAGREE line, so the gate asks nothing until the two rounds are used up; then it asks the owner instead of failing the run
    expect(s.reason).toMatch(/^stopped at step "reliability_question"/);
    expect(s.status).toBe("stopped");
    expect(asksQuestions(s)).toBe(true);
    const round = ["risky_check", "reliability_review", "risky_collect", "reliability_question", "risky_round", "address_reliability", "run_tests_3"];
    // the retry is inside the one reliability_question visit: no extra visit, no extra fix round
    expect(s.history.map((h) => h.id)).toEqual(["implement", "recheck", ...round, ...round, "risky_check", "reliability_review", "risky_collect", "reliability_question"]);
    expect(s.history.at(-1)?.output).toContain("GitHub failed for a moment");
    expect(readFileSync(`${ghLog}.fails`, "utf8").trim()).toBe("1");
    const ghComments = (): string[] => [...readFileSync(ghLog, "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => m[2] ?? "");
    expect(ghComments()).toHaveLength(1);
    for (const part of ["**Q1.", "- **A — one more fix round:**", "- **B — go on without the fix:**", "- **C — stop the story:**", "**Recommendation:** A", "- **F1** [high] `src/story.ts:3`"]) {
      expect(ghComments()[0]).toContain(part);
    }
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

    // The owner answers B (a login with write access): one issue per open finding, one note that names it, then the approval and docs.
    const own = ghComments().map((body) => ({ body, viewerDidAuthor: true }));
    vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: [...own, { body: "B", viewerDidAuthor: false, author: { login: "owner" } }], labels: [] }));
    const r = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin, codexBin });
    expect(r.status).toBe("succeeded");
    expect(r.history.slice(s.history.length).map((h) => h.id)).toEqual(["claim_areas", "reliability_reread", "reliability_pass_over", "risky_approve", "docs"]);
    const made = JSON.parse(readFileSync(`${ghLog}.cli-issues.json`, "utf8")) as Array<{ body: string; title: string }>;
    expect(made).toHaveLength(1);
    expect(made[0]?.body.trim().split("\n").at(-1)).toBe(`<!-- claude-factory run=${s.runId} reliability-followup=F1 -->`);
    const notes = ghComments().filter((c) => c.includes("reliability-passed-over="));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("https://github.com/o/r/issues/101");
    expect(r.history.find((h) => h.id === "risky_approve")?.output).toContain("PASSED_OVER: F1 https://github.com/o/r/issues/101");
    // a rerun of the filing makes no second issue and posts no second note
    const again = await runShellStepAlone({ flow: real, stepId: "reliability_pass_over", workspace: p.dir, runDir: r.runDir, runId: s.runId, fakeTools: p.bin, vars: { ...VARS, github_repo: "o/r" } });
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(`${ghLog}.cli-issues.json`, "utf8"))).toHaveLength(1);
    expect(ghComments().filter((c) => c.includes("reliability-passed-over="))).toHaveLength(1);
  }, 90_000);

});

describe("the approval after the first fix round (no second end-to-end run)", () => {
  it("the real risky_collect of a recheck routes an approval to risky_approve, and a blocked or unclear review to reliability_question (which goes on to risky_round)", async () => {
    expect(claudeRoutes("reliability_review")).toEqual([]);
    const runDir = join(tmp, "run");
    mkdirSync(runDir);
    writeFileSync(join(runDir, "risky-return"), "final_guard\n");
    const goto = async (review: string): Promise<string | undefined> => {
      const r = await runShellStepAlone({ flow: real, stepId: "risky_collect", workspace: tmp, runDir, vars: VARS, outputs: [["risky_check", "RISKY: ok"], ["reliability_review", review]] });
      expect(r.exitCode).toBe(0);
      return realStep("risky_collect").routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto;
    };
    expect(await goto(CHANGES)).toBe("reliability_question");
    expect(await goto(APPROVE)).toBe("risky_approve");
    expect(await goto("[high] [untouched] x\nVERDICT: APPROVE")).toBe("risky_approve");
    expect(await goto("a review that never says its verdict")).toBe("reliability_question");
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

// The question to the owner (#1810): reliability_question and reliability_reread run alone, with the fake gh. A repeated finding the
// coder disputed is asked once, in one comment; the question is written before it is posted and a retry posts nothing twice.
describe("reliability_question and reliability_reread alone", () => {
  const ASK_VARS = { ...VARS, github_repo: "o/r" };
  const REPEAT = FINDING.replace("[changed] ", "[changed] (F1) ");
  const REVIEW_1 = `${FINDING}\nSEVERITY: high\nVERDICT: CHANGES`;
  const REVIEW_2 = `${REPEAT}\nSEVERITY: high\nVERDICT: CHANGES`;
  const DISAGREE = "DISAGREE F1: the file is written by the caller, so a crash cannot lose it";
  const marker = "reliability-asked";
  let runDir: string;
  let ws: string;
  let bin: string;
  let log: string;
  beforeEach(() => {
    runDir = join(tmp, "run");
    ws = join(tmp, "ws");
    bin = join(tmp, "bin");
    log = join(tmp, "gh.log");
    for (const d of [runDir, ws, bin]) mkdirSync(d);
    copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(log, "");
    vi.stubEnv("FAKE_GH_LOG", log);
    vi.stubEnv("FAKE_GH_COMMENTS_FROM_LOG", "1");
  });

  /** The history of a run that has had `reviews.length` reviews; the coder answered round i with `answers[i]`. */
  function history(reviews: string[], answers: string[]): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    reviews.forEach((r, i) => {
      if (i > 0) out.push(["risky_round", "NEXT: address_reliability"], ["address_reliability", answers[i - 1] ?? "fixed"], ["run_tests_3", "tests pass"]);
      out.push(["risky_check", "RISKY: ok"], ["reliability_review", r]);
    });
    return out;
  }
  const gate = (reviews: string[], answers: string[] = [], id = "reliability_question") =>
    runShellStepAlone({ flow: real, stepId: id, workspace: ws, runDir, runId: "r1", fakeTools: bin, vars: ASK_VARS, outputs: history(reviews, answers), env: { ...nextStepEnv(), FACTORY_GH_POST_WAITS: "0 0" } });
  /** Every round up to the last one, as the flow runs them (the gate records each review); returns the result of the last. */
  async function rounds(reviews: string[], answers: string[]) {
    let last = await gate(reviews.slice(0, 1), answers);
    for (let n = 2; n <= reviews.length; n++) last = await gate(reviews.slice(0, n), answers);
    return last;
  }
  const comments = () => [...readFileSync(log, "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => m[2] ?? "");
  /** The issue as gh lists it after the owner replies: the Foundry's comments (as logged), then the replies (not the Foundry's). */
  const owner = (...replies: string[]) => {
    const own = comments().map((body) => ({ body, viewerDidAuthor: true }));
    vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: [...own, ...replies.map((body) => ({ body, viewerDidAuthor: false, author: { login: "owner" } }))], labels: [] }));
  };
  const state = () => JSON.parse(readFileSync(join(runDir, "reliability-findings.json"), "utf8")) as {
    question?: { id: string; posted: boolean; findings: Array<{ id: string }> };
    asked?: string[];
    answered?: Array<{ id: string; answer: string }>;
  };
  const goesOn = (s: { output: string }) => expect(s.output).toContain("NEXT: risky_round");

  it("no DISAGREE: nothing is asked, the step goes on to risky_round and the ledger is kept", async () => {
    const r = await rounds([REVIEW_1, REVIEW_2], ["fixed it"]);
    expect(r.exitCode).toBe(0);
    goesOn(r);
    expect(comments()).toEqual([]);
    expect(state().question).toBeUndefined();
    expect(state().asked).toBeUndefined();
  });

  it("a finding the coder disputed and the review repeated: one comment with every part, recorded as asked", async () => {
    const r = await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode).toBe(0);
    expect(r.output).not.toContain("NEXT: risky_round");
    const all = comments();
    expect(all).toHaveLength(1);
    const c = all[0] ?? "";
    expect(c).toContain(nextStepEnv().FACTORY_FIRST_QUESTIONS ?? "missing");
    for (const part of ["**Q1.", "**Kind:** technical", "- **A — fix it:**", "- **B — keep it:**", "**Recommendation:** A — fix it", DISAGREE.replace("DISAGREE F1: ", "")]) expect(c).toContain(part);
    const lines = c.trim().split("\n");
    const q = state().question;
    expect(lines.at(-1)).toBe(`<!-- claude-factory run=r1 reliability=${q?.id} -->`);
    expect(lines.at(-2)).toBe("<!-- claude-factory run=r1 -->");
    expect(q?.posted).toBe(true);
    expect(state().asked).toEqual(["F1"]);
    expect(readFileSync(join(runDir, marker), "utf8").trim()).toBe(q?.id);
    expect(r.output).toContain("**Q1.");
  });

  it("[reason wrong] after one disagreement goes to risky_round; after two disagreements it is asked; [question] after one is asked", async () => {
    const wrong = REPEAT.replace("[changed] ", "[changed] [reason wrong] ") + "\nVERDICT: CHANGES";
    goesOn(await rounds([REVIEW_1, wrong], [DISAGREE]));
    expect(comments()).toEqual([]);
    rmSync(runDir, { recursive: true });
    mkdirSync(runDir);
    const r = await rounds([REVIEW_1, wrong, wrong], [DISAGREE, DISAGREE]);
    expect(r.output).toContain("**Q1.");
    expect(comments()).toHaveLength(1);
    rmSync(runDir, { recursive: true });
    mkdirSync(runDir);
    writeFileSync(log, "");
    const question = REPEAT.replace("[changed] ", "[changed] [question] ") + "\nVERDICT: CHANGES";
    expect((await rounds([REVIEW_1, question], [DISAGREE])).output).toContain("**Q1.");
  });

  it("a finding that was asked once is not asked again", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    owner("B — keep it");
    await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(state().question).toBeUndefined();
    expect(state().asked).toEqual(["F1"]);
    const r = await rounds([REVIEW_1, REVIEW_2, REVIEW_2], [DISAGREE, DISAGREE]);
    goesOn(r);
    expect(comments()).toHaveLength(1);
  });

  it("two findings of one review are one comment, Q1 and Q2", async () => {
    const two = (ref: boolean) => {
      const a = ref ? REPEAT : FINDING;
      const b = `[high] [changed] ${ref ? "(F2) " : ""}src/other.ts:9 the send is repeated after a restart; keep a record`;
      return `${a}\n${b}\nVERDICT: CHANGES`;
    };
    const r = await rounds([two(false), two(true)], [`${DISAGREE}\nDISAGREE F2: the record is kept elsewhere`]);
    expect(comments()).toHaveLength(1);
    expect(r.output).toContain("**Q1.");
    expect(r.output).toContain("**Q2.");
    expect(state().asked).toEqual(["F1", "F2"]);
  });

  it("a short GitHub failure of the post is tried again in the same step", async () => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue comment");
    vi.stubEnv("FAKE_GH_FAIL_TIMES", "1");
    vi.stubEnv("FAKE_GH_FAIL_TEXT", "HTTP 502: Bad Gateway");
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode, r.output).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(state().question?.posted).toBe(true);
    expect(state().asked).toEqual(["F1"]);
    expect(existsSync(join(runDir, marker))).toBe(true);
    expect(r.output).toContain("GitHub failed for a moment");
    expect(r.output).not.toContain("NEXT: risky_round");
    expect(JSON.parse(readFileSync(join(runDir, "reliability-findings.json"), "utf8"))).not.toHaveProperty("fixRounds");
  });

  it("GitHub took the comment but the answer was lost: the step finds its own marker and posts nothing more", async () => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_COMMENT_THEN_FAIL", "1");
    vi.stubEnv("FAKE_GH_FAIL_TEXT", "HTTP 502: Bad Gateway");
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode, r.output).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(state().asked).toEqual(["F1"]);
  });

  it("a refusal is not tried again", async () => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue comment");
    vi.stubEnv("FAKE_GH_FAIL_TIMES", "9");
    vi.stubEnv("FAKE_GH_FAIL_TEXT", "HTTP 403: Resource not accessible by integration");
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("not a short GitHub failure");
    expect(comments()).toEqual([]);
    expect(readFileSync(`${log}.fails`, "utf8").trim()).toBe("1");
    expect(state().question?.posted).toBe(false);
    expect(state().asked).toBeUndefined();
  });

  it("GitHub failing on every try: three tries, then the step fails; a later run posts exactly once", async () => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue comment");
    vi.stubEnv("FAKE_GH_FAIL_TIMES", "9");
    vi.stubEnv("FAKE_GH_FAIL_TEXT", "HTTP 502: Bad Gateway");
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("even after waiting");
    expect(readFileSync(`${log}.fails`, "utf8").trim()).toBe("3");
    expect(comments()).toEqual([]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "");
    const again = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(again.exitCode, again.output).toBe(0);
    expect(comments()).toHaveLength(1);
  });

  it("a failed post fails the step, keeps the question pending and the id unasked; running it again posts exactly once", async () => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue comment");
    const failed = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(failed.exitCode).not.toBe(0);
    expect(comments()).toEqual([]);
    expect(state().question?.posted).toBe(false);
    expect(state().asked).toBeUndefined();
    expect(existsSync(join(runDir, marker))).toBe(false);
    vi.stubEnv("FAKE_GH_FAIL_ON", "");
    const again = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(again.exitCode).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(state().asked).toEqual(["F1"]);
    const third = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(third.exitCode).toBe(0);
    expect(comments()).toHaveLength(1);
  });

  it.each([
    ["the asked marker cannot be written", "reliability-asked/x"],
    ["the record of the asked question cannot be written", "reliability-findings.json.new"],
  ])("an ambiguous post (%s) fails the step after the post; running it again does not post a second time", async (_n, blocker) => {
    await gate([REVIEW_1]);
    vi.stubEnv("FAKE_GH_COMMENT_MKDIR", join(runDir, blocker));
    const failed = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(failed.exitCode).not.toBe(0);
    expect(comments()).toHaveLength(1);
    vi.stubEnv("FAKE_GH_COMMENT_MKDIR", "");
    rmSync(join(runDir, blocker.split("/")[0] ?? blocker), { recursive: true, force: true });
    const again = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(again.exitCode).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(state().asked).toEqual(["F1"]);
    expect(existsSync(join(runDir, marker))).toBe(true);
  });

  it("only a comment the Foundry wrote that ends with the question's own marker counts as posted", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    const own = `<!-- claude-factory run=r1 reliability=${state().question?.id} -->`;
    const post = async (list: unknown[]) => {
      vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: list, labels: [] }));
      const before = comments().length;
      expect((await gate([REVIEW_1, REVIEW_2], [DISAGREE])).exitCode).toBe(0);
      return comments().length - before;
    };
    expect(await post([{ body: "the plan\n\n<!-- claude-factory run=r1 -->", viewerDidAuthor: true }])).toBe(1);
    expect(await post([{ body: `somebody quotes it\n${own}`, viewerDidAuthor: false }])).toBe(1);
    expect(await post([{ body: `${own}\nand then more text`, viewerDidAuthor: true }])).toBe(1);
    expect(await post([{ body: `the question\n${own}\n`, viewerDidAuthor: true }])).toBe(0);
  });

  it("a disk that cannot take the pending record fails the step before anything is posted", async () => {
    await gate([REVIEW_1]);
    mkdirSync(join(runDir, "reliability-findings.json.new"));
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.exitCode).not.toBe(0);
    expect(comments()).toEqual([]);
    expect(state().question).toBeUndefined();
  });

  it("an unreadable or malformed record fails the step and is kept as it is", async () => {
    for (const bad of ["{ not json", JSON.stringify({ reviews: 1, rounds: [], question: { id: "x" } }), JSON.stringify({ reviews: 1, rounds: [], asked: ["nope"] })]) {
      writeFileSync(join(runDir, "reliability-findings.json"), bad);
      const r = await gate([REVIEW_1]);
      expect(r.exitCode).not.toBe(0);
      expect(readFileSync(join(runDir, "reliability-findings.json"), "utf8")).toBe(bad);
    }
    expect(comments()).toEqual([]);
  });

  it("an older record without the new fields still loads", async () => {
    writeFileSync(join(runDir, "reliability-findings.json"), JSON.stringify({ reviews: 0, rounds: [] }));
    const r = await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    expect(r.output).toContain("**Q1.");
  });

  it("the text of a finding cannot close the marker of the comment", async () => {
    const evil = (ref: boolean) => `[high] [changed] ${ref ? "(F1) " : ""}src/a.ts:1 bad <!-- x --> text\nVERDICT: CHANGES`;
    await rounds([evil(false), evil(true)], ["DISAGREE F1: because <!-- y --> it is"]);
    const c = comments()[0] ?? "";
    expect(c.split("\n").filter((l) => l.includes("<!--") || l.includes("-->"))).toHaveLength(2);
  });

  it("the reread keeps the answer before it closes the question, and a replay prints it again", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    owner("B — keep it");
    const read = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(read.exitCode).toBe(0);
    expect(read.output).toContain("THE OWNER'S ANSWER TO THE RELIABILITY QUESTION");
    expect(read.output).toContain("B — keep it");
    expect(state().question).toBeUndefined();
    expect(state().answered).toHaveLength(1);
    expect(existsSync(join(runDir, marker))).toBe(false);
    const replay = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(replay.output).toContain("B — keep it");
    expect(state().answered).toHaveLength(1);
  });

  it("a long discussion before the answer is kept whole: the answer after it is not cut", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    owner(...Array.from({ length: 20 }, (_, i) => `discussion ${i}: ${"x".repeat(1000)}`), "B — keep it");
    const read = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(read.exitCode).toBe(0);
    expect(read.output).toContain("discussion 19:");
    expect(read.output).toContain("B — keep it");
    expect(state().answered?.[0]?.answer.endsWith("B — keep it")).toBe(true);
  });

  it("the watcher's own /defaults and an owner on the Foundry's account are answers; the Foundry's other comments are not", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    const own = comments().map((body) => ({ body, viewerDidAuthor: true }));
    const same = (body: string) => ({ body, viewerDidAuthor: true });
    vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({
      comments: [...own, same("the report\n\n<!-- claude-factory run=r1 -->"), same("/defaults\n\n— taken by the Foundry itself. <!-- spaghetti-code-foundry auto-defaults -->"), { ...same("B — keep it"), author: { login: "owner" } }],
      labels: [],
    }));
    const read = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(read.exitCode).toBe(0);
    const answer = state().answered?.[0]?.answer ?? "";
    expect(answer).toContain("/defaults");
    expect(answer).toContain("B — keep it");
    expect(answer).not.toContain("the report");
  });

  it("no answer yet: the reread fails and the question stays open", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    const own = comments().map((body) => ({ body, viewerDidAuthor: true }));
    vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: [...own, { body: "status\n\n<!-- claude-factory run=r1 -->", viewerDidAuthor: true }], labels: [] }));
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(r.exitCode).not.toBe(0);
    expect(state().question?.posted).toBe(true);
    expect(state().answered).toBeUndefined();
    expect(existsSync(join(runDir, marker))).toBe(true);
  });

  it("an answer that cannot be kept fails the reread, and the question stays open with its marker", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    owner("y".repeat(61000));
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(r.exitCode).not.toBe(0);
    expect(state().question?.posted).toBe(true);
    expect(state().answered).toBeUndefined();
    expect(existsSync(join(runDir, marker))).toBe(true);
  });

  it("a batch too big for one comment asks the findings that fit; the rest are not marked asked", async () => {
    const block = (ref: boolean) => Array.from({ length: 80 }, (_, i) => `[high] [changed] ${ref ? `(F${i + 1}) ` : ""}src/f${i + 1}.ts:1 ${"problem text ".repeat(60)}`);
    const r1 = [...block(false), "VERDICT: CHANGES"].join("\n");
    const r2 = [...block(true), "VERDICT: CHANGES"].join("\n");
    const answer = Array.from({ length: 80 }, (_, i) => `DISAGREE F${i + 1}: reason ${i + 1}`).join("\n");
    await rounds([r1, r2], [answer]);
    const q = state().question!;
    expect(q.findings.length).toBeGreaterThan(0);
    expect(q.findings.length).toBeLessThan(80);
    const [c = ""] = comments();
    expect(c.match(/^\*\*Q\d+\./gm)).toHaveLength(q.findings.length);
    expect(c.trim().split("\n").at(-1)).toBe(`<!-- claude-factory run=r1 reliability=${q.id} -->`);
    expect(state().asked).toEqual(q.findings.map((f) => f.id));
  });

  it("a reread that cannot read the issue fails and keeps the question and the marker", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    vi.stubEnv("FAKE_GH_FAIL_ON", "issue view");
    const r = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(r.exitCode).not.toBe(0);
    expect(state().question?.posted).toBe(true);
    expect(existsSync(join(runDir, marker))).toBe(true);
  });

  it("an interruption while the marker is removed loses nothing: a retry prints the answer", async () => {
    await rounds([REVIEW_1, REVIEW_2], [DISAGREE]);
    owner("A — fix it");
    rmSync(join(runDir, marker));
    mkdirSync(join(runDir, marker, "x"), { recursive: true });
    const first = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(first.exitCode).not.toBe(0);
    expect(state().answered).toHaveLength(1);
    rmSync(join(runDir, marker), { recursive: true });
    const retry = await gate([REVIEW_1, REVIEW_2], [DISAGREE], "reliability_reread");
    expect(retry.exitCode).toBe(0);
    expect(retry.output).toContain("A — fix it");
  });

  it("two question rounds: the second reread prints the answers of both", async () => {
    const f = (id: number, ref: boolean) => `[high] [changed] ${ref ? `(F${id}) ` : ""}src/f${id}.ts:1 problem ${id}`;
    const r1 = `${f(1, false)}\nVERDICT: CHANGES`;
    const r2 = `${f(1, true)}\nVERDICT: CHANGES`;
    await rounds([r1, r2], [DISAGREE]);
    owner("first answer: keep it");
    await gate([r1, r2], [DISAGREE], "reliability_reread");
    // the review then finds a second problem, the coder disputes it, and the review repeats it
    const r3 = `${f(2, false)}\nVERDICT: CHANGES`;
    const r4 = `${f(2, true)}\nVERDICT: CHANGES`;
    const reviews = [r1, r2, r3, r4];
    const answers = [DISAGREE, "fixed", "DISAGREE F2: not a problem here"];
    for (let n = 3; n <= 4; n++) await gate(reviews.slice(0, n), answers);
    expect(state().question?.findings.map((x) => x.id)).toEqual(["F2"]);
    owner("first answer: keep it", "second answer: fix it");
    const read = await gate(reviews, answers, "reliability_reread");
    expect(read.output).toContain("first answer: keep it");
    expect(read.output).toContain("second answer: fix it");
    expect(state().answered).toHaveLength(2);
  });
});

describe("the one pass of issue-gitflow (#1755)", () => {
  it("tests fail and the reviews find a [high] point: two fix rounds, every check again after each, and the run stops with the list when a blocker is still left", async () => {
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
      keep("reliability_review"), keep("risky_collect"), withoutRepo("findings_list"), withoutRepo("rule_fix"), keep("fix_findings"),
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
      "implement", "run_tests", "test_budget_1", "review_1", "risky_check", "reliability_review", "risky_collect", "findings_list", "rule_fix", "fix_findings",
      "run_tests_1", "test_budget_2", "review_2", "risky_check", "reliability_review", "risky_collect", "findings_confirm",
      "fix_findings", "run_tests_1", "test_budget_2", "review_2", "risky_check", "reliability_review", "risky_collect", "findings_confirm",
    ]);
    const list = s.history.find((h) => h.id === "findings_list")!;
    expect(list.output).toContain("FINDINGS: 3 (2 block)");
    expect(list.output).toContain("ROUND_CAUSE: tests");
    expect(list.output).toContain("NEXT: fix");
    const [asked, confirm] = s.history.filter((h) => h.id === "findings_confirm") as [(typeof s.history)[number], (typeof s.history)[number]];
    expect(asked.ok).toBe(true);
    expect(asked.output).toContain("NEXT: fix");
    expect(confirm.ok).toBe(false);
    expect(confirm.output).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(confirm.output).toContain("after the last fix round");
    expect(confirm.output).toContain("FINDINGS_STOP:");
    // the file of the run folder has both passes, and the coder was given the file and the list in each round
    const saved = JSON.parse(readFileSync(join(s.runDir, "findings.json"), "utf8")) as { collect: { findings: unknown[] }; confirm: { findings: Array<{ ref?: string }> } };
    expect(saved.collect.findings).toHaveLength(3);
    expect(saved.confirm.findings.map((f) => f.ref)).toEqual(["F1"]);
    const coder = readFileSync(fixes, "utf8").trim().split("\n").map((l) => String(JSON.parse(l).prompt));
    expect(coder).toHaveLength(2);
    expect(coder[0]).not.toContain("FINDINGS_LEFT");
    expect(coder[1]).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(coder[0]).toContain(`${s.runDir}/findings.json`);
    expect(coder[0]).toContain("BLOCKS");
    // the reliability review of the confirm pass is told which findings came before, and the coder's answer
    const prompts = readFileSync(reviews, "utf8").trim().split("\n").map((l) => String(JSON.parse(l).prompt));
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("Round 1:");
    expect(prompts[1]).toContain("- fixed the findings of the list");
  }, 120_000);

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
      keep("risky_check"), keep("reliability_review"), keep("risky_collect"), withoutRepo("findings_list"), withoutRepo("rule_fix"),
      // the end of the run: what the list holds is the point of the case
      plain("fix_findings", "echo fixed"),
    ];
    steps.find((x) => x.id === "review_1")!.on_success = "risky_check";
    const flow: Flow = { ...real, steps, workspace: "inplace" };
    const s = await runFlow(flow, { task: "t", repo: p.dir, runsDir: join(tmp, "runs"), claudeBin, codexBin, vars: VARS, config });

    expect(s.history.map((h) => h.id), String(s.reason)).toEqual(["implement", "run_tests", "test_budget_1", "review_1", "risky_check", "reliability_review", "risky_collect", "findings_list", "rule_fix", "fix_findings"]);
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
