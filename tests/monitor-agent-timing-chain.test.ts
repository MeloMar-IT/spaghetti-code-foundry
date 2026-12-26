import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";

// The real chain of an agent step's timing and its own test runs (#1883, follow-up of #1880): the fake `claude` →
// the engine's step record → run.json → the monitor's Scheduler (usual times and window) → a real Monitor check →
// the stored `slow-step` finding. The figures mirror the unit test of #1880 in monitor-work-detectors.test.ts.
// test-budget: the tests take about 5 s; most of the run alone is compiling and loading the engine and monitor modules.
const MIN = 60_000;
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");

const agentFlow = (prompt: string) => `name: t
workspace: empty
steps:
  - id: address_reliability
    type: claude
    allowed_tools: [Write, "Bash(echo *)"]
    prompt: |
${prompt.split("\n").map((l) => `      ${l}`).join("\n")}
`;
const BASE = "TIMED\nWRITE a.txt x\nWRITE b.txt y\nSAY done";
const OWN_TESTS = 'RUN echo full >> "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs"';

type Speed = { modelMs: number; toolMs: number };

describe("an agent step's timing and own test runs, from the engine record to the stored slow-step finding (#1883)", () => {
  const config = ConfigSchema.parse({ protected_branches: [] });
  let tmp: string;
  let plain: RunSummary, tested: RunSummary;
  let runsDir: string, file: string, scheduler: Scheduler;
  let n = 0;

  const engineRun = async (prompt: string): Promise<RunSummary> => {
    const s = await runFlow(parseFlow(agentFlow(prompt)), {
      task: "t", repo: join(tmp, "work"), runsDir: join(tmp, "engine-runs"), claudeBin, config,
      signal: AbortSignal.timeout(20_000),
    });
    const saved = loadRun(join(tmp, "engine-runs"), s.runId);
    if (!saved) throw new Error(`run ${s.runId} was not saved`);
    return saved;
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "agent-timing-chain-"));
    mkdirSync(join(tmp, "work"));
    // Inside a test-slot nothing is recorded, and this suite may run in one.
    vi.stubEnv("FACTORY_IN_TEST_SLOT", undefined);
    vi.stubEnv("FACTORY_TEST_SLOT_KIND", undefined);
    plain = await engineRun(BASE);
    tested = await engineRun(`${BASE}\n${OWN_TESTS}\n${OWN_TESTS}`);
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  // Every folder and file of a case lives under the shared temporary folder, which afterAll removes.
  beforeEach(() => {
    const dir = join(tmp, `case-${++n}`);
    runsDir = join(dir, "runs");
    mkdirSync(runsDir, { recursive: true });
    file = join(dir, "monitor-findings.json");
    scheduler = new Scheduler({ runsDir, config: () => config });
  });

  /** A saved copy of an engine run with a stretched clock; turns, calls and test counts stay as the engine wrote them. */
  const copy = (r: RunSummary, tag: string, i: number, minutes: number, endedMinAgo: number, time: Speed): RunSummary => {
    const runId = `${r.runId}-${tag}-${i}`;
    const finished = Date.now() - endedMinAgo * MIN;
    const startedAt = new Date(finished - minutes * MIN).toISOString();
    const run: RunSummary = {
      ...r, runId, runDir: join(runsDir, runId), startedAt, finishedAt: new Date(finished).toISOString(),
      vars: { ...r.vars, github_repo: "acme/app" },
      history: r.history.map((h) => ({ ...h, durationMs: minutes * MIN, startedAt, agentTime: h.agentTime && { ...h.agentTime, ...time } })),
    };
    mkdirSync(run.runDir);
    saveRun(run);
    if (endedMinAgo >= 24 * 60) {
      const t = new Date(finished);
      utimesSync(join(run.runDir, "run.json"), t, t);
    }
    return run;
  };
  const usualSpeed: Speed = { modelMs: 1.5 * MIN, toolMs: 0.5 * MIN };
  /** The usual turn speed; the rest of the visit is tool time. */
  const turnSpeed = (min: number): Speed => ({ modelMs: 1.5 * MIN, toolMs: (min - 1.5) * MIN });
  /** Model turns four times slower than usual or more. */
  const slowTurns = (min: number): Speed => ({ modelMs: (min - 1) * MIN, toolMs: MIN });

  /** 12 usual visits of 2 minutes, ended 48 hours ago or more. */
  const baseline = () => {
    for (let i = 0; i < 12; i++) copy(plain, "usual", i, 2, 48 * 60 + 10 * i, usualSpeed);
  };
  /** The window: 10 usual visits and 5 long ones of 7, 9, 12, 15 and 18 minutes. */
  const window = (long: RunSummary, speed: (min: number) => Speed) => {
    for (let i = 0; i < 10; i++) copy(plain, "win", i, 2, 10 + 10 * i, usualSpeed);
    [7, 9, 12, 15, 18].forEach((min, i) => copy(long, "long", i, min, 10 + 10 * i, speed(min)));
  };
  const slowFindings = async () => {
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => config.monitor, log: () => {}, file,
      detectors: WORK_DETECTORS.filter((d) => d.name === "slow-step"),
    });
    await m.tick();
    expect(m.status.lastError).toBeUndefined();
    return loadFindings(file).findings.filter((f) => f.detector === "slow-step");
  };

  it("the engine saves the agent's timing and its own test runs", () => {
    for (const r of [plain, tested]) {
      expect(r.status).toBe("succeeded");
      expect(r.testRecording).toBe(1);
      const h = r.history[0];
      expect(h?.agentTime).toMatchObject({ turns: 2, calls: 2 });
      for (const v of [h?.agentTime?.modelMs, h?.agentTime?.toolMs]) {
        expect(Number.isSafeInteger(v) && (v ?? -1) >= 0).toBe(true);
      }
      expect(h?.testRunsMissing).toBeUndefined();
      expect(h?.denied).toBeUndefined();
    }
    expect(plain.history[0]).toMatchObject({ id: "address_reliability", type: "claude", ok: true, testRuns: {} });
    expect(tested.history[0]).toMatchObject({ type: "claude", ok: true, testRuns: { full: 2 } });
  });

  it("the monitor's run loading gives back the copied records", () => {
    const c = copy(tested, "copy", 0, 3, 60, usualSpeed);
    const loaded = scheduler.get(c.runId);
    expect(loaded?.vars.github_repo).toBe("acme/app");
    expect(loaded?.history[0]).toMatchObject({ type: "claude", testRuns: { full: 2 }, agentTime: { turns: 2, calls: 2, modelMs: 1.5 * MIN, toolMs: 0.5 * MIN } });
  });

  it("does not report long visits whose tool time is their own test runs", async () => {
    baseline();
    window(tested, turnSpeed);
    expect(await slowFindings()).toEqual([]);
  });

  it("reports the same long visits without test runs", async () => {
    baseline();
    window(plain, turnSpeed);
    const f = await slowFindings();
    expect(f.map((x) => x.fingerprint)).toEqual(["slow-step|acme/app|t|address_reliability"]);
    expect(f[0]?.evidence.counts).toEqual({ slow_visits: 5, visits: 15, usual_slow_percent: 0, usual_minutes: 2, slowest_minutes: 18 });
  });

  it("still reports visits with test runs whose model turns are much slower", async () => {
    baseline();
    window(tested, slowTurns);
    const f = await slowFindings();
    expect(f).toHaveLength(1);
    expect(f[0]?.evidence.counts).toMatchObject({ slow_visits: 5, visits: 15 });
    expect(f[0]?.evidence.counts).not.toHaveProperty("slow_by_whole_time");
  });
});
