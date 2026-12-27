import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeholders, render } from "../src/engine/template.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { slimRunOf } from "../src/engine/state.js";
import { loadFlow } from "../src/flow/load.js";
import type { ClaudeStep, Flow, ShellStep, Step } from "../src/flow/schema.js";
import { asksQuestions } from "../src/next-step.js";
import { questionsOf } from "../src/server/user-view.js";

// test-budget: about 30 s alone: each of the three flows runs the owner-answer path (a stop, a resume and a review cycle) with the real
// question and reread steps, and each run is a whole engine run; the routes themselves are cheap stubs. Two cases of the disagreement
// describe (#1830) run the real reliability_review step against the fake claude.
// Executed routes of the risky-area segment. The steps carry the real control fields of the generated flows (routes, on_success,
// on_failure, jump_only, max_visits) and the real risky_round script; the checks and the agents are stubs that read their answers
// from a queue file ("<exit code>|<output>" per line). The real risky_check script is tested on its own (risky-flow-steps.test.ts).
const FLOWS = ["issue-gitflow", "issue-code-daily", "issue-deliver"];
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "risky-routes-"));
  mkdirSync(join(tmp, "repo"));
  // the real reliability_question and reliability_reread talk to the issue through the fake gh
  mkdirSync(join(tmp, "bin"));
  copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin", "gh"));
  chmodSync(join(tmp, "bin", "gh"), 0o755);
  writeFileSync(join(tmp, "gh.log"), "");
  vi.stubEnv("PATH", `${join(tmp, "bin")}${delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("FAKE_GH_LOG", join(tmp, "gh.log"));
  vi.stubEnv("FAKE_GH_COMMENTS_FROM_LOG", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const load = (name: string): Flow =>
  name === "issue-deliver" ? loadFlow(resolve("tests/fixtures/flows/issue-deliver.yaml"), process.cwd()).flow : loadFlow(name, process.cwd()).flow;

const CONTROL = ["routes", "on_success", "on_failure", "jump_only", "max_visits", "timeout_sec"] as const;
// The engine keeps the one report of a risky check and refuses RISKY: ok or missing without a valid one (#1128): the check stub writes it.
const report = (status: string, result: string) =>
  JSON.stringify({ version: 1, status, notes: [], blocked: false, areas: [{ name: "core", paths: ["src/"], changed: ["src/a.ts"], more: 0 }], tests: [{ file: "a.test.js", areas: ["core"], result, detail: "" }] });
const WRITE_REPORT = [
  `case "$l" in *"RISKY: ok"*) printf '%s' '${report("ok", "passed")}' > "{{run.dir}}/risky-check.json" ;;`,
  `*"RISKY: missing"*) printf '%s' '${report("missing", "failed")}' > "{{run.dir}}/risky-check.json" ;; esac;`,
].join(" ");
const queue = (name: string, lines: string[], writeReport = false) => {
  const file = join(tmp, `q-${name}`);
  // one answer per line; a line break inside an answer is written as \n and printed by printf %b
  writeFileSync(file, lines.map((l) => `${l.replaceAll("\n", "\\n")}\n`).join(""));
  return `l=$(head -n 1 '${file}'); tail -n +2 '${file}' > '${file}.n'; mv '${file}.n' '${file}'; ${writeReport ? WRITE_REPORT : ""} printf '%b\\n' "\${l#*|}"; exit "\${l%%|*}"`;
};

/**
 * The segment from risky_check to docs of a real flow, with stubs in place of the checks and the agents. The real steps are
 * risky_round, reliability_question and reliability_reread; gitflow also has claim_areas (a stub that answers from the queue
 * "claim", then runs the real line about reliability-asked) and the real wait_for_area.
 */
function segment(name: string, answers: { risky: string[]; review?: string[]; tests?: string[]; address?: string[]; claim?: string[] }, opts?: { realReview?: boolean }): Flow {
  const flow = load(name);
  const real = (id: string) => flow.steps.find((s) => s.id === id)! as unknown as Record<string, unknown>;
  const stub = (id: string, run: string): Step => ({ id, type: "shell", run, ...Object.fromEntries(CONTROL.filter((k) => real(id)[k] !== undefined).map((k) => [k, real(id)[k]])) }) as Step;
  const claimLine = (real("claim_areas")?.run as string | undefined)?.split("\n").find((l) => l.includes("reliability-asked")) ?? "";
  const claim: Step[] = name === "issue-gitflow"
    ? [
        {
          ...stub("claim_areas", [queue("claim", answers.claim ?? []).replace(/printf .*$/, ""), 'if [ "${l%%|*}" = wait ]; then echo "waiting for run other-run"; echo WAIT_AREA; exit 0; fi', "code=0", claimLine].join("\n")),
          on_success: "docs",
        } as Step,
        flow.steps.find((s) => s.id === "wait_for_area")!,
      ]
    : [];
  // issue-gitflow (#1755): the story's own passes go to the list; a recheck (the file risky-return, written by the steps that ask for
  // one) keeps this loop, and that is what these cases drive. The real risky_collect decides there.
  const collect = flow.steps.filter((s) => s.id === "risky_collect");
  const steps: Step[] = [
    { id: "start", type: "shell", run: collect.length ? 'echo start; echo final_guard > "{{run.dir}}/risky-return"' : "echo start", on_success: "risky_check" } as Step,
    stub("risky_check", queue("risky", answers.risky, true)),
    flow.steps.find((s) => s.id === "risky_round")!,
    // opts.realReview (#1830): the real claude step, so the engine renders the real prompt for the fake claude to check
    // (the agent is pinned to claude here: the role's default reviewer may be Codex, which the fake does not stand in for)
    opts?.realReview ? ({ ...flow.steps.find((s) => s.id === "reliability_review")!, agent: "claude" } as Step) : stub("reliability_review", queue("review", answers.review ?? [])),
    flow.steps.find((s) => s.id === "reliability_question")!,
    flow.steps.find((s) => s.id === "reliability_reread")!,
    flow.steps.find((s) => s.id === "reliability_pass_over")!,
    ...collect,
    stub("fix_chain", "echo fixed chain"),
    stub("address_reliability", answers.address ? queue("address", answers.address) : "echo addressed review"),
    stub("run_tests_3", queue("tests", answers.tests ?? Array(9).fill("0|tests pass"))),
    stub("fix_tests_3", "echo fixed tests"),
    // The real one records the approval in a git repository and goes back to where a recheck came from (risky-recheck-flow.test.ts).
    stub("risky_approve", "echo 'NEXT: docs'"),
    { id: "docs", type: "shell", run: "echo docs", on_success: "end" } as Step,
    ...claim,
  ];
  return { ...flow, steps, workspace: "inplace" } as Flow;
}

/** The issue after the owner's replies: the Foundry's own comments as the run logged them, then the replies (not the Foundry's). */
function ownerReply(...replies: string[]) {
  const logged = readFileSync(join(tmp, "gh.log"), "utf8");
  const own = [...logged.matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => ({ body: m[2] ?? "", viewerDidAuthor: true }));
  vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: [...own, ...replies.map((body) => ({ body, viewerDidAuthor: false, author: { login: "owner" } }))], labels: [] }));
}

const exec = (name: string, answers: Parameters<typeof segment>[1], opts?: { realReview?: boolean }) =>
  runFlow(segment(name, answers, opts), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin, vars: { github_repo: "o/r", issue: "6" } });
// risky_collect (issue-gitflow only) sits between the review and its next step: it is not part of what these cases tell
const ids = (s: Awaited<ReturnType<typeof exec>>) => s.history.map((h) => h.id).filter((id) => id !== "risky_collect");
const NONE = "0|RISKY: none";
const OK = "0|RISKY: ok";
const APPROVE = "0|looks fine\nSEVERITY: none\nVERDICT: APPROVE";
const MEDIUM = "0|[medium] [changed] src/a.ts:3 a hang\nSEVERITY: medium\nVERDICT: APPROVE";
const HIGH = "0|[high] [changed] src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES";

describe.each(FLOWS)("%s: the routes out of risky_check", (name) => {
  // `missing` prints a line with the exit 0 of the real wrapper: the stub says exit 0 and the RISKY line
  // (issue-gitflow's real wrapper also prints NEXT: risky_round in a recheck: no review for a chain that has no proof)
  const missing = name === "issue-gitflow" ? "0|RISKY: missing\nNEXT: risky_round" : "0|RISKY: missing";

  it("RISKY: none goes straight to docs", async () => {
    const s = await exec(name, { risky: [NONE] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "risky_approve", "docs"]);
  });

  it("RISKY: ok and VERDICT: APPROVE go to docs", async () => {
    const s = await exec(name, { risky: [OK], review: [APPROVE] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "risky_approve", "docs"]);
  });

  it("RISKY: ok with an APPROVE that still has a [high] finding of the changed behaviour does not pass", async () => {
    const s = await exec(name, { risky: [OK, OK], review: ["0|[high] [changed] x\nVERDICT: APPROVE", APPROVE] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "reliability_question", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve", "docs"]);
  });

  it("RISKY: missing goes to fix_chain, run_tests_3 and risky_check again", async () => {
    const s = await exec(name, { risky: [missing, NONE] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "risky_round", "fix_chain", "run_tests_3", "risky_check", "risky_approve", "docs"]);
  });

  it("a [medium] finding does not block: the story goes on, the finding goes to a follow-up story", async () => {
    const s = await exec(name, { risky: [OK], review: [MEDIUM] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "risky_approve", "docs"]);
  });

  it("a [high] finding in untouched code does not block either", async () => {
    const s = await exec(name, { risky: [OK], review: ["0|[high] [untouched] src/old.ts:1 x\nSEVERITY: high\nVERDICT: APPROVE"] });
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "risky_approve", "docs"]);
  });

  it("a [high] finding goes to address_reliability, run_tests_3 and risky_check again", async () => {
    const s = await exec(name, { risky: [OK, NONE], review: [HIGH] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "reliability_question", "risky_round", "address_reliability", "run_tests_3", "risky_check", "risky_approve", "docs"]);
  });

  it("a review without APPROVE and without a finding is not a pass either", async () => {
    const s = await exec(name, { risky: [OK, NONE], review: ["0|nothing sure\nVERDICT: CHANGES"] });
    expect(ids(s)).toContain("address_reliability");
    expect(ids(s).slice(0, 6)).toEqual(["start", "risky_check", "reliability_review", "reliability_question", "risky_round", "address_reliability"]);
  });

  it("a failing run_tests_3 goes through fix_tests_3 before the check runs again", async () => {
    const s = await exec(name, { risky: [missing, NONE], tests: ["1|tests fail", "0|tests pass"] });
    expect(ids(s)).toEqual(["start", "risky_check", "risky_round", "fix_chain", "run_tests_3", "fix_tests_3", "run_tests_3", "risky_check", "risky_approve", "docs"]);
  });

  it.each([
    ["cannot-check", "1|risky check: the chain tests could not be checked"],
    ["a tool crash", "1|risky check: the check gave no verdict (exit 1)"],
  ])("%s fails the run and docs never runs", async (_n, answer) => {
    const s = await exec(name, { risky: [answer] });
    expect(s.status).toBe("failed");
    expect(ids(s)).toEqual(["start", "risky_check"]);
  });

  it("a failed Codex review fails the run and docs never runs", async () => {
    const s = await exec(name, { risky: [OK], review: ["1|codex failed"] });
    expect(s.status).toBe("failed");
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review"]);
  });

  it("a third chain round fails the run", async () => {
    const s = await exec(name, { risky: [missing, missing, missing], review: [] });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
    expect(ids(s)).not.toContain("docs");
    expect(ids(s).filter((i) => i === "fix_chain" || i === "address_reliability")).toHaveLength(2);
  });

  // #1896: when the rounds are used up and the review still blocks, the owner is asked instead of the run failing.
  it.each([
    ["a chain round and a review round", [missing, OK, OK], [HIGH, HIGH]],
    ["a review round and a chain round", [OK, missing, OK], [HIGH, HIGH]],
    ["two review rounds", [OK, OK, OK], [HIGH, HIGH, HIGH]],
  ])("a third fix round asks the owner and stops: %s", async (_n, risky, review) => {
    const s = await exec(name, { risky, review });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^stopped at step "reliability_question"/);
    expect(ids(s)).not.toContain("docs");
    expect(ids(s).at(-1)).toBe("reliability_question");
    expect(ids(s).filter((i) => i === "fix_chain" || i === "address_reliability")).toHaveLength(2);
  });

  it("the round picks the fix step by which check ran last", async () => {
    const s = await exec(name, { risky: [OK, missing, NONE], review: [HIGH] });
    expect(ids(s).filter((i) => i.startsWith("fix_") || i.startsWith("address_"))).toEqual(["address_reliability", "fix_chain"]);
  });
});

describe("the coder's disagreement (issue-gitflow)", () => {
  const out = (s: Awaited<ReturnType<typeof exec>>, id: string) => s.history.filter((h) => h.id === id).map((h) => JSON.stringify(h));
  const WRONG = "0|[high] [changed] [reason wrong] (F1) src/a.ts:3 a hang; the timeout is never set\nSEVERITY: high\nVERDICT: CHANGES";
  const END = ["start", "risky_check", "reliability_review", "reliability_question", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve", "docs"];

  it("agreement: the coder fixes it and the review approves", async () => {
    const s = await exec("issue-gitflow", { risky: [OK, OK], review: [HIGH, APPROVE], address: ["0|fixed the hang"] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(END);
    expect(out(s, "risky_round")[0]).toContain("F1: [high] [changed] src/a.ts:3 a hang");
  });

  // the fake claude approves only when the real prompt holds the finding id line and the coder's DISAGREE reply (#1830)
  const expectInPrompt = () =>
    vi.stubEnv("FAKE_RELIABILITY_REVIEW_EXPECT", JSON.stringify(["F1: [high] [changed] src/a.ts:3 a hang", "DISAGREE F1: the read has a timeout, so it cannot hang"]));
  const reviews = (s: Awaited<ReturnType<typeof exec>>) => s.history.filter((h) => h.id === "reliability_review").map((h) => String(h.output));

  it("an accepted disagreement reaches the real review and ends at docs", async () => {
    expectInPrompt();
    const s = await exec("issue-gitflow", { risky: [OK, OK], address: ["0|DISAGREE F1: the read has a timeout, so it cannot hang"] }, { realReview: true });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(END);
    expect(reviews(s)[0]).toContain("VERDICT: CHANGES");
    expect(reviews(s)[1]).toContain("VERDICT: APPROVE");
  });

  it("a reply that never reaches the review is caught", async () => {
    expectInPrompt();
    const s = await exec("issue-gitflow", { risky: [OK, OK, OK], address: ["0|fixed the hang", "0|fixed again"] }, { realReview: true });
    expect(reviews(s)[1]).toContain("the review prompt lacks: DISAGREE F1");
    expect(ids(s)).not.toContain("docs");
    expect(s.status).not.toBe("succeeded");
  });

  it("a finding repeated three times without a DISAGREE asks the owner about the rounds (#1896), not about the finding", async () => {
    const s = await exec("issue-gitflow", { risky: [OK, OK, OK], review: [HIGH, HIGH, HIGH], address: ["0|tried", "0|tried again"] });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^stopped at step "reliability_question"/);
    const saved: { question: { kind: string; id: string } } = JSON.parse(readFileSync(join(s.runDir, "reliability-findings.json"), "utf8"));
    expect(saved.question.kind).toBe("rounds");
    expect(saved.question.id).toMatch(/^r\d+-rounds$/);
  });

  it("a repeated disagreement is asked on the issue instead of failing, and the ledger shows it", async () => {
    const s = await exec("issue-gitflow", {
      risky: [OK, OK, OK],
      review: [HIGH, WRONG, HIGH],
      address: ["0|DISAGREE F1: a timeout covers it", "0|DISAGREE F1: still covered"],
    });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/stopped at step "reliability_question"/);
    expect(out(s, "risky_round")[1]).toContain("THE CODER DISAGREES WITH");
    expect(out(s, "risky_round")[1]).toContain("F1 (after round 1): a timeout covers it");
    expect(ids(s)).not.toContain("docs");
  });
});

// The owner is asked (#1810). The run stops at reliability_question; a reply or /defaults resumes it (gitflow takes its areas back
// first), the reread keeps the answer, and the review and the coder get it in their prompts.
describe.each(FLOWS)("%s: the owner answers the reliability question", (name) => {
  const WRONG = "0|[high] [changed] [reason wrong] (F1) src/a.ts:3 a hang; the timeout is never set\nSEVERITY: high\nVERDICT: CHANGES";
  const ANSWERS = { risky: [OK, OK, OK], review: [HIGH, WRONG, HIGH], address: ["0|DISAGREE F1: a timeout covers it", "0|DISAGREE F1: still covered"], claim: [] };
  const more = (queueName: string, lines: string[]) => appendFileSync(join(tmp, `q-${queueName}`), lines.map((l) => `${l.replaceAll("\n", "\\n")}\n`).join(""));
  const resume = (runId: string) => resumeRun({ runId, runsDir: join(tmp, "runs"), claudeBin });
  const comments = () => [...readFileSync(join(tmp, "gh.log"), "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => m[2] ?? "");
  /** The prompts of the real review and coder steps, rendered with what the run holds. */
  const prompts = (s: Awaited<ReturnType<typeof exec>>) => {
    const steps = Object.fromEntries(s.history.map((h) => [h.id.split("/").at(-1), { output: h.output }]));
    const flow = load(name);
    const text = (id: string) => {
      const prompt = (flow.steps.find((x) => x.id === id) as ClaudeStep).prompt;
      const vars = Object.fromEntries(placeholders(prompt).filter((p) => p.startsWith("vars.")).map((p) => [p.slice(5), ""]));
      return render(prompt, { steps, vars: { ...vars, github_repo: "o/r", develop_branch: "develop" } });
    };
    return { review: text("reliability_review"), coder: text("address_reliability") };
  };
  const gate = name === "issue-gitflow" ? ["claim_areas"] : [];

  async function asked() {
    const s = await exec(name, ANSWERS);
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/stopped at step "reliability_question"/);
    expect(asksQuestions(s)).toBe(true);
    expect(questionsOf(slimRunOf(s))).toContain("**Q1.");
    expect(comments()).toHaveLength(1);
    expect(existsSync(join(s.runDir, "reliability-asked"))).toBe(true);
    expect(ids(s).at(-1)).toBe("reliability_question");
    return s;
  }

  it("B — keep it: the review leaves the finding out and the run goes on to docs", async () => {
    const s = await asked();
    ownerReply("B — keep it");
    more("claim", ["ok"]);
    more("review", [APPROVE]);
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    expect(ids(r).slice(ids(s).length)).toEqual([...gate, "reliability_reread", "reliability_review", "risky_approve", "docs"]);
    expect(existsSync(join(r.runDir, "reliability-asked"))).toBe(false);
    const p = prompts(r);
    expect(p.review).toContain("B — keep it");
    expect(p.coder).toContain("B — keep it");
    expect(comments()).toHaveLength(1);
  });

  it("/defaults: recommendation A, the coder is told to fix it and the loop gets fresh fix rounds", async () => {
    const s = await asked();
    ownerReply("/defaults");
    more("claim", ["ok"]);
    more("review", [HIGH, APPROVE]);
    more("risky", [OK]);
    more("address", ["0|fixed F1"]);
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    // F1 was asked once: it is not asked again, the coder fixes it in a fresh round, and the review then approves
    expect(ids(r).slice(ids(s).length)).toEqual([...gate, "reliability_reread","reliability_review", "reliability_question", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve", "docs"]);
    const p = prompts(r);
    expect(p.review).toContain("/defaults");
    expect(p.coder).toContain("/defaults");
    expect(p.coder).toContain("DISAGREE line for it again");
    expect(p.coder).toContain("A — fix it");
    expect(comments()).toHaveLength(1);
  });
});

describe("issue-gitflow: the areas are taken back before the question is read", () => {
  it("an area that is not free stops at wait_for_area without asking anything; the next resume goes on to the reread", async () => {
    const answers = { risky: [OK, OK, OK], review: [HIGH, "0|[high] [changed] [reason wrong] (F1) src/a.ts:3 a hang\nVERDICT: CHANGES", HIGH], address: ["0|DISAGREE F1: a", "0|DISAGREE F1: b"], claim: [] };
    const s = await exec("issue-gitflow", answers);
    expect(s.status).toBe("stopped");
    const queueMore = (q: string, lines: string[]) => appendFileSync(join(tmp, `q-${q}`), lines.map((l) => `${l}\n`).join(""));
    queueMore("claim", ["wait", "ok"]);
    queueMore("review", [APPROVE.replaceAll("\n", "\\n")]);
    ownerReply("B — keep it");
    const waiting = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin });
    expect(waiting.status).toBe("stopped");
    expect(waiting.reason).toMatch(/stopped at step "wait_for_area"/);
    expect(asksQuestions(waiting)).toBe(false);
    expect(existsSync(join(waiting.runDir, "reliability-asked"))).toBe(true);
    const done = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin });
    expect(done.status).toBe("succeeded");
    expect(ids(done).slice(-5)).toEqual(["claim_areas", "reliability_reread", "reliability_review", "risky_approve", "docs"]);
    expect(ids(done)).toContain("wait_for_area");
  });

  it("a gitflow flow that lists its steps keeps wait_for_area as a step of the shipped flow", () => {
    expect((load("issue-gitflow").steps.find((x) => x.id === "wait_for_area") as ShellStep).resume_from).toBe("claim_areas");
  });
});
