// #1989: "fault found in time" measures from when a fault could be found. Unit tests: the real detectors, the real mergeFindings
// and the real faultEvents. No server. The one watcher case drives a real Watcher against the fake gh of tests/helpers (as
// tests/monitor-detectors.test.ts does), so the failures come from the watcher's own check path.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { fakeGithub } from "./helpers/fake-github.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { branchRed, redFixFailed, redFixWaiting } from "../src/monitor/branch-red.js";
import { blindFindings } from "../src/monitor/blind.js";
import { nthOldest, reportable, type DetectorInput, type FixRun } from "../src/monitor/detectors.js";
import { mergeFindings, type FindingInput } from "../src/monitor/findings.js";
import { SETTLE_MS, type EvidenceState } from "../src/monitor/slo-input.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import { faultEvents } from "../src/reliability/targets.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const withConfig = (patch: Record<string, unknown>) => ConfigSchema.parse({ monitor: patch }).monitor;
const LIMIT = 60 * MIN;

const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const find = (name: string, over: Partial<DetectorInput> = {}): FindingInput[] => ALL_DETECTORS.find((d) => d.name === name)!.run(input(over));

let n = 0;
const rec = (over: Partial<StepRecord> = {}): StepRecord => ({ id: "build", type: "shell", visit: 1, ok: false, output: "", startedAt: ago(MIN), durationMs: 1, logFile: "x", ...over }) as StepRecord;
/** A failed run of the flow that ended `end` ms ago, with an error no rule explains. */
const failedRun = (end: number, over: Partial<RunSummary> = {}, step = "build"): RunSummary => {
  const error = "output did not match pass_if /ok/";
  return ({
    runId: `20261001-1200${String(++n).padStart(2, "0")}-abcd`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: ago(end + 10 * MIN), finishedAt: ago(end),
    vars: { github_repo: "acme/app", issue: String(n) }, reason: `step "${step}" failed: ${error}`, history: [rec({ id: step, error })], totalCostUsd: 0,
    state: { next: null, steps: {}, visits: {} }, runDir: "/tmp/none", ...over,
  }) as unknown as RunSummary;
};

/** What the monitor stores at `NOW` for these findings, and what the target makes of the first one. */
const stored = (found: FindingInput[]) => mergeFindings([], found, NOW).findings;
const judged = (found: FindingInput[]) => faultEvents(stored(found), LIMIT);

describe("the helpers of the detectors", () => {
  it("nthOldest takes the n-th oldest of the full list, and nothing from a short list", () => {
    expect(nthOldest([5, 1, 3], 1)).toBe(1);
    expect(nthOldest([5, 1, 3], 2)).toBe(3);
    expect(nthOldest([5, 1, 3], 3)).toBe(5);
    expect(nthOldest([5, 1], 3)).toBeUndefined();
    expect(nthOldest([Number.NaN], 1)).toBeUndefined();
  });

  it("reportable gives the earliest finite time, or nothing", () => {
    expect(reportable([Date.parse(ago(MIN)), Date.parse(ago(HOUR)), Number.NaN, undefined])).toEqual({ reportableAt: ago(HOUR) });
    expect(reportable([])).toEqual({});
    expect(reportable([undefined, Number.NaN])).toEqual({});
  });
});

describe("unexplained-failure counts from the N-th failure", () => {
  const runs = [failedRun(3 * HOUR), failedRun(2 * HOUR), failedRun(10 * MIN)];

  it("with runs = 1, a fault of 3 hours ago is measured from 3 hours ago, although a fresh one came later", () => {
    const found = find("unexplained-failure", { runs: [runs[0]!, runs[2]!] });
    const [f] = stored(found);
    expect(f!.detectableAt).toBe(ago(3 * HOUR));
    expect(f!.evidenceAt).toBe(ago(3 * HOUR));
    expect("reportableAt" in f!).toBe(false);
    expect(judged(found).events.map((e) => e.good)).toEqual([false]);
  });

  it("with runs = 3, it is measured from the third failure; with runs = 2, from the second", () => {
    const three = find("unexplained-failure", { runs, config: withConfig({ unexplained_failure: { runs: 3 } }) });
    expect(stored(three)[0]!.detectableAt).toBe(ago(10 * MIN));
    expect(stored(three)[0]!.evidenceAt).toBe(ago(3 * HOUR));
    expect(judged(three).events.map((e) => e.good)).toEqual([true]);
    const two = find("unexplained-failure", { runs, config: withConfig({ unexplained_failure: { runs: 2 } }) });
    expect(stored(two)[0]!.detectableAt).toBe(ago(2 * HOUR));
  });
});

describe("same-step-failing counts from the issues-th different issue", () => {
  it("takes the third oldest first failure of three different issues", () => {
    const runs = [failedRun(5 * HOUR), failedRun(4 * HOUR), failedRun(3 * HOUR), failedRun(2 * HOUR)];
    const found = find("same-step-failing", { runs });
    expect(found).toHaveLength(1);
    expect(stored(found)[0]!.detectableAt).toBe(ago(3 * HOUR));
  });
});

describe("evidence-finalization counts from eligibility", () => {
  const evid = (finished: number): EvidenceState => ({ runId: `r${++n}`, flow: "issue-gitflow", repo: "acme/app", finishedAt: ago(finished), stream: true, manifest: false, incomplete: false });
  const slo = (name: string, over: Partial<DetectorInput>) => SLO_DETECTORS.find((d) => d.name === name)!.run(input(over));

  it("a run that finished 61 minutes ago is measured from 59 minutes ago, so it is in time within 60 minutes", () => {
    const found = slo("evidence-finalization", { evidence: [evid(61 * MIN)] });
    expect(stored(found)[0]!.detectableAt).toBe(ago(61 * MIN - SETTLE_MS));
    expect(judged(found).events.map((e) => e.good)).toEqual([true]);
  });

  it("with runs = 2, it is the second oldest eligibility time", () => {
    const found = slo("evidence-finalization", { evidence: [evid(3 * HOUR), evid(HOUR), evid(10 * MIN)], config: withConfig({ evidence_finalization: { runs: 2 } }) });
    expect(stored(found)[0]!.detectableAt).toBe(ago(HOUR - SETTLE_MS));
  });
});

describe("the red-branch detectors", () => {
  const base = { repo: "acme/app", branch: "develop", commit: "abcdef0123456789abcdef0123456789abcdef01", since: ago(5 * HOUR), fix: 77 };
  const fixRun = (over: Partial<FixRun> = {}): FixRun => ({ repo: "acme/app", issue: 77, status: "failed", finishedAt: ago(5 * MIN), step: "implement", error: "boom", ...over });

  it("red-fix-failed: a branch red for 5 hours whose fix run failed 5 minutes ago is found in time", () => {
    const found = redFixFailed.run(input({ baseReds: [base], fixRuns: [fixRun()] }));
    expect(found[0]!.reportableAt).toBe(ago(5 * MIN));
    expect(stored(found)[0]!.detectableAt).toBe(ago(5 * MIN));
    expect(judged(found).events.map((e) => e.good)).toEqual([true]);
    expect(stored(found)[0]!.evidenceAt).toBe(ago(5 * HOUR));
  });

  it("red-fix-waiting: counts from the wait start, or from the red start when it is missing or older", () => {
    const waiting = (over: Partial<FixRun>) => redFixWaiting.run(input({ baseReds: [base], fixRuns: [fixRun({ status: "waiting", finishedAt: undefined, waitStep: "approve", ...over })] }));
    expect(waiting({ waitSince: ago(10 * MIN) })[0]!.reportableAt).toBe(ago(10 * MIN));
    expect(waiting({})[0]!.reportableAt).toBe(ago(5 * HOUR));
    expect(waiting({ waitSince: ago(9 * HOUR) })[0]!.reportableAt).toBe(ago(5 * HOUR));
  });

  it("branch-red: counts from 30 minutes after the red start", () => {
    const found = branchRed.run(input({ baseReds: [{ ...base, since: ago(50 * MIN) }] }));
    expect(found[0]!.reportableAt).toBe(ago(20 * MIN));
    expect(judged(found).events.map((e) => e.good)).toEqual([true]);
  });
});

describe("the threshold detectors give the moment their limit passed", () => {
  const job = (over: object = {}) => ({ runId: "q1", enqueuedAt: ago(2 * HOUR), kind: "run" as const, ...over });

  it("stuck-run: since + the step timeout + the margin, the earliest of two runs", () => {
    const flowDef = { name: "f", defaults: {}, steps: [{ id: "build", type: "shell", run: "x", timeout_sec: 600 }] } as never;
    const stuck = (quiet: number) => ({
      run: failedRun(0, { status: "running", finishedAt: undefined, startedAt: ago(10 * HOUR), stepStartedAt: ago(10 * HOUR), state: { next: "build", steps: {}, visits: {} }, flowDef } as Partial<RunSummary>),
      lastWrite: ago(quiet),
    });
    const f = find("stuck-run", { active: [stuck(40 * MIN), stuck(90 * MIN)] });
    expect(f).toHaveLength(1);
    // limit = 600 s + 10 minutes; the older quiet time (90 minutes ago) is due the earliest
    expect(f[0]!.reportableAt).toBe(ago(90 * MIN - 20 * MIN));
  });

  it("queue-stalled: the start of the stand-still + the limit", () => {
    const q = { pending: [job()], active: [], concurrency: 2 } as never;
    const f = find("queue-stalled", { queue: q, lastStart: ago(HOUR) });
    expect(f[0]!.reportableAt).toBe(ago(HOUR - 15 * MIN));
    const wide = find("queue-stalled", { queue: q, lastStart: ago(HOUR), config: withConfig({ queue_stalled: { minutes: 30 } }) });
    expect(wide[0]!.reportableAt).toBe(ago(HOUR - 30 * MIN));
  });

  it("orphan-lock (area): since + the limit; wokeAt moves it later", () => {
    const lock = { repo: "acme_app", areas: ["src"], at: ago(5 * HOUR), orphanSince: ago(HOUR) };
    expect(find("orphan-lock", { areaLocks: [lock] })[0]!.reportableAt).toBe(ago(HOUR - 10 * MIN));
    expect(find("orphan-lock", { areaLocks: [lock], wokeAt: ago(30 * MIN) })[0]!.reportableAt).toBe(ago(20 * MIN));
  });

  it("orphan-lock (run): the end of the run + the limit", () => {
    const r = failedRun(HOUR);
    const queue = { pending: [], active: [{ runId: r.runId, lockKey: "k" }], concurrency: 2 } as never;
    const f = find("orphan-lock", { queue, active: [{ run: r }] });
    expect(f[0]!.reportableAt).toBe(ago(HOUR - 10 * MIN));
  });

  it("watcher-silent: the last check + the intervals", () => {
    const cfg = WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m" });
    const status = { id: "w", lastActions: [], lastTick: ago(HOUR) };
    const f = find("watcher-silent", { watchers: [{ cfg, status }] });
    expect(f[0]!.reportableAt).toBe(ago(HOUR - config.watcher_silent.intervals * 5 * MIN));
  });

  it("restart-overdue: the earlier of the overdue time and the stand-still time", () => {
    const queue = { pending: [job()], active: [], concurrency: 2 } as never;
    const restart = { why: "new_version" as const, since: ago(3 * HOUR) };
    const overdue = find("restart-overdue", { restart, queue });
    expect(overdue[0]!.reportableAt).toBe(ago(3 * HOUR - 2 * HOUR));
    // not overdue yet (1 hour of 2), but no start for longer than the blind limit
    const stalled = find("restart-overdue", { restart: { why: "settings" as const, since: ago(HOUR) }, queue, lastStart: ago(HOUR) });
    expect(stalled[0]!.reportableAt).toBe(ago(HOUR - config.monitor_blind.minutes * MIN));
  });
});

describe("monitor-blind", () => {
  it("counts from the start of the stopped measure + its limit", () => {
    const found = blindFindings([{ measure: "runs-started", since: ago(3 * HOUR), minutes: 180, limitMinutes: 60 }]);
    expect(found[0]!.reportableAt).toBe(ago(2 * HOUR));
  });
});

describe("a newer event does not hide an older crossing (#1989 review)", () => {
  it("watcher-error: a status without the failure times gives no time, so the earliest evidence stands (old status)", () => {
    const status = (id: string, errorSince: number, errorCount: number) => ({ id, lastActions: [], lastError: "fetch failed: boom", errorCount, errorSince: ago(errorSince) });
    const watchers = [
      { cfg: WatcherSchema.parse({ id: "a", github_repo: "acme/app", every: "5m" }), status: status("a", 3 * HOUR, 40) },
      { cfg: WatcherSchema.parse({ id: "b", github_repo: "acme/app", every: "5m" }), status: status("b", 5 * MIN, 4) },
    ];
    const found = find("watcher-error", { watchers });
    expect(found).toHaveLength(1);
    expect(found[0]!.reportableAt).toBeUndefined();
    expect(stored(found)[0]!.detectableAt).toBe(ago(3 * HOUR));
    expect(judged(found).events.map((e) => e.good)).toEqual([false]);
  });

  describe("watcher-error at the real failure times (#1989 review)", () => {
    let gh: ReturnType<typeof fakeGithub>;
    beforeEach(() => (gh = fakeGithub()));
    afterEach(() => {
      gh.restore();
      delete process.env.FAKE_GH_FAIL;
      vi.useRealTimers();
    });

    it("four failures close together (a kicked check) three hours ago are due at the fourth, not one interval apart", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = NOW.getTime() - 3 * HOUR;
      process.env.FAKE_GH_FAIL = "issue list";
      const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "issue-gitflow", every: "1h" }), { scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({}) }), runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {} });
      for (const offset of [0, MIN, 2 * MIN, 3 * MIN]) {
        vi.setSystemTime(t0 + offset);
        await w.tick();
      }
      vi.setSystemTime(NOW);
      const found = find("watcher-error", { watchers: [{ cfg: w.cfg, status: w.status }] });
      expect(found).toHaveLength(1);
      expect(found[0]!.reportableAt).toBe(new Date(t0 + 3 * MIN).toISOString());
      expect(judged(found).events.map((e) => e.good)).toEqual([false]);
    });
  });

  it("policy-service-failure: with one decision as the limit, a decision three hours ago is the moment, not the fresh one", () => {
    const measures = [{ runId: "r1", flow: "issue-gitflow", repo: "acme/app", visits: [], toolDenials: [], policyFailures: [NOW.getTime() - 3 * HOUR, NOW.getTime() - 5 * MIN] }] as never;
    const cfg = withConfig({ policy_service_failure: { decisions: 1, within_hours: 24 } });
    const found = find("policy-service-failure", { measures, config: cfg });
    expect(found).toHaveLength(1);
    expect(found[0]!.reportableAt).toBe(ago(3 * HOUR));
    expect(judged(found).events.map((e) => e.good)).toEqual([false]);
  });

  it("restart-loop: the moment the run was resumed for the (N+1)-th time, not the newest resume", () => {
    const at = (ms: number) => ({ at: ago(ms), from: "build" });
    const r = failedRun(0, { status: "stopped", resumeLog: [at(3 * HOUR), at(50 * MIN), at(40 * MIN), at(10 * MIN)] } as Partial<RunSummary>);
    const cfg = withConfig({ restart_loop: { resumes: 2, within_minutes: 4 * 60 } });
    const found = find("restart-loop", { runs: [r], config: cfg });
    expect(found).toHaveLength(1);
    // three resumes count as more than two: the third oldest of the four resumes is 40 minutes ago
    expect(found[0]!.reportableAt).toBe(ago(40 * MIN));
  });

  it("restart-overdue: a settings restart that waited for five hours, with work that arrived a minute ago, is due at this check", () => {
    const queue = { pending: [{ runId: "q1", enqueuedAt: ago(MIN), kind: "run" as const }], active: [], concurrency: 2 } as never;
    const found = find("restart-overdue", { restart: { why: "settings" as const, since: ago(5 * HOUR) }, queue });
    expect(found).toHaveLength(1);
    expect(found[0]!.reportableAt).toBe(NOW.toISOString());
    expect(judged(found).events.map((e) => e.good)).toEqual([true]);
  });

  it("restart-overdue: an old job whose lock cleared a minute ago does not make the restart due hours earlier", () => {
    // queued five hours ago, held by a lock until just now: it is ready now, and nothing says when it became ready
    const queue = { pending: [{ runId: "q1", enqueuedAt: ago(5 * HOUR), kind: "run" as const }], active: [], concurrency: 2 } as never;
    const found = find("restart-overdue", { restart: { why: "health" as const, since: ago(5 * HOUR) }, queue });
    expect(found).toHaveLength(1);
    expect(found[0]!.reportableAt).toBe(NOW.toISOString());
    expect(judged(found).events.map((e) => e.good)).toEqual([true]);
  });
});
