import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";

// Executed routes of the risky-area segment. The steps carry the real control fields of the generated flows (routes, on_success,
// on_failure, jump_only, max_visits) and the real risky_round script; the checks and the agents are stubs that read their answers
// from a queue file ("<exit code>|<output>" per line). The real risky_check script is tested on its own (risky-flow-steps.test.ts).
const FLOWS = ["issue-gitflow", "issue-code-daily", "issue-deliver"];
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "risky-routes-"));
  mkdirSync(join(tmp, "repo"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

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

/** The segment from risky_check to docs of a real flow, with stubs in place of the checks and the agents. */
function segment(name: string, answers: { risky: string[]; review?: string[]; tests?: string[]; address?: string[] }): Flow {
  const flow = load(name);
  const real = (id: string) => flow.steps.find((s) => s.id === id)! as unknown as Record<string, unknown>;
  const stub = (id: string, run: string): Step => ({ id, type: "shell", run, ...Object.fromEntries(CONTROL.filter((k) => real(id)[k] !== undefined).map((k) => [k, real(id)[k]])) }) as Step;
  // issue-gitflow (#1755): the story's own passes go to the list; a recheck (the file risky-return, written by the steps that ask for
  // one) keeps this loop, and that is what these cases drive. The real risky_collect decides there.
  const collect = flow.steps.filter((s) => s.id === "risky_collect");
  const steps: Step[] = [
    { id: "start", type: "shell", run: collect.length ? 'echo start; echo final_guard > "{{run.dir}}/risky-return"' : "echo start", on_success: "risky_check" } as Step,
    stub("risky_check", queue("risky", answers.risky, true)),
    flow.steps.find((s) => s.id === "risky_round")!,
    stub("reliability_review", queue("review", answers.review ?? [])),
    ...collect,
    stub("fix_chain", "echo fixed chain"),
    stub("address_reliability", answers.address ? queue("address", answers.address) : "echo addressed review"),
    stub("run_tests_3", queue("tests", answers.tests ?? Array(9).fill("0|tests pass"))),
    stub("fix_tests_3", "echo fixed tests"),
    // The real one records the approval in a git repository and goes back to where a recheck came from (risky-recheck-flow.test.ts).
    stub("risky_approve", "echo 'NEXT: docs'"),
    { id: "docs", type: "shell", run: "echo docs" } as Step,
  ];
  return { ...flow, steps, workspace: "inplace" } as Flow;
}

const exec = (name: string, answers: Parameters<typeof segment>[1]) => runFlow(segment(name, answers), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin });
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
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve", "docs"]);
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
    expect(ids(s)).toEqual(["start", "risky_check", "reliability_review", "risky_round", "address_reliability", "run_tests_3", "risky_check", "risky_approve", "docs"]);
  });

  it("a review without APPROVE and without a finding is not a pass either", async () => {
    const s = await exec(name, { risky: [OK, NONE], review: ["0|nothing sure\nVERDICT: CHANGES"] });
    expect(ids(s)).toContain("address_reliability");
    expect(ids(s).slice(0, 5)).toEqual(["start", "risky_check", "reliability_review", "risky_round", "address_reliability"]);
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

  it.each([
    ["two chain rounds", [missing, missing, missing], []],
    ["a chain round and a review round", [missing, OK, OK], [HIGH, HIGH]],
    ["a review round and a chain round", [OK, missing, OK], [HIGH, HIGH]],
    ["two review rounds", [OK, OK, OK], [HIGH, HIGH, HIGH]],
  ])("a third fix round fails the run: %s", async (_n, risky, review) => {
    const s = await exec(name, { risky, review });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
    expect(ids(s)).not.toContain("docs");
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
  const END = ["start", "risky_check", "reliability_review", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve", "docs"];

  it("agreement: the coder fixes it and the review approves", async () => {
    const s = await exec("issue-gitflow", { risky: [OK, OK], review: [HIGH, APPROVE], address: ["0|fixed the hang"] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(END);
    expect(out(s, "risky_round")[0]).toContain("F1: [high] [changed] src/a.ts:3 a hang");
  });

  it("an accepted disagreement ends at docs", async () => {
    const s = await exec("issue-gitflow", { risky: [OK, OK], review: [HIGH, APPROVE], address: ["0|DISAGREE F1: the read has a timeout, so it cannot hang"] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(END);
  });

  it("a finding repeated three times without a DISAGREE fails at risky_round", async () => {
    const s = await exec("issue-gitflow", { risky: [OK, OK, OK], review: [HIGH, HIGH, HIGH], address: ["0|tried", "0|tried again"] });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
  });

  it("a repeated disagreement fails at risky_round, and the ledger shows it", async () => {
    const s = await exec("issue-gitflow", {
      risky: [OK, OK, OK],
      review: [HIGH, WRONG, HIGH],
      address: ["0|DISAGREE F1: a timeout covers it", "0|DISAGREE F1: still covered"],
    });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
    expect(out(s, "risky_round")[1]).toContain("THE CODER DISAGREES WITH");
    expect(out(s, "risky_round")[1]).toContain("F1 (after round 1): a timeout covers it");
    expect(ids(s)).not.toContain("docs");
  });
});
