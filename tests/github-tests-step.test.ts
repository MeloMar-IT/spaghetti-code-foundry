import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// A test step reads the answer that the trusted helper (tools/github-ci.mjs) wrote into the run folder: passed on GitHub means
// no local test run, failed means the report is the result, no answer (or another commit) means the tests run here.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

describe("test steps read the answer of GitHub", () => {
  let tmp: string, work: string, runDir: string, sentinel: string, sha: string;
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
    const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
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

  it.each(["baseline_tests", "run_tests"])("%s: failed on GitHub fails with the report and runs no test here", async (id) => {
    answer({ status: "failed", report: "FAIL tests/a.test.ts > adds" });
    const r = await step(id);
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("FAIL tests/a.test.ts > adds");
    expect(existsSync(sentinel)).toBe(false);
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
