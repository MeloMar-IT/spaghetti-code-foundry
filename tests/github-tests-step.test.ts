import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { readBaseStop } from "../src/red-base.js";

// A test step reads the answer that the trusted helper (tools/github-ci.mjs) wrote into the run folder: passed on GitHub means
// no local test run, failed means the report is the result, no answer (or another commit) means the tests run here.
// test-budget: each case runs one real shell step (git and several node tools); 70 s on a machine with a load average over 35.
// The chain case also runs a real vitest twice (the step runs a failing test command once more).
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
// Below the timeout of the test, so a step that hangs ends before vitest gives up on it.
const STEP_MS = 100_000;

/** Ends the shell work of a test before its folder goes: cancel, wait for every step, then remove. */
async function stopThenRemove(stop: AbortController, running: Promise<unknown>[], remove: () => void): Promise<void> {
  stop.abort();
  await Promise.allSettled(running);
  remove();
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("test steps read the answer of GitHub", { timeout: 120_000 }, () => {
  let tmp: string, work: string, runDir: string, sentinel: string, sha: string;
  let stop: AbortController, running: Promise<unknown>[];
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const step = (stepId: string, vars: Record<string, string> = {}, more: { timeoutMs?: number; env?: Record<string, string | undefined> } = {}) => {
    const run = runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(tmp, "locks"),
      vars: { develop_branch: "develop", github_repo: "acme/app", issue: "6", reuse_test_results: "no", quick_test_cmd: "", test_slots: "0", test_cmd: `touch "${sentinel}"`, ...vars },
      signal: stop.signal, timeoutMs: STEP_MS, ...more,
    });
    running.push(run);
    return run;
  };
  const removeTmp = () => rmSync(tmp, { recursive: true, force: true });
  const answer = (a: object) => writeFileSync(join(runDir, "github-tests.json"), JSON.stringify({ sha, ...a }));

  beforeEach(() => {
    stop = new AbortController();
    running = [];
    tmp = mkdtempSync(join(tmpdir(), "ghstep-"));
    work = join(tmp, "work"); runDir = join(tmp, "runs", "r1"); sentinel = join(tmp, "ran");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(work);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    writeFileSync(join(work, "a.txt"), "a\n"); git("add", "."); git("commit", "-qm", "start");
    sha = git("rev-parse", "HEAD");
  });
  afterEach(() => stopThenRemove(stop, running, removeTmp));

  it("cleanup cancels a running step, and its child is gone before the folder is removed", async () => {
    const pidFile = join(tmp, "child.pid");
    const run = step("run_tests", { test_cmd: `sleep 90 & echo $! > "${pidFile}"; wait` });
    await vi.waitFor(() => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+\n/), { timeout: 60_000, interval: 50 });
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(alive(pid)).toBe(true);
    let aliveAtRemove: boolean | undefined;
    await stopThenRemove(stop, running, () => {
      aliveAtRemove = alive(pid);
      removeTmp();
    });
    expect(aliveAtRemove).toBe(false);
    expect((await run).cancelled).toBe(true);
  });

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

  // The real chain: red on GitHub, a real vitest run through the configured command, its report, the red-branch reader.
  it("baseline_tests: failed on GitHub, a real failing vitest test is named and reaches the red-branch record", { timeout: 180_000 }, async () => {
    const NAME = "tests/a.test.js.group > fails";
    mkdirSync(join(work, "tests"));
    // The repository's own reporter setting, read from the environment of the run.
    writeFileSync(join(work, "vitest.config.mjs"), `import { reportOptions } from ${JSON.stringify(resolve("vitest.config.ts"))};\nexport default { test: { globals: true, include: ["tests/*.test.js"], ...reportOptions(process.env) } };\n`);
    writeFileSync(join(work, "tests", "a.test.js"), 'describe("group", () => {\n  it("fails", () => { expect(1).toBe(2); });\n  it("works", () => { expect(1).toBe(1); });\n});\n');
    // The report and vitest's cache must not make the tree dirty.
    writeFileSync(join(work, ".git", "info", "exclude"), ".test-reports/\nnode_modules/\n");
    git("add", "."); git("commit", "-qm", "a failing test");
    sha = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    writeFileSync(join(runDir, "issue-body.md"), "Add a button.\n");
    answer({ status: "failed", report: "FAIL tests/a.test.js > group > fails" });

    // The vitest that runs this file must not pass its own settings on to the one in the step.
    const env = Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith("VITEST")).map((k) => [k, undefined]));
    const test_cmd = `"${process.execPath}" "${resolve("node_modules/vitest/vitest.mjs")}" run --root . --config vitest.config.mjs`;
    const r = await step("baseline_tests", { test_cmd }, { env, timeoutMs: 150_000 });

    expect(r.exitCode, r.output).not.toBe(0);
    expect(r.output).toContain("failed on GitHub before any change — running the tests here");
    expect(r.output).toContain("BASELINE: stopped — the issue names no failing tests to fix");
    expect(r.output).toContain(NAME);
    expect(r.output).not.toContain("could not be named");
    const record = (id: string): StepRecord => ({ id, type: "shell", visit: 1, ok: false, output: r.output, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 0, logFile: `${id}.log` });
    const summary: RunSummary = {
      runId: "r1", flow: flow.name, flowDef: flow, task: "t", vars: { issue: "6" }, repo: work, status: "failed", runDir,
      startedAt: "2026-01-01T00:00:00.000Z", totalCostUsd: 0,
      history: [record("baseline_tests"), record("baseline_failed")],
      state: { next: "baseline_failed", steps: {}, visits: {} },
    };
    const red = readBaseStop(summary);
    expect(red, r.output).toMatchObject({ issue: 6, branch: "develop", commit: sha, clean: true, failing: [NAME] });
    expect(red?.assertions[0]?.test).toBe(NAME);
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
