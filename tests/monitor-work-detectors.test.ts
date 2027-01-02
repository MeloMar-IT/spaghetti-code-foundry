// test-budget: one file for all work detectors; most of its time is compiling and loading the imported modules, not the tests.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parseFlow } from "../src/flow/load.js";
import { tmpdir } from "node:os";
import { invalidRepairClasses, isRepairClass, REPAIRS } from "../src/monitor/repairs.js";
import { join } from "node:path";
import { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { repairsSince } from "../src/monitor/repair-log.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, testLeftoversOf, type RunBrief, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { testRunsOf } from "../src/monitor/monitor.js";
import { withoutStoryRuns } from "../src/monitor/breaker.js";
import { buildHistory } from "../src/estimate.js";
import { runDetectors, type ActiveRun, type DetectorInput, type IssueListInput } from "../src/monitor/detectors.js";
import type { IssueRecord } from "../src/queue/issue-list.js";
import type { FindingInput } from "../src/monitor/findings.js";
import { ALL_DETECTORS, detectorInfo, WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { labelFor, lockedLabelFix } from "../src/queue/status-labels.js";
import { labelLies, labelNames, toHold, Watcher } from "../src/queue/watcher.js";
import { nextStep } from "../src/next-step.js";
import { stampHolds, waitStarts } from "../src/queue/wait-reason.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { confirmFindings } from "../tools/findings-list.mjs";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const withConfig = (patch: Record<string, unknown>) => ConfigSchema.parse({ monitor: patch }).monitor;

let n = 0;
const flowDef = (steps: object[] = [{ id: "build", type: "shell", run: "x", timeout_sec: 600 }], defaults: object = {}) => ({ name: "issue-gitflow", defaults, steps }) as never;
const rec = (over: Partial<StepRecord> = {}): StepRecord =>
  ({ id: "build", type: "shell", visit: 1, ok: true, output: "", startedAt: ago(MIN), durationMs: 1, logFile: "x", ...over }) as StepRecord;
const run = (over: Partial<RunSummary> = {}): RunSummary =>
  ({
    runId: `20261001-1200${String(++n).padStart(2, "0")}-abcd`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: ago(10 * MIN), finishedAt: ago(5 * MIN),
    vars: { github_repo: "acme/app", issue: String(n) }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir: "/tmp/none", flowDef: flowDef(), ...over,
  }) as unknown as RunSummary;

const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const find = (name: string, over: Partial<DetectorInput> = {}): FindingInput[] => WORK_DETECTORS.find((d) => d.name === name)!.run(input(over));

describe("stuck run", () => {
  /** A running run at step `build` (timeout 600 s) that wrote its last log line `quiet` ms ago. */
  const stuck = (quiet: number, over: Partial<RunSummary> = {}, flow = flowDef()): ActiveRun => ({
    run: run({ status: "running", finishedAt: undefined, startedAt: ago(10 * HOUR), stepStartedAt: ago(10 * HOUR), state: { next: "build", steps: {}, visits: {} }, flowDef: flow, ...over }),
    lastWrite: ago(quiet),
  });
  const limit = 10 * MIN + 10 * MIN; // timeout 600 s + 10 minutes

  it("is found at timeout + 11 minutes, not at + 10", () => {
    expect(find("stuck-run", { active: [stuck(limit)] })).toEqual([]);
    const f = find("stuck-run", { active: [stuck(limit + MIN)] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "major", fingerprint: "stuck-run|acme/app|issue-gitflow|build", about: "foundry", evidence: { steps: ["build"], flows: ["issue-gitflow"], counts: { runs: 1, quiet_minutes: 21 } } });
  });

  it("uses the flow's default timeout, the no-timeout limit and the config", () => {
    const dflt = flowDef([{ id: "build", type: "shell", run: "x" }], { timeout_sec: 1800 });
    expect(find("stuck-run", { active: [stuck(40 * MIN, {}, dflt)] })).toEqual([]);
    expect(find("stuck-run", { active: [stuck(41 * MIN, {}, dflt)] })).toHaveLength(1);
    const none = flowDef([{ id: "build", type: "shell", run: "x" }]);
    expect(find("stuck-run", { active: [stuck(130 * MIN, {}, none)] })).toEqual([]);
    expect(find("stuck-run", { active: [stuck(131 * MIN, {}, none)] })).toHaveLength(1);
    expect(find("stuck-run", { active: [stuck(131 * MIN, {}, none)], config: withConfig({ stuck_run: { no_timeout_minutes: 200 } }) })).toEqual([]);
    expect(find("stuck-run", { active: [stuck(limit + MIN)], config: withConfig({ stuck_run: { extra_minutes: 30 } }) })).toEqual([]);
  });

  it("uses the longest child of a parallel step", () => {
    const par = flowDef([
      { id: "both", type: "parallel", steps: ["a", "b"] },
      { id: "a", type: "shell", run: "x", timeout_sec: 600, jump_only: true },
      { id: "b", type: "shell", run: "x", timeout_sec: 3600, jump_only: true },
    ]);
    const at = (quiet: number) => stuck(quiet, { state: { next: "both", steps: {}, visits: {} } }, par);
    expect(find("stuck-run", { active: [at(60 * MIN + 10 * MIN)] })).toEqual([]);
    expect(find("stuck-run", { active: [at(60 * MIN + 11 * MIN)] })).toHaveLength(1);
  });

  it("lets an outside gate step stay quiet for its wait_sec (#1772), and finds it past that", () => {
    const gate = (outside: object) => flowDef([{ id: "gate", type: "approval", message: "m", timeout_sec: 600, outside }]);
    const at = (quiet: number, outside: object) => stuck(quiet, { state: { next: "gate", steps: {}, visits: {} } }, gate(outside));
    const own = { gate: "scanner", wait_for: "checks", wait_sec: 7200 };
    expect(find("stuck-run", { active: [at(120 * MIN + 10 * MIN, own)] })).toEqual([]);
    expect(find("stuck-run", { active: [at(120 * MIN + 11 * MIN, own)] })).toHaveLength(1);
    // without wait_sec the wait is 3600 s: quiet for longer than the ordinary 600 s timeout is still fine
    const dflt = { gate: "scanner", wait_for: "checks" };
    expect(find("stuck-run", { active: [at(60 * MIN + 10 * MIN, dflt)] })).toEqual([]);
    expect(find("stuck-run", { active: [at(60 * MIN + 11 * MIN, dflt)] })).toHaveLength(1);
  });

  it("leaves out a run whose step waits for a local model, not one that stopped waiting", () => {
    const modelWait = { step: "build", provider: "ollama", target: "claude:ollama:q", since: ago(5 * HOUR) };
    expect(find("stuck-run", { active: [stuck(5 * HOUR, { modelWait })] })).toEqual([]);
    expect(find("stuck-run", { active: [stuck(5 * HOUR)] })).toHaveLength(1);
  });

  it("is quiet when asleep, counts from the wake-up, and ignores runs that are not running", () => {
    const old = stuck(5 * HOUR);
    expect(find("stuck-run", { active: [old], asleep: true })).toEqual([]);
    expect(find("stuck-run", { active: [old], wokeAt: ago(MIN) })).toEqual([]);
    expect(find("stuck-run", { active: [old], wokeAt: ago(limit + MIN) })).toHaveLength(1);
    expect(find("stuck-run", { active: [stuck(5 * HOUR, { status: "waiting" })] })).toEqual([]);
  });

  it("is quiet for a run resumed a minute ago whose logs are a day old, and for a new run without a log", () => {
    const resumed = stuck(24 * HOUR, { resumeLog: [{ at: ago(MIN), from: "build" }], stepStartedAt: undefined, startedAt: ago(30 * HOUR) });
    expect(find("stuck-run", { active: [resumed] })).toEqual([]);
    const fresh = (since: number): ActiveRun => ({ run: run({ status: "running", startedAt: ago(since), state: { next: null, steps: {}, visits: {} }, flowDef: flowDef([{ id: "build", type: "shell", run: "x" }]) }) });
    expect(find("stuck-run", { active: [fresh(100 * MIN)] })).toEqual([]);
    expect(find("stuck-run", { active: [fresh(131 * MIN)] })).toHaveLength(1);
  });

  it("does not judge a flow step, or a parallel step with a flow child", () => {
    const sub = flowDef([{ id: "build", type: "flow", flow: "x" }]);
    expect(find("stuck-run", { active: [stuck(5 * HOUR, {}, sub)] })).toEqual([]);
    const par = flowDef([{ id: "both", type: "parallel", steps: ["a", "b"] }, { id: "a", type: "shell", run: "x", jump_only: true }, { id: "b", type: "flow", flow: "x", jump_only: true }]);
    expect(find("stuck-run", { active: [stuck(5 * HOUR, { state: { next: "both", steps: {}, visits: {} } }, par)] })).toEqual([]);
  });

  it("keeps the same flow and step in two repositories apart", () => {
    const other = stuck(3 * HOUR, { vars: { github_repo: "acme/other", issue: "9" } });
    const f = find("stuck-run", { active: [stuck(3 * HOUR), other] });
    expect(f.map((x) => x.repo).sort()).toEqual(["acme/app", "acme/other"]);
  });

  it("gives one finding for two runs at one step, and shows no run id", () => {
    const f = find("stuck-run", { active: [stuck(3 * HOUR), stuck(4 * HOUR)] });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toMatchObject({ runs: 2 });
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });
});

describe("same step failing", () => {
  const steps = [{ id: "baseline_tests", type: "shell", run: "x", on_failure: "baseline_failed" }, { id: "baseline_failed", type: "shell", run: "x" }, { id: "build", type: "shell", run: "x" }];
  const failedAt = (step: string, issue: string, over: Partial<RunSummary> = {}) =>
    run({ reason: `step "${step}" failed: boom`, vars: { github_repo: "acme/app", issue }, flowDef: flowDef(steps), history: [rec({ id: step, ok: false, error: "boom" })], ...over });

  describe("a wait for the merge turn of develop (#1878)", () => {
    const wait = (issue: string, output: string, step = "wait_develop") =>
      run({ reason: `step "${step}" failed: exit 1`, vars: { github_repo: "acme/app", issue }, flowDef: flowDef([{ id: step, type: "shell", run: "x" }]), history: [rec({ id: step, ok: false, error: "exit 1", output })] });
    const timeout = "TIMEOUT: waiting for run 20261001-110000-aaaa (@develop)\ndevelop stayed locked for 8 hours";

    it("does not count a TIMEOUT of the develop lock", () => {
      expect(find("same-step-failing", { runs: ["1", "2", "3"].map((i) => wait(i, timeout)) })).toEqual([]);
    });

    it("still counts a failure of wait_develop without a TIMEOUT line, and the same output at another step", () => {
      const plain = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => wait(i, "could not take the merge turn of develop")) });
      expect(plain.map((x) => x.fingerprint)).toEqual(["same-step-failing|acme/app|issue-gitflow|wait_develop"]);
      const other = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => wait(i, timeout, "build")) });
      expect(other).toHaveLength(1);
    });

    it("counts only the issues that are not timeouts", () => {
      expect(find("same-step-failing", { runs: [wait("1", timeout), wait("2", timeout), wait("3", "boom")] })).toEqual([]);
    });
  });

  describe("error lines of the step's output", () => {
    const withOutput = (type: string, output: string, issue: string) =>
      run({ reason: 'step "build" failed: exit code 1', vars: { github_repo: "acme/app", issue }, flowDef: flowDef(steps), history: [rec({ id: "build", type: type as never, ok: false, error: "exit code 1", output })] });
    const out = "ok\nAssertionError: expected 2 to be 3\nnoise\n";

    it("adds them after the first error line of a shell step; the fingerprint does not change", () => {
      const f = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => withOutput("shell", out, i)) });
      expect(f[0]!.evidence.lines).toEqual(["exit code 1", "AssertionError: expected 2 to be 3"]);
      const plain = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => withOutput("shell", "", i)) });
      expect(plain[0]!.evidence.lines).toEqual(["exit code 1"]);
      expect(plain[0]!.fingerprint).toBe(f[0]!.fingerprint);
    });

    it("never takes the output of an agent step", () => {
      const f = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => withOutput("claude", out, i)) });
      expect(f[0]!.evidence.lines).toEqual(["exit code 1"]);
    });
  });

  it("finds 3 issues, not 2, and not 3 runs of one issue", () => {
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "2")] })).toEqual([]);
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "1"), failedAt("build", "1")] })).toEqual([]);
    const f = find("same-step-failing", { runs: ["1", "2", "3"].map((i) => failedAt("build", i)) });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "major", about: "project", repo: "acme/app", fingerprint: "same-step-failing|acme/app|issue-gitflow|build", evidence: { counts: { issues: 3, runs: 3 }, steps: ["build"], lines: ["boom"] } });
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("keeps another repository, flow or step apart, and ignores runs outside the window", () => {
    const other = (over: Partial<RunSummary>, i: string) => failedAt("build", i, over);
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "2"), other({ vars: { github_repo: "acme/other", issue: "3" } }, "3")] })).toEqual([]);
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "2"), other({ flow: "other-flow" }, "3")] })).toEqual([]);
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "2"), failedAt("baseline_tests", "3")] })).toEqual([]);
    expect(find("same-step-failing", { runs: [failedAt("build", "1"), failedAt("build", "2"), other({ finishedAt: ago(25 * HOUR) }, "3")] })).toEqual([]);
    expect(find("same-step-failing", { runs: ["1", "2", "3"].map((i) => other({ finishedAt: ago(25 * HOUR) }, i)), config: withConfig({ same_step_failing: { within_hours: 48 } }) })).toHaveLength(1);
    expect(find("same-step-failing", { runs: ["1", "2", "3"].map((i) => failedAt("build", i)), config: withConfig({ same_step_failing: { issues: 4 } }) })).toEqual([]);
  });

  it("names the step that really failed, not its on_failure handler", () => {
    const viaHandler = (i: string) => run({ reason: 'step "baseline_failed" failed: boom', vars: { github_repo: "acme/app", issue: i }, flowDef: flowDef(steps), history: [rec({ id: "baseline_tests", ok: false, error: "boom" }), rec({ id: "baseline_failed", ok: false, error: "boom" })] });
    const f = find("same-step-failing", { runs: ["1", "2", "3"].map(viaHandler) });
    expect(f).toHaveLength(1);
    expect(f[0]!.fingerprint).toBe("same-step-failing|acme/app|issue-gitflow|baseline_tests");
    expect(f[0]!.evidence.lines).toEqual(["boom"]);
  });

  describe("a stop at the tests before any change", () => {
    const stopOf = (i: string, output: string) =>
      run({ reason: 'step "baseline_failed" failed: exit code 1', vars: { github_repo: "acme/app", issue: i }, flowDef: flowDef(steps), history: [rec({ id: "baseline_tests", ok: false, error: "exit code 1" }), rec({ id: "baseline_failed", ok: false, error: "exit code 1", output })] });
    const GATE = "The tests already fail on develop before any change — not starting.\n\nBASELINE: stopped — develop has failing tests at abc1234\nfailing before the change:\n  - a.B.c\n";
    const UNNAMED = "BASELINE: stopped — the failing tests could not be named: the test command wrote no JUnit XML reports.\n";
    const ids = ["1", "2", "3"];

    it("does not count runs the known-red gate stopped", () => {
      expect(find("same-step-failing", { runs: ids.map((i) => stopOf(i, GATE)) })).toEqual([]);
      expect(find("same-step-failing", { runs: [stopOf("1", GATE), stopOf("2", GATE), stopOf("3", UNNAMED)] })).toEqual([]);
    });

    it("counts a stop whose tests could not be named, with the reason as evidence", () => {
      const f = find("same-step-failing", { runs: ids.map((i) => stopOf(i, UNNAMED)) });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("same-step-failing|acme/app|issue-gitflow|baseline_tests");
      expect(f[0]!.evidence.lines).toEqual(["BASELINE: stopped — the failing tests could not be named"]);
    });

    it("lets the last verdict win over a gate-looking line in the test log", () => {
      const out = `tail of the log\nBASELINE: stopped — develop has failing tests at abc1234\n\n${UNNAMED}`;
      expect(find("same-step-failing", { runs: ids.map((i) => stopOf(i, out)) })).toHaveLength(1);
    });

    it("still counts a stop of red mode", () => {
      expect(find("same-step-failing", { runs: ids.map((i) => stopOf(i, "BASELINE: stopped — the issue names no failing tests to fix\n")) })).toHaveLength(1);
    });

    const RED = "BASELINE: stopped — the issue names no failing tests to fix\n";
    const C = "a".repeat(40);
    const stopFor = (r: RunSummary, over: Partial<{ clean: boolean; failing: string[]; commit: string }> = {}) => ({
      repo: "acme/app",
      stop: { runId: r.runId, issue: Number(r.vars?.issue), branch: "develop", commit: over.commit ?? C, clean: over.clean ?? true, at: ago(MIN), failing: over.failing ?? ["a.B.c"], assertions: [] },
    });

    const liveRed = { repo: "acme/app", branch: "develop", commit: C, since: ago(HOUR), failing: ["a.B.c"] };

    it("does not count red-mode stops that the recorded red state covers (#2107)", () => {
      const runs = ids.map((i) => stopOf(i, RED));
      expect(find("same-step-failing", { runs, baseStops: runs.map((r) => stopFor(r)), baseReds: [liveRed] })).toEqual([]);
    });

    it("still counts those stops when no red state was recorded, or it cannot be read", () => {
      const runs = ids.map((i) => stopOf(i, RED));
      const stops = runs.map((r) => stopFor(r));
      expect(find("same-step-failing", { runs, baseStops: stops, baseReds: [] })).toHaveLength(1);
      expect(find("same-step-failing", { runs, baseStops: stops })).toHaveLength(1);
    });

    it("still counts named stops that the red state does not cover (other failing tests, unclean lists)", () => {
      const runs = ids.map((i) => stopOf(i, RED));
      const f = find("same-step-failing", { runs, baseStops: runs.map((r, i) => stopFor(r, { clean: false, failing: [`t.T${i}`] })), baseReds: [liveRed] });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("same-step-failing|acme/app|issue-gitflow|baseline_tests");
      // the covered issue 1 is left out; the three uncovered issues 2, 3 and 4 are counted
      const all = [...runs, stopOf("4", RED)];
      const uncovered = [stopFor(all[1]!, { failing: ["a.B.c", "x.Y.z"] }), stopFor(all[2]!, { failing: ["x.Y.z"] }), stopFor(all[3]!, { failing: ["x.Y.z"] })];
      expect(find("same-step-failing", { runs: all, baseStops: [stopFor(all[0]!), ...uncovered], baseReds: [liveRed] })).toHaveLength(1);
    });
  });

  // The real findings_confirm through the engine and the monitor is in tests/findings-stop-monitor-chain.test.ts (#2010).
  describe("a stop by the story's own findings after the one fix pass (#1943)", () => {
    const stop = (i: string, output: string, id = "findings_confirm", type = "shell") =>
      run({ reason: `step "${id}" failed: exit code 1`, vars: { github_repo: "acme/app", issue: i }, flowDef: flowDef([{ id, type: "shell", run: "x" }]), history: [rec({ id, type: type as never, ok: false, error: "exit code 1", output })] });
    const STORY = "FINDINGS_LEFT: 1 (1 block)\n- BLOCKS T1 [tests] high: tests failed\nFINDINGS_STOP: story — the confirm pass failed: 1 blocking finding(s) left after the one fix pass (T1 tests); there is no second fix pass. The whole list is in findings.json.\n";
    const CHECK = STORY.replace("FINDINGS_STOP: story", "FINDINGS_STOP: check");
    const ids = ["1", "2", "3"];
    const many = (out: string, id?: string, type?: string) => find("same-step-failing", { runs: ids.map((i) => stop(i, out, id, type)) });

    it("does not count a stop of the story's own findings", () => {
      expect(many(STORY)).toEqual([]);
    });

    it("counts a stop of a check that failed closed, with the marker line as evidence", () => {
      const f = many(CHECK);
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("same-step-failing|acme/app|issue-gitflow|findings_confirm");
      expect(f[0]!.evidence.lines).toContain(CHECK.trim().split("\n").at(-1)!.slice(0, 160));
    });

    it("counts a marker that is not the last line, another step, an agent step and older output", () => {
      expect(many(`${STORY}findings: the list could not be checked`)).toHaveLength(1);
      expect(many(STORY, "tests")).toHaveLength(1);
      expect(many(STORY, "findings_confirm", "claude")).toHaveLength(1);
      expect(many("FINDINGS_LEFT: 1 (1 block)\nstopped: 1 blocking finding(s) are left after the one fix pass; there is no second fix pass.\n")).toHaveLength(1);
    });

    it("takes the real output of the confirm pass: a failing test is the story's, a stopped test run is counted", () => {
      const env = (out: string) => ({ FACTORY_RAN_FIX_FINDINGS: "7", FACTORY_RAN_RUN_TESTS_1: "8", FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: out });
      const outputOf = (out: string) => {
        const d = mkdtempSync(join(tmpdir(), "confirm-chain-"));
        try {
          return confirmFindings(env(out), d).text;
        } finally {
          rmSync(d, { recursive: true, force: true });
        }
      };
      expect(many(outputOf(" FAIL  a.test.ts > one\nresult: FAILED (exit 1)"))).toEqual([]);
      // the tests were killed: no test is named
      expect(many(outputOf("result: FAILED (exit 1)"))).toHaveLength(1);
      const f = many(outputOf("test-slot: stopped after 900 s — the time limit is 900 s\nresult: FAILED (exit 124)"));
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.lines!.some((l) => l.startsWith("FINDINGS_STOP: check"))).toBe(true);
    });

    it("counts only the issues that are not story stops", () => {
      expect(find("same-step-failing", { runs: [stop("1", STORY), stop("2", STORY), stop("3", CHECK)] })).toEqual([]);
    });
  });

  it("does not count a step that failed and was fixed", () => {
    const fixed = (status: "succeeded" | "running", i: string) => failedAt("build", i, { status, reason: undefined, history: [rec({ id: "build", ok: false, error: "boom" }), rec({ id: "build", ok: true })] });
    expect(find("same-step-failing", { runs: [fixed("succeeded", "1"), fixed("running", "2"), fixed("succeeded", "3")] })).toEqual([]);
  });

  it("does not count a rejected approval, the run budget, an interrupted run or a cancelled run", () => {
    const bad = (over: Partial<RunSummary>, i: string) => failedAt("build", i, over);
    const runs = [
      bad({ reason: 'step "build" failed: rejected', history: [rec({ id: "build", ok: false, error: "rejected" })] }, "1"),
      bad({ reason: "run budget of $5 reached", history: [rec({ id: "build", ok: false, error: "x" })] }, "2"),
      bad({ reason: "interrupted — resume it to continue" }, "3"),
      bad({ status: "cancelled" }, "4"),
    ];
    expect(find("same-step-failing", { runs })).toEqual([]);
  });
});

describe("label and run disagree", () => {
  const L = labelNames(WatcherSchema.parse({ id: "w", github_repo: "acme/app" }));
  const r = (status: RunSummary["status"], reason?: string) => run({ status, reason });

  it("lies exactly when the label does not fit the newest run", () => {
    const table: [string, string | undefined, "active" | "queued" | undefined, RunSummary | undefined, string | undefined][] = [
      ["working with a running run", L.working, undefined, r("running"), undefined],
      ["working with a succeeded run", L.working, undefined, r("succeeded"), "succeeded"],
      ["working with a failed run", L.working, undefined, r("failed"), "failed"],
      ["working with an interrupted run", L.working, undefined, r("failed", "interrupted — resume it"), "failed"],
      ["working with a run paused by a limit", L.working, undefined, r("stopped", "usage limit reached"), "stopped"],
      ["working with a run that asks questions", L.working, undefined, r("stopped", "stopped at step ask"), "stopped"],
      ["working with a cancelled run", L.working, undefined, r("cancelled"), "cancelled"],
      ["working with an overruled run", L.working, undefined, r("stopped", "overruled"), "stopped"],
      ["queued with an interrupted run", L.queued, undefined, r("failed", "interrupted — resume it"), undefined],
      ["queued with a run paused by a limit", L.queued, undefined, r("stopped", "usage limit reached"), undefined],
      ["queued with a run stopped for a restart", L.queued, undefined, r("cancelled", RESTART_INTERRUPTED), undefined],
      ["queued with a run cancelled by a person", L.queued, undefined, r("cancelled", "cancelled by user"), "cancelled"],
      ["queued with an overruled run", L.queued, undefined, r("stopped", "overruled"), undefined],
      ["needs-info with an overruled run", L.needsInfo, undefined, r("stopped", "overruled"), "stopped"],
      ["failed with a failed run", L.failed, undefined, r("failed"), undefined],
      ["failed with a cancelled run", L.failed, undefined, r("cancelled"), undefined],
      ["waiting with a cancelled run", L.waiting, undefined, r("cancelled"), "cancelled"],
      ["failed with a succeeded run", L.failed, undefined, r("succeeded"), "succeeded"],
      ["waiting with a waiting run", L.waiting, undefined, r("waiting"), undefined],
      ["waiting with a failed run", L.waiting, undefined, r("failed"), "failed"],
      ["needs-info with a stopped run", L.needsInfo, undefined, r("stopped", "stopped at step ask"), undefined],
      ["done with a failed run (left alone)", L.done, undefined, r("failed"), undefined],
      ["done while queued (left alone)", L.done, "queued", r("running"), undefined],
      ["no label", undefined, undefined, r("failed"), undefined],
      ["a label that is not a status label", "bug", undefined, r("failed"), undefined],
      ["no run", L.failed, undefined, undefined, undefined],
      ["active with working", L.working, "active", r("failed"), undefined],
      ["queued job with working", L.working, "queued", r("failed"), "queued"],
      ["active job with queued", L.queued, "active", r("failed"), "working"],
      ["active with failed", L.failed, "active", r("failed"), "working"],
      ["queued without a run file", L.waiting, "queued", undefined, "queued"],
    ];
    for (const [name, status, job, run_, want] of table) expect(labelLies(status, job, run_, L)?.run, name).toBe(want);
    expect(labelLies(L.failed, undefined, r("succeeded"), L)).toEqual({ label: "failed", run: "succeeded" });
  });

  it("names the queued label, and never twice the same name", () => {
    const names = (status_labels: Record<string, string>) => labelNames({ status_labels });
    expect(L.queued).toBe("factory:waiting");
    expect(names({ queued: "Factory_queued" }).queued).toBe("Factory_queued");
    expect(names({ waiting: "Factory:Waiting" }).queued).toBe("factory:queued");
    expect(names({ waiting: "factory:waiting", failed: "factory:queued" }).queued).toBe("factory:queued-2");
  });

  it("says what a run without a job gets", () => {
    expect(labelFor(r("running"), L)).toBe(L.working);
    for (const s of [r("stopped", "usage limit reached"), r("stopped", "overruled"), r("failed", "interrupted — resume it")]) expect(labelFor(s, L)).toBe(L.queued);
    expect(labelFor(r("stopped", "stopped at step ask"), L)).toBe(L.needsInfo);
    expect(labelFor(r("cancelled", "cancelled by user while stopped"), L)).toBeUndefined();
  });

  it("accepts an older config and rejects a queued name another label has", () => {
    const parse = (status_labels: Record<string, string>) => WatcherSchema.safeParse({ id: "w", github_repo: "o/r", status_labels });
    expect(parse({ working: "Factory_working", waiting: "Factory_waiting" }).success).toBe(true);
    for (const bad of [{ working: "Same", queued: "same" }, { queued: "factory:Working" }]) {
      expect(parse(bad).error?.issues[0]?.path.join(".")).toBe("status_labels.queued");
    }
  });

  it("words the queued label in the finding", () => {
    const f = find("label-mismatch", { watchers: [{ cfg: WatcherSchema.parse({ id: "w", github_repo: "acme/app" }), status: { id: "w", lastActions: [] }, issues: [{ issue: 3, title: "t", labelOff: { checks: 4, label: "queued", run: "working" } }] }] });
    expect(f[0]!.evidence.lines).toEqual(["#3: the label says waiting for its turn, the run is working"]);
  });

  const entry = (checks: number, over: Record<string, unknown> = {}) => ({
    cfg: WatcherSchema.parse({ id: "w", github_repo: "acme/app" }), status: { id: "w", lastActions: [], ...over },
    issues: [{ issue: 12, title: "t", labelOff: { checks, label: "failed", run: "succeeded" } }, { issue: 13, title: "u" }],
  });

  it("is found at 4 checks, not at 3", () => {
    expect(find("label-mismatch", { watchers: [entry(3)] })).toEqual([]);
    const f = find("label-mismatch", { watchers: [entry(4)] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "major", fingerprint: "label-mismatch|w", repo: "acme/app", evidence: { counts: { issues: 1, checks: 4 }, lines: ["#12: the label says failed, the run is succeeded"], watchers: ["w"] } });
    expect(find("label-mismatch", { watchers: [entry(4)], config: withConfig({ label_mismatch: { checks: 4 } }) })).toEqual([]);
  });

  it("is skipped while a restart waits, and for a watcher in error", () => {
    expect(find("label-mismatch", { watchers: [entry(9)], restart: { why: "new_version", since: ago(MIN) } })).toEqual([]);
    expect(find("label-mismatch", { watchers: [entry(9, { lastError: "boom" })] })).toEqual([]);
  });

  it("corrects only done or failed while another story holds the lock", () => {
    const custom = labelNames(WatcherSchema.parse({ id: "w", github_repo: "acme/app", status_labels: { working: "Factory_working", failed: "Factory_ERROR" } }));
    const table: [string, string | undefined, RunSummary | undefined, string | undefined][] = [
      ["working + failed", L.working, r("failed"), L.failed],
      ["working + succeeded", L.working, r("succeeded"), L.done],
      ["needs-info + succeeded", L.needsInfo, r("succeeded"), L.done],
      ["failed + succeeded", L.failed, r("succeeded"), L.done],
      ["queued + failed", L.queued, r("failed"), L.failed],
      ["working + interrupted", L.working, r("failed", "interrupted — resume it"), undefined],
      ["working + cancelled for a restart", L.working, r("cancelled", RESTART_INTERRUPTED), undefined],
      ["queued + cancelled for a restart", L.queued, r("cancelled", RESTART_INTERRUPTED), undefined],
      ["working + cancelled by a person", L.working, r("cancelled", "cancelled by user"), L.failed],
      ["queued + cancelled by a person", L.queued, r("cancelled", "cancelled by user"), L.failed],
      ["working + asking", L.working, r("stopped", "stopped at step ask"), undefined],
      ["working + usage limit", L.working, r("stopped", "usage limit reached"), undefined],
      ["waiting + waiting", L.waiting, r("waiting"), undefined],
      ["failed + failed", L.failed, r("failed"), undefined],
      ["done + failed", L.done, r("failed"), undefined],
      ["no label + failed", undefined, r("failed"), undefined],
      ["working + no run", L.working, undefined, undefined],
    ];
    for (const [name, status, run_, want] of table) expect(lockedLabelFix(status, run_, L), name).toBe(want);
    expect(lockedLabelFix("Factory_working", r("failed"), custom)).toBe("Factory_ERROR");
  });

  it("a label fix of a given-up check writes nothing, a live one writes with the limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "label-fix-"));
    try {
      const runsDir = join(dir, "runs");
      const w = new Watcher(WatcherSchema.parse({ id: "wu", github_repo: "acme/app" }), { scheduler: new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) }), runsDir, repo: dir, log: () => {} });
      // the store is an in-process fake: no gh, no repository
      const set = vi.spyOn(storeFor("acme/app"), "setLabels").mockResolvedValue(undefined);
      const before = repairsSince(0).length;
      await expect(w["correctLabel"](7, "factory:failed", "r1", ["factory:working"], { timeoutMs: 30_000, alive: () => { throw new Error("this check was given up"); } })).rejects.toThrow("given up");
      expect(set).not.toHaveBeenCalled();
      expect(repairsSince(0)).toHaveLength(before);
      await w["correctLabel"](7, "factory:failed", "r1", ["factory:working"], { timeoutMs: 30_000, alive: () => {} });
      expect(set).toHaveBeenCalledWith(7, "factory:failed", ["factory:working"], 30_000, expect.any(Function));
      const added = repairsSince(0).slice(before);
      expect(added).toHaveLength(1);
      expect(added[0]!.result).toBe("done");
      // a refused write is reported as failed, and the next correction works
      set.mockRejectedValueOnce(new Error("gh refused"));
      await expect(w["correctLabel"](8, "factory:failed", "r2", ["factory:working"], { timeoutMs: 30_000, alive: () => {} })).rejects.toThrow("gh refused");
      expect(repairsSince(0).slice(before).map((e) => e.result)).toEqual(["done", "failed"]);
      await w["correctLabel"](8, "factory:failed", "r2", ["factory:working"], { timeoutMs: 30_000, alive: () => {} });
      expect(set).toHaveBeenCalledTimes(3);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a label fix of a check given up while it waits for the story lock writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "label-lock-"));
    try {
      const folder = join(dir, ".scf", "stories");
      mkdirSync(folder, { recursive: true });
      const local = new LocalStore(dir, "local/x", { commit: false, lockPollMs: 5 });
      const issue = (await local.create({ title: "Story", body: "b", labels: ["factory:working"] })).number;
      const runsDir = join(dir, "runs");
      const w = new Watcher(WatcherSchema.parse({ id: "wl", github_repo: "acme/app" }), { scheduler: new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) }), runsDir, repo: dir, log: () => {} });
      // the watcher's store writes into the real local store, with its real lock
      const set = vi.spyOn(storeFor("acme/app"), "setLabels").mockImplementation((n, add, remove, ms, guard) => local.setLabels(n, add, remove, ms, guard));
      const labels = async () => (await local.stateAndLabels(issue)).labels.map((l) => l.name);
      const before = repairsSince(0).length;
      let live = true;
      const alive = () => { if (!live) throw new Error("this check was given up"); };
      writeFileSync(join(folder, ".lock"), `${process.pid} other\n`); // another writer holds the story lock
      const fix = w["correctLabel"](issue, "factory:failed", "r1", ["factory:working"], { timeoutMs: 30_000, alive });
      const outcome = fix.then(() => "written", (e: unknown) => (e instanceof Error ? e.message : String(e)));
      await vi.waitFor(() => expect(set).toHaveBeenCalled()); // it passed the first check and now waits for the lock
      live = false; // the check is given up while it waits
      rmSync(join(folder, ".lock"));
      expect(await outcome).toContain("given up");
      expect(await labels()).toEqual(["factory:working"]);
      expect(repairsSince(0)).toHaveLength(before);
      live = true; // a live check writes once the lock is free
      await w["correctLabel"](issue, "factory:failed", "r1", ["factory:working"], { timeoutMs: 30_000, alive });
      expect(await labels()).toEqual(["factory:failed"]);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("with a real watcher", () => {
    let gh: ReturnType<typeof fakeGithub>;
    beforeAll(() => (gh = fakeGithub()));
    afterAll(() => gh.restore());
    afterEach(() => vi.restoreAllMocks());
    const issues = (list: [number, string[]][]) => (process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, labels]) => ({ number, title: `issue ${number}`, state: "OPEN", labels: [{ name: "claude-factory" }, ...labels.map((name) => ({ name }))] }))));
    const make = (id: string, plants: [number, RunSummary["status"], string?][], cfg?: Record<string, unknown>) => {
      const runsDir = join(gh.tmp, `runs-${id}`);
      for (const [n, status, reason] of plants) {
        const s = run({ status, reason, vars: { github_repo: "acme/app", issue: String(n) }, runDir: join(runsDir, `r${n}`), finishedAt: new Date().toISOString() });
        mkdirSync(s.runDir, { recursive: true });
        saveRun(s);
      }
      const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) });
      const w = new Watcher(WatcherSchema.parse({ id, github_repo: "acme/app", flow: "issue-gitflow", ...(cfg ?? {}) }), { scheduler, runsDir, repo: gh.tmp, log: () => {} });
      return { w, scheduler };
    };
    const at = (w: Watcher) => find("label-mismatch", { watchers: [{ cfg: w.cfg, status: w.status, issues: w.tracked }] });

    it("4 checks with a wrong label give the finding; a label hold does not count; a fitting label clears it", async () => {
      // the fake gh never changes labels; #8 and #10 are deliberate label holds (waiting alone, and waiting next to failed)
      issues([[7, ["factory:failed"]], [8, ["factory:waiting-approval"]], [10, ["factory:failed", "factory:waiting-approval"]]]);
      const { w } = make("w1", [[7, "succeeded"], [8, "succeeded"], [10, "succeeded"]]);
      for (let i = 0; i < 3; i++) await w.tick();
      expect(at(w)).toEqual([]);
      await w.tick();
      const f = at(w);
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ issues: 1 });
      expect(f[0]!.evidence.lines).toEqual(["#7: the label says failed, the run is succeeded"]);
      expect(w.status.holds).toEqual(expect.arrayContaining([expect.objectContaining({ issue: 8, byLabel: true }), expect.objectContaining({ issue: 10, byLabel: true })]));
      for (const n of [8, 10]) expect(w.tracked.find((t) => t.issue === n)?.labelOff).toBeUndefined();
      issues([[7, ["factory:done"]], [8, ["factory:waiting-approval"]], [10, ["factory:failed", "factory:waiting-approval"]]]);
      await w.tick();
      expect(at(w)).toEqual([]);
    });

    it("a label hold does not count either when its comments cannot be read", async () => {
      issues([[8, ["factory:waiting-approval"]], [10, ["factory:failed", "factory:waiting-approval"]]]);
      const { w } = make("w3", [[8, "succeeded"], [10, "succeeded"]]);
      process.env.FAKE_GH_FAIL = "issue view"; // every comment read fails
      try {
        for (let i = 0; i < 5; i++) await w.tick();
      } finally {
        delete process.env.FAKE_GH_FAIL;
      }
      expect(w.status.holds).toEqual(expect.arrayContaining([expect.objectContaining({ issue: 8 }), expect.objectContaining({ issue: 10 })]));
      for (const n of [8, 10]) expect(w.tracked.find((t) => t.issue === n)?.labelOff).toBeUndefined();
      expect(at(w)).toEqual([]);
    });

    it("with one at a time, a wrong label of a failed run is corrected while another story holds the lock", async () => {
      issues([[9, ["factory:working"]]]);
      const { w, scheduler } = make("w2", [[9, "failed", 'step "build" failed: exit code 1']], { one_at_a_time: true });
      scheduler.drain();
      scheduler.submit({ kind: "resume", runId: "other-run" }, { lockKey: "acme/app#watcher:w2", source: "ui" });
      const submit = vi.spyOn(scheduler, "submit");
      const from = gh.ghLog().length;
      await w.tick();
      expect(gh.ghLog().slice(from)).toContain("--add-label factory:failed");
      expect(submit).not.toHaveBeenCalled();
      // writes that do not change the observed label keep the evidence
      await w.tick();
      expect(w.tracked.find((t) => t.issue === 9)?.labelOff?.checks).toBe(2);
      // a fitting label clears it, and nothing is written
      issues([[9, ["factory:failed"]]]);
      const mid = gh.ghLog().length;
      await w.tick();
      expect(gh.ghLog().slice(mid)).not.toContain("--add-label");
      expect(w.tracked.find((t) => t.issue === 9)?.labelOff).toBeUndefined();
    });
  });
});

describe("lock without owner", () => {
  it("finds an area lock whose owner is gone for more than 10 minutes", () => {
    const lock = (min: number) => ({ repo: "acme_app", areas: ["src/engine", "docs"], at: ago(5 * HOUR), orphanSince: ago(min * MIN) });
    expect(find("orphan-lock", { areaLocks: [lock(9)] })).toEqual([]);
    const f = find("orphan-lock", { areaLocks: [lock(11)] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "major", fingerprint: "orphan-lock|area|acme_app", about: "foundry", evidence: { counts: { locks: 1, minutes: 11 } } });
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
    expect(f[0]!.evidence.lines).toEqual(["src/engine", "docs"]);
    expect(find("orphan-lock", { areaLocks: [lock(11)], config: withConfig({ orphan_lock: { minutes: 20 } }) })).toEqual([]);
  });

  it("ignores a lock that has an owner, and time before the wake-up", () => {
    expect(find("orphan-lock", { areaLocks: [{ repo: "r", areas: ["a"], at: ago(HOUR) }] })).toEqual([]);
    const l = { repo: "r", areas: ["a"], at: ago(HOUR), orphanSince: ago(30 * MIN) };
    expect(find("orphan-lock", { areaLocks: [l], wokeAt: ago(2 * MIN) })).toEqual([]);
    expect(find("orphan-lock", { areaLocks: [l], asleep: true })).toEqual([]);
  });

  it("cleans the areas in the evidence", () => {
    const f = find("orphan-lock", { areaLocks: [{ repo: "r", areas: ["/Users/me/work/project/src"], at: ago(HOUR), orphanSince: ago(30 * MIN) }] });
    expect(f[0]!.evidence.lines).toEqual(["<path>"]);
  });

  it("finds a run lock held by an ended run, not while it runs", () => {
    const entry = (status: RunSummary["status"], ended: number) => {
      const r = run({ status, finishedAt: ago(ended) });
      return { r, queue: { pending: [], active: [{ runId: r.runId, lockKey: "w:acme/app#1" }], concurrency: 2 } as never };
    };
    const ended = entry("failed", 11 * MIN);
    const f = find("orphan-lock", { queue: ended.queue, active: [{ run: ended.r }] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "orphan-lock|run|issue-gitflow" });
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
    const fresh = entry("failed", 9 * MIN);
    expect(find("orphan-lock", { queue: fresh.queue, active: [{ run: fresh.r }] })).toEqual([]);
    const live = entry("running", 3 * HOUR);
    expect(find("orphan-lock", { queue: live.queue, active: [{ run: live.r }] })).toEqual([]);
    expect(find("orphan-lock", { queue: ended.queue, active: [{ run: ended.r }], config: withConfig({ orphan_lock: { minutes: 30 } }) })).toEqual([]);
  });
});

describe("queue not moving", () => {
  const job = (over: object = {}) => ({ runId: "q1", enqueuedAt: ago(2 * HOUR), kind: "run" as const, ...over });
  const q = (pending: object[], active = 0, concurrency = 2) => ({ pending, active: Array.from({ length: active }, (_, i) => ({ runId: `a${i}` })), concurrency }) as never;

  it("is found at 16 minutes, not at 14", () => {
    expect(find("queue-stalled", { queue: q([job()]), lastStart: ago(14 * MIN) })).toEqual([]);
    const f = find("queue-stalled", { queue: q([job()]), lastStart: ago(16 * MIN) });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "critical", fingerprint: "queue-stalled", evidence: { counts: { queued: 1, free_slots: 2, stalled_minutes: 16 } } });
    expect(find("queue-stalled", { queue: q([job()]), lastStart: ago(16 * MIN), config: withConfig({ queue_stalled: { minutes: 30 } }) })).toEqual([]);
  });

  it("is quiet while a restart waits, and still fires without it", () => {
    const input = { queue: q([job()]), lastStart: ago(HOUR) };
    expect(find("queue-stalled", input)).toHaveLength(1);
    expect(find("queue-stalled", { ...input, restart: { why: "new_version", since: ago(MIN) } })).toEqual([]);
  });

  it("does not count architect runs and chores as used slots, as the scheduler does not", () => {
    const own = { pending: [job()], active: [{ runId: "a0", source: "refinement x" }, { runId: "a1", source: "watcher w schedule" }], concurrency: 2 } as never;
    expect(find("queue-stalled", { queue: own, lastStart: ago(HOUR) })).toHaveLength(1);
    const full = { pending: [job()], active: [{ runId: "a0", source: "watcher w" }, { runId: "a1", source: "refinement x" }], concurrency: 2 } as never;
    expect(find("queue-stalled", { queue: full, lastStart: ago(HOUR) })).toHaveLength(1);
    const both = { pending: [job()], active: [{ runId: "a0", source: "watcher w" }, { runId: "a1", source: "watcher w" }, { runId: "a2", source: "refinement x" }], concurrency: 2 } as never;
    expect(find("queue-stalled", { queue: both, lastStart: ago(HOUR) })).toEqual([]);
  });

  it("is quiet with full slots, when every job waits for a lock, after a recent start, a recent job, or when asleep", () => {
    const old = ago(HOUR);
    expect(find("queue-stalled", { queue: q([job()], 2), lastStart: old })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job({ waitingFor: "a0" })], 1), lastStart: old })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job({ limit: "per_day" })]), lastStart: old })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job({ limit: "concurrent" })]), lastStart: old })).toEqual([]);
    // a helper's cap (machine load, usage limits) holds new runs back on purpose
    expect(find("queue-stalled", { queue: q([job({ capped: true }), job({ runId: "q3", capped: true })], 1, 6), lastStart: old })).toEqual([]);
    const mixed = find("queue-stalled", { queue: q([job({ limit: "per_day" }), job({ runId: "q2" })]), lastStart: old });
    expect(mixed[0]).toMatchObject({ evidence: { counts: { queued: 1 } } });
    expect(find("queue-stalled", { queue: q([job()]), lastStart: ago(MIN) })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job({ enqueuedAt: ago(MIN) })]), lastStart: old })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job()]), lastStart: old, asleep: true })).toEqual([]);
    expect(find("queue-stalled", { queue: q([]), lastStart: old })).toEqual([]);
    expect(find("queue-stalled", { queue: q([job()]) })).toEqual([]);
  });
});

describe("restart overdue", () => {
  it("is found after 2 hours and 1 minute, not before", () => {
    expect(find("restart-overdue", { restart: { why: "new_version", since: ago(2 * HOUR) } })).toEqual([]);
    const f = find("restart-overdue", { restart: { why: "new_version", since: ago(2 * HOUR + MIN) } });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "major", fingerprint: "restart-overdue", evidence: { counts: { waited_minutes: 121 } } });
    expect(find("restart-overdue", { restart: { why: "new_version", since: ago(2 * HOUR + MIN) }, config: withConfig({ restart_overdue: { hours: 3 } }) })).toEqual([]);
  });

  it("is not found for a moved data folder or without a restart", () => {
    expect(find("restart-overdue", { restart: { why: "data_folder", since: ago(9 * HOUR) } })).toEqual([]);
    expect(find("restart-overdue")).toEqual([]);
  });

  describe("a drain that holds work", () => {
    const pending = [{ runId: "q1", enqueuedAt: ago(5 * HOUR), kind: "run" as const }] as never;
    const running = (): ActiveRun => ({
      run: run({ status: "running", finishedAt: undefined, flow: "issue-gitflow", state: { next: "push_main", steps: {}, visits: {} }, flowDef: flowDef([{ id: "push_main", type: "shell", run: "x" }]), vars: { github_repo: "acme/app", issue: "42" } }),
    });
    const queue = (p = pending) => ({ pending: p, active: [{ runId: "a0" }], concurrency: 1 }) as never;

    it.each(["data_folder", "settings", "health"] as const)("is found for %s once ready work waited more than 2 hours, and names the run, not its id", (why) => {
      const input = { restart: { why, since: ago(2 * HOUR + MIN) }, queue: queue(), active: [running()] };
      const f = find("restart-overdue", input);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ fingerprint: "restart-overdue", evidence: { counts: { waited_minutes: 121, held_jobs: 1, runs: 1 }, flows: ["issue-gitflow"], steps: ["push_main"], repos: ["acme/app"] } });
      expect(f[0]!.summary).toContain("issue-gitflow at step push_main");
      expect(JSON.stringify(f)).not.toMatch(/20261001-/);
      expect(find("restart-overdue", { ...input, restart: { why, since: ago(2 * HOUR) } })).toEqual([]);
    });

    it("is quiet for those kinds when no ready work is held, and a new version is still found without work", () => {
      expect(find("restart-overdue", { restart: { why: "data_folder", since: ago(3 * HOUR) }, queue: queue([] as never) })).toEqual([]);
      expect(find("restart-overdue", { restart: { why: "settings", since: ago(3 * HOUR) }, queue: queue([{ runId: "q", waitingFor: "a0", enqueuedAt: ago(HOUR) }] as never) })).toEqual([]);
      expect(find("restart-overdue", { restart: { why: "new_version", since: ago(3 * HOUR) }, queue: queue([] as never) })).toHaveLength(1);
    });
  });

  describe("starts that stand still while a restart waits", () => {
    const restart = { why: "new_version" as const, since: ago(60 * MIN) };
    const job = (over: object = {}) => ({ runId: "q1", enqueuedAt: ago(5 * HOUR), kind: "run" as const, ...over });
    const queue = (pending: object[] = [job()], active: object[] = []) => ({ pending, active, concurrency: 1 }) as never;
    const stall = { restart, queue: queue(), lastStart: ago(90 * MIN) };

    it("is found at the monitor-blind limit, not before", () => {
      const f = find("restart-overdue", stall);
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ waited_minutes: 60, held_jobs: 1, stalled_minutes: 60, free_slots: 1 });
      expect(f[0]!.summary).toContain("1 job could start in 1 free slot but nothing started for 60 minutes");
      expect(find("restart-overdue", { ...stall, restart: { ...restart, since: ago(59 * MIN) } })).toEqual([]);
      expect(find("restart-overdue", { ...stall, lastStart: ago(59 * MIN) })).toEqual([]);
    });

    it("a drain that freed a slot 53 minutes in is not a stand-still", () => {
      const f = find("restart-overdue", { restart: { ...restart, since: ago(53 * MIN) }, queue: queue([job(), job({ runId: "q2" })]), lastStart: ago(90 * MIN) });
      expect(f).toEqual([]);
    });

    it.each(["new_version", "data_folder", "settings", "health"] as const)("never counts a stand-still longer than the wait (%s)", (why) => {
      for (const wait of [60, 90, 150]) {
        const f = find("restart-overdue", { restart: { why, since: ago(wait * MIN) }, queue: queue(), lastStart: ago(5 * HOUR) });
        expect(f).toHaveLength(1);
        const counts = f[0]!.evidence.counts as { stalled_minutes: number; waited_minutes: number };
        expect(counts.stalled_minutes).toBeLessThanOrEqual(counts.waited_minutes);
      }
    });

    it("a wake-up after the restart start still wins", () => {
      expect(find("restart-overdue", { ...stall, restart: { ...restart, since: ago(90 * MIN) }, wokeAt: ago(10 * MIN) })).toEqual([]);
    });

    it("needs ready work, a free slot, a last start, an awake monitor and the limit", () => {
      expect(find("restart-overdue", { ...stall, queue: queue([job()], [{ runId: "a0" }]) })).toEqual([]);
      expect(find("restart-overdue", { ...stall, queue: queue([job({ waitingFor: "a" }), job({ limit: "per_day" }), job({ capped: true })]) })).toEqual([]);
      expect(find("restart-overdue", { ...stall, lastStart: undefined })).toEqual([]);
      expect(find("restart-overdue", { ...stall, asleep: true })).toEqual([]);
      expect(find("restart-overdue", { ...stall, lastStart: ago(90 * MIN), config: withConfig({ monitor_blind: { minutes: 120 } }) })).toEqual([]);
    });
  });

  it("makes the watcher-silent detector quiet while a restart waits", () => {
    const watchers = [{ cfg: WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m" }), status: { id: "w", lastActions: [], lastTick: ago(5 * HOUR) } }];
    const silent = ALL_DETECTORS.find((d) => d.name === "watcher-silent")!;
    expect(silent.run(input({ watchers }))).toHaveLength(1);
    expect(silent.run(input({ watchers, restart: { why: "new_version", since: ago(HOUR) } }))).toEqual([]);
  });
});

describe("develop is red", () => {
  const visit = (ok: boolean, minutesAgo: number, over: Partial<StepRecord> = {}) => rec({ id: "test_develop", ok, startedAt: ago(minutesAgo * MIN), durationMs: 1000, ...over });
  const story = (history: StepRecord[], over: Partial<RunSummary> = {}) => run({ history, ...over });

  /** One story per time, each with one failed visit that many minutes ago. */
  const reds = (...minutesAgo: number[]) => minutesAgo.map((m) => story([visit(false, m)]));

  it("is not found for one story that fails again and again", () => {
    expect(find("develop-red", { runs: [story([visit(false, 60), visit(false, 30)])] })).toEqual([]);
    expect(find("develop-red", { runs: [story([visit(false, 90), visit(false, 60), visit(false, 30)])] })).toEqual([]);
  });

  it("finds one failure each in two stories in a row", () => {
    const f = find("develop-red", { runs: reds(60, 30) });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "critical", about: "project", repo: "acme/app", fingerprint: "develop-red|acme/app", summary: "The tests after a merge into develop failed for 2 different stories in a row in acme/app.", evidence: { counts: { failures_in_a_row: 2, stories: 2 }, steps: ["test_develop"], flows: ["issue-gitflow"] } });
    expect(f[0]!.evidence.lines).toBeUndefined();
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("counts repeat visits as failures, and lists each flow once, sorted", () => {
    const f = find("develop-red", { runs: [story([visit(false, 90), visit(false, 60)], { flow: "z-flow" }), ...reds(45, 30)] });
    expect(f[0]!.evidence).toMatchObject({ counts: { failures_in_a_row: 4, stories: 3 }, flows: ["issue-gitflow", "z-flow"] });
  });

  it("counts two runs of one issue as one story, and each run without an issue as its own", () => {
    const twice = (vars: Record<string, string>) => [story([visit(false, 60)], { vars }), story([visit(false, 30)], { vars })];
    expect(find("develop-red", { runs: twice({ github_repo: "acme/app", issue: "7" }) })).toEqual([]);
    const f = find("develop-red", { runs: twice({ github_repo: "acme/app" }) });
    expect(f[0]!.evidence.counts).toMatchObject({ stories: 2 });
  });

  it("is not found when a pass breaks the streak, or for one failure", () => {
    expect(find("develop-red", { runs: [...reds(60), story([visit(true, 30)])] })).toEqual([]);
    expect(find("develop-red", { runs: [...reds(90, 30), story([visit(true, 60)])] })).toEqual([]);
    expect(find("develop-red", { runs: [...reds(90, 60), story([visit(true, 30)])] })).toEqual([]);
    expect(find("develop-red", { runs: reds(30) })).toEqual([]);
  });

  it("ignores cancelled runs, keeps repositories apart and ignores records before the look-back", () => {
    expect(find("develop-red", { runs: reds(60, 30).map((r) => ({ ...r, status: "cancelled" as const })) })).toEqual([]);
    expect(find("develop-red", { runs: [...reds(60), story([visit(false, 30)], { vars: { github_repo: "acme/other", issue: "1" } })] })).toEqual([]);
    const old = reds(26 * 60, 25 * 60, 30);
    expect(find("develop-red", { runs: old })).toEqual([]);
    expect(find("develop-red", { runs: old, config: withConfig({ develop_red: { within_hours: 48 } }) })).toHaveLength(1);
  });

  it("uses the number of stories from the config", () => {
    const three = withConfig({ develop_red: { failures: 3 } });
    expect(find("develop-red", { runs: reds(90, 60, 30), config: three })).toHaveLength(1);
    expect(find("develop-red", { runs: reds(90, 60, 30), config: withConfig({ develop_red: { failures: 4 } }) })).toEqual([]);
    expect(find("develop-red", { runs: reds(60, 30), config: three })).toEqual([]);
    const one = find("develop-red", { runs: reds(30), config: withConfig({ develop_red: { failures: 1 } }) });
    expect(one).toHaveLength(1);
    expect(one[0]!.summary).toContain("failed for 1 story in");
  });

  const redDev = (...items: string[]) => rec({ id: "red_develop", output: [`| The failing tests (from the test log), ${items.length} in all:`, ...items.map((i) => `|   - ${i}`), "gave up develop: other runs can merge", ""].join("\n") });
  /** A story whose merge failed on these tests; none: the red_develop record is missing. */
  const failedOn = (minutesAgo: number, ...items: string[]) => story([visit(false, minutesAgo), ...(items.length ? [redDev(...items)] : [])]);

  it("is not found when each story fails on different tests (the case of #1411)", () => {
    const first = failedOn(60, "tests/metrics-share-report.test.ts > lists: AssertionError: a", "tests/sonar-token.test.ts > token: AssertionError: b", "tests/ui-phases.test.ts > table: AssertionError: c", "tests/ui-phases.test.ts > order: AssertionError: d");
    const second = failedOn(30, ...[1, 2, 3, 4, 5, 6].map((i) => `tests/password-link-seams.test.ts > audit > case ${i}: x`));
    expect(find("develop-red", { runs: [first, second] })).toEqual([]);
  });

  it("is found when the stories share a failing test file", () => {
    const f = find("develop-red", { runs: [failedOn(60, "tests/a.test.ts > one: x", "tests/b.test.ts > two: x"), failedOn(30, "tests/a.test.ts > other: y")] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "critical", fingerprint: "develop-red|acme/app", summary: "The tests after a merge into develop failed for 2 different stories in a row in acme/app.", evidence: { counts: { failures_in_a_row: 2, stories: 2 } } });
    expect(JSON.stringify(f)).not.toContain("a.test.ts");
  });

  it("counts failing tests that cannot be named with every story, also a cut list", () => {
    expect(find("develop-red", { runs: [failedOn(60, "tests/a.test.ts > one: x"), failedOn(30)] })).toHaveLength(1);
    const cut = story([visit(false, 60), rec({ id: "red_develop", output: "| The failing tests (from the test log), 25 in all:\n|   - tests/a.test.ts > one: x\n|   … and 5 more\n" })]);
    expect(find("develop-red", { runs: [cut, failedOn(30, "tests/b.test.ts > two: x")] })).toHaveLength(1);
  });

  it("joins the failing tests of all visits of one story", () => {
    const twice = story([visit(false, 90), redDev("tests/a.test.ts > one: x"), visit(false, 60), redDev("tests/b.test.ts > two: x")]);
    expect(find("develop-red", { runs: [twice, failedOn(30, "tests/b.test.ts > two: x")] })).toHaveLength(1);
  });

  it("needs as many stories alike as the config says", () => {
    const config = withConfig({ develop_red: { failures: 3 } });
    const found = (...tests: string[]) => find("develop-red", { config, runs: tests.map((t, i) => failedOn(90 - i * 30, ...(t ? [`${t}: x`] : []))) });
    expect(found("x", "x", "y")).toEqual([]);
    expect(found("x", "x", "x")).toHaveLength(1);
    expect(found("x", "y", "")).toEqual([]);
  });

  describe("reds that are not test failures of the merge (#1899)", () => {
    const stopped = (m: number, flag: "envFailed" | "accessFailed") => story([visit(false, m, { [flag]: true })]);
    const batch = rec({ id: "red_develop", output: "batch b1: the tests fail on the merge\nRETEST\n" });
    const batchOnly = (m: number) => story([visit(false, m), batch]);
    const staticRed = (m: number, items: string[] = []) =>
      story([visit(false, m, { output: "static checks FAILED (exit 2)\n\n=== summary ===\nresult: FAILED (static checks, exit 2)\n" }), ...(items.length ? [redDev(...items)] : [])]);

    it("leaves out runs the test environment stopped, and does not break a streak with them", () => {
      for (const flag of ["envFailed", "accessFailed"] as const) {
        expect(find("develop-red", { runs: [stopped(60, flag), stopped(30, flag)] })).toEqual([]);
        expect(find("develop-red", { runs: [stopped(60, flag), failedOn(30, "tests/a.test.ts > one: x")] })).toEqual([]);
      }
      const f = find("develop-red", { runs: [failedOn(90, "tests/a.test.ts > one: x"), stopped(60, "envFailed"), failedOn(30, "tests/a.test.ts > two: x")] });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ failures_in_a_row: 2 });
    });

    it("leaves out the red of a batch: the story's own test follows", () => {
      expect(find("develop-red", { runs: [batchOnly(60), failedOn(30, "tests/a.test.ts > one: x")] })).toEqual([]);
      const own = story([visit(false, 90), batch, visit(false, 60), redDev("tests/a.test.ts > one: x")]);
      const f = find("develop-red", { runs: [own, failedOn(30, "tests/a.test.ts > two: x")] });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ failures_in_a_row: 2 });
    });

    it("counts failed static checks only with other failed static checks or unnamed tests", () => {
      expect(find("develop-red", { runs: [staticRed(60), staticRed(30)] })).toHaveLength(1);
      expect(find("develop-red", { runs: [staticRed(60), failedOn(30, "tests/a.test.ts > one: x")] })).toEqual([]);
      expect(find("develop-red", { runs: [staticRed(60), failedOn(30)] })).toHaveLength(1);
    });

    it("counts failed static checks apart from stories that share one named test", () => {
      const two = find("develop-red", { runs: [staticRed(60), staticRed(30)] });
      expect(two[0]!.evidence.counts).toEqual({ failures_in_a_row: 2, stories: 2, stories_with_unnamed_tests: 0, stories_with_one_same_test: 0, stories_with_failed_static_checks: 2 });
      const mixed = find("develop-red", { runs: [staticRed(60), failedOn(30)] });
      expect(mixed[0]!.evidence.counts).toMatchObject({ stories_with_unnamed_tests: 1, stories_with_one_same_test: 0, stories_with_failed_static_checks: 1 });
    });

    it("does not match a test item named (static checks) with a static-check red", () => {
      expect(find("develop-red", { runs: [staticRed(60), failedOn(30, "(static checks): failure")] })).toEqual([]);
    });

    it("says how many stories had unnamed tests and how many shared one test, without names", () => {
      const unnamed = find("develop-red", { runs: [failedOn(60), failedOn(30)] });
      expect(unnamed[0]!.evidence.counts).toEqual({ failures_in_a_row: 2, stories: 2, stories_with_unnamed_tests: 2, stories_with_one_same_test: 0 });
      const shared = find("develop-red", { runs: [failedOn(60, "tests/a.test.ts > one: x"), failedOn(30, "tests/a.test.ts > two: x")] });
      expect(shared[0]!.evidence.counts).toEqual({ failures_in_a_row: 2, stories: 2, stories_with_unnamed_tests: 0, stories_with_one_same_test: 2 });
      expect(JSON.stringify(shared)).not.toContain("a.test.ts");
    });
  });

  it("waits for the summary of a run that is at red_develop, also after an interruption, but not for ever", () => {
    // the shipped flow: red_develop has the default time limit of 40 minutes
    const shipped = parseFlow(readFileSync("flows/issue-gitflow.yaml", "utf8"));
    const second = (minutesAgo: number, over: Partial<RunSummary>, ...after: StepRecord[]) =>
      find("develop-red", { runs: [failedOn(60, "tests/a.test.ts > one: x"), story([visit(false, minutesAgo), ...after], { flowDef: shipped, ...over })] });
    const interrupted = { status: "failed" as const, reason: "interrupted: the server stopped" };
    expect(second(5, { status: "running" })).toEqual([]);
    expect(second(5, interrupted)).toEqual([]);
    expect(second(5, { status: "running" }, redDev("tests/a.test.ts > one: x"))).toHaveLength(1);
    expect(second(5, interrupted, redDev("tests/b.test.ts > two: x"))).toEqual([]);
    expect(second(45, { status: "running" })).toEqual([]);
    expect(second(51, { status: "running" })).toHaveLength(1);
    expect(second(51, interrupted)).toHaveLength(1);
    // the limit counts from the start of red_develop, or from a resume that has not started it yet
    expect(second(90, { status: "running", stepStartedAt: ago(45 * MIN) })).toEqual([]);
    expect(second(90, { status: "running", resumeLog: [{ at: ago(5 * MIN), from: "red_develop" }] })).toEqual([]);
    expect(second(90, { status: "running", stepStartedAt: ago(51 * MIN) })).toHaveLength(1);
    expect(second(5, { status: "failed", reason: 'step "test_develop" failed' })).toHaveLength(1);
  });

  describe("a red that the story's own first fix still answers (#1831)", () => {
    const shipped = parseFlow(readFileSync("flows/issue-gitflow.yaml", "utf8"));
    const fixLine = (n: number, branch = "feature/1-x") => `fix attempt ${n} of 2, on ${branch}`;
    const named = (tail: string, test = "tests/a.test.ts > one: x") => rec({ id: "red_develop", output: `| The failing tests (from the test log), 1 in all:\n|   - ${test}\ngave up develop\n${tail}\n` });
    const unnamed = (tail: string) => rec({ id: "red_develop", output: `| No failing test could be named\ngave up develop\n${tail}\n` });
    const withFix = (minutesAgo: number, red: StepRecord, over: Partial<RunSummary> = {}, vars: Record<string, string> = {}) =>
      story([visit(false, minutesAgo), red], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: String(minutesAgo), ...vars }, ...over });

    it("is not found while each story's first fix is pending, named, unnamed or mixed", () => {
      expect(find("develop-red", { runs: [withFix(165, named(fixLine(1))), withFix(20, unnamed(fixLine(1)))] })).toEqual([]);
      expect(find("develop-red", { runs: [withFix(60, unnamed(fixLine(1))), withFix(30, unnamed(fixLine(1)))] })).toEqual([]);
      expect(find("develop-red", { runs: [withFix(60, named(fixLine(1))), withFix(30, named(fixLine(1)))] })).toEqual([]);
    });

    it("counts a story's red after its own fix", () => {
      const a = story([visit(false, 120), named(fixLine(1)), visit(false, 90), named(fixLine(2))], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: "1" } });
      const b = story([visit(false, 60), named(fixLine(1)), visit(false, 30), named(fixLine(2))], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: "2" } });
      const f = find("develop-red", { runs: [a, b] });
      expect(f).toHaveLength(1);
      // the first reds count too: their fixes were tested again, so all four reds are in a row
      expect(f[0]!.evidence.counts).toEqual({ failures_in_a_row: 4, stories: 2, stories_with_unnamed_tests: 0, stories_with_one_same_test: 2 });
    });

    it("counts a story's first red once its fix was tested again, even when the failures differ (regression)", () => {
      // both stories first fail on the shared test a; their fixes break other tests, so the shared key is only in the first reds
      const a = story([visit(false, 120), named(fixLine(1)), visit(false, 90), named(fixLine(2), "tests/b.test.ts > two: x")], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: "1" } });
      const b = story([visit(false, 60), named(fixLine(1)), visit(false, 30), named(fixLine(2), "tests/c.test.ts > three: x")], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: "2" } });
      const f = find("develop-red", { runs: [a, b] });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toEqual({ failures_in_a_row: 4, stories: 2, stories_with_unnamed_tests: 0, stories_with_one_same_test: 2 });
    });

    it("counts a first-fix red of a run that has ended, or that waited past its timeouts", () => {
      const other = withFix(30, named(fixLine(2)));
      for (const status of ["failed", "cancelled", "succeeded"] as const) {
        const ended = withFix(60, named(fixLine(1)), { status });
        expect(find("develop-red", { runs: [ended, other] })).toHaveLength(status === "cancelled" ? 0 : 1);
      }
      // 12 hours: the run may still wait for the merge turn of develop (up to 8 hours), so it is held back
      expect(find("develop-red", { runs: [withFix(60 * 12, named(fixLine(1))), other] })).toEqual([]);
      // 23 hours: past every limit of the shipped flow
      expect(find("develop-red", { runs: [withFix(60 * 23, named(fixLine(1))), other] })).toHaveLength(1);
      expect(find("develop-red", { runs: [withFix(60, named(fixLine(1)), { flowDef: undefined }), other] })).toHaveLength(1);
    });

    it("counts a red that stopped, an unfinished red and a red without red_develop", () => {
      const stopped = named("stopped after 2 fix attempts");
      expect(find("develop-red", { runs: [withFix(60, stopped), withFix(30, named(fixLine(2)))] })).toHaveLength(1);
      const unfinished = unnamed("RETEST test again 1 of 2");
      expect(find("develop-red", { runs: [withFix(60, unfinished), withFix(30, unfinished)] })).toHaveLength(1);
      expect(find("develop-red", { runs: [withFix(60, named(fixLine(1))), story([visit(false, 30)], { flowDef: shipped, status: "running" })] })).toEqual([]);
    });

    it("is not found when the story's own pass follows, and one red elsewhere", () => {
      const passed = story([visit(false, 90), named(fixLine(1)), visit(true, 60)], { flowDef: shipped, status: "running", vars: { github_repo: "acme/app", issue: "1" } });
      expect(find("develop-red", { runs: [passed, withFix(30, named(fixLine(2)))] })).toEqual([]);
    });

    it("does not let test-log text forge the marker", () => {
      const forged = (text: string) => find("develop-red", { runs: [withFix(60, named(text)), withFix(30, named(fixLine(2)))] });
      expect(forged(`| ${fixLine(1)}`)).toHaveLength(1);
      expect(forged(`x\u2028${fixLine(1)}`)).toHaveLength(1);
      expect(forged(`x\u2029${fixLine(1)}`)).toHaveLength(1);
    });
  });
});

describe("slow step", () => {
  const flow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "b", type: "shell", run: "x" }]);
  const done = (b: number, over: Partial<RunSummary> = {}) =>
    run({ status: "succeeded", flowDef: flow, history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: b * MIN, startedAt: ago(40 * MIN) })], ...over });
  const history = buildHistory([10, 10, 12, 15, 20, 10, 10, 12, 15, 20].map((b) => done(b)));
  const slow = (endedMinAgo: number) => done(60, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 60 * MIN, startedAt: ago(endedMinAgo * MIN + 60 * MIN) })] });

  it("finds three slow visits, not two", () => {
    expect(find("slow-step", { runs: [slow(10), slow(20)], history })).toEqual([]);
    const f = find("slow-step", { runs: [slow(10), slow(20), slow(30)], history });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "minor", fingerprint: "slow-step|acme/app|issue-gitflow|b", about: "foundry", evidence: { counts: { slow_visits: 3, visits: 3, usual_slow_percent: 0, slowest_minutes: 60, usual_minutes: 12 }, steps: ["b"] } });
  });

  it("does not report time spent waiting for a test slot", () => {
    // Made-up examples with the reported numbers: how the 103 minutes split into waiting and working is assumed.
    const usual = buildHistory(Array.from({ length: 10 }, () => done(5))); // the check needs 10 usual times
    const long = (waited: number) =>
      [10, 20, 30].map((end) =>
        done(103, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 103 * MIN, slotWaitMs: waited * MIN, startedAt: ago((end + 103) * MIN) })] }));
    expect(find("slow-step", { runs: long(90), history: usual })).toEqual([]);
    const f = find("slow-step", { runs: long(43), history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, slowest_minutes: 60, usual_minutes: 5 });
  });

  it("does not report time spent waiting for a lock (merge_develop, #1499)", () => {
    const usual = buildHistory(Array.from({ length: 10 }, () => done(5)));
    const long = (waited: number) =>
      [10, 20, 30].map((end) =>
        done(103, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 103 * MIN, lockWaitMs: waited * MIN, startedAt: ago((end + 103) * MIN) })] }));
    expect(find("slow-step", { runs: long(90), history: usual })).toEqual([]);
    const f = find("slow-step", { runs: long(43), history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, slowest_minutes: 60, usual_minutes: 5 });
  });

  it("does not report time a test run was paused while the machine was overloaded", () => {
    // Made-up figures built from the report (91 min against a usual 14 min): how much was paused is assumed.
    const usual = buildHistory(Array.from({ length: 10 }, () => done(14))); // the check needs 10 usual times
    const long = (extra: Record<string, number>) =>
      [10, 20, 30].map((end) =>
        done(91, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 91 * MIN, ...extra, startedAt: ago((end + 91) * MIN) })] }));
    expect(find("slow-step", { runs: long({ pausedMs: 60 * MIN }), history: usual })).toEqual([]);
    const f = find("slow-step", { runs: long({ pausedMs: 20 * MIN }), history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, slowest_minutes: 71, usual_minutes: 14 });
    expect(find("slow-step", { runs: long({ slotWaitMs: 30 * MIN, pausedMs: 30 * MIN }), history: usual })).toEqual([]);
  });

  it("does not report a step that ran the full suite several times (test_develop, #1441)", () => {
    const withRuns = (b: number, testRuns: object) =>
      done(b, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: b * MIN, testRuns, startedAt: ago(40 * MIN) })] });
    const usual = buildHistory(Array.from({ length: 10 }, () => withRuns(10, { full: 1 })));
    const visits = (full: number, recorded = true) =>
      [10, 20, 30].map((end) =>
        done(50, { ...(recorded ? { testRecording: 1 as const } : {}), history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 50 * MIN, testRuns: { full }, startedAt: ago((end + 50) * MIN) })] }));
    expect(find("slow-step", { runs: visits(5), history: usual })).toEqual([]);
    const f = find("slow-step", { runs: visits(1), history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, usual_minutes: 10, slowest_minutes: 50 });
    const mixed = buildHistory([...Array.from({ length: 7 }, () => withRuns(10, { full: 1 })), ...Array.from({ length: 3 }, () => withRuns(30, { full: 3 }))]);
    const g = find("slow-step", { runs: visits(1), history: mixed });
    expect(g).toHaveLength(1);
    expect(g[0]!.evidence.counts).toMatchObject({ usual_minutes: 10, slowest_minutes: 50 });
    // Visits of a run from before the counts were recorded are whole-visit times: not judged against a per-run baseline.
    expect(find("slow-step", { runs: visits(1, false), history: mixed })).toEqual([]);
  });

  describe("time budget per file (#1659)", () => {
    // The figures are made up from the evidence of the issue: the usual time was about 0 min, the slowest 4 min.
    const budgetFlow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "test_budget_1", type: "shell", run: "x" }]);
    const visit = (sec: number, testRuns: object, endedMinAgo = 40) =>
      done(0, { flowDef: budgetFlow, testRecording: 1, history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "test_budget_1", durationMs: sec * 1000, testRuns, startedAt: ago(endedMinAgo * MIN + sec * 1000) })] });
    const usual = (sec: number, files: number) => Array.from({ length: 10 }, () => visit(sec, { alone: files }));
    const seven = (sec: number, files: number) => Array.from({ length: 7 }, (_, i) => visit(sec, { alone: files }, 10 * (i + 1)));
    const none = Array.from({ length: 30 }, () => visit(0.1, {}));

    it("does not report a story that only changed more test files", () => {
      expect(find("slow-step", { runs: seven(240, 5), history: buildHistory(usual(24, 1)) })).toEqual([]);
      expect(find("slow-step", { runs: seven(240, 5), history: buildHistory([...usual(24, 1), ...none]) })).toEqual([]);
    });

    it("reports the same minutes when they are for one file", () => {
      const f = find("slow-step", { runs: seven(240, 1), history: buildHistory(usual(24, 1)) });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("slow-step|acme/app|issue-gitflow|test_budget_1");
    });

    it("reports files that all got slower, while none went over its budget", () => {
      expect(find("slow-step", { runs: seven(300, 5), history: buildHistory(usual(20, 5)) })).toHaveLength(1);
    });

    it("does not report files that got slower up to the time limit: the budget step records them as over (#2015)", () => {
      // 60 s per file is the limit of a 20 s budget: every file is `over`, as tools/test-budget.mjs writes it.
      const runs = Array.from({ length: 7 }, (_, i) => visit(300, { alone: 5, over: 5 }, 10 * (i + 1)));
      expect(find("slow-step", { runs, history: buildHistory(usual(20, 5)) })).toEqual([]);
    });

    it("does not report visits whose files went over the budget (#2015)", () => {
      // The figures of the evidence: usual 0 min, slowest 1 min, three visits of 150 s with two heavy files each.
      const history = buildHistory([...usual(15, 1), ...none]);
      const heavy = (testRuns: object) => [10, 20, 30].map((m) => visit(150, testRuns, m));
      const f = find("slow-step", { runs: heavy({ alone: 2 }), history });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 3, usual_minutes: 0, slowest_minutes: 1 });
      expect(find("slow-step", { runs: heavy({ alone: 2, over: 2 }), history })).toEqual([]);
    });

    it("leaves a visit under 2 minutes alone, also with one slow file among fast ones", () => {
      expect(find("slow-step", { runs: seven(76, 5), history: buildHistory(usual(20, 5)) })).toEqual([]);
    });
  });

  describe("risky check (#1936)", () => {
    // Made-up figures from the evidence of the issue: 4 of 23 visits slow, usual 0 min, slowest 16 min.
    const riskyFlow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "risky_check", type: "shell", run: "x" }]);
    const visit = (sec: number, testRuns: object, endedMinAgo = 40) =>
      done(0, { flowDef: riskyFlow, testRecording: 1, history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "risky_check", durationMs: sec * 1000, testRuns, startedAt: ago(endedMinAgo * MIN + sec * 1000) })] });
    const noTests = (count: number) => Array.from({ length: count }, () => visit(0.1, {}));
    const chain = (minutes: number[], testRuns: object) => minutes.map((m, i) => visit(m * 60, testRuns, 10 + 10 * i));
    const slowFinding = (runs: ReturnType<typeof visit>[], history: ReturnType<typeof visit>[]) => find("slow-step", { runs, history: buildHistory(history) });

    it("does not report chain-test visits against visits that ran no test (warm-up: too few per-file samples)", () => {
      const history = [...noTests(30), ...chain([6, 6, 6], { alone: 3 })];
      expect(slowFinding([...noTests(19), ...chain([10, 12, 14, 16], { alone: 3 })], history)).toEqual([]);
    });

    it("judges ordinary chain-test visits per file once there are enough, mixed with no-test visits", () => {
      const history = [...noTests(30), ...chain(Array.from({ length: 12 }, () => 6), { alone: 3 })];
      // 2 min per file, as usual: not slow, though far above the whole-visit time of the no-test visits
      expect(slowFinding([...noTests(19), ...chain([6, 6, 7, 6], { alone: 3 })], history)).toEqual([]);
    });

    it("the same visits without the records are reported (the old behaviour)", () => {
      const f = slowFinding([...noTests(19), ...chain([10, 12, 14, 16], {})], noTests(30));
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("slow-step|acme/app|issue-gitflow|risky_check");
      expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 4, visits: 23, usual_minutes: 0 });
    });

    it("still reports chain tests that really got slower", () => {
      const history = Array.from({ length: 10 }, () => visit(6 * 60, { alone: 3 }));
      const f = slowFinding(chain([20, 20, 20], { alone: 1 }), history);
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("slow-step|acme/app|issue-gitflow|risky_check");
    });
  });

  it("reports the slowest visit per full test run, not the whole visit (#1441 review)", () => {
    const usual = buildHistory(Array.from({ length: 10 }, () => done(10)));
    const twoRuns = [10, 20, 30].map((end) =>
      done(100, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: 100 * MIN, testRuns: { full: 2 }, startedAt: ago((end + 100) * MIN) })] }));
    const f = find("slow-step", { runs: twoRuns, history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toMatchObject({ usual_minutes: 10, slowest_minutes: 50 });
  });

  describe("agent step (#1592)", () => {
    // Synthetic numbers: the real run times of the report were not available.
    const agentFlow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "b", type: "claude", prompt: "p" }]);
    const agentRun = (minutes: number, testRuns: object, endedMinAgo: number) =>
      done(minutes, {
        flowDef: agentFlow, testRecording: 1,
        history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", type: "claude", durationMs: minutes * MIN, ...testRuns, startedAt: ago((endedMinAgo + minutes) * MIN) })],
      });
    const usual = buildHistory(Array.from({ length: 10 }, () => agentRun(30, { testRuns: { full: 5 } }, 40)));
    const visits = (minutes: number, testRuns: object) => [10, 20, 30].map((end) => agentRun(minutes, testRuns, end));

    it("an agent step that ran fewer full suites is not reported (implement, #1592)", () => {
      expect(find("slow-step", { runs: visits(30, { testRuns: { full: 1 } }), history: usual })).toEqual([]);
      expect(find("slow-step", { runs: visits(30, {}), history: usual })).toEqual([]);
    });

    it("still reports an agent step that really got slower", () => {
      const f = find("slow-step", { runs: visits(100, { testRuns: { full: 1 } }), history: usual });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("slow-step|acme/app|issue-gitflow|b");
      expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, usual_minutes: 30, slowest_minutes: 100, slow_by_whole_time: 3 });
    });
  });

  describe("an agent step with more work (#1681)", () => {
    // Made-up figures built from the report (8 of 25 slow, usual 16%, usual 2 minutes, slowest 14): turns and calls were not in it.
    const agentFlow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "b", type: "claude", prompt: "p" }]);
    interface Visit { min: number; agentTime: NonNullable<StepRecord["agentTime"]> }
    const short: Visit = { min: 2, agentTime: { turns: 12, modelMs: 1.5 * MIN, toolMs: 0.5 * MIN, calls: 11 } };
    const heavy = (min: number): Visit => ({ min, agentTime: { turns: 84, modelMs: 11 * MIN, toolMs: 3 * MIN, calls: 83 } });
    const times = (count: number, v: Visit) => Array.from({ length: count }, () => v);
    const runsOf = (visits: Visit[], timed = true) =>
      visits.map(({ min, agentTime }, i) =>
        done(min, { flowDef: agentFlow, history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", type: "claude", durationMs: min * MIN, ...(timed ? { agentTime } : {}), startedAt: ago((10 + i + min) * MIN) })] }));
    const baseline = [...times(32, short), ...times(5, heavy(14)), heavy(15)];
    const window = [...times(17, short), ...times(8, heavy(14))];

    it("does not report long visits that only had more turns and calls", () => {
      expect(find("slow-step", { runs: runsOf(window), history: buildHistory(runsOf(baseline)) })).toEqual([]);
    });

    it("reports the same visits without the timing figures, as before", () => {
      const f = find("slow-step", { runs: runsOf(window, false), history: buildHistory(runsOf(baseline, false)) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toEqual({ slow_visits: 8, visits: 25, usual_slow_percent: 16, usual_minutes: 2, slowest_minutes: 14, slow_by_whole_time: 8 });
    });

    it.each([
      ["model turns", { modelMs: 7.5 * MIN }],
      ["tool calls", { toolMs: 6.5 * MIN }],
    ])("reports an agent step with slower %s", (_what, slower) => {
      const slow: Visit = { min: 8, agentTime: { ...short.agentTime, ...slower } };
      const f = find("slow-step", { runs: runsOf(times(3, slow)), history: buildHistory(runsOf(times(10, short))) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 3, visits: 3, usual_minutes: 2, slowest_minutes: 8 });
    });

    it("gives at most one finding, in whole visits, for old and new records together", () => {
      const slower: Visit = { min: 8, agentTime: { ...short.agentTime, modelMs: 7.5 * MIN } };
      const history = buildHistory([...runsOf(times(10, short)), ...runsOf(times(10, short), false)]);
      const f = find("slow-step", { runs: [...runsOf(times(3, slower)), ...runsOf(times(3, slower), false), ...runsOf([heavy(14)])], history });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("slow-step|acme/app|issue-gitflow|b");
      expect(f[0]!.summary).toContain("Step b of flow issue-gitflow took more than 3 times its usual time, 6 of 7 times");
      expect(f[0]!.evidence.counts).toMatchObject({ usual_minutes: 2, slowest_minutes: 8 });
    });
  });

  describe("a rare agent step (resolve_conflicts, #1692)", () => {
    // Made-up figures built from the report (5 of 5 slow, usual 40%, usual 2 minutes, slowest 40): the run records were not available.
    const gitFlow = flowDef([{ id: "implement", type: "claude", prompt: "p" }, { id: "resolve_conflicts", type: "claude", prompt: "p" }]);
    /** About 7.5 s per model turn and 2.7 s per tool call, whatever the visit took. */
    const atSpeed = (min: number) => ({ turns: 8 * min, modelMs: 1 * min * MIN, toolMs: 0.36 * min * MIN, calls: 8 * min });
    const runOf = (resolve: { min: number; timed: boolean; modelFactor?: number } | undefined, endedMinAgo: number) =>
      done(2, {
        flowDef: gitFlow,
        history: [
          rec({ id: "implement", type: "claude", durationMs: 2 * MIN, agentTime: atSpeed(2), startedAt: ago((endedMinAgo + 60) * MIN) }),
          ...(resolve
            ? [rec({ id: "resolve_conflicts", type: "claude", durationMs: resolve.min * MIN, startedAt: ago((endedMinAgo + resolve.min) * MIN),
              ...(resolve.timed ? { agentTime: { ...atSpeed(resolve.min), modelMs: atSpeed(resolve.min).modelMs * (resolve.modelFactor ?? 1) } } : {}) })]
            : []),
        ],
      });
    const baseline = buildHistory([
      ...Array.from({ length: 10 }, () => runOf(undefined, 500)),
      ...[2, 2, 2, 2, 2, 2, 15, 15, 15, 15].map((min) => runOf({ min, timed: false }, 500)),
    ]);
    const visitsOf = (timed: boolean, modelFactor = 1) => [14, 20, 28, 35, 40].map((min, i) => runOf({ min, timed, modelFactor }, 10 + 10 * i));

    it("does not report long visits that ran at the usual speed of the flow's other agent visits", () => {
      expect(find("slow-step", { runs: visitsOf(true), history: baseline })).toEqual([]);
    });

    it("reports the same visits without the timing figures, as before", () => {
      const f = find("slow-step", { runs: visitsOf(false), history: baseline });
      expect(f).toHaveLength(1);
      expect(f[0]?.fingerprint).toBe("slow-step|acme/app|issue-gitflow|resolve_conflicts");
      expect(f[0]?.evidence.counts).toEqual({ slow_visits: 5, visits: 5, usual_slow_percent: 40, usual_minutes: 2, slowest_minutes: 40, slow_by_whole_time: 5 });
    });

    it("reports visits with model turns much slower than the other agent visits", () => {
      const f = find("slow-step", { runs: visitsOf(true, 5), history: baseline });
      expect(f).toHaveLength(1);
      expect(f[0]?.fingerprint).toBe("slow-step|acme/app|issue-gitflow|resolve_conflicts");
    });
  });

  describe("an agent step that runs the tests itself (address_reliability, #1880)", () => {
    // The real chain (engine record → run.json → Monitor → stored finding) is in monitor-agent-timing-chain.test.ts.
    // Made-up figures built from the report (5 of 15 slow, usual 0%, usual 2 minutes, slowest 18): the run records were not available.
    const reliabilityFlow = flowDef([{ id: "implement", type: "claude", prompt: "p" }, { id: "address_reliability", type: "claude", prompt: "p" }]);
    /** A visit of `min` minutes at the usual 7.5 s per model turn; the rest is tool time. */
    const usualSpeed = { turns: 12, modelMs: 1.5 * MIN, toolMs: 0.5 * MIN, calls: 11 };
    const longSpeed = (min: number, full: number) => ({ turns: 24, modelMs: 3 * MIN, toolMs: (min - 3) * MIN, calls: 22 + 2 * full });
    /** The same minutes with model turns four to eight times slower than usual. */
    const slowTurns = (min: number) => ({ turns: 12, modelMs: (min - 1) * MIN, toolMs: MIN, calls: 12 });
    const runOf = (min: number, endedMinAgo: number, extra: Partial<StepRecord> = {}) =>
      done(2, { flowDef: reliabilityFlow, history: [rec({ id: "address_reliability", type: "claude", durationMs: min * MIN, startedAt: ago((endedMinAgo + min) * MIN), ...extra })] });
    const baseline = buildHistory(Array.from({ length: 12 }, () => runOf(2, 500, { agentTime: usualSpeed })));
    const window = (long: (min: number) => Partial<StepRecord>) => [
      ...Array.from({ length: 10 }, (_, i) => runOf(2, 10 + 10 * i, { agentTime: usualSpeed })),
      ...[7, 9, 12, 15, 18].map((min, i) => runOf(min, 10 + 10 * i, long(min))),
    ];
    const withTests = (min: number) => ({ testRuns: { full: 2 }, agentTime: longSpeed(min, 2) });

    it("does not report visits whose long tool time is their own test runs", () => {
      expect(find("slow-step", { runs: window(withTests), history: baseline })).toEqual([]);
    });

    it("reports the same visits without test runs, as the report shows", () => {
      const f = find("slow-step", { runs: window((min) => ({ agentTime: longSpeed(min, 0) })), history: baseline });
      expect(f).toHaveLength(1);
      expect(f[0]?.fingerprint).toBe("slow-step|acme/app|issue-gitflow|address_reliability");
      expect(f[0]?.evidence.counts).toEqual({ slow_visits: 5, visits: 15, usual_slow_percent: 0, usual_minutes: 2, slowest_minutes: 18 });
    });

    it("counts the slow visits that were judged on their whole time", () => {
      const f = find("slow-step", { runs: window(() => ({})), history: baseline });
      expect(f).toHaveLength(1);
      expect(f[0]?.evidence.counts).toMatchObject({ slow_visits: 5, visits: 15, slow_by_whole_time: 5 });
    });

    it("still reports visits with test runs whose model turns are much slower", () => {
      const f = find("slow-step", { runs: window((min) => ({ testRuns: { full: 1 }, agentTime: slowTurns(min) })), history: baseline });
      expect(f).toHaveLength(1);
      expect(f[0]?.evidence.counts).toMatchObject({ slow_visits: 5, visits: 15 });
      expect(f[0]?.evidence.counts).not.toHaveProperty("slow_by_whole_time");
    });
  });

  it("does not count a visit outside the window, and needs a history", () => {
    expect(find("slow-step", { runs: [slow(10), slow(20), slow(25 * 60)], history })).toEqual([]);
    expect(find("slow-step", { runs: [slow(10), slow(20), slow(30)] })).toEqual([]);
    expect(find("slow-step", { runs: [slow(10), slow(20), slow(30)], history: new Map() })).toEqual([]);
  });

  it("uses the factor and the number of times from the config", () => {
    const runs = [slow(10), slow(20), slow(30)];
    expect(find("slow-step", { runs, history, config: withConfig({ slow_step: { times: 4 } }) })).toEqual([]);
    expect(find("slow-step", { runs, history, config: withConfig({ slow_step: { factor: 6 } }) })).toEqual([]);
  });

  it("needs 10 usual times", () => {
    const short = buildHistory([10, 10, 12, 15, 20, 10, 10, 12, 15].map((b) => done(b)));
    expect(find("slow-step", { runs: [slow(10), slow(20), slow(30)], history: short })).toEqual([]);
  });

  /** A visit of b that took `minutes` and ended `endedMinAgo` ago. */
  const took = (minutes: number, endedMinAgo = 10) => done(minutes, { history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: minutes * MIN, startedAt: ago((endedMinAgo + minutes) * MIN) })] });
  /** Usual times of b: `quick` times 2 minutes and `long` times 15 minutes. */
  const varied = (quick: number, long: number) => buildHistory([...Array<number>(quick).fill(2), ...Array<number>(long).fill(15)].map((b) => done(b)));
  /** The slow-step findings for `quick` visits of 2 minutes and `long` visits of 15 minutes. */
  const judge = (usual: ReturnType<typeof varied>, quick: number, long: number) =>
    find("slow-step", { runs: [...Array.from({ length: quick }, () => took(2)), ...Array.from({ length: long }, () => took(15))], history: usual });

  // Modelled on the report about address_review_1; the real run times were not available.
  it("a step that is often slow is not reported (address_review_1)", () => {
    expect(judge(varied(7, 3), 6, 4)).toEqual([]);
  });

  it("reports a step that is often slow only when it is slow clearly more often", () => {
    const usual = varied(7, 3);
    const f = judge(usual, 2, 8);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 8, visits: 10, usual_slow_percent: 30, usual_minutes: 2, slowest_minutes: 15 });
    expect(f[0]!.summary).toContain("8 of 10 times in 24 hours (usually 30% of its visits)");
    expect(judge(usual, 3, 7)).toHaveLength(1);
    expect(judge(usual, 4, 6)).toEqual([]); // exactly twice the expected number, although the sum of shares is just under 3
  });

  it("reports an excess of exactly `times`, also when the sum of shares is rounded up", () => {
    const f = judge(varied(9, 1), 15, 5);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 5, visits: 20, usual_slow_percent: 10 });
  });

  /** `count` visits of b that took `minutes` and recorded `testRuns`. */
  const times = (count: number, minutes: number, testRuns: object) =>
    Array.from({ length: count }, () =>
      done(minutes, { testRecording: 1, history: [rec({ id: "a", durationMs: 5 * MIN }), rec({ id: "b", durationMs: minutes * MIN, testRuns, startedAt: ago((10 + minutes) * MIN) })] }));
  const reused = (count: number) => times(count, 0.1, { reused: 1 });
  const real = (count: number, minutes = 15) => times(count, minutes, { full: 1 });

  // The numbers are synthetic and match the report: 8 of 23 visits slow against a usual share of 16%.
  it("a step that usually reuses an earlier pass is not reported (baseline_tests, #1500)", () => {
    const usual = buildHistory([...reused(16), ...real(3)]);
    expect(find("slow-step", { runs: [...reused(15), ...real(8)], history: usual })).toEqual([]);
  });

  it("still reports real runs that got slower when the step often reuses", () => {
    const usual = buildHistory([...reused(16), ...real(10)]);
    const f = find("slow-step", { runs: real(3, 60), history: usual });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ slow_visits: 3, visits: 3, usual_slow_percent: 0, usual_minutes: 15, slowest_minutes: 60 });
    expect(find("slow-step", { runs: real(8), history: usual })).toEqual([]);
  });

  it("still reports long work after a reused pass", () => {
    const f = find("slow-step", { runs: times(3, 60, { reused: 1 }), history: buildHistory(real(10)) });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 3, usual_minutes: 15, slowest_minutes: 60 });
  });

  it("does not count visits outside the window", () => {
    const old = [...Array.from({ length: 5 }, () => took(2, 25 * 60)), took(60, 25 * 60)];
    const f = find("slow-step", { runs: [slow(10), slow(20), slow(30), ...old], history });
    expect(f[0]!.evidence.counts).toMatchObject({ slow_visits: 3, visits: 3 });
  });
});

describe("waiting label not under Needs you", () => {
  const cfg = (over: Record<string, unknown> = {}) => WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m", ...over });
  const ok = { id: "w", lastActions: [], lastOk: ago(MIN) } as never;
  const item = (issue: number, since: number, over: Record<string, unknown> = {}) => ({ watcher: "w", repo: "acme/app", issue, label: "needs-info" as const, since: ago(since), ...over });
  const go = (over: Partial<DetectorInput> = {}) => find("waiting-unlisted", { watchers: [{ cfg: cfg(), status: ok }], unlisted: [item(12, 11 * MIN)], ...over });

  it("fires after the grace time", () => {
    const out = go();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      fingerprint: "waiting-unlisted|w", severity: "minor", about: "foundry", repo: "acme/app",
      evidence: { counts: { issues: 1 }, watchers: ["w"], lines: ["#12: needs-info, not under Needs you for 11 minutes"] },
    });
  });
  it("is quiet inside the grace time (2 × every)", () => {
    expect(go({ unlisted: [item(12, 10 * MIN)] })).toEqual([]);
    expect(go({ watchers: [{ cfg: cfg({ every: "10m" }), status: ok }] })).toEqual([]);
  });
  it("is quiet for the watcher's state and the server's state", () => {
    expect(go({ watchers: [{ cfg: cfg(), status: { ...(ok as object), lastError: "x" } as never }] })).toEqual([]);
    expect(go({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [] } as never }] })).toEqual([]);
    expect(go({ watchers: [{ cfg: cfg({ enabled: false }), status: ok }] })).toEqual([]);
    expect(go({ watchers: [] })).toEqual([]);
    expect(go({ watchers: [{ cfg: cfg({ every: "nonsense" }), status: ok }] })).toEqual([]);
    expect(go({ asleep: true })).toEqual([]);
    expect(go({ restart: { why: "new_version", since: ago(MIN) } })).toEqual([]);
    expect(go({ unlisted: undefined })).toEqual([]);
  });
  it("starts the clock again after a wake-up", () => {
    expect(go({ unlisted: [item(12, 60 * MIN)], wokeAt: ago(2 * MIN) })).toEqual([]);
  });
  it("makes one finding for seven issues, with five lines in order and no titles", () => {
    const out = go({ unlisted: [7, 3, 5, 1, 6, 2, 4].map((i) => item(i, 20 * MIN)) });
    expect(out).toHaveLength(1);
    expect(out[0]!.evidence.counts).toMatchObject({ issues: 7, minutes: 20 });
    expect(out[0]!.evidence.lines).toHaveLength(5);
    expect(out[0]!.evidence.lines![0]).toMatch(/^#1:/);
    expect(out[0]!.evidence.lines![4]).toMatch(/^#5:/);
  });
  it("makes one finding per watcher and names waiting-approval", () => {
    const out = go({
      watchers: [{ cfg: cfg(), status: ok }, { cfg: cfg({ id: "v", github_repo: "acme/other" }), status: { ...(ok as object), id: "v" } as never }],
      unlisted: [item(1, 20 * MIN, { label: "waiting-approval" }), item(2, 20 * MIN, { watcher: "v", repo: "acme/other" })],
    });
    expect(out.map((f) => f.fingerprint)).toEqual(["waiting-unlisted|w", "waiting-unlisted|v"]);
    expect(out[0]!.evidence.lines![0]).toContain("waiting-approval");
  });
});

describe("a story that waits too long (long-wait)", () => {
  const cfg = (over: Record<string, unknown> = {}) => WatcherSchema.parse({ id: "w", github_repo: "acme/app", ...over });
  const base = (issue: number, repo = "acme/app") => ({ repo, issue, title: "t" });
  const holdOf = (kind: Parameters<typeof nextStep>[0], waiting: number, over: Parameters<typeof nextStep>[2] = {}, issue = 12) =>
    ({ ...toHold(nextStep(kind, base(issue), { watched: true, ...over })), seen: ago(MIN), waiting: ago(waiting) });
  const watcher = (holds: unknown[], over: object = {}, issues?: unknown[]) =>
    ({ cfg: cfg(), status: { id: "w", lastActions: [], lastOk: ago(MIN), holds, ...over }, ...(issues ? { issues } : {}) }) as never;
  const go = (holds: unknown[], over: Partial<DetectorInput> = {}) => find("long-wait", { watchers: [watcher(holds)], ...over });
  const queueOf = (pending: object[]) => ({ pending, active: [], concurrency: 2 }) as never;
  const job = (over: object = {}) => ({ runId: "q", enqueuedAt: ago(7 * HOUR), githubRepo: "acme/app", issue: "12", ...over });
  const long = 6 * HOUR + MIN;

  it("reports a story that waited longer than wait_hours, with what it waits for", () => {
    const hold = holdOf("one_at_a_time", long);
    const out = go([hold]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ fingerprint: "long-wait|acme/app", severity: "minor", repo: "acme/app", evidence: { counts: { stories: 1, hours: 6 }, watchers: ["w"] } });
    expect(out[0]!.evidence.lines![0]).toContain(`#12: ${hold.next.status.slice(0, 40)}`);
    expect(go([holdOf("one_at_a_time", 6 * HOUR - MIN)])).toEqual([]);
    expect(go([holdOf("one_at_a_time", 7 * HOUR)], { config: withConfig({ wait_hours: 8 }) })).toEqual([]);
    expect(go([{ ...holdOf("one_at_a_time", 0), waiting: undefined, seen: ago(long) }])).toHaveLength(1);
  });

  it("ignores waits for a person, limits, releases, epics and chains within the repository", () => {
    for (const kind of ["questions", "owner_action", "daily_budget", "release", "epic"] as const) expect(go([holdOf(kind, long)])).toEqual([]);
    expect(go([holdOf("dependency", long, { blockers: [{ issue: 3 }] })])).toEqual([]);
    expect(go([holdOf("dependency", long, { blockers: [{ issue: 3, repo: "acme/lib" }] })])).toHaveLength(1);
    expect(go([holdOf("dependency", long, { blockers: [{ issue: 3, repo: "acme/lib", noSignIn: true }] })])).toEqual([]);
  });

  it("is quiet when asleep, shortly after a wake-up and for a watcher with an error or switched off", () => {
    const holds = [holdOf("one_at_a_time", long)];
    expect(go(holds, { asleep: true })).toEqual([]);
    expect(go(holds, { wokeAt: ago(HOUR) })).toEqual([]);
    expect(find("long-wait", { watchers: [watcher(holds, { lastError: "x" })] })).toEqual([]);
    expect(find("long-wait", { watchers: [{ cfg: cfg({ enabled: false }), status: { id: "w", lastActions: [], holds } } as never] })).toEqual([]);
  });

  it("reports queued jobs, counting the wait before they were queued, once per story", () => {
    const run = (pending: object[], watchers: DetectorInput["watchers"] = []) => find("long-wait", { queue: queueOf(pending), watchers });
    expect(run([job()])[0]).toMatchObject({ fingerprint: "long-wait|acme/app", evidence: { counts: { stories: 1, hours: 7 } } });
    expect(run([job({ limit: "budget" })])).toEqual([]);
    expect(run([job({ draining: true })])).toEqual([]);
    expect(run([job({ source: "refinement x" })])).toEqual([]);
    expect(run([job({ issue: undefined, githubRepo: undefined, runRepo: "acme/app" })])).toEqual([]);
    expect(run([job({ enqueuedAt: ago(2 * HOUR) })])).toEqual([]);
    // held for five hours, then queued for two
    expect(run([job({ enqueuedAt: ago(2 * HOUR) })], [watcher([], {}, [{ issue: 12, title: "t", waiting: ago(7 * HOUR) }])])).toHaveLength(1);
    expect(run([job()], [watcher([holdOf("starting", long)])])[0]!.evidence.counts).toMatchObject({ stories: 1 });
  });

  it("counts a slot wait only while no job starts (a backlog is not a stop)", () => {
    const run = (pending: object[], over: Partial<DetectorInput> = {}) => find("long-wait", { queue: queueOf(pending), ...over });
    const old = job({ enqueuedAt: ago(8 * HOUR + 35 * MIN) });
    expect(run([old], { storyStart: ago(20 * MIN) })).toEqual([]);
    // a scheduler start time that is no story start (a refinement run, a chore, a restart) does not clear the wait
    expect(run([old], { lastStart: ago(20 * MIN) })).toHaveLength(1);
    const out = run([old], { storyStart: ago(7 * HOUR) });
    expect(out).toHaveLength(1);
    expect(out[0]!.evidence.counts).toEqual({ stories: 1, hours: 8 });
    expect(out[0]!.evidence.lines![0]).toContain("queued");
    expect(out[0]!.evidence.lines![0]).toMatch(/for 8 hours$/);
    expect(run([old])).toHaveLength(1);
    for (const kind of ["queued", "starting"] as const) {
      expect(go([holdOf(kind, long)], { storyStart: ago(HOUR) })).toEqual([]);
      expect(go([holdOf(kind, long)], { storyStart: ago(7 * HOUR) })).toHaveLength(1);
    }
    expect(go([holdOf("queued", long)], { storyStart: ago(7 * HOUR), wokeAt: ago(HOUR) })).toEqual([]);
  });

  it("keeps judging the other kinds while jobs start", () => {
    for (const kind of ["one_at_a_time", "capped"] as const) expect(go([holdOf(kind, long)], { storyStart: ago(MIN) })).toHaveLength(1);
  });

  it("does not count the time of an ignored wait (real stampHolds and waitStarts chain)", () => {
    const issue = 12;
    const first = (kind: "dependency" | "one_at_a_time") => ({ ...holdOf(kind, 0, kind === "dependency" ? { blockers: [{ issue: 3 }] } : {}), seen: ago(8 * HOUR), waiting: ago(8 * HOUR) });
    const chain = (kind: "dependency" | "one_at_a_time") => {
      const before = [first(kind)];
      const next = [{ ...holdOf("one_at_a_time", 0), seen: ago(0), waiting: undefined }];
      stampHolds(before, next, new Date().toISOString(), waitStarts(before));
      return go(next, { watchers: [watcher(next, {}, [{ issue, title: "t", waiting: next[0]!.waiting, waitingJudged: kind !== "dependency" }])] });
    };
    expect(chain("dependency")).toEqual([]);
    expect(chain("one_at_a_time")).toHaveLength(1);
  });

  it("gives one finding per repository", () => {
    const other = { ...holdOf("capped", long), next: nextStep("capped", base(4, "acme/other"), {}), issue: 4 };
    expect(go([holdOf("capped", long), other]).map((f) => f.fingerprint)).toEqual(["long-wait|acme/app", "long-wait|acme/other"]);
  });

  it("names the reason that holds now when a bug story finished or started", () => {
    const bug = { runId: "b", priority: true, githubRepo: "acme/app", enqueuedAt: ago(MIN) };
    const status = (kind: "bug_first" | "held_unknown") => nextStep(kind, base(12), { watched: true }).status;
    expect(go([holdOf("bug_first", long)])[0]!.evidence.lines![0]).toContain(status("held_unknown").slice(0, 60));
    expect(go([holdOf("held_unknown", long)], { liveQueue: queueOf([bug]) })[0]!.evidence.lines![0]).toContain(status("bug_first").slice(0, 60));
  });

  it("leaves the monitor's own repair stories out, and keeps the others", () => {
    const watchers = [watcher([holdOf("one_at_a_time", long), holdOf("one_at_a_time", long, {}, 13)])];
    const seen = withoutStoryRuns({ runs: [], active: [], watchers, locks: [] }, new Set(["acme/app#12"]));
    const out = find("long-wait", { watchers: seen.watchers });
    expect(out[0]!.evidence.counts).toMatchObject({ stories: 1 });
    expect(out[0]!.evidence.lines![0]).toMatch(/^#13:/);
  });
});

describe("a story held back for no known reason", () => {
  const cfg = (over: Record<string, unknown> = {}) => WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m", ...over });
  const holdOf = (kind: "held_unknown" | "bug_first", seen: string | undefined, issue = 5) =>
    ({ ...toHold(nextStep(kind, { repo: "acme/app", issue, title: "t" }, { watched: true })), seen });
  const st = (holds: unknown[], lastOk = ago(MIN)) => ({ id: "w", lastActions: [], lastOk, holds }) as never;
  const go = (holds: unknown[], over: Partial<DetectorInput> = {}, lastOk?: string) =>
    find("held-unknown", { watchers: [{ cfg: cfg(), status: st(holds, lastOk) }], ...over });
  const bug = { runId: "b", priority: true, githubRepo: "acme/app" };

  it("fires for a held_unknown hold seen longer than 2 checks, with no run id", () => {
    const out = go([holdOf("held_unknown", ago(11 * MIN))]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ fingerprint: "held-unknown|w", severity: "major", about: "foundry", repo: "acme/app", evidence: { counts: { issues: 1 }, watchers: ["w"] } });
    expect(JSON.stringify(out)).not.toMatch(/20261001-/);
  });
  it("is quiet for a new hold, for a live bug story, a restart, sleep and a wake-up", () => {
    expect(go([holdOf("held_unknown", ago(9 * MIN))])).toEqual([]);
    const old = [holdOf("held_unknown", ago(30 * MIN))];
    expect(go(old, { queue: { pending: [bug], active: [], concurrency: 2 } as never })).toEqual([]);
    expect(go(old, { queue: { pending: [], active: [{ runId: "a", priority: true, githubRepo: "Acme/App" }], concurrency: 2 } as never })).toEqual([]);
    expect(go(old, { restart: { why: "new_version", since: ago(MIN) } })).toEqual([]);
    expect(go(old, { asleep: true })).toEqual([]);
    expect(go(old, { wokeAt: ago(2 * MIN) })).toEqual([]);
  });
  it("is quiet for other kinds, a disabled watcher and a watcher with an error", () => {
    expect(go([{ ...holdOf("held_unknown", ago(30 * MIN)), next: nextStep("starting", { repo: "acme/app", issue: 5, title: "t" }, {}) }])).toEqual([]);
    expect(find("held-unknown", { watchers: [{ cfg: cfg({ enabled: false }), status: st([holdOf("held_unknown", ago(30 * MIN))]) }] })).toEqual([]);
    expect(find("held-unknown", { watchers: [{ cfg: cfg(), status: { ...(st([holdOf("held_unknown", ago(30 * MIN))]) as object), lastError: "x" } as never }] })).toEqual([]);
  });
  it("counts a stored bug_first with no live bug story only when the last check is old", () => {
    expect(go([holdOf("bug_first", ago(60 * MIN))])).toEqual([]);
    expect(go([holdOf("bug_first", ago(60 * MIN))], {}, ago(20 * MIN))).toHaveLength(1);
    expect(go([holdOf("bug_first", ago(60 * MIN))], { queue: { pending: [bug], active: [], concurrency: 2 } as never }, ago(20 * MIN))).toEqual([]);
  });
  it("makes one finding per watcher, lists at most five issues in order", () => {
    const out = go([7, 3, 5, 1, 6, 2, 4].map((n) => holdOf("held_unknown", ago(20 * MIN), n)));
    expect(out).toHaveLength(1);
    expect(out[0]!.evidence.lines).toHaveLength(5);
    expect(out[0]!.evidence.lines![0]).toMatch(/^#1:/);
  });
});

describe("a chain that can never start", () => {
  const T = "claude-factory";
  const issue = (number: number, dependsOn: number[] = [], over: Partial<IssueRecord> = {}): IssueRecord =>
    ({ number, title: `t${number}`, state: "open", labels: [T], createdAt: ago(HOUR), dependsOn, ...over });
  const L = (issues: IssueRecord[], over: Partial<IssueListInput> = {}): IssueListInput =>
    ({ repo: "acme/app", watchers: ["w"], labels: [T], cut: false, issues, parked: [], ...over });
  const go = (...lists: IssueListInput[]) => find("dead-chain", { issueLists: lists });
  const bare = (n: number, over: Partial<IssueRecord> = {}) => issue(n, [], { labels: [], ...over });

  it("reports a chain that waits for an issue without the trigger label", () => {
    const out = go(L([issue(120, [118]), issue(118, [7]), bare(7)]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      detector: "dead-chain", fingerprint: "dead-chain|acme/app#7", severity: "minor", about: "foundry", repo: "acme/app",
      summary: "2 stories wait for #7, which has no claude-factory label.",
      evidence: { lines: ["#118 → #7", "#120 → #118 → #7"], counts: { stories: 2 }, watchers: ["w"], repos: ["acme/app"] },
    });
  });

  it("records the dead end as checked data: the issue, the reason and at most 5 chains", () => {
    const first = go(L([issue(120, [118]), issue(118, [7]), bare(7)]))[0]!;
    expect(first.evidence.deadEnd).toEqual({ issue: 7, reason: "no-label", chains: [[118, 7], [120, 118, 7]] });
    const many = go(L([...[1, 2, 3, 4, 5, 6, 8].map((n) => issue(n, [7])), bare(7)]))[0]!;
    expect(many.evidence.deadEnd!.chains).toHaveLength(5);
    expect(go(L([issue(1, [7]), bare(7, { state: "closed", stateReason: "not_planned" })]))[0]!.evidence.deadEnd!.reason).toBe("not-planned");
    expect(go(L([issue(1, [7]), issue(7)], { parked: [7] }))[0]!.evidence.deadEnd!.reason).toBe("parked");
  });

  it("reports a blocker closed as not planned, and a parked one", () => {
    expect(go(L([issue(1, [7]), bare(7, { state: "closed", stateReason: "not_planned" })]))[0]!.summary).toBe("1 story waits for #7, which was closed as not planned.");
    expect(go(L([issue(1, [7]), issue(7)], { parked: [7] }))[0]!.summary).toBe("1 story waits for #7, which is parked.");
  });

  it("reports a not-planned blocker once, however many stories wait for it (#1458)", () => {
    const found = go(L([issue(1, [7]), issue(2, [7]), bare(7, { state: "closed", stateReason: "not_planned" })]));
    expect(found).toHaveLength(1);
    expect(found[0]!.summary).toBe("2 stories wait for #7, which was closed as not planned.");
  });

  it("is quiet when every dependency is buildable or done", () => {
    expect(go(L([issue(1, [7]), issue(7)]))).toEqual([]);
    expect(go(L([issue(1, [7]), bare(7, { state: "closed", stateReason: "completed" })]))).toEqual([]);
    expect(go(L([issue(1, [7]), bare(7, { state: "closed" })]))).toEqual([]);
    // a done issue is not followed past
    expect(go(L([issue(1, [7]), bare(7, { state: "closed", dependsOn: [8] }), bare(8)]))).toEqual([]);
  });

  it("does not judge a dependency that is not in the list, a cut list or an unknown list", () => {
    expect(go(L([issue(1, [999])]))).toEqual([]);
    expect(go(L([issue(1, [7]), bare(7)], { cut: true }))).toEqual([]);
    expect(find("dead-chain")).toEqual([]);
  });

  it("treats an open issue with a completion label as done, and does not follow it", () => {
    const L2 = (issues: IssueRecord[]) => L(issues, { done: ["Factory_done"] });
    expect(go(L2([issue(1, [7]), issue(7, [], { labels: [T, "Factory_done"] })]))).toEqual([]);
    expect(go(L2([issue(1, [7]), bare(7, { labels: ["Factory_done"] })]))).toEqual([]);
    // done, so the walk stops there: its own dependency is not judged
    expect(go(L2([issue(1, [7]), issue(7, [8], { labels: [T, "Factory_done"] }), bare(8)]))).toEqual([]);
    // without the completion label it is a blocker again
    expect(go(L2([issue(1, [7]), issue(7, [], { labels: [T, "Factory_go"] })])).map((f) => f.fingerprint)).toEqual([]);
    expect(go(L2([issue(1, [7]), bare(7)]))[0]!.fingerprint).toBe("dead-chain|acme/app#7");
  });

  it("is quiet when only issues without the trigger label wait", () => {
    expect(go(L([bare(1, { dependsOn: [7] }), bare(7)]))).toEqual([]);
  });

  it("ends a cycle, and still finds a blocker behind it", () => {
    expect(go(L([issue(1, [2]), issue(2, [1])]))).toEqual([]);
    expect(go(L([issue(1, [2]), issue(2, [1, 7]), bare(7)]))[0]).toMatchObject({ fingerprint: "dead-chain|acme/app#7", evidence: { counts: { stories: 2 } } });
  });

  it("gives one finding per blocker", () => {
    const out = go(L([issue(1, [7, 8]), bare(7), bare(8)]));
    expect(out.map((f) => f.fingerprint)).toEqual(["dead-chain|acme/app#7", "dead-chain|acme/app#8"]);
  });

  it("counts 7 stories and shows the 5 lowest", () => {
    const out = go(L([...[9, 3, 5, 1, 7, 2, 4].map((n) => issue(n, [50])), bare(50)]));
    expect(out[0]!.evidence.counts).toEqual({ stories: 7 });
    expect(out[0]!.evidence.lines).toEqual(["#1 → #50", "#2 → #50", "#3 → #50", "#4 → #50", "#5 → #50"]);
  });

  it("shortens a long chain", () => {
    const issues = [1, 2, 3, 4, 5, 6, 7].map((n) => issue(n, [n + 1]));
    expect(go(L([...issues, bare(8)]))[0]!.evidence.lines).toContain("#1 → #2 → … → #6 → #7 → #8");
  });

  it("names every trigger label", () => {
    expect(go(L([issue(1, [7]), bare(7)], { labels: [T, "b"] }))[0]!.summary).toBe("1 story waits for #7, which has no claude-factory or b label.");
  });

  it("counts a parked story that waits, whoever else names it", () => {
    const alone = go(L([issue(120, [7]), issue(7)], { parked: [7, 120] }));
    const named = go(L([issue(120, [7]), issue(7), issue(130, [120])], { parked: [7, 120] }));
    expect(alone[0]!.evidence.counts).toEqual({ stories: 1 });
    expect(named.find((f) => f.fingerprint.endsWith("#7"))!.evidence.counts).toEqual({ stories: 1 });
    expect(named.find((f) => f.fingerprint.endsWith("#120"))!.evidence.counts).toEqual({ stories: 1 });
  });

  it("leaves out the monitor's own repair stories as waiting stories", () => {
    expect(go(L([issue(1, [7]), issue(2, [7]), bare(7)], { skip: [1] }))[0]!.evidence.counts).toEqual({ stories: 1 });
    expect(go(L([issue(1, [7]), bare(7)], { skip: [1] }))).toEqual([]);
  });
});

describe("test leftovers", () => {
  const DAY = 24 * HOUR;
  const checked = (days: number, processes: number, repo = "acme/app", flow?: string) => ({ repo, at: NOW.getTime() - days * DAY, processes, steps: processes ? ["run_tests"] : [], ...(flow ? { flow } : {}) });

  it("records the distinct flows of the streak's runs, newest first", () => {
    const f = find("test-leftovers", { testRuns: [checked(1, 1, "acme/app", "issue-gitflow"), checked(2, 1, "acme/app", "issue-gitflow"), checked(3, 1, "acme/app", "issue-code-daily")] });
    expect(f[0]!.fingerprint).toBe("test-leftovers|acme/app");
    expect(f[0]!.evidence.flows).toEqual(["issue-gitflow", "issue-code-daily"]);
    expect(f[0]!.evidence.counts).toEqual({ runs_in_a_row: 3, processes: 3 });
  });

  it("finds a repository whose 3 newest checked runs left processes behind, also across many days", () => {
    const f = find("test-leftovers", { testRuns: [checked(9, 1), checked(1, 2), checked(5, 3), checked(12, 0)] });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.flows).toBeUndefined();
    expect(f[0]).toMatchObject({ severity: "minor", about: "project", repo: "acme/app", fingerprint: "test-leftovers|acme/app", evidence: { counts: { runs_in_a_row: 3, processes: 6 }, steps: ["run_tests"] } });
  });

  it("is quiet after 2 in a row, when the newest left none, and for a repository that has been quiet for a month", () => {
    expect(find("test-leftovers", { testRuns: [checked(1, 1), checked(2, 1), checked(3, 0), checked(4, 1)] })).toEqual([]);
    expect(find("test-leftovers", { testRuns: [checked(1, 0), checked(2, 1), checked(3, 1), checked(4, 1)] })).toEqual([]);
    expect(find("test-leftovers", { testRuns: [checked(31, 1), checked(32, 1), checked(33, 1)] })).toEqual([]);
    expect(find("test-leftovers", {})).toEqual([]);
  });

  it("keeps repositories apart", () => {
    const f = find("test-leftovers", { testRuns: [checked(1, 1), checked(2, 1), checked(1, 1, "acme/web"), checked(2, 1, "acme/web"), checked(3, 1, "acme/web")] });
    expect(f.map((x) => x.repo)).toEqual(["acme/web"]);
  });

  const step = (leftovers?: StepRecord["leftovers"], id = "run_tests") => rec({ id, ...(leftovers ? { leftovers } : {}) });
  const left = (stopped: number, more: object = {}) => ({ stopped, kept: 0, programs: [], ...more });

  it("takes from a run's steps whether it left processes, and says nothing when that is not known", () => {
    expect(testLeftoversOf([step()])).toBeUndefined();
    expect(testLeftoversOf([step(left(0), "baseline_tests"), step(left(2))])).toMatchObject({ processes: 2, steps: ["run_tests"] });
    expect(testLeftoversOf([step(left(0))])).toMatchObject({ processes: 0 });
    // not checked completely, or only stopped at a time limit: neither clean nor left behind
    expect(testLeftoversOf([step(left(0)), step(left(0, { unchecked: true }))])).toBeUndefined();
    expect(testLeftoversOf([step(left(3, { atLimit: 3 }))])).toBeUndefined();
    expect(testLeftoversOf([step(left(1, { unchecked: true }))])).toMatchObject({ processes: 1 });
  });

  it("is made from the run list: ended runs of a GitHub repository, of any age", () => {
    const brief = (over: Partial<RunBrief>) => ({ status: "succeeded", githubRepo: "acme/app", testLeftovers: { at: 1, processes: 1, steps: [] }, ...over }) as RunBrief;
    const out = testRunsOf([
      brief({}), brief({ status: "failed" }), brief({ status: "cancelled" }), brief({ status: "running" }), brief({ status: "waiting" }),
      brief({ githubRepo: "owner/repo" }), brief({ githubRepo: undefined }), brief({ testLeftovers: undefined }),
    ]);
    expect(out).toEqual([{ repo: "acme/app", at: 1, processes: 1, steps: [] }, { repo: "acme/app", at: 1, processes: 1, steps: [] }]);
    expect(testRunsOf([brief({ flow: "issue-gitflow" })])).toEqual([{ repo: "acme/app", flow: "issue-gitflow", at: 1, processes: 1, steps: [] }]);
  });
});

describe("repair classes", () => {
  it("every detector and every automatic repair has a valid class", () => {
    expect(invalidRepairClasses(detectorInfo())).toEqual([]);
    expect(invalidRepairClasses(REPAIRS)).toEqual([]);
    for (const d of ALL_DETECTORS) expect(isRepairClass(d.repair), d.name).toBe(true);
  });

  it("invalidRepairClasses names an entry without a class or with a wrong one", () => {
    expect(invalidRepairClasses([{ name: "a", repair: "auto" }, { name: "b" }, { name: "c", repair: "maybe" }])).toEqual(["b", "c"]);
  });

  it("the ask detectors are exactly the ten of the rule", () => {
    const info = detectorInfo();
    expect(info.filter((d) => d.repair === "ask").map((d) => d.name).sort()).toEqual(["bot-prs", "branch-red", "ci-main-red","dead-chain", "develop-turn-held", "develop-turn-long", "red-fix-blocked", "red-fix-failed", "red-fix-waiting", "repair-failed", "repeated-tool-denial", "rollback-proposed", "self-update", "skill-source-check", "test-leftovers"]);
    expect(info.find((d) => d.name === "detector-failed")!.repair).toBe("auto");
  });

  it("the repair list has unique names, one-sentence descriptions and sources that exist", () => {
    expect(REPAIRS).toHaveLength(22);
    expect(new Set(REPAIRS.map((r) => r.name)).size).toBe(22);
    expect(REPAIRS.find((r) => r.name === "self-heal-action")).toMatchObject({ repair: "auto", where: "src/server/help-self-heal-act.ts" });
    expect(REPAIRS.find((r) => r.name === "ask-foundry-action")).toMatchObject({ repair: "auto", where: "src/server/help-alone.ts" });
    expect(REPAIRS.find((r) => r.name === "conflict-tree-clean")).toMatchObject({ repair: "auto", where: "scripts/build-flows.mjs" });
    expect(REPAIRS.find((r) => r.name === "conflict-tree-left")).toMatchObject({ repair: "ask", where: "scripts/build-flows.mjs" });
    expect(REPAIRS.find((r) => r.name === "close-bot-pr")).toMatchObject({ repair: "auto", where: "src/bot-prs.ts" });
    expect(REPAIRS.find((r) => r.name === "unread-dependency")).toMatchObject({ repair: "auto", where: "src/queue/cross-deps.ts" });
    expect(REPAIRS.find((r) => r.name === "ci-bug-story")).toMatchObject({ repair: "auto", where: "src/ci-watch.ts" });
    expect(REPAIRS.find((r) => r.name === "develop-kept-moving")).toMatchObject({ repair: "ask", where: "scripts/build-flows.mjs" });
    expect(REPAIRS.find((r) => r.name === "rerun-detectors")).toMatchObject({ repair: "auto", where: "src/monitor/blind.ts" });
    expect(REPAIRS.find((r) => r.name === "restart-wedged-server")!.repair).toBe("auto");
    const detectors = detectorInfo().map((d) => d.name);
    for (const r of REPAIRS) {
      expect(detectors, r.name).not.toContain(r.name);
      expect(r.description.length, r.name).toBeLessThanOrEqual(160);
      expect(r.description.match(/[.!?](?:\s|$)/g)?.length, r.name).toBe(1);
      expect(existsSync(r.where), r.name).toBe(true);
    }
    expect(REPAIRS.find((r) => r.name === "hotfix-merge")!.repair).toBe("auto");
    expect(REPAIRS.find((r) => r.name === "lower-autonomy")!.repair).toBe("auto");
  });
});

describe("descriptions", () => {
  it("every detector has a unique name and a description of two sentences, at most 240 characters", () => {
    const info = detectorInfo();
    expect(info).toHaveLength(47); // with the 10 SLO detectors, monitor-blind, the 2 about the own tests, ci-main-red, bot-prs, branch-red, red-fix-blocked, red-fix-failed, red-fix-waiting, disk-low and rollback-proposed
    expect(new Set(info.map((d) => d.name)).size).toBe(47);
    expect(info.find((d) => d.name === "monitor-blind")!.repair).toBe("auto");
    expect(info.map((d) => d.name)).toContain("skill-source-check");
    expect(info.map((d) => d.name)).toContain("detector-failed");
    for (const d of info) {
      expect(d.description.length, d.name).toBeLessThanOrEqual(240);
      expect(d.description.match(/[.!?](?:\s|$)/g)?.length, d.name).toBe(2);
    }
  });

  it("a detector that throws is still reported by name", () => {
    const bad = [{ name: "bad", description: "x. y.", run: () => { throw new Error("x"); } }];
    expect(runDetectors(bad, input())[0]!.fingerprint).toBe("detector-failed|bad");
  });
});

describe("what is normal is never a finding (real watcher, 5 checks)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let runsDir: string;
  beforeEach(() => {
    gh = fakeGithub();
    runsDir = join(gh.tmp, "runs");
  });
  afterEach(() => gh.restore());

  const flow = flowDef([{ id: "ask", type: "shell", run: "x" }, { id: "approve_plan", type: "approval", message: "m" }, { id: "wait_for_merge", type: "shell", run: "x" }]);
  const issue = (number: number, label?: string, body = "") => ({ number, title: `issue ${number}`, state: "OPEN", body, labels: [{ name: "claude-factory" }, ...(label ? [{ name: label }] : [])] });
  const save = (issueNo: number, over: Partial<RunSummary>) => {
    const s = run({ vars: { github_repo: "acme/app", issue: String(issueNo) }, flowDef: flow, finishedAt: new Date().toISOString(), startedAt: new Date(Date.now() - MIN).toISOString(), ...over });
    s.runDir = join(runsDir, `r${issueNo}`);
    mkdirSync(s.runDir, { recursive: true });
    saveRun(s);
  };
  /** Five checks, then every detector on what the watcher saw. */
  const judge = async (over: Record<string, unknown> = {}) => {
    const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) });
    const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "issue-gitflow", wait_for_dependencies: true, exclude_labels: ["other-flow"], ...over }), { scheduler, runsDir, repo: gh.tmp, log: () => {} });
    for (let i = 0; i < 5; i++) await w.tick();
    const runs = scheduler.list(100);
    const now = new Date(Date.now() + 5 * MIN);
    const found = runDetectors(ALL_DETECTORS, input({ now, runs, watchers: [{ cfg: w.cfg, status: w.status, issues: w.tracked }], queue: scheduler.queue(), lastStart: scheduler.lastStart(), history: new Map() }));
    expect(w.tracked.length).toBeGreaterThan(0);
    return found;
  };

  it("a run that waits for a person", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue(1, "factory:waiting-approval"), issue(2, "factory:needs-info")]);
    save(1, { status: "waiting", reason: "m", waiting: { stepId: "approve_plan", message: "m", since: new Date().toISOString() }, state: { next: "approve_plan", steps: {}, visits: {} } });
    save(2, { status: "stopped", reason: 'stopped at step "ask": questions', state: { next: "ask", steps: {}, visits: {} } });
    expect(await judge()).toEqual([]);
  });

  it("a usage limit that resets by itself", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue(3, "factory:waiting")]);
    save(3, { status: "stopped", reason: "usage limit reached — continues automatically after the limit resets (or resume it)", history: [rec({ id: "ask", ok: false, limited: true, error: "usage limit reached", durationMs: 4 * HOUR })], state: { next: "ask", steps: {}, visits: {} } });
    expect(await judge()).toEqual([]);
  });

  it("a sign-out", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue(4, "factory:waiting")]);
    save(4, { status: "stopped", reason: "signed out — sign in again, then resume the run", history: [rec({ id: "ask", ok: false, limited: true, error: "signed out — sign in" })], state: { next: "ask", steps: {}, visits: {} } });
    expect(await judge()).toEqual([]);
  });

  it("a story that waits for a dependency", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue(5, undefined, "### Depends on\n#6\n"), issue(6, "other-flow")]);
    expect(await judge()).toEqual([]);
  });

  it("a story held by an open release pull request, and a run stopped at wait_for_merge", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue(7), issue(8, "factory:waiting")]);
    process.env.FAKE_GH_PRS = JSON.stringify([{ number: 9, headRefName: "factory/release", state: "OPEN", title: "release" }]);
    save(8, { status: "stopped", reason: 'stopped at step "wait_for_merge"', state: { next: "wait_for_merge", steps: {}, visits: {} } });
    expect(await judge({ pause_while_pr_open: "factory/" })).toEqual([]);
  });
});
