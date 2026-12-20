import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// A test step reads the answer that the trusted helper (tools/github-ci.mjs) wrote into the run folder: passed on GitHub means
// no local test run, failed means the report is the result, no answer (or another commit) means the tests run here.
// test-budget: each case runs one real shell step (git and several node tools); 70 s on a machine with a load average over 35.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

describe("test steps read the answer of GitHub", () => {
  let tmp: string, work: string, runDir: string, sentinel: string, sha: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const step = (stepId: string, vars: Record<string, string> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(tmp, "locks"),
      vars: { develop_branch: "develop", github_repo: "acme/app", issue: "6", reuse_test_results: "no", quick_test_cmd: "", test_slots: "0", test_cmd: `touch "${sentinel}"`, ...vars },
    });
  const answer = (a: object) => writeFileSync(join(runDir, "github-tests.json"), JSON.stringify({ sha, ...a }));

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ghstep-"));
    work = join(tmp, "work"); runDir = join(tmp, "runs", "r1"); sentinel = join(tmp, "ran");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(work);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    writeFileSync(join(work, "a.txt"), "a\n"); git("add", "."); git("commit", "-qm", "start");
    sha = git("rev-parse", "HEAD");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each(["baseline_tests", "run_tests", "test_develop"])("%s: passed on GitHub runs no test here", async (id) => {
    answer({ status: "passed", runs: [{ name: "Tests", conclusion: "success" }] });
    const r = await step(id);
    expect(r.output).toContain("passed on GitHub");
    expect(r.output).toContain("result: PASSED (on GitHub)");
    expect(existsSync(sentinel)).toBe(false);
    if (id === "test_develop") expect(readFileSync(join(runDir, "develop-tested"), "utf8").trim()).toBe(sha);
    else expect(r.exitCode, r.output).toBe(0);
  });

  it("run_tests: failed on GitHub fails with the report and runs no test here", async () => {
    answer({ status: "failed", report: "FAIL tests/a.test.ts > adds" });
    const r = await step("run_tests");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("FAIL tests/a.test.ts > adds");
    expect(existsSync(sentinel)).toBe(false);
  });

  // Before any change a red answer names no test, so the tests run here as well (#1650).
  it("baseline_tests: failed on GitHub and passing here passes", async () => {
    answer({ status: "failed", report: "FAIL tests/a.test.ts > adds" });
    const r = await step("baseline_tests");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("FAIL tests/a.test.ts > adds");
    expect(r.output).toContain("running the tests here");
    expect(existsSync(sentinel)).toBe(true);
  });

  it("baseline_tests: failed on GitHub and here names the failing test and records the red branch", async () => {
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    writeFileSync(join(work, ".git", "info", "exclude"), ".test-reports/\n");
    writeFileSync(join(tmp, "junit.xml"), '<testsuite name="tests/a.test.ts" tests="1" failures="1"><testcase classname="tests/a.test.ts" name="adds"><failure message="boom">boom</failure></testcase></testsuite>');
    writeFileSync(join(runDir, "issue-body.md"), "Add a button.\n");
    answer({ status: "failed", report: "FAIL tests/a.test.ts > adds" });
    const r = await step("baseline_tests", { test_cmd: `mkdir -p .test-reports && cp '${join(tmp, "junit.xml")}' .test-reports/junit.xml; exit 1` });
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("BASELINE: stopped — the issue names no failing tests to fix");
    expect(r.output).toContain("tests/a.test.ts.adds");
    expect(r.output).not.toContain("could not be named");
    expect(JSON.parse(readFileSync(join(runDir, "baseline-stop.json"), "utf8"))).toMatchObject({
      branch: "develop", commit: sha, failing: ["tests/a.test.ts.adds"], clean: true,
    });
  });

  it("baseline_main: failed on GitHub runs the tests here and records the tested commit", async () => {
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    answer({ status: "failed", report: "FAIL tests/a.test.ts > adds" });
    const r = await step("baseline_main", { main_branch: "main" });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("running the tests here");
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(join(runDir, "baseline-sha"), "utf8").trim()).toBe(sha);
  });

  it.each([
    ["no answer", { status: "none", reason: "no workflow" }],
    ["another commit", { sha: "0".repeat(40), status: "passed", runs: [] }],
  ])("runs the tests here for %s", async (_n, a) => {
    answer(a);
    const r = await step("run_tests");
    expect(r.exitCode, r.output).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
  });

  it("runs the tests here when there is no file at all", async () => {
    const r = await step("run_tests");
    expect(r.exitCode, r.output).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
  });

  it("a red baseline is compared with a local run, so the answer is not used", async () => {
    writeFileSync(join(runDir, "baseline-red.json"), JSON.stringify({ names: [] }));
    answer({ status: "passed", runs: [] });
    await step("run_tests");
    expect(existsSync(sentinel)).toBe(true);
  });

  it("the test steps of the built-in flows ask for GitHub, the others do not", () => {
    const flagged = flow.steps.filter((s) => s.type === "shell" && s.github_tests).map((s) => s.id);
    expect(flagged).toEqual(expect.arrayContaining(["baseline_tests", "run_tests", "pretest_tests", "test_develop"]));
    expect(flow.steps.find((s) => s.id === "push_develop")).not.toHaveProperty("github_tests");
  });
});

// Reads the flow files only: no repository and no process, so no setup in beforeEach.
describe("the baseline steps that ask GitHub run the tests here after a red answer", () => {
  it.each([
    ["issue-gitflow", ["baseline_tests", "baseline_main"]],
    ["issue-code-daily", ["baseline_tests"]],
  ])("%s: only the steps before any change run the tests here after a red answer", (name, baselines) => {
    const { steps } = parseFlow(readFileSync(resolve(`flows/${name}.yaml`), "utf8"));
    const asking = steps.flatMap((s) => (s.type === "shell" && s.run.includes('github-ci.mjs" verdict') ? [s] : []));
    const before = asking.filter((s) => s.run.includes('baseline-tests" red'));
    expect(before.map((s) => s.id)).toEqual(expect.arrayContaining(baselines));
    expect(asking.filter((s) => s.run.includes("gh_code=2; fi")).map((s) => s.id)).toEqual(before.map((s) => s.id));
    expect(asking.map((s) => s.id)).toContain("run_tests");
  });
});
