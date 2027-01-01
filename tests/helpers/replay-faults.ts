import { ConfigSchema, WatcherSchema } from "../../src/config.js";
import type { RunSummary, StepRecord } from "../../src/engine/state.js";
import { buildHistory } from "../../src/estimate.js";
import type { ActiveRun, DetectorInput, IssueListInput } from "../../src/monitor/detectors.js";
import type { BlindOptions } from "../../src/monitor/blind.js";
import { nextStep } from "../../src/next-step.js";
import { toHold } from "../../src/queue/watcher.js";

// One fixture per fault of the Foundry's work. `at(t)` is the state the monitor sees `t` minutes after the fault began;
// before it (t < 0) the Foundry is healthy. The fixtures are the shapes the code stores (runs, queue, watcher status, issue
// lists), not files or a fake `gh`, so a replay of every fault takes milliseconds.

export const MIN = 60_000;
export const HOUR = 3_600_000;
/** The fault begins here. */
export const T0 = new Date("2026-11-22T10:00:00Z");
export const CHECK_EVERY = 5; // minutes between two checks
export const config = ConfigSchema.parse({}).monitor;

export interface Fault {
  id: string;
  /** The detector that finds it (the name in the epic's table); `monitor-blind` for the faults no detector covers. */
  detector: string;
  /** The fingerprint of the finding, or its start. */
  fingerprint: string;
  /** The finding must be there at this many minutes after the fault began, at the latest. */
  limitMinutes: number;
  at(t: number): Partial<DetectorInput>;
  blind?: Partial<BlindOptions>;
}

const at = (t: number) => new Date(T0.getTime() + t * MIN);
const iso = (ms: number) => new Date(ms).toISOString();
let n = 0;
const flowDef = (steps: object[] = [{ id: "build", type: "shell", run: "x", timeout_sec: 600 }]) => ({ name: "issue-gitflow", defaults: {}, steps }) as never;
const rec = (when: number, over: Partial<StepRecord> = {}): StepRecord =>
  ({ id: "build", type: "shell", visit: 1, ok: false, output: "", startedAt: iso(when - MIN), durationMs: 1, logFile: "x", ...over }) as StepRecord;
const run = (when: number, over: Partial<RunSummary> = {}): RunSummary =>
  ({
    runId: `20261122-1000${String(++n).padStart(2, "0")}-abcd`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: iso(when - 10 * MIN), finishedAt: iso(when - MIN),
    vars: { github_repo: "acme/app", issue: String(n) }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir: "/tmp/none", flowDef: flowDef(), ...over,
  }) as unknown as RunSummary;
const failedRun = (when: number, error: string, over: Partial<RunSummary> = {}, step = "build") =>
  run(when, { reason: `step "${step}" failed: ${error}`, history: [rec(when, { id: step, error })], ...over });

const job = (over: object = {}) => ({ runId: "q1", enqueuedAt: iso(T0.getTime() - 10 * MIN), kind: "run" as const, ...over });
const queue = (pending: object[], active: object[], concurrency = 2) => ({ pending, active, concurrency }) as never;
const cfg = (over: Record<string, unknown> = {}) => WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m", ...over });
const label = "claude-factory";
const issue = (number: number, dependsOn: number[] = [], over: object = {}) => ({ number, title: `t${number}`, state: "open", labels: [label], createdAt: iso(T0.getTime() - HOUR), dependsOn, ...over });
const list = (issues: object[]): IssueListInput => ({ repo: "acme/app", watchers: ["w"], labels: [label], cut: false, issues, parked: [] }) as never;

const stepsFor = [{ id: "baseline_tests", type: "shell", run: "x", on_failure: "baseline_failed" }, { id: "baseline_failed", type: "shell", run: "x" }, { id: "build", type: "shell", run: "x" }];
const slowFlow = flowDef([{ id: "a", type: "shell", run: "x" }, { id: "b", type: "shell", run: "x" }]);
const done = (when: number, b: number, over: Partial<RunSummary> = {}) =>
  run(when, { status: "succeeded", flowDef: slowFlow, history: [rec(when, { id: "a", ok: true, durationMs: 5 * MIN }), rec(when, { id: "b", ok: true, durationMs: b * MIN, startedAt: iso(when - 40 * MIN) })], ...over });
const usual = (when: number) => buildHistory([10, 10, 12, 15, 20, 10, 10, 12, 15, 20].map((b) => done(when - 3 * HOUR, b)));
const slow = (when: number, endedAgoMin: number) => done(when, 60, { history: [rec(when, { id: "a", ok: true, durationMs: 5 * MIN }), rec(when, { id: "b", ok: true, durationMs: 60 * MIN, startedAt: iso(when - (endedAgoMin + 60) * MIN) })] });

const running = (t: number, over: Partial<RunSummary> = {}): ActiveRun => ({
  run: run(at(t).getTime(), { status: "running", finishedAt: undefined, startedAt: iso(T0.getTime() - HOUR), stepStartedAt: iso(T0.getTime() - HOUR), state: { next: "push_main", steps: {}, visits: {} }, flowDef: flowDef([{ id: "push_main", type: "shell", run: "x" }]), vars: { github_repo: "acme/app", issue: "42" }, ...over }),
  lastWrite: at(t).toISOString(),
});
const stall = (own = false) => (t: number): Partial<DetectorInput> => ({
  queue: queue(t < 0 ? [] : [job()], own ? [{ runId: "a", source: "refinement x" }, { runId: "b", source: "watcher w schedule" }] : []),
  lastStart: iso(t < 0 ? at(t).getTime() - MIN : T0.getTime()),
});

export const FAULTS: Fault[] = [
  { id: "dependency bot pull requests pile up", detector: "bot-prs", fingerprint: "bot-prs|acme/app", limitMinutes: 5,
    at: (t) => ({ botPrs: t < 0 ? [] : [{ repo: "acme/app", open: 2, titles: ["Bump a"], since: T0.toISOString() }] }) },
  { id: "GitHub CI fails on main", detector: "ci-main-red", fingerprint: "ci-main-red|acme/app|7", limitMinutes: 5,
    at: (t) => ({ ciWatch: t < 0 ? [] : [{ repo: "acme/app", workflow: 7, name: "CI", branch: "main", since: T0.toISOString() }] }) },
  { id: "2026-11-23 a branch stayed red", detector: "branch-red", fingerprint: "branch-red|acme/app|develop", limitMinutes: 30,
    at: (t) => ({ baseReds: [], ciReds: t < 0 ? [] : [{ repo: "acme/app", workflow: 9, name: "CI", branch: "develop", since: T0.toISOString(), runId: 1 }] }) },
  { id: "2026-12-10 a branch stayed red without a fix story", detector: "red-fix-blocked", fingerprint: "red-fix-blocked|acme/app|develop", limitMinutes: 5,
    at: (t) => ({ ciReds: [], baseReds: t < 0 ? [] : [{ repo: "acme/app", branch: "develop", commit: "a".repeat(40), since: T0.toISOString(), problem: "The autonomy level of this flow does not let a story push, so no fix story is made." }] }) },
  { id: "a branch stays red after its fix story failed", detector: "red-fix-failed", fingerprint: "red-fix-failed|acme/app|develop", limitMinutes: 5,
    at: (t) => (t < 0 ? { ciReds: [], baseReds: [], fixRuns: [] }
      : { ciReds: [], baseReds: [{ repo: "acme/app", branch: "develop", commit: "a".repeat(40), since: T0.toISOString(), fix: 77 }], fixRuns: [{ repo: "acme/app", issue: 77, status: "failed" as const, finishedAt: T0.toISOString() }] }) },
  { id: "a branch stays red while its fix story waits for a person", detector: "red-fix-waiting", fingerprint: "red-fix-waiting|acme/app|develop", limitMinutes: 5,
    at: (t) => (t < 0 ? { ciReds: [], baseReds: [], fixRuns: [] }
      : { ciReds: [], baseReds: [{ repo: "acme/app", branch: "develop", commit: "a".repeat(40), since: T0.toISOString(), fix: 77 }], fixRuns: [{ repo: "acme/app", issue: 77, status: "waiting" as const, waitStep: "approve_plan", waitSince: T0.toISOString() }] }) },
  // ── the Foundry's own measures ──
  // 2026-11-22: free slots, a restart pending since the last start, no start for 80 minutes. `restart-overdue` reports it.
  { id: "2026-11-22 stall", detector: "restart-overdue", fingerprint: "restart-overdue", limitMinutes: 60,
    at: (t) => ({ ...stall()(t), ...(t < 0 ? {} : { restart: { why: "new_version" as const, since: T0.toISOString() } }) }) },
  // 2026-12-21: a drain began with full slots; one run ended, so a slot is free and a ready job is held on purpose. The stand-still counts from the drain.
  { id: "2026-12-21 a slot frees during a drain", detector: "restart-overdue", fingerprint: "restart-overdue", limitMinutes: 60,
    at: (t) => (t < 0
      ? { queue: queue([job()], [{ runId: "a0" }, { runId: "a1" }]), lastStart: iso(T0.getTime() - 40 * MIN) }
      : { queue: queue([job()], [{ runId: "a0" }]), lastStart: iso(T0.getTime() - 40 * MIN), restart: { why: "new_version" as const, since: T0.toISOString() } }) },
  { id: "watchers stand still during a drain", detector: "monitor-blind", fingerprint: "monitor-blind|watcher-checks", limitMinutes: 60,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastTick: iso(t < 0 ? at(t).getTime() : T0.getTime()) } }], ...(t < 0 ? {} : { restart: { why: "new_version" as const, since: T0.toISOString() } }) }) },
  { id: "server log stopped", detector: "monitor-blind", fingerprint: "monitor-blind|log-lines", limitMinutes: 60, blind: { logKnown: true },
    at: (t) => ({ log: [{ at: iso(t < 0 ? at(t).getTime() : T0.getTime()), text: "x" }] }) },
  { id: "a drain holds work", detector: "restart-overdue", fingerprint: "restart-overdue", limitMinutes: 125,
    at: (t) => (t < 0 ? {} : { restart: { why: "data_folder" as const, since: T0.toISOString() }, queue: queue([job()], [{ runId: "a0" }], 1), active: [running(t)] }) },
  { id: "the queue stalls", detector: "queue-stalled", fingerprint: "queue-stalled", limitMinutes: 20, at: stall() },
  { id: "the queue stalls beside architect and chore runs", detector: "queue-stalled", fingerprint: "queue-stalled", limitMinutes: 20, at: stall(true) },
  // ── run files ──
  { id: "a run holds its lock after it ended", detector: "orphan-lock", fingerprint: "orphan-lock|run|issue-gitflow", limitMinutes: 15,
    at: (t) => ({ queue: queue([], [{ runId: "a", lockKey: "k" }]), active: [{ run: run(T0.getTime(), { runId: "a", status: t < 0 ? "running" : "failed", finishedAt: T0.toISOString() }) }] }) },
  { id: "a run stops writing", detector: "stuck-run", fingerprint: "stuck-run|acme/app|issue-gitflow|build", limitMinutes: 25,
    at: (t) => ({ active: [{ run: run(T0.getTime(), { status: "running", finishedAt: undefined, startedAt: iso(T0.getTime() - HOUR), stepStartedAt: iso(T0.getTime() - HOUR), state: { next: "build", steps: {}, visits: {} } }), lastWrite: iso(t < 0 ? at(t).getTime() : T0.getTime()) }] }) },
  { id: "a run is resumed again and again", detector: "restart-loop", fingerprint: "restart-loop|issue-gitflow|claim_areas", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : [run(at(t).getTime(), { status: "stopped", resumeLog: Array.from({ length: 8 }, (_, i) => ({ at: iso(at(t).getTime() - (7 - i) * 25_000), from: "claim_areas" })) } as never)] }) },
  { id: "the same step fails for three issues", detector: "same-step-failing", fingerprint: "same-step-failing|acme/app|issue-gitflow|build", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : ["1", "2", "3"].map((i) => failedRun(at(t).getTime(), "boom", { vars: { github_repo: "acme/app", issue: i }, flowDef: flowDef(stepsFor) })) }) },
  { id: "stories fail waiting for the merge turn of develop", detector: "develop-turn-held", fingerprint: "develop-turn-held|acme/app", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : ["1", "2"].map((i) => failedRun(at(t).getTime(), "exit 1", { vars: { github_repo: "acme/app", issue: i }, flowDef: flowDef([{ id: "wait_develop", type: "shell", run: "x" }]), history: [rec(at(t).getTime(), { id: "wait_develop", error: "exit 1", output: "TIMEOUT: waiting for run 20261122-090000-abcd (@develop)\n" })] }, "wait_develop")) }) },
  { id: "a run holds the merge turn of develop for hours", detector: "develop-turn-long", fingerprint: "develop-turn-long|acme/app", limitMinutes: 5,
    at: (t) => {
      const holder = running(t, { runId: "h1", startedAt: iso(T0.getTime() - 3 * HOUR), state: { next: "test_develop", steps: {}, visits: {} }, vars: { github_repo: "acme/app", issue: "42" } });
      const waiter = running(t, { runId: "w1", state: { next: "wait_develop", steps: {}, visits: {} }, vars: { github_repo: "acme/app", issue: "43" } });
      return { active: [holder, waiter], developLocks: t < 0 ? [] : [{ repo: "acme_app", runId: "h1", at: iso(T0.getTime() - 121 * MIN), workspace: "default" }] };
    } },
  { id: "the tests after merges into develop fail", detector: "develop-red", fingerprint: "develop-red|acme/app", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : [30, 10].map((m) => run(at(t).getTime(), { history: [rec(at(t).getTime(), { id: "test_develop", ok: false, startedAt: iso(at(t).getTime() - m * MIN), durationMs: 1000 })] })) }) },
  { id: "a step gets slow", detector: "slow-step", fingerprint: "slow-step|acme/app|issue-gitflow|b", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : [10, 20, 30].map((m) => slow(at(t).getTime(), m)), history: usual(at(t).getTime()) }) },
  { id: "a test file takes much of the suite for three days", detector: "slow-test-file", fingerprint: "slow-test-file|acme/app|", limitMinutes: 5,
    at: (t) => (t < 0 ? {} : { config: { ...config, report_to: "acme/app" }, testTimes: [48, 24, 0].map((h) => ({ repo: "acme/app", runId: `r${h}`, at: T0.getTime() - h * HOUR, files: [{ file: "tests/a.test.ts", time: 19 }, ...Array.from({ length: 9 }, (_, i) => ({ file: `tests/o${i}.test.ts`, time: 9 }))] })) }) },
  { id: "tests leave processes behind", detector: "test-leftovers", fingerprint: "test-leftovers|acme/app", limitMinutes: 5,
    at: (t) => (t < 0 ? {} : { testRuns: [30, 20, 10].map((m) => ({ repo: "acme/app", at: at(t).getTime() - m * MIN, processes: 1, steps: ["run_tests"] })) }) },
  // ── step outputs ──
  { id: "a run fails with an unexplained error", detector: "unexplained-failure", fingerprint: "unexplained-failure|", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : [failedRun(at(t).getTime(), "output did not match pass_if /ok/")] }) },
  { id: "a shell step prints GitHub's request limit", detector: "github-limit", fingerprint: "github-limit|core", limitMinutes: 5,
    at: (t) => ({ runs: t < 0 ? [] : [run(at(t).getTime(), { reason: 'step "build" failed: exit code 1', history: [rec(at(t).getTime(), { error: "exit code 1", output: "x\nHTTP 403: API rate limit exceeded\n" })] })] }) },
  // ── GitHub's answers, as the watchers store them ──
  { id: "GitHub keeps refusing a watcher's check", detector: "watcher-error", fingerprint: "watcher-error|", limitMinutes: 5,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastTick: at(t).toISOString(), ...(t < 0 ? {} : { lastError: "gh: HTTP 500 server error", errorSince: T0.toISOString(), errorCount: 4 }) } }] }) },
  { id: "a watcher stops checking", detector: "watcher-silent", fingerprint: "watcher-silent|w", limitMinutes: 30,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastTick: iso(t < 0 ? at(t).getTime() : T0.getTime()) } }] }) },
  { id: "an issue's label lies about its run", detector: "label-mismatch", fingerprint: "label-mismatch|w", limitMinutes: 15,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastTick: at(t).toISOString() }, issues: [{ issue: 12, title: "t", ...(t < 0 ? {} : { labelOff: { checks: Math.floor(t / CHECK_EVERY) + 1, label: "failed", run: "succeeded" } }) }] }] }) },
  { id: "a waiting issue is not under Needs you", detector: "waiting-unlisted", fingerprint: "waiting-unlisted|w", limitMinutes: 15,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastOk: at(t).toISOString() } }], unlisted: t < 0 ? [] : [{ watcher: "w", repo: "acme/app", issue: 12, label: "needs-info" as const, since: T0.toISOString() }] }) },
  { id: "a story is held back for no known reason", detector: "held-unknown", fingerprint: "held-unknown|w", limitMinutes: 15,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastOk: at(t).toISOString(), holds: t < 0 ? [] : [{ ...toHold(nextStep("held_unknown", { repo: "acme/app", issue: 12, title: "t" }, { watched: true })), seen: T0.toISOString() }] } }] }) },
  { id: "a story waits for hours without starting", detector: "long-wait", fingerprint: "long-wait|acme/app", limitMinutes: config.wait_hours * 60 + CHECK_EVERY,
    at: (t) => ({ watchers: [{ cfg: cfg(), status: { id: "w", lastActions: [], lastOk: at(t).toISOString(), holds: t < 0 ? [] : [{ ...toHold(nextStep("one_at_a_time", { repo: "acme/app", issue: 12, title: "t" }, { watched: true })), seen: T0.toISOString(), waiting: T0.toISOString() }] } }] }) },
  { id: "a chain waits for an issue closed as not planned", detector: "dead-chain", fingerprint: "dead-chain|acme/app#7", limitMinutes: 5,
    at: (t) => ({ issueLists: [list(t < 0 ? [issue(1, [7]), issue(7)] : [issue(1, [7]), issue(7, [], { labels: [], state: "closed", stateReason: "not_planned" })])] }) },
  // ── the Foundry itself ──
  { id: "a self-update fails", detector: "self-update", fingerprint: "self-update|test", limitMinutes: 5,
    at: (t) => ({ update: { state: (t < 0 ? {} : { failed: { commit: "a".repeat(40), stage: "test", at: T0.toISOString(), lines: ["1 failed"] } }) as never, broken: false } }) },
  { id: "the server's memory grows", detector: "memory-growth", fingerprint: "memory-growth", limitMinutes: 5,
    at: (t) => (t < 0 ? {} : { memory: { at: at(t).toISOString(), limit_mb: 2048, samples: [{ at: iso(at(t).getTime() - 2 * MIN), mb: 2100 }, { at: iso(at(t).getTime() - MIN), mb: 2300 }] } }) },
  { id: "the disk of the data folder is nearly full", detector: "disk-low", fingerprint: "disk-low", limitMinutes: 5,
    at: (t) => ({ disk: { freeBytes: (t < 0 ? 50 : 5) * 1024 ** 3, totalBytes: 100 * 1024 ** 3, runsBytes: 51 * 1024 ** 3, biggest: [{ name: "runs/20261122-100000-abcd", bytes: 240 * 1024 ** 2 }] } }) },
];
