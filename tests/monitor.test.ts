import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, saveRun, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Monitor, areaLockDir, logRing, readAreaLocks } from "../src/monitor/monitor.js";
import { loadFindings, saveFindings } from "../src/monitor/findings.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { recordRepair, repairFile, resetRepairMemory, serviceNotStarted, serviceStarted } from "../src/monitor/repair-log.js";
import { repairFailed, repairStateFile } from "../src/monitor/repair-state.js";
import { issueListsDir, saveIssueList } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { fakeGithub } from "./helpers/fake-github.js";

// test-budget: about 25 s alone, mostly the older cases with 1,000 runs and with the WatcherManager; a split is left to its own change.
const MIN = 60_000;
const SEC = 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("monitor", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let runsDir: string;
  let file: string;
  let scheduler: Scheduler;
  let lines: string[];
  const config = ConfigSchema.parse({});
  const mcfg = (over: Record<string, unknown> = {}) => WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m", ...over });

  beforeEach(() => {
    gh = fakeGithub();
    runsDir = join(gh.tmp, "runs");
    file = join(gh.tmp, "monitor-findings.json");
    lines = [];
    scheduler = new Scheduler({ runsDir, config: () => config });
  });
  afterEach(() => gh.restore());

  let n = 0;
  const makeRun = (over: Partial<RunSummary> = {}): RunSummary => {
    const runId = `20261001-12${String(Math.floor(++n / 100)).padStart(2, "0")}${String(n % 100).padStart(2, "0")}-abcd`;
    const s = {
      runId, flow: "issue-gitflow", task: "t", status: "failed", startedAt: ago(10 * MIN), finishedAt: ago(5 * MIN), vars: { github_repo: "acme/app" },
      history: [{ id: "build", type: "shell", visit: 1, ok: false, output: "", error: "output did not match pass_if /ok/", startedAt: ago(MIN), durationMs: 1, logFile: "x" }],
      reason: 'step "build" failed: output did not match pass_if /ok/', totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir: join(runsDir, runId), ...over,
    } as unknown as RunSummary;
    mkdirSync(s.runDir, { recursive: true });
    saveRun(s);
    return s;
  };
  const loop = (over: Partial<RunSummary> = {}) =>
    makeRun({ status: "stopped", reason: 'stopped at step "wait_for_area"', resumeLog: Array.from({ length: 24 }, (_, i) => ({ at: ago((23 - i) * 25 * SEC), from: "claim_areas" })), ...over });
  const monitor = (over: Partial<ConstructorParameters<typeof Monitor>[1]> = {}, cfg = mcfg()) =>
    new Monitor(cfg, { scheduler, watchers: () => [], thresholds: () => config.monitor, log: (m) => lines.push(m), file, ...over });

  it("finds a repair that failed twice, and closes the finding at the check after it succeeds", async () => {
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    const m = monitor({ detectors: [repairFailed] });
    const svc = (restarts: number) => ({ name: "bot", restarts, at: ago(MIN) });
    recordRepair(serviceNotStarted(svc(1)));
    recordRepair(serviceNotStarted(svc(2)));
    await m.tick(true);
    expect(loadFindings(file).findings).toMatchObject([{ detector: "repair-failed", gone: false }]);
    recordRepair(serviceStarted(svc(3)));
    await m.tick(true);
    expect(loadFindings(file).findings).toMatchObject([{ detector: "repair-failed", gone: true }]);
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
  });

  it("counts a repair that the repair state could not take at the next check", async () => {
    rmSync(repairStateFile(), { recursive: true, force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    const m = monitor({ detectors: [repairFailed] });
    const svc = (restarts: number) => ({ name: "bot", restarts, at: ago(MIN) });
    mkdirSync(repairStateFile(), { recursive: true }); // the state cannot be read
    recordRepair(serviceNotStarted(svc(1)));
    recordRepair(serviceNotStarted(svc(2)));
    await m.tick(true);
    expect(loadFindings(file).findings).toEqual([]);
    rmSync(repairStateFile(), { recursive: true, force: true });
    await m.tick(true);
    expect(loadFindings(file).findings).toMatchObject([{ detector: "repair-failed", gone: false }]);
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
  });

  it("makes no finding from a failed or looping run of a bug story, but does for the same runs of another issue", async () => {
    const story = { repo: "acme/app", issue: 12, url: "u", at: ago(60 * MIN), seen: 1 };
    saveFindings([{ detector: "x", fingerprint: "x|1", severity: "major", summary: "s", evidence: {}, about: "foundry", firstSeen: ago(MIN), lastSeen: ago(MIN), count: 1, gone: false, report: story }], file);
    const failing = { error: "weird", reason: "weird failure nobody explained" };
    makeRun({ vars: { github_repo: "acme/app", issue: "12" }, ...failing });
    loop({ vars: { github_repo: "acme/app", issue: "12" } });
    await monitor().tick();
    expect(loadFindings(file).findings.map((f) => f.fingerprint)).toEqual(["x|1"]);
    makeRun({ vars: { github_repo: "acme/app", issue: "13" } });
    loop({ vars: { github_repo: "acme/app", issue: "13" } });
    await monitor().tick();
    expect(loadFindings(file).findings.length).toBeGreaterThan(1);
  });

  it("reports 3 leaking runs in a row that lie days apart, outside every look-back", async () => {
    const day = 24 * 60 * MIN;
    for (const days of [9, 6, 3]) {
      const at = ago(days * day);
      makeRun({ status: "succeeded", reason: undefined, startedAt: at, finishedAt: at, history: [{ id: "run_tests", type: "shell", visit: 1, ok: true, output: "", startedAt: at, durationMs: 1, logFile: "x", leftovers: { stopped: 1, kept: 0, programs: ["sleep"] } }] as never });
    }
    await monitor().tick();
    expect(loadFindings(file).findings.filter((f) => f.detector === "test-leftovers")).toMatchObject([{ fingerprint: "test-leftovers|acme/app", evidence: { counts: { runs_in_a_row: 3, processes: 3 } } }]);
  });

  it("judges a batched test visit per full run, and leaves out a visit with an incomplete count, from the recorded run to the finding (#1478)", { timeout: 30_000 }, async () => {
    const work = join(gh.tmp, "work");
    mkdirSync(work, { recursive: true });
    const record = 'echo full >> "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs"';
    const cut = `${record}; : > "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs.pending"`;
    const shell = (id: string, run: string) => `  - { id: ${id}, type: shell, run: ${JSON.stringify(run)} }\n`;
    const flow = parseFlow(
      "name: batched\nworkspace: empty\nsteps:\n" +
        shell("test_develop", `for i in 1 2 3 4 5; do ${record}; done`) +
        shell("test_single", record) +
        shell("test_cut", cut) +
        shell("test_cut_failed", `${cut}; exit 1`),
    );
    const s = await runFlow(flow, { task: "t", repo: work, runsDir, config: ConfigSchema.parse({ protected_branches: [] }) });

    const saved = loadRun(runsDir, s.runId);
    if (!saved) throw new Error(`run ${s.runId} was not saved in ${runsDir}`);
    expect(saved.history.map((h) => [h.id, h.testRuns, h.testRunsMissing, h.ok])).toEqual([
      ["test_develop", { full: 5 }, undefined, true],
      ["test_single", { full: 1 }, undefined, true],
      ["test_cut", undefined, true, true],
      ["test_cut_failed", undefined, true, false],
    ]);

    // real steps take milliseconds: only the times are changed, the recorded counts stay as the engine wrote them
    for (const h of saved.history) Object.assign(h, { startedAt: ago(130 * MIN), durationMs: 120 * MIN });
    saved.vars = { ...saved.vars, github_repo: "acme/app" };
    saveRun(saved);

    const m = monitor({
      detectors: SLO_DETECTORS.filter((d) => d.name === "step-latency-p95"),
      thresholds: () => ({ ...config.monitor, step_latency_p95: { ...config.monitor.step_latency_p95, min_visits: 1 } }),
    });
    await m.tick();
    expect(m.status.lastError).toBeUndefined();
    const found = loadFindings(file).findings;
    // a failed visit with missing counts and no stop sign gives no sample, like a passed one (#1858)
    expect(found).toHaveLength(1);
    expect(new Set(found.map((f) => f.fingerprint))).toEqual(new Set(["step-latency-p95|acme/app|batched|test_single"]));
    expect(found.find((f) => f.fingerprint.endsWith("|test_single"))?.evidence.counts).toEqual({ visits: 1, slow_visits: 1, p95_minutes: 120, slowest_minutes: 120 });
  });

  describe("locksFreed", () => {
    const orphan = (repo: string) => ({ detector: "orphan-lock", fingerprint: `orphan-lock|area|${repo}`, severity: "major" as const, summary: "s", evidence: {}, about: "foundry" as const, firstSeen: ago(MIN), lastSeen: ago(MIN), count: 1, gone: false });
    const state = () => loadFindings(file).findings.find((f) => f.fingerprint === "orphan-lock|area|a/b")!;

    it("closes a stored orphan-lock finding of that repository at the next check", async () => {
      saveFindings([orphan("a/b"), orphan("c/d")], file);
      const m = monitor();
      await m.tick();
      expect(state().gone).toBe(false); // nothing freed: still open
      m.locksFreed(["a/b"]);
      await m.tick();
      expect(state().gone).toBe(true);
      expect(loadFindings(file).findings.find((f) => f.fingerprint === "orphan-lock|area|c/d")!.gone).toBe(false);
    });

    it("keeps a notification that arrives during a check for the next check", async () => {
      saveFindings([orphan("a/b")], file);
      let m: Monitor;
      let armed = true;
      m = monitor({
        restart: () => {
          if (armed) m.locksFreed(["a/b"]); // after the locks were read
          armed = false;
          return undefined;
        },
      });
      await m.tick();
      expect(state().gone).toBe(false);
      await m.tick();
      expect(state().gone).toBe(true);
    });

    it("a second notice for the same repository during a check is kept for the next check", async () => {
      saveFindings([orphan("a/b")], file);
      let m: Monitor;
      let again = true;
      m = monitor({
        restart: () => {
          if (again) m.locksFreed(["a/b"]); // a newer notice, while the check awaits
          again = false;
          return undefined;
        },
      });
      m.locksFreed(["a/b"]);
      await m.tick();
      expect(state().gone).toBe(true);
      // the finding comes back (its lock is seen again later); only the newer notice is still pending
      saveFindings([orphan("a/b")], file);
      await m.tick();
      expect(state().gone).toBe(true);
    });

    it("keeps the notification when a check fails", async () => {
      saveFindings([orphan("a/b")], file);
      let fail = true;
      const m = monitor({
        restart: () => {
          if (fail) throw new Error("boom");
          return undefined;
        },
      });
      m.locksFreed(["a/b"]);
      await m.tick();
      expect(state().gone).toBe(false);
      fail = false;
      await m.tick();
      expect(state().gone).toBe(true);
    });
  });

  it("finds the restart loop and keeps the finding over a restart (the second check counts 2)", async () => {
    loop();
    await monitor().tick();
    const first = loadFindings(file).findings;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ fingerprint: "restart-loop|issue-gitflow|claim_areas", severity: "critical", count: 1 });
    expect(lines.some((l) => l.startsWith("[mon] new finding (critical) restart-loop:"))).toBe(true);
    await monitor().tick(); // a new instance, as after a restart
    expect(loadFindings(file).findings[0]).toMatchObject({ count: 2, firstSeen: first[0]!.firstSeen });
  });

  it("finds a limit hit from a run's files even with an empty log", async () => {
    makeRun({ history: [{ id: "x", type: "shell", visit: 1, ok: false, output: "API rate limit exceeded", error: "exit code 1", startedAt: ago(MIN), durationMs: 1, logFile: "x" }] as never });
    await monitor({ serverLog: () => [] }).tick();
    expect(loadFindings(file).findings.map((f) => f.fingerprint)).toContain("github-limit|core");
  });

  it("does not judge the architect's failed reads, but judges the same runs from the UI", async () => {
    const limited = { reason: 'step "x" failed: internal error: boom', history: [{ id: "x", type: "shell", visit: 1, ok: false, output: "API rate limit exceeded", error: "exit code 1", startedAt: ago(MIN), durationMs: 1, logFile: "x" }] as never };
    for (let i = 0; i < 3; i++) makeRun({ ...limited, source: "refinement 11111111-1111-4111-8111-111111111111" });
    await monitor({ serverLog: () => [] }).tick();
    expect(loadFindings(file).findings).toEqual([]);
    for (let i = 0; i < 3; i++) makeRun({ ...limited, source: "ui" });
    await monitor({ serverLog: () => [] }).tick();
    expect(loadFindings(file).findings.map((f) => f.fingerprint)).toContain("github-limit|core");
  });

  it("shares one check between two calls at once", async () => {
    loop();
    const m = monitor();
    const a = m.tick();
    const b = m.tick();
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(loadFindings(file).findings[0]!.count).toBe(1);
  });

  it("checks 1,000 failed runs in a few seconds without blocking the server", async () => {
    for (let i = 0; i < 1000; i++) makeRun();
    let spins = 0;
    let stopped = false;
    const spin = () => setImmediate(() => { spins++; if (!stopped) spin(); });
    spin();
    const t0 = Date.now();
    const m = monitor();
    await m.tick();
    stopped = true;
    expect(m.status.lastError).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(spins).toBeGreaterThanOrEqual(10);
    expect(loadFindings(file).findings.map((f) => f.detector)).toEqual(["unexplained-failure"]);
  }, 30_000);

  it("still loads an old run that was just resumed when there are more than 1,000 candidates", async () => {
    const old = new Date(Date.now() - 3600_000);
    for (let i = 0; i < 1010; i++) {
      const s = makeRun();
      utimesSync(join(s.runDir, "run.json"), old, old); // not touched lately
    }
    loop({ finishedAt: ago(48 * 3600_000), startedAt: ago(48 * 3600_000) });
    await monitor().tick();
    expect(loadFindings(file).findings.map((f) => f.detector)).toContain("restart-loop");
  }, 60_000);

  it("changes nothing of the runs and calls no gh", async () => {
    loop();
    makeRun();
    const snap = () => {
      const out: Record<string, string> = {};
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out[p] = `${statSync(p).mtimeMs}:${readFileSync(p, "utf8")}`;
        }
      };
      walk(runsDir);
      return out;
    };
    const before = snap();
    const log0 = gh.ghLog();
    await monitor().tick();
    expect(snap()).toEqual(before);
    expect(gh.ghLog()).toBe(log0);
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(gh.tmp).filter((f) => f.startsWith("monitor-findings"))).toEqual(["monitor-findings.json"]);
  });

  it("a crashing collect is the monitor's error; the next good check clears it", async () => {
    let fail = true;
    const m = monitor({ scheduler: { ...scheduler, briefs: () => { if (fail) throw new Error("disk is gone"); return []; }, get: () => undefined, queue: scheduler.queue.bind(scheduler) } as never });
    await m.tick();
    await m.tick();
    expect(m.status).toMatchObject({ lastError: "disk is gone", errorCount: 2 });
    expect(m.status.errorSince).toBeDefined();
    fail = false;
    await m.tick();
    expect(m.status).toMatchObject({ lastError: undefined, errorCount: undefined, errorSince: undefined });
    expect(m.status.lastOk).toBeDefined();
  });

  it("reports a broken findings file and goes on", async () => {
    writeFileSync(file, "{broken");
    const m = monitor();
    await m.tick();
    expect(m.status.lastError).toBeUndefined();
    expect(m.status.lastActions.some((a) => a.includes("monitor-findings.json.broken"))).toBe(true);
    expect(readFileSync(`${file}.broken`, "utf8")).toBe("{broken");
  });

  it("a detector that crashes does not stop the check", async () => {
    const m = monitor({ detectors: [{ name: "bad", description: "", run: () => { throw new Error("x"); } }] });
    await m.tick();
    expect(loadFindings(file).findings.map((f) => f.fingerprint)).toEqual(["detector-failed|bad"]);
  });

  it("passes asleep when a check starts long after the last one", async () => {
    let now = new Date("2026-10-01T12:00:00Z");
    const seen: boolean[] = [];
    const m = monitor({ now: () => now, detectors: [{ name: "spy", description: "", run: (i: DetectorInput) => (seen.push(i.asleep), []) }] });
    await m.tick();
    now = new Date(now.getTime() + 5 * MIN + 2 * MIN);
    await m.tick();
    now = new Date(now.getTime() + 5 * MIN);
    await m.tick();
    now = new Date(now.getTime() + 60 * MIN);
    await m.tick(true); // a manual check is never "after a sleep"
    expect(seen).toEqual([false, true, false, false]);
  });

  it("passes wokeAt after a sleep, and not otherwise", async () => {
    let now = new Date("2026-10-01T12:00:00Z");
    const seen: (string | undefined)[] = [];
    const m = monitor({ now: () => now, detectors: [{ name: "spy", description: "", run: (i: DetectorInput) => (seen.push(i.wokeAt), []) }] });
    await m.tick();
    now = new Date(now.getTime() + 7 * MIN);
    await m.tick();
    expect(seen).toEqual([undefined, now.toISOString()]);
    const woke = now.toISOString();
    now = new Date(now.getTime() + 5 * MIN);
    await m.tick();
    expect(seen[2]).toBe(woke); // the next check still knows when the server woke up
  });

  describe("work detectors", () => {
    const stored = () => loadFindings(file).findings.map((f) => f.fingerprint);
    const flowDef = (steps: object[] = [{ id: "build", type: "shell", run: "x", timeout_sec: 600 }]) => ({ name: "issue-gitflow", defaults: {}, steps }) as never;
    const old = (path: string, ms: number) => utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms));
    const step = (over: Record<string, unknown>) => ({ id: "a", type: "shell", visit: 1, ok: true, output: "", startedAt: ago(2 * 3600_000), durationMs: 1000, logFile: "x", ...over });

    it("an active run with an old live.log is stored as stuck-run; a fresh step log clears it", async () => {
      const r = makeRun({ status: "running", finishedAt: undefined, reason: undefined, startedAt: ago(10 * 3600_000), stepStartedAt: ago(10 * 3600_000), flowDef: flowDef(), state: { next: "build", steps: {}, visits: {} } });
      writeFileSync(join(r.runDir, "live.log"), "hello\n");
      old(join(r.runDir, "live.log"), 3600_000);
      const fake = { briefs: () => [], get: () => r, queue: () => ({ pending: [], active: [{ runId: r.runId }], concurrency: 2 }), lastStart: () => ago(0) };
      const m = monitor({ scheduler: fake as never });
      await m.tick();
      expect(stored()).toContain("stuck-run|acme/app|issue-gitflow|build");
      mkdirSync(join(r.runDir, "logs"));
      writeFileSync(join(r.runDir, "logs", "001-build.log"), "still working\n");
      await m.tick();
      // A finding is only marked gone after a day, so the proof is that the second check did not see it again.
      expect(loadFindings(file).findings.find((f) => f.fingerprint === "stuck-run|acme/app|issue-gitflow|build")).toMatchObject({ count: 1 });
    });

    describe("waiting label not under Needs you", () => {
      const T0 = new Date("2026-10-01T12:00:00Z").getTime();
      const fp = "waiting-unlisted|w";
      let now = T0;
      const rec = (number: number, labels = ["factory:needs-info"]) => ({ number, title: `t${number}`, state: "open" as const, labels, createdAt: new Date(T0).toISOString(), dependsOn: [] });
      const mon = (over: Partial<ConstructorParameters<typeof Monitor>[1]> = {}) =>
        monitor({
          now: () => new Date(now),
          needsYou: () => [],
          watchers: () => [{ cfg: WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m" }), status: { id: "w", lastActions: [], lastOk: new Date(T0).toISOString() } as never }],
          ...over,
        });
      const checkAt = async (m: Monitor, minutes: number) => {
        now = T0 + minutes * MIN;
        await m.tick(true);
      };
      const finding = () => loadFindings(file).findings.find((f) => f.fingerprint === fp);
      beforeEach(() => {
        now = T0;
        saveIssueList("acme/app", [rec(12), rec(13), rec(14)], new Date(T0), false);
      });
      afterEach(() => rmSync(issueListsDir(), { recursive: true, force: true }));

      it("fires at the third check, without the monitor's own bug stories", async () => {
        const story = { repo: "acme/app", issue: 12, url: "u", at: ago(60 * MIN), seen: 1 };
        saveFindings([{ detector: "x", fingerprint: "x|1", severity: "major", summary: "s", evidence: {}, about: "foundry", firstSeen: ago(MIN), lastSeen: ago(MIN), count: 1, gone: false, report: story, earlier: [{ repo: "acme/app", issue: 13, url: "u" }] }], file);
        const m = mon();
        await checkAt(m, 0);
        await checkAt(m, 10);
        expect(finding()).toBeUndefined();
        await checkAt(m, 11);
        expect(finding()!.evidence.lines).toEqual(["#14: needs-info, not under Needs you for 11 minutes"]);
      });

      it("stores nothing for listed issues, or when Needs you is not known", async () => {
        for (const needsYou of [() => [12, 13, 14].map((issue) => ({ repo: "acme/app", issue })), () => undefined, () => { throw new Error("x"); }]) {
          const m = mon({ needsYou });
          await checkAt(m, 0);
          await checkAt(m, 30);
          expect(finding()).toBeUndefined();
          expect(m.status.lastError).toBeUndefined();
        }
      });

      describe("the newest run of an issue", () => {
        const brief = { runId: "r14", dirName: "r14", runDir: "/tmp/none", flow: "issue-gitflow", status: "stopped", startedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), githubRepo: "acme/app", issue: "14" };
        const fake = (get: () => unknown) => ({ briefs: () => [brief], get, queue: () => ({ pending: [], active: [], concurrency: 2 }), lastStart: () => new Date(now).toISOString() }) as never;
        const lastLine = async (get: () => unknown, labels: string[]) => {
          saveIssueList("acme/app", [rec(14, labels)], new Date(T0), false);
          const m = mon({ scheduler: fake(get) });
          await checkAt(m, 0);
          await checkAt(m, 30);
          return finding()?.evidence.lines;
        };
        const waiting = ["factory:needs-info"];
        const withTrigger = [...waiting, "claude-factory"];
        const run = (over: Record<string, unknown>) => ({ runId: "r14", runDir: "/tmp/none", ...over });

        it("reports a story that waits for a parked issue as a dead chain, and only then", async () => {
          const dead = async (get: () => unknown) => {
            saveIssueList("acme/app", [rec(12, ["claude-factory"]), { ...rec(14, ["claude-factory"]), dependsOn: [] }, { ...rec(13, ["claude-factory"]), dependsOn: [14] }], new Date(T0), false);
            const m = mon({ scheduler: fake(get) });
            await checkAt(m, 0);
            return loadFindings(file).findings.find((f) => f.fingerprint === "dead-chain|acme/app#14");
          };
          const f = await dead(() => run({ parkedAt: new Date(T0).toISOString() }));
          expect(f!.summary).toBe("1 story waits for #14, which is parked.");
          expect(f!.evidence.lines).toEqual(["#13 → #14"]);
          rmSync(file, { force: true });
          expect(await dead(() => run({}))).toBeUndefined();
        });

        it("keeps a stored dead chain while the parked run cannot be read, and closes it once the run is no longer parked", async () => {
          saveIssueList("acme/app", [rec(14, ["claude-factory"]), { ...rec(13, ["claude-factory"]), dependsOn: [14] }], new Date(T0), false);
          const r = makeRun({ status: "stopped", vars: { github_repo: "acme/app", issue: "14" }, parkedAt: new Date(T0).toISOString() });
          const runJson = join(r.runDir, "run.json");
          const good = readFileSync(runJson, "utf8");
          const chain = () => loadFindings(file).findings.find((f) => f.fingerprint === "dead-chain|acme/app#14");
          const m = mon();
          await checkAt(m, 0);
          expect(chain()).toMatchObject({ gone: false, count: 1 });

          writeFileSync(runJson, "{ broken"); // the real run list leaves it out
          await checkAt(m, 1);
          expect(chain()).toMatchObject({ gone: false, streak: 0 });

          writeFileSync(runJson, good);
          await checkAt(m, 2);
          expect(chain()).toMatchObject({ gone: false, count: 2 });

          saveRun({ ...r, parkedAt: undefined });
          await checkAt(m, 3);
          expect(chain()).toMatchObject({ gone: true });
        });

        it("leaves the issue out when run.json is missing, unreadable or another run, with and without the trigger label", async () => {
          const bad = [() => undefined, () => { throw new Error("broken"); }, () => run({ runId: "other" })];
          for (const get of bad) {
            expect(await lastLine(get, waiting)).toBeUndefined();
            expect(await lastLine(get, withTrigger)).toBeUndefined();
          }
        });
        it("leaves out a parked run without the trigger label, and keeps it with the label", async () => {
          const parked = () => run({ parkedAt: new Date(T0).toISOString() });
          expect(await lastLine(parked, waiting)).toBeUndefined();
          expect(await lastLine(parked, withTrigger)).toEqual(["#14: needs-info, not under Needs you for 30 minutes"]);
        });
        it("keeps an issue whose run is not parked", async () => {
          expect(await lastLine(() => run({}), waiting)).toHaveLength(1);
        });
      });
    });

    describe("area locks", () => {
      const T0 = new Date("2026-10-01T12:00:00Z").getTime();
      let lockDir: string;
      let ownerDir: string;
      let now = T0;
      const owner = (over: Record<string, unknown> = {}) => writeFileSync(join(ownerDir, "run.json"), JSON.stringify({ status: "running", pid: 2_000_000_000, ...over }));
      const lock = (over: Record<string, unknown> = {}, name = "r1.json") => {
        mkdirSync(join(lockDir, "acme_app"), { recursive: true });
        writeFileSync(join(lockDir, "acme_app", name), JSON.stringify({ runId: "20261001-120000-aaaa", runDir: ownerDir, areas: ["src/engine"], at: new Date(T0).toISOString(), ...over }));
      };
      const checkAt = async (m: Monitor, minutes: number) => {
        now = T0 + minutes * MIN;
        await m.tick(true);
        return stored();
      };
      beforeEach(() => {
        lockDir = join(gh.tmp, "locks");
        // the owner's record is read from the runs folder by the lock's run id (never from the lock's own runDir)
        ownerDir = join(runsDir, "20261001-120000-aaaa");
        mkdirSync(ownerDir, { recursive: true });
        process.env.FACTORY_LOCK_DIR = lockDir;
        now = T0;
      });
      const mon = () => monitor({ now: () => new Date(now), runsDir });
      const fp = "orphan-lock|area|acme_app";

      it("stores nothing at the first check and the finding 11 minutes later", async () => {
        owner();
        lock();
        const m = mon();
        expect(await checkAt(m, 0)).not.toContain(fp);
        expect(await checkAt(m, 9)).not.toContain(fp);
        expect(await checkAt(m, 11)).toContain(fp);
        const f = loadFindings(file).findings.find((x) => x.fingerprint === fp)!;
        expect(f.evidence.lines).toEqual(["src/engine"]);
        expect(JSON.stringify(f)).not.toMatch(/20261001-120000-aaaa/);
      });

      it("makes no finding when the owner failed, its run.json is missing, or another live process runs it", async () => {
        lock();
        const m = mon();
        owner({ status: "failed" });
        await checkAt(m, 0);
        expect(await checkAt(m, 30)).not.toContain(fp);
        rmSync(join(ownerDir, "run.json"));
        expect(await checkAt(m, 60)).not.toContain(fp);
        owner({ pid: process.ppid });
        await checkAt(m, 61);
        expect(await checkAt(m, 90)).not.toContain(fp);
      });

      it("ignores a relative runDir and a lock file that is not JSON", async () => {
        owner();
        lock({ runDir: "owner" });
        lock({}, "broken.json");
        writeFileSync(join(lockDir, "acme_app", "broken.json"), "{nope");
        const m = mon();
        await checkAt(m, 0);
        expect(await checkAt(m, 30)).not.toContain(fp);
      });

      it("reports a lock whose owner's run.json stays broken, but not one that is repaired in time", async () => {
        lock();
        writeFileSync(join(ownerDir, "run.json"), "{half");
        const m = mon();
        await checkAt(m, 0);
        expect(await checkAt(m, 9)).not.toContain(fp);
        expect(await checkAt(m, 11)).toContain(fp);
        const again = mon();
        await checkAt(again, 100);
        owner({ pid: process.ppid });
        await checkAt(again, 105);
        expect(loadFindings(file).findings.find((f) => f.fingerprint === fp)!.count).toBe(1);
      });

      it("starts the clock anew when the lock gets an owner again", async () => {
        owner();
        lock();
        const m = mon();
        await checkAt(m, 0);
        owner({ pid: process.ppid });
        await checkAt(m, 6);
        owner();
        await checkAt(m, 7);
        expect(await checkAt(m, 11)).not.toContain(fp);
        expect(await checkAt(m, 18)).toContain(fp);
      });

      it("reads the owner from the runs folder by the run id, and never from the lock's own runDir", async () => {
        owner(); // in the runs folder: running, a pid that does not exist
        const elsewhere = join(gh.tmp, "elsewhere");
        mkdirSync(join(elsewhere, "run.json"), { recursive: true }); // what a step could plant: not a regular file
        lock({ runDir: elsewhere });
        const m = mon();
        await checkAt(m, 0);
        expect(await checkAt(m, 11)).toContain(fp);
      });

      it("does not read a lock's owner when the runs folder has no record of it, and the tool ignores such a lock", async () => {
        const elsewhere = join(gh.tmp, "elsewhere");
        mkdirSync(elsewhere, { recursive: true });
        writeFileSync(join(elsewhere, "run.json"), JSON.stringify({ status: "running", pid: 2_000_000_000 }));
        rmSync(join(ownerDir, "run.json"), { force: true });
        lock({ runDir: elsewhere });
        const m = mon();
        await checkAt(m, 0);
        expect(await checkAt(m, 30)).not.toContain(fp);
      });

      it("keeps the clock of a lock that a read did not see (unreadable for a check), and starts none anew", async () => {
        owner();
        lock();
        const m = mon();
        await checkAt(m, 0);
        // the lock file is replaced by a folder of the same name: the read has a gap and does not see the lock
        rmSync(join(lockDir, "acme_app", "r1.json"));
        mkdirSync(join(lockDir, "acme_app", "r1.json"));
        await checkAt(m, 5);
        rmSync(join(lockDir, "acme_app", "r1.json"), { recursive: true });
        lock();
        expect(await checkAt(m, 11)).toContain(fp); // counted from minute 0, not from minute 11
      });

      it("reads the lock files with readAreaLocks, skipping bad entries", () => {
        lock();
        lock({ areas: "x" }, "a.json");
        lock({ runId: 5 }, "b.json");
        lock({ at: undefined }, "c.json");
        expect(readAreaLocks(lockDir).map((l) => l.key)).toEqual(["acme_app/r1.json"]);
        expect(readAreaLocks(join(gh.tmp, "nowhere"))).toEqual([]);
        expect(areaLockDir()).toBe(lockDir);
      });
    });

    it("finds a slow step end to end, and builds the usual times once for two checks", async () => {
      const def = flowDef([{ id: "a", type: "shell", run: "x" }]);
      const base = Array.from({ length: 10 }, () => makeRun({ status: "succeeded", reason: undefined, flowDef: def, finishedAt: ago(48 * 3600_000), startedAt: ago(49 * 3600_000), history: [step({ durationMs: 10 * MIN })] as never }));
      for (const b of base) old(join(b.runDir, "run.json"), 48 * 3600_000);
      for (let i = 0; i < 3; i++) makeRun({ status: "succeeded", reason: undefined, flowDef: def, finishedAt: ago(3600_000), startedAt: ago(2 * 3600_000), history: [step({ durationMs: 60 * MIN })] as never });
      const calls: string[] = [];
      const get = scheduler.get.bind(scheduler);
      scheduler.get = (id: string) => (calls.push(id), get(id));
      const m = monitor();
      await m.tick();
      await m.tick();
      expect(stored()).toContain("slow-step|acme/app|issue-gitflow|a");
      const dirs = base.map((b) => b.runId);
      expect(calls.filter((c) => dirs.includes(c))).toHaveLength(10);
    });

    describe("slow step with reused test passes, end to end (#1502)", () => {
      const HOUR = 60 * MIN;
      /**
       * `count` succeeded runs, each with one visit of baseline_tests that took `minutes`, recorded `testRuns` and ended
       * `hoursAgo` hours ago. Runs from 48 hours ago are usual times.
       */
      const visits = (count: number, minutes: number, testRuns: NonNullable<StepRecord["testRuns"]>, hoursAgo: number) =>
        Array.from({ length: count }, () => {
          const startedAt = ago(hoursAgo * HOUR + minutes * MIN);
          const record: StepRecord = { id: "baseline_tests", type: "shell", visit: 1, ok: true, output: "", startedAt, durationMs: minutes * MIN, logFile: "x", testRuns };
          const run = makeRun({
            status: "succeeded", reason: undefined, testRecording: 1, flowDef: flowDef([{ id: "baseline_tests", type: "shell", run: "x" }]),
            startedAt, finishedAt: ago(hoursAgo * HOUR), history: [record],
          });
          if (hoursAgo >= 48) old(join(run.runDir, "run.json"), hoursAgo * HOUR);
          return run;
        });
      /** Usual times: 16 short reused passes, and 10 full runs of 15 minutes: the 10 samples the check needs. */
      const usualTimes = () => {
        const reused = visits(16, 0.1, { reused: 1 }, 48);
        visits(10, 15, { full: 1 }, 48);
        const loaded = scheduler.get(reused[0]?.runId ?? "");
        expect(loaded?.testRecording).toBe(1);
        expect(loaded?.history[0]?.testRuns).toEqual({ reused: 1 });
      };
      const slowFindings = () => loadFindings(file).findings.filter((f) => f.detector === "slow-step");

      it("reports no normal full runs when the step often reuses a pass", async () => {
        usualTimes();
        // Only two recent reused visits: if reused passes counted, the usual median would be 0.1 minute and these 8 full
        // runs would give a finding. Many recent reused visits would raise the expected number of slow ones and hide that.
        visits(2, 0.1, { reused: 1 }, 1);
        visits(8, 15, { full: 1 }, 1);
        await monitor().tick();
        expect(slowFindings()).toEqual([]);
      });

      it("still reports full runs that got slower, and does not count reused visits", async () => {
        usualTimes();
        visits(5, 0.1, { reused: 1 }, 1);
        visits(3, 60, { full: 1 }, 1);
        await monitor().tick();
        expect(slowFindings()).toMatchObject([{
          fingerprint: "slow-step|acme/app|issue-gitflow|baseline_tests",
          evidence: { counts: { slow_visits: 3, visits: 3, usual_slow_percent: 0, usual_minutes: 15, slowest_minutes: 60 } },
        }]);
      });
    });

    it("keeps a slow-step finding that is no longer found until 24 hours after it was last seen", async () => {
      const seen = Date.now();
      const at = new Date(seen).toISOString();
      const fp = "slow-step|acme/app|issue-gitflow|address_review_1";
      saveFindings([{ detector: "slow-step", fingerprint: fp, severity: "minor", summary: "s", evidence: {}, about: "foundry", firstSeen: at, lastSeen: at, count: 5, gone: false }], file);
      let now = seen;
      const m = monitor({ now: () => new Date(now) });
      const checkAt = async (after: number) => {
        now = seen + after;
        await m.tick(true);
        return loadFindings(file).findings.find((f) => f.fingerprint === fp)!;
      };
      expect(await checkAt(5 * 60_000)).toMatchObject({ gone: false, lastSeen: at });
      expect(await checkAt(24 * 3600_000 - 60_000)).toMatchObject({ gone: false, lastSeen: at });
      expect(await checkAt(24 * 3600_000)).toMatchObject({ gone: true });
    });

    it("finds develop is red end to end from run files", async () => {
      const red = (min: number) => makeRun({ history: [step({ id: "test_develop", ok: false, error: "tests failed", startedAt: ago(min * MIN) })] as never, reason: 'step "test_develop" failed: tests failed' });
      red(120);
      red(60);
      await monitor().tick();
      expect(stored()).toContain("develop-red|acme/app");
    });

    it("still finds develop is red when 1,005 older failed runs fill the cap", async () => {
      for (let i = 0; i < 1005; i++) {
        const s = makeRun();
        old(join(s.runDir, "run.json"), 2 * 3600_000);
      }
      for (const min of [20, 10]) makeRun({ history: [step({ id: "test_develop", ok: false, error: "tests failed", startedAt: ago(min * MIN) })] as never, reason: 'step "test_develop" failed: tests failed' });
      await monitor().tick();
      expect(stored()).toContain("develop-red|acme/app");
    }, 60_000);

    it("lastStoryStart is unset after a restart and moves only for a story job, not a chore", async () => {
      const flow = parseFlow("name: x\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
      expect(scheduler.lastStoryStart()).toBeUndefined();
      const chore = scheduler.submit({ kind: "run", flow, task: "", repo: gh.tmp, vars: {} }, { source: "watcher w schedule" });
      await scheduler.wait(chore);
      expect(scheduler.lastStoryStart()).toBeUndefined();
      const story = scheduler.submit({ kind: "run", flow, task: "", repo: gh.tmp, vars: {} });
      await scheduler.wait(story);
      expect(scheduler.lastStoryStart()).toBeDefined();
    });

    it("lastStoryStart survives a restart (a new scheduler on the same queue file), and a chore does not set it", async () => {
      const flow = parseFlow("name: x\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
      const queueFile = join(gh.tmp, "restart-queue", "queue.json");
      const first = new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config });
      await first.wait(first.submit({ kind: "run", flow, task: "", repo: gh.tmp, vars: {} }, { source: "watcher w schedule" }));
      expect(new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config }).lastStoryStart()).toBeUndefined();
      await first.wait(first.submit({ kind: "run", flow, task: "", repo: gh.tmp, vars: {} }));
      const started = first.lastStoryStart();
      expect(started).toBeDefined();
      const second = new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config });
      expect(second.lastStoryStart()).toBe(started);
      expect(Date.parse(second.lastStart())).toBeGreaterThanOrEqual(Date.parse(started ?? ""));
      writeFileSync(`${queueFile}.story-start`, "not a time");
      expect(new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config }).lastStoryStart()).toBeUndefined();
    });

    it("a story start that cannot be saved or read is reported and never stops the job", async () => {
      const flow = parseFlow("name: x\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
      const queueFile = join(gh.tmp, "broken-queue", "queue.json");
      // the temporary file's path is a folder: the write fails, and so would the removal of a plain file
      mkdirSync(join(`${queueFile}.story-start.tmp`, "inner"), { recursive: true });
      const problems: string[] = [];
      const s = new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config, onProblem: (l) => problems.push(l) });
      const id = s.submit({ kind: "run", flow, task: "", repo: gh.tmp, vars: {} });
      await s.wait(id);
      expect(s.lastStoryStart()).toBeDefined(); // the job started, and memory has it
      expect(problems.some((p) => p.includes("could not be saved"))).toBe(true);
      // a saved start that is not a time: reported, progress unknown
      writeFileSync(`${queueFile}.story-start`, "not a time");
      const again: string[] = [];
      const t = new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile, config: () => config, onProblem: (l) => again.push(l) });
      expect(t.lastStoryStart()).toBeUndefined();
      expect(again.some((p) => p.includes("not a time"))).toBe(true);
    });

    it("the scheduler's lastStart moves when a job starts", async () => {
      const first = scheduler.lastStart();
      await new Promise((r) => setTimeout(r, 15));
      const id = scheduler.submit({ kind: "run", flow: parseFlow("name: x\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n"), task: "", repo: gh.tmp, vars: {} });
      await scheduler.wait(id);
      expect(Date.parse(scheduler.lastStart())).toBeGreaterThan(Date.parse(first));
    });
  });
});

describe("logRing", () => {
  it("keeps a limit line when 2,500 other lines follow, and only the newest 2,000 others", () => {
    const ring = logRing();
    ring.push("API rate limit exceeded");
    for (let i = 0; i < 2500; i++) ring.push(`line ${i}`);
    const texts = ring.lines().map((l) => l.text);
    expect(texts[0]).toBe("API rate limit exceeded");
    expect(texts).toContain("line 2499");
    expect(texts).not.toContain("line 0");
    expect(texts.filter((t) => t.startsWith("line "))).toHaveLength(2000);
  });
});

describe("the monitor in the WatcherManager", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let manager: WatcherManager | undefined;
  let cfg = ConfigSchema.parse({});
  beforeEach(() => (gh = fakeGithub()));
  afterEach(() => {
    manager?.stopAll();
    manager = undefined;
    gh.restore();
  });

  const watcher = (id: string) => ({ id, github_repo: "acme/app", flow: "issue-gitflow", every: "1h" });
  const mon = { id: "mon", source: "monitor", every: "1h" };
  const setup = (watchers: unknown[], monitor: unknown = {}, startedAt?: Date) => {
    cfg = ConfigSchema.parse({ watchers, monitor });
    const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => cfg });
    manager = new WatcherManager({ scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => cfg, log: () => {}, startedAt });
    manager.sync();
    return manager;
  };
  const rateCalls = () => gh.ghLog().split("\n").filter((l) => l === "gh api rate_limit").length;
  const settled = async (m: WatcherManager, ids: string[]) => {
    for (let i = 0; i < 200; i++) {
      const done = ids.every((id) => m.statuses().find((s) => s.id === id)?.status?.lastTick);
      if (done) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 100));
  };

  describe("monitorIdle", () => {
    afterEach(() => {
      delete process.env.FAKE_GH_SLEEP;
    });
    it("runs at once without a monitor, returns the value and rejects on a throw", async () => {
      const m = setup([]);
      expect(await m.monitorIdle(() => 7)).toBe(7);
      await expect(m.monitorIdle(() => { throw new Error("boom"); })).rejects.toThrow("boom");
    });
    it("waits for a check in flight", async () => {
      process.env.FAKE_GH_SLEEP = "1";
      const m = setup([mon]);
      const status = m.statuses().find((s) => s.id === "mon")!.status!;
      expect(status.lastTick).toBeUndefined();
      expect(await m.monitorIdle(() => status.lastTick)).toBeDefined();
    });
    it("waits for the check of a monitor that was stopped mid-check", async () => {
      process.env.FAKE_GH_SLEEP = "1";
      const m = setup([mon]);
      const status = m.statuses().find((s) => s.id === "mon")!.status!;
      m.stopAll();
      expect(await m.monitorIdle(() => status.lastTick)).toBeDefined();
    });
    it("waits for the check of a monitor that was replaced mid-check", async () => {
      process.env.FAKE_GH_SLEEP = "1";
      const m = setup([mon]);
      const status = m.statuses().find((s) => s.id === "mon")!.status!;
      delete process.env.FAKE_GH_SLEEP;
      cfg = ConfigSchema.parse({ watchers: [{ ...mon, every: "2h" }], monitor: {} });
      m.sync();
      expect(await m.monitorIdle(() => status.lastTick)).toBeDefined();
    });
  });

  describe("automatic demotion (governance.auto_demote)", () => {
    const loopRun = () => {
      const runId = "20261001-120001-wire";
      const runDir = join(gh.tmp, "runs", runId);
      const at = (ms: number) => new Date(Date.now() - ms).toISOString();
      mkdirSync(runDir, { recursive: true });
      saveRun({
        runId, flow: "wire-demote-flow", task: "t", status: "stopped", startedAt: at(10 * MIN), vars: { github_repo: "acme/app" }, history: [],
        reason: 'stopped at step "wait_for_area"', resumeLog: Array.from({ length: 24 }, (_, i) => ({ at: at((23 - i) * 25 * SEC), from: "claim_areas" })),
        totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir,
      } as unknown as RunSummary);
    };
    const levelOf = () => {
      const f = join(process.env.FACTORY_HOME!, "autonomy.json");
      return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { flows: Record<string, { level: string }> }).flows["wire-demote-flow"]?.level : undefined;
    };
    const clean = () => {
      rmSync(join(process.env.FACTORY_HOME!, "autonomy.json"), { force: true });
      rmSync(join(process.env.FACTORY_HOME!, "monitor-findings.json"), { force: true });
    };
    afterEach(clean);

    for (const [autoDemote, expected] of [[undefined, "guarded-write"], [false, undefined]] as const) {
      it(`governance.auto_demote ${autoDemote === undefined ? "on (the default)" : "off"} ${expected ? "lowers" : "leaves"} the flow of a restart loop`, async () => {
        clean();
        loopRun();
        cfg = ConfigSchema.parse({ watchers: [mon], governance: autoDemote === undefined ? {} : { auto_demote: autoDemote } });
        const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => cfg });
        manager = new WatcherManager({ scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => cfg, log: () => {} });
        manager.sync();
        await settled(manager, ["mon"]);
        expect(levelOf()).toBe(expected);
      });
    }
  });

  it("starts no Watcher for it; its status is listed; Check now runs a check; stopAll stops it", async () => {
    const m = setup([mon]);
    await settled(m, ["mon"]);
    expect(gh.ghLog()).not.toContain("repo view");
    expect(m.tracked()).toEqual([]);
    expect(m.statuses()[0]!.status).toMatchObject({ id: "mon" });
    const before = m.statuses()[0]!.status!.lastTick;
    await new Promise((r) => setTimeout(r, 20));
    const status = await m.runNow("mon");
    expect(status.lastTick).not.toBe(before);
    m.stopAll();
    expect(m.statuses()[0]!.status).toBeUndefined();
    await expect(m.runNow("mon")).rejects.toThrow(/not running/);
  });

  describe("during a restart wait", () => {
    let restart: { why: "new_version" | "data_folder"; since: string } | undefined;
    const waiting = async (watchers: unknown[]) => {
      cfg = ConfigSchema.parse({ watchers });
      const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => cfg });
      restart = undefined;
      manager = new WatcherManager({ scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => cfg, log: () => {}, restart: () => restart });
      manager.sync();
      await settled(manager, watchers.map((w) => (w as { id: string }).id));
      restart = { why: "new_version", since: new Date(Date.now() - 3 * 3600_000).toISOString() };
      return manager;
    };

    it("the watchers and the monitor keep running, and the restart state reaches the detectors", async () => {
      const m = await waiting([watcher("w"), mon]);
      m.sync(); // a sync during the wait changes nothing for a watcher that is unchanged
      expect(m.statuses().find((s) => s.id === "w")!.status).toBeDefined();
      expect(m.statuses().find((s) => s.id === "mon")!.status).toBeDefined();
      expect(m.tracked().map((t) => t.watcher.id)).toEqual(["w"]);
      const before = m.statuses().find((s) => s.id === "w")!.status!.lastTick;
      await new Promise((r) => setTimeout(r, 5));
      const after = (await m.runNow("w")).lastTick;
      expect(after).not.toBe(before); // it still checks, so holds stay fresh
      await m.runNow("mon");
      const found = loadFindings(join(process.env.FACTORY_HOME!, "monitor-findings.json")).findings;
      expect(found.map((f) => f.fingerprint)).toContain("restart-overdue");
      m.stopAll(); // still stops everything
      await expect(m.runNow("mon")).rejects.toThrow(/not running/);
    });

    it("sync() stops a removed watcher and starts none", async () => {
      const m = await waiting([watcher("w"), mon]);
      cfg = ConfigSchema.parse({ watchers: [watcher("n"), mon] });
      m.sync();
      expect(m.tracked()).toEqual([]);
      expect(m.statuses().find((s) => s.id === "n")!.status).toBeUndefined();
      expect(m.statuses().find((s) => s.id === "mon")!.status).toBeDefined();
    });

    it("a data_folder restart stops the watchers and keeps the monitor", async () => {
      const m = await waiting([watcher("w"), mon]);
      restart = { why: "data_folder", since: new Date().toISOString() };
      m.stopAll(true);
      expect(m.statuses().find((s) => s.id === "w")!.status).toBeUndefined();
      expect(m.statuses().find((s) => s.id === "mon")!.status).toBeDefined();
    });

    it("locksFreed reaches the running monitor", async () => {
      const m = await waiting([mon]);
      const f = join(process.env.FACTORY_HOME!, "monitor-findings.json");
      saveFindings([{ detector: "orphan-lock", fingerprint: "orphan-lock|area|a/b", severity: "major", summary: "s", evidence: {}, about: "foundry", firstSeen: ago(MIN), lastSeen: ago(MIN), count: 1, gone: false }], f);
      m.locksFreed(["a/b"]);
      await m.runNow("mon");
      expect(loadFindings(f).findings.find((x) => x.fingerprint === "orphan-lock|area|a/b")!.gone).toBe(true);
    });
  });

  it("stops when it is disabled", async () => {
    const m = setup([mon]);
    await settled(m, ["mon"]);
    cfg = ConfigSchema.parse({ watchers: [{ ...mon, enabled: false }] });
    m.sync();
    expect(m.statuses()[0]!.status).toBeUndefined();
  });

  it("reads the request limit once after a watcher's check, and not again within a minute", async () => {
    const m = setup([watcher("w"), mon]);
    await settled(m, ["w", "mon"]);
    expect(rateCalls()).toBe(1);
    await m.runNow("w");
    expect(rateCalls()).toBe(1);
  });

  it("a monitor alone still reads the request limit, and the detectors see the reading", async () => {
    process.env.FAKE_GH_RATE_LIMIT = JSON.stringify({ resources: { core: { limit: 5000, used: 4500, remaining: 500, reset: Math.floor(Date.now() / 1000) + 1800 } } });
    const m = setup([mon]);
    await settled(m, ["mon"]);
    expect(rateCalls()).toBe(1);
    const found = loadFindings(join(process.env.FACTORY_HOME!, "monitor-findings.json")).findings;
    expect(found.map((f) => f.fingerprint)).toContain("github-limit|core");
  });

  it("two watchers whose checks end together make one call", async () => {
    const m = setup([watcher("a"), watcher("b"), mon]);
    await settled(m, ["a", "b", "mon"]);
    expect(rateCalls()).toBe(1);
  });

  it("a failing call leaves the check unaffected and is not repeated within a minute", async () => {
    process.env.FAKE_GH_FAIL = "api rate_limit";
    const m = setup([watcher("w"), mon]);
    await settled(m, ["w", "mon"]);
    await m.runNow("w");
    expect(rateCalls()).toBe(1);
    expect(m.statuses().find((s) => s.id === "w")?.status?.lastError ?? "").not.toMatch(/rate_limit/);
  });

  it("makes no call without a monitor", async () => {
    const m = setup([watcher("w")]);
    await settled(m, ["w"]);
    await m.runNow("w");
    expect(rateCalls()).toBe(0);
  });

  describe("bug stories", () => {
    const findingsPath = () => join(process.env.FACTORY_HOME!, "monitor-findings.json");
    const storyCalls = () => gh.ghLog().split("\n").filter((l) => /^gh (api repos|label create|issue comment)/.test(l));
    const extra = () => ["monitor-guard.json", "monitor-log.jsonl", "monitor-log.1.jsonl"].map((f) => join(process.env.FACTORY_HOME!, f));
    beforeEach(() => [findingsPath(), ...extra()].forEach((f) => rmSync(f, { force: true })));
    afterEach(() => [findingsPath(), ...extra()].forEach((f) => rmSync(f, { force: true })));

    const owedFinding = () => {
      const iso = new Date().toISOString();
      mkdirSync(process.env.FACTORY_HOME!, { recursive: true });
      writeFileSync(findingsPath(), JSON.stringify({ version: 1, findings: [{
        detector: "restart-loop", fingerprint: "restart-loop|a", severity: "critical", summary: "s", evidence: { counts: { runs: 2 } }, about: "foundry",
        firstSeen: iso, lastSeen: iso, count: 2, gone: false, due: iso,
      }] }));
    };

    it("is quiet after the server started (default 10 minutes) and makes the story with cooldown_minutes 0", async () => {
      owedFinding();
      const m = setup([mon], { report_to: "acme/app" }, new Date());
      await settled(m, ["mon"]);
      await m.runNow("mon");
      expect(gh.createdBodies()).toHaveLength(0);
      expect(m.statuses()[0]!.status?.notes?.join(" ")).toContain("quiet time after the restart");
      m.stopAll();
      const m2 = setup([mon], { report_to: "acme/app", cooldown_minutes: 0 }, new Date());
      await settled(m2, ["mon"]);
      await m2.runNow("mon");
      expect(gh.createdBodies()).toHaveLength(1);
      expect(readFileSync(join(process.env.FACTORY_HOME!, "monitor-log.jsonl"), "utf8")).toContain('"event":"story-made"');
    });

    it("monitorAct shows in the recent activity, and does nothing when no monitor runs", async () => {
      const m = setup([mon]);
      await settled(m, ["mon"]);
      m.monitorAct("x");
      expect(m.statuses()[0]!.status!.lastActions[0]).toContain("x");
      m.stopAll();
      expect(() => m.monitorAct("y")).not.toThrow();
    });

    it("a monitor with report_to and an issue watcher make one story with the watcher's label from two checks", async () => {
      const runDir = join(gh.tmp, "runs", "20261001-120000-abcd");
      mkdirSync(runDir, { recursive: true });
      const now = Date.now();
      saveRun({
        runId: "20261001-120000-abcd", flow: "issue-gitflow", task: "t", status: "stopped", reason: 'stopped at step "wait_for_area"', startedAt: new Date(now - 60_000).toISOString(),
        vars: { github_repo: "acme/app" }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir,
        resumeLog: Array.from({ length: 24 }, (_, i) => ({ at: new Date(now - (23 - i) * 5_000).toISOString(), from: "claim_areas" })),
      } as unknown as RunSummary);
      const m = setup([{ ...watcher("w"), label: "go" }, mon], { report_to: "acme/app" });
      await settled(m, ["w", "mon"]);
      await m.runNow("mon");
      await m.runNow("mon");
      const made = gh.createdBodies();
      expect(made).toHaveLength(1);
      expect(made[0]!.labels).toEqual(["bug", "go"]);
      expect(m.statuses().find((s) => s.id === "mon")!.status).toHaveProperty("lastActions");
    });

    it("one check with three owed stories makes at most 6 story calls and 2 reads of the request limit; the status shows its notes", async () => {
      const iso = new Date().toISOString();
      const owed = ["a", "b", "c"].map((id) => ({
        detector: "restart-loop", fingerprint: `restart-loop|${id}`, severity: "critical", summary: "s", evidence: { counts: { runs: 2 } }, about: "foundry",
        firstSeen: iso, lastSeen: iso, count: 2, gone: false, due: iso,
      }));
      mkdirSync(process.env.FACTORY_HOME!, { recursive: true });
      writeFileSync(findingsPath(), JSON.stringify({ version: 1, findings: owed }));
      const m = setup([mon], { report_to: "acme/app", report_limits: { per_day: 10, per_check: 3 } });
      await settled(m, ["mon"]);
      expect(gh.createdBodies()).toHaveLength(3);
      expect(storyCalls().length).toBeLessThanOrEqual(6);
      expect(rateCalls()).toBeLessThanOrEqual(2);
      expect(m.statuses()[0]!.status?.notes?.join(" ")).toContain("No watcher builds bug stories");
    });
  });
});

describe("monitor: self-update", () => {
  it("stores a finding for a failed update", async () => {
    const gh = fakeGithub();
    try {
      const file = join(gh.tmp, "monitor-findings.json");
      const config = ConfigSchema.parse({});
      const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config });
      const failed = { commit: "a".repeat(40), stage: "build" as const, at: new Date().toISOString() };
      const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
        scheduler, watchers: () => [], thresholds: () => config.monitor, log: () => {}, file, selfUpdate: () => ({ state: { failed }, broken: false }),
      });
      await m.tick();
      expect(loadFindings(file).findings.map((f) => f.fingerprint)).toEqual(["self-update|build"]);
    } finally {
      gh.restore();
    }
  });
});
