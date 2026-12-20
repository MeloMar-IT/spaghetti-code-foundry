// The step decisions of the chain after a branch stayed red (#1580, from postmortem #1578), starting from the JUnit report
// this repository's own vitest setting writes, so test names have vitest's form ("tests/x.test.ts.suite > test"): two stops
// at the baseline → red state and fix story → a running story stopped by the red base; a flaky test that clears the red
// state; a fix that does not fix. The same chain with real flow runs, the merge and the incident is in
// red-branch-vitest-run.test.ts.
// The steps are the real shell steps of issue-gitflow, run alone, so the engine gives them their environment (also
// FACTORY_RED_BASE). The watcher reads the head of develop from the fake remote. No flow run and no vitest process: the
// test command of the steps copies a report that the reporter wrote in this process.
// test-budget: each case runs up to four real flow steps, and each step starts its own shell and node/git processes; the
// reports, the fake gh and the seed remote are built once per file, only the per-case remote copy and clone are repeated.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { saveRun } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { FlowSchema } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { liveReds, readRed, redFile } from "../src/red-base.js";
import { claudeBin, fakeGithub, flowPath } from "./helpers/fake-github.js";
import { copyReport, NAME, testCmd, writeReport } from "./helpers/vitest-report.js";

const REPO = "acme/app";

describe("the red branch chain, from this repository's own vitest report", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let w: Watcher;
  let work: string;
  let reports: { fail: string; pass: string };
  let stepNo: number;
  let caseNo = 0;
  let seedRemote: string;
  let savedTmp: string | undefined;
  let scratch: string;
  let caseDir: string;
  const flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
  const cfg = (): Config => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency: 0 });
  // Each case has its own folder: its remote, its clone, its runs and its state file. The step harness looks for
  // red-base.json next to the run folder it is given, the server next to the runs folder: both are the same file.
  const data = () => caseDir;
  const runsDir = () => join(data(), "runs");
  const git = (...a: string[]) => execFileSync("git", a, { cwd: work, encoding: "utf8", stdio: "pipe" }).trim();

  // Once for the file: the fake gh, the two JUnit reports and a seed remote with develop (copied for every case).
  beforeAll(async () => {
    // The flow's git wrapper refuses a folder outside the workspace, so the scratch folder is inside it (git-ignored).
    savedTmp = process.env.TMPDIR;
    // Its own folder per invocation: two test runs in one checkout must not delete each other's files.
    mkdirSync(join(process.cwd(), ".test-reports"), { recursive: true });
    scratch = mkdtempSync(join(process.cwd(), ".test-reports", "red-branch-vitest-chain-"));
    process.env.TMPDIR = scratch;
    gh = fakeGithub(); // its restore() (afterAll) undoes the variables below
    process.env.FACTORY_HOME = join(gh.tmp, "home");
    process.env.FACTORY_NO_NOTIFY = "1";
    process.env.FAKE_GH_REF_FROM_REMOTE = "1";
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
    reports = { fail: await writeReport(join(gh.tmp, "report-fail"), "fail"), pass: await writeReport(join(gh.tmp, "report-pass"), "pass") };
    const seedWork = join(gh.tmp, "seed-work");
    execFileSync("git", ["clone", "-q", gh.remote, seedWork], { stdio: "pipe" });
    execFileSync("git", ["checkout", "-q", "-b", "develop"], { cwd: seedWork, stdio: "pipe" });
    writeFileSync(join(seedWork, ".gitignore"), ".test-reports/\n");
    execFileSync("git", ["add", "-A"], { cwd: seedWork, stdio: "pipe" });
    execFileSync("git", ["commit", "-qm", "change .gitignore"], { cwd: seedWork, stdio: "pipe" });
    execFileSync("git", ["push", "-q", "origin", "develop"], { cwd: seedWork, stdio: "pipe" });
    seedRemote = join(gh.tmp, "seed.git");
    cpSync(gh.remote, seedRemote, { recursive: true });
  });

  beforeEach(() => {
    caseNo++;
    caseDir = join(gh.tmp, `case-${caseNo}`);
    mkdirSync(runsDir(), { recursive: true });
    // Per case: a copy of the seed remote, so one case's pushes do not reach the next one.
    const remote = join(caseDir, "remote.git");
    process.env.FAKE_GH_REMOTE = remote;
    cpSync(seedRemote, remote, { recursive: true });
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 5, title: "issue 5", createdAt: "2026-01-05T00:00:00Z", labels: [{ name: "claude-factory" }] }]);
    // The fake gh keeps its issues, labels, log and the Foundry's own state in the shared folders: clear them per case.
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    const home = join(gh.tmp, "home");
    rmSync(join(home, "status-comments.json"), { force: true });
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    resetIssueListReads();
    work = join(caseDir, "work");
    execFileSync("git", ["clone", "-q", remote, work], { stdio: "pipe" });
    git("checkout", "-q", "develop");
    stepNo = 0;
    scheduler = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    w = new Watcher(WatcherSchema.parse({
      id: "w", github_repo: REPO, flow: "issue-gitflow", max_per_tick: 5, vars: { test_cmd: "true" },
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  });

  afterEach(() => {
    w.stop(true);
    scheduler.close();
  });

  afterAll(() => {
    gh.restore(); // also restores the environment as fakeGithub saw it, so TMPDIR is put back below
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    rmSync(scratch, { recursive: true, force: true });
  });

  const newRunDir = (issue: string, body: string) => {
    const dir = join(data(), `step-${++stepNo}-${issue}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "issue-body.md"), body);
    return dir;
  };
  /** One shell step of issue-gitflow, with the environment the engine gives it. */
  const step = (stepId: string, runDir: string, issue: string, cmd = testCmd(reports.fail, reports.pass), env: Record<string, string | undefined> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, config: cfg(), timeoutMs: 45_000,
      vars: {
        github_repo: REPO, issue, test_cmd: cmd, quick_test_cmd: "off", static_check_cmd: "off", docs_required: "",
        github_tests: "no", reuse_test_results: "no", test_slots: "0", test_lanes: "no", test_sizes: "no", test_activity: "no",
      },
      env: { HOME: process.env.FACTORY_HOME, ...env },
    });

  /** A story run as the watcher finds it: it ended at the baseline (failed) or passed it (green). */
  const save = (issue: string, runDir: string, output: string, ok: boolean) => {
    const dir = join(runsDir(), `r${stepNo}-${issue}`);
    cpSync(runDir, dir, { recursive: true });
    const record = (id: string, good: boolean, text: string) =>
      ({ id, ok: good, type: "shell" as const, visit: 1, output: text, startedAt: new Date().toISOString(), durationMs: 0, logFile: `${id}.log` });
    saveRun({
      runId: `r${stepNo}-${issue}`, flow: "issue-gitflow", flowDef: FlowSchema.parse({ name: "issue-gitflow", steps: [{ id: "baseline_failed", type: "shell", run: "false" }] }), task: "t",
      vars: { github_repo: REPO, issue }, repo: gh.tmp, status: ok ? "succeeded" : "failed", runDir: dir,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0,
      history: [record("baseline_tests", ok, output), ...(ok ? [] : [record("baseline_failed", false, "")])],
      state: { next: "baseline_failed", steps: {}, visits: {} },
    });
  };

  const tick = async (label: string) => {
    await w.tick();
    expect(w.status.lastError, `${label}: the watcher check ends without an error`).toBeUndefined();
  };
  const red = () => readRed(redFile(runsDir()), REPO, "develop");
  const redHolds = () => (w.status.holds ?? []).filter((h) => h.next.kind === "red_base").map((h) => h.issue);
  const queued = () => scheduler.queue().pending.map((p) => p.issue);

  /** Steps 1 and 2: two stories stop at the baseline; the watcher records the red state and files the fix story. */
  const turnRed = async () => {
    const commit = git("rev-parse", "HEAD");
    for (const issue of ["3", "4"]) {
      const dir = newRunDir(issue, "Please fix the parser.\n");
      const r = await step("baseline_tests", dir, issue);
      expect(r.ok, `step 1: the baseline step of issue ${issue} stops`).toBe(false);
      expect(r.output, `step 1: the baseline step of issue ${issue} says why`).toContain("BASELINE: stopped — the issue names no failing tests to fix");
      expect(r.output, `step 1: the baseline step of issue ${issue} names the vitest test`).toContain(NAME);
      expect(r.runFiles, `step 1: the baseline step of issue ${issue} writes its stop file`).toContain("baseline-stop.json");
      save(issue, dir, r.output, false);
    }
    await tick("step 2");
    expect(red()?.commit, "step 2: develop is red at its head").toBe(commit);
    expect(red()?.held, "step 2: the branch is held").toBe(true);
    const fixes = gh.createdBodies().filter((b) => b.title.startsWith("Fix the failing tests on develop"));
    expect(fixes.map((f) => f.title), "step 2: one fix story is created").toEqual([`Fix the failing tests on develop (${commit.slice(0, 7)})`]);
    expect(fixes[0]?.body, "step 2: the fix story lists the vitest test name").toContain(`## Failing tests to fix\n\n- \`${NAME}\``);
    const fix = String(red()?.fix?.issue);
    expect(queued(), "step 2: only the fix story is queued").toEqual([fix]);
    expect(redHolds(), "step 2: story 5 is held for the red base").toEqual([5]);
    return { commit, fix, body: `${fixes[0]?.body}\n` };
  };

  /** The fix run's baseline: it gets past the red base and the failing tests, because its body names them. */
  const fixBaseline = async (fix: string, body: string) => {
    const dir = newRunDir(fix, body);
    const r = await step("baseline_tests", dir, fix);
    expect(r.output, "step 4: the fix run's baseline goes on").toContain("BASELINE: going on");
    expect(r.output, "step 4: it names the vitest test").toContain(NAME);
    expect(r.ok, "step 4: the baseline step of the fix run succeeds").toBe(true);
    expect(r.runFiles, "step 4: it keeps the red baseline for the verify step").toContain("baseline-red.json");
    return dir;
  };

  /** The flow's guard after the change sends a run with a red baseline to the verify step, which then runs. */
  const verify = async (dir: string, fix: string) => {
    const guard = await step("final_guard", dir, fix);
    expect(guard.ok, `step 5: the guard after the change passes: ${guard.output}`).toBe(true);
    const route = flow.steps.find((s) => s.id === "final_guard")?.routes?.find((x) => new RegExp(x.if, "m").test(guard.output));
    expect(route?.goto, "step 5: the flow sends the fix run to the verify step").toBe("fixed_tests");
    return step("fixed_tests", dir, fix);
  };

  it("a story already running when develop turns red: the engine's FACTORY_RED_BASE stops it before its tests, and the red state stays", async () => {
    const { commit } = await turnRed();

    const late = newRunDir("5", "Add a button.\n");
    const gate = await step("baseline_tests", late, "5");
    expect(gate.output, "step 3: the engine tells the baseline step that develop is red").toContain("BASELINE: stopped — develop has failing tests");
    expect(gate.output, "step 3: the tests do not run").not.toContain("=== summary ===");
    const unwired = await step("baseline_tests", newRunDir("5", "Add a button.\n"), "5", undefined, { FACTORY_RED_BASE: undefined });
    expect(unwired.output, "step 3: without that variable the step would run the tests (the check above tests the wiring)").toContain("=== summary ===");
    save("5", late, gate.output, false);
    await tick("step 4");
    expect(red()?.commit, "step 4: a gate stop leaves the red state at its commit").toBe(commit);
    expect(red()?.failing, "step 4: a gate stop leaves the failing tests").toEqual([NAME]);
    expect(redHolds(), "step 4: story 5 stays held").toEqual([5]);
  });

  it("a flaky test: the fix run finds the named test green, which clears the red state on the same commit and starts the held story", async () => {
    const { commit, fix, body } = await turnRed();

    const dir = newRunDir(fix, body);
    const r = await step("baseline_tests", dir, fix, copyReport(reports.pass));
    expect(r.ok, "step 3: the baseline step of the fix run passes").toBe(true);
    expect(r.output, "step 3: it says the named test already passes").toContain("BASELINE: green — the tests this issue names as failing already pass");
    expect(r.output, "step 3: it names the vitest test").toContain(NAME);
    expect(r.output.trimEnd().split("\n").at(-1), "step 3: the last line reports a clean green base").toMatch(new RegExp(`^BASE_GREEN: develop ${commit} \\S+$`));
    save(fix, dir, r.output, true);

    await tick("step 4");
    expect(red()?.cleared, "step 4: the green baseline clears the red state").toBeTruthy();
    expect(red()?.moved, "step 4: on the same commit").toBeUndefined();
    expect(liveReds(redFile(runsDir())), "step 4: nothing is live red").toEqual([]);
    expect(redHolds(), "step 4: no story is held any more").toEqual([]);
    expect(queued(), "step 4: the held story is queued").toContain("5");
  });

  it("failure path: the named test still fails after the change, so verify stops and the base stays red", async () => {
    const { fix, body } = await turnRed();
    const dir = await fixBaseline(fix, body);

    writeFileSync(join(work, "other.txt"), "not the fix\n");
    const verified = await verify(dir, fix);
    expect(verified.ok, "step 5: the verify step fails").toBe(false);
    expect(verified.output, "step 5: it says the tests are not fixed").toContain("FIXED TESTS: not yet");
    expect(verified.output, "step 5: it names the vitest test").toContain(NAME);

    await tick("step 6");
    expect(red()?.held, "step 6: the base stays red").toBe(true);
    expect(red()?.cleared, "step 6: nothing cleared it").toBeUndefined();
    expect(redHolds(), "step 6: story 5 stays held").toEqual([5]);
  });
});
