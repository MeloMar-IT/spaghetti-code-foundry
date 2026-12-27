import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { DrainLimit, waitingRestart } from "../src/drain-limit.js";
import { RESTART_INTERRUPT, RESTART_INTERRUPTED } from "../src/engine/running.js";
import { parseFlow } from "../src/flow/load.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { GONE_AFTER_MS, loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { repairFile, resetRepairMemory } from "../src/monitor/repair-log.js";
import { repairStateFile } from "../src/monitor/repair-state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { createRestartHandover, type HandoverProcess } from "../src/restart-handover.js";
import { otherRestartIdle, restartIdle, safeRestartFor } from "../src/safe-restart.js";
import { restartView, settingsRestartFor, stayAfterHandover } from "../src/server/api-restart.js";
import { RESTART_CODE } from "../src/supervise.js";

// #913: the queue started nothing with free slots and ready jobs while one long run was active. A restart that
// waits for that run does exactly this. These tests show it with a fake runner, and that such a wait ends.

/** The fake runner: a run goes on until the test ends it or it is aborted. No process runs. */
const engine = vi.hoisted(() => ({ ends: new Map<string, () => void>() }));
vi.mock("../src/engine/runner.js", async (original) => {
  const start = (opts: any, runId: string) =>
    new Promise((resolve) => {
      engine.ends.set(runId, () => resolve({ runId, status: "succeeded", state: {}, vars: {} }));
      opts.signal.addEventListener("abort", () => {
        const reason = opts.signal.reason === RESTART_INTERRUPT ? RESTART_INTERRUPTED : "cancelled by user";
        queueMicrotask(() => resolve({ runId, status: "cancelled", reason, state: {}, vars: {} }));
      });
    });
  return {
    ...(await original<object>()),
    runFlow: (_flow: unknown, opts: any) => start(opts, opts.runId),
    resumeRun: (opts: any) => start(opts, opts.runId),
  };
});

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN);
const flow = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: x}\n");

const dirs: string[] = [];
/** Stops what a test started (timers), also when it fails. */
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  engine.ends.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(concurrency = 3) {
  const tmp = mkdtempSync(join(tmpdir(), "stall-"));
  dirs.push(tmp);
  const config = () => ({ ...ConfigSchema.parse({}), concurrency });
  const make = () => new Scheduler({ runsDir: join(tmp, "runs"), queueFile: join(tmp, "queue.json"), config });
  const scheduler = make();
  const submit = (meta: object = {}) => scheduler.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "ui", ...meta });
  const ctx = { scheduler, config, opts: { watchers: false }, restart: undefined } as any;
  return { tmp, scheduler, make, submit, ctx };
}

describe("a restart that waits for a long run", () => {
  it("holds every new job although slots are free, until the drain limit ends it", async () => {
    const { scheduler, make, submit, ctx } = setup();
    const long = submit();
    const short = submit();
    ctx.restart = waitingRestart(undefined, "new_version", at(0));
    scheduler.drain();
    const waiting = Array.from({ length: 11 }, (_, i) => submit({ priority: i < 9 }));
    engine.ends.get(short)!(); // a run that finishes does not start the next one
    await scheduler.wait(short);

    const q = scheduler.queue();
    expect(q.active.map((a) => a.runId)).toEqual([long]);
    expect(q.pending).toHaveLength(11);
    for (const p of q.pending) expect(p).toMatchObject({ draining: true });
    expect(q.pending.every((p) => !p.waitingFor && !p.limit && !p.capped)).toBe(true);

    let exit: number | undefined;
    const safe = safeRestartFor(ctx, { supervised: () => true, everyMs: 3_600_000, beforeExit: () => {}, exit: (c) => (exit = c), log: () => {} });
    let now = at(59);
    const limit = new DrainLimit({ restart: () => ctx.restart, limitMinutes: () => 60, safeRestart: safe, log: () => {}, now: () => now.getTime() });
    expect(limit.check()).toBe("none");
    now = at(61);
    expect(limit.check()).toBe("started");
    expect(ctx.restart).toEqual({ why: "health", since: at(0).toISOString() }); // the wait keeps its start
    await safe.tick();
    expect(exit).toBe(RESTART_CODE);

    const next = make(); // the restarted server
    await Promise.resolve();
    expect(next.queue().active).toHaveLength(3);
    expect([...next.queue().active, ...next.queue().pending].map((j) => j.runId).sort()).toEqual([long, ...waiting].sort());
  });

  it("keeps the time of its first reason, so a second reason does not start the limit again", () => {
    const first = waitingRestart(undefined, "settings", at(0));
    const second = waitingRestart(first, "new_version", at(59));
    expect(second).toEqual({ why: "new_version", since: at(0).toISOString() });
    const request = vi.fn(() => "started" as const);
    const limit = new DrainLimit({ restart: () => second, limitMinutes: () => 60, safeRestart: { request }, log: () => {}, now: () => at(61).getTime() });
    expect(limit.check()).toBe("started");
    expect(request).toHaveBeenCalledWith("the restart for a new version waited longer than 60 minutes");
  });
});

describe("the monitor during a real drain (#1606)", () => {
  it("saves restart-overdue past the standstill limit before the restart-age limit, never monitor-blind, and recovers after the safe restart", async () => {
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    const { tmp, scheduler, make, submit, ctx } = setup(2);
    const long = submit();

    let exit: number | undefined;
    const safe = safeRestartFor(ctx, { supervised: () => true, everyMs: 3_600_000, beforeExit: () => {}, exit: (c) => (exit = c), log: () => {} });
    stops.push(() => safe.stop());
    expect(safe.request("test")).toBe("started");
    expect(ctx.restart?.why).toBe("health");
    expect(scheduler.draining).toBe(true);
    const held = submit(); // a slot is free, but the drain holds it back
    const { active, pending } = scheduler.queue();
    expect(active.map((a) => a.runId)).toEqual([long]);
    expect(pending).toMatchObject([{ runId: held, draining: true }]);
    expect(pending.every((p) => !p.waitingFor && !p.limit && !p.capped)).toBe(true);

    // The scheduler stamps real times, so the monitor's clock counts from the start of the standstill it reports.
    const base = Math.max(Date.parse(scheduler.lastStart() ?? ""), ...pending.map((p) => Date.parse(p.enqueuedAt)));
    expect(Date.parse(ctx.restart.since)).toBeLessThanOrEqual(base);

    const file = join(tmp, "monitor-findings.json");
    let clock = new Date(base + 59 * MIN);
    const cfg = ConfigSchema.parse({}).monitor;
    const monitor = (restart: () => DetectorInput["restart"], s: Scheduler) =>
      new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
        scheduler: s, watchers: () => [], thresholds: () => cfg, restart, log: () => {}, file, now: () => clock,
      });
    const open = () => loadFindings(file).findings.filter((f) => !f.gone).map((f) => f.fingerprint);
    const bad = (fps: string[]) => fps.filter((x) => x === "queue-stalled" || x.startsWith("monitor-blind|") || x.startsWith("repair-failed|"));
    const overdue = () => loadFindings(file).findings.find((f) => f.fingerprint === "restart-overdue");
    const first = monitor(() => ctx.restart, scheduler);

    await first.tick(true);
    expect(first.status.lastError).toBeUndefined();
    expect(open()).not.toContain("restart-overdue");
    expect(bad(open())).toEqual([]);

    clock = new Date(base + 61 * MIN);
    await first.tick(true);
    expect(first.status.lastError).toBeUndefined();
    const found = overdue();
    expect(found).toMatchObject({ gone: false, summary: expect.stringMatching(/nothing started for/) });
    expect(found?.evidence.counts?.stalled_minutes).toBeGreaterThanOrEqual(60);
    expect(found?.evidence.counts?.waited_minutes).toBeLessThan(cfg.restart_overdue.hours * 60);
    expect(bad(open())).toEqual([]);
    const seenAt = found?.lastSeen ?? "";

    await safe.tick();
    expect(exit).toBe(RESTART_CODE);
    const next = make(); // the restarted server
    await Promise.resolve();
    expect(next.queue().active.map((a) => a.runId).sort()).toEqual([long, held].sort());
    expect(next.queue().pending).toEqual([]);

    const second = monitor(() => undefined, next); // the new process has no waiting restart
    clock = new Date(base + 66 * MIN);
    await second.tick(true);
    expect(second.status.lastError).toBeUndefined();
    expect(overdue()).toMatchObject({ streak: 0, lastSeen: seenAt });
    expect(bad(open())).toEqual([]);

    clock = new Date(Date.parse(seenAt) + GONE_AFTER_MS + MIN);
    await second.tick(true);
    expect(second.status.lastError).toBeUndefined();
    expect(overdue()).toMatchObject({ gone: true, lastSeen: seenAt });
    expect(bad(open())).toEqual([]);
  });
});

describe("a slot that frees during a real drain (#1837)", () => {
  it("keeps restart-overdue quiet until 60 minutes after the drain began, although the last start and the queued job are older, and reports it after", async () => {
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    // Only Date is faked: the scheduler stamps new Date() and takes no clock.
    const base = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: base });
    stops.push(() => vi.useRealTimers());
    const { tmp, scheduler, submit, ctx } = setup(2);
    const a = submit();
    const b = submit();
    const c = submit();
    expect(scheduler.queue().active.map((r) => r.runId)).toEqual([a, b]);
    expect(scheduler.queue().pending.map((p) => p.runId)).toEqual([c]);

    vi.setSystemTime(base + 40 * MIN);
    const safe = safeRestartFor(ctx, { supervised: () => true, everyMs: 3_600_000, beforeExit: () => {}, exit: () => {}, log: () => {} });
    stops.push(() => safe.stop());
    expect(safe.request("test")).toBe("started");
    expect(scheduler.draining).toBe(true);
    expect(Date.parse(ctx.restart.since)).toBe(base + 40 * MIN);

    const end = engine.ends.get(b);
    if (!end) throw new Error("run b has not started");
    end();
    await scheduler.wait(b);
    const { active, pending } = scheduler.queue();
    expect(active.map((r) => r.runId)).toEqual([a]);
    expect(pending).toMatchObject([{ runId: c, draining: true }]);
    expect(pending.every((p) => !p.waitingFor && !p.limit && !p.capped)).toBe(true);
    // The last start and the queued job are 40 minutes older than the drain.
    expect(Date.parse(scheduler.lastStart() ?? "")).toBe(base);
    expect(Date.parse(pending[0]?.enqueuedAt ?? "")).toBe(base);

    const file = join(tmp, "monitor-findings.json");
    const cfg = ConfigSchema.parse({}).monitor;
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => cfg, restart: () => ctx.restart, log: () => {}, file, now: () => new Date(),
    });
    const open = () => loadFindings(file).findings.filter((f) => !f.gone).map((f) => f.fingerprint);
    const bad = (fps: string[]) => fps.filter((x) => x === "queue-stalled" || x.startsWith("monitor-blind|") || x.startsWith("repair-failed|"));
    const overdue = () => loadFindings(file).findings.find((f) => f.fingerprint === "restart-overdue");

    vi.setSystemTime(base + 99 * MIN); // drain + 59
    await monitor.tick(true);
    expect(monitor.status.lastError).toBeUndefined();
    expect(open()).not.toContain("restart-overdue");
    expect(bad(open())).toEqual([]);

    vi.setSystemTime(base + 101 * MIN); // drain + 61
    await monitor.tick(true);
    expect(monitor.status.lastError).toBeUndefined();
    const found = overdue();
    expect(found).toMatchObject({ gone: false, summary: expect.stringMatching(/nothing started for 61 minutes/) });
    expect(found?.evidence.counts).toMatchObject({ stalled_minutes: 61, waited_minutes: 61, free_slots: 1, held_jobs: 1 });
    expect(bad(open())).toEqual([]);
  });
});

describe("a side-by-side start that leaves the server unable to restart", () => {
  /** A restart for a changed setting waits when a new version is tried next to the server, and that start ends badly. */
  function badStart(updates: boolean) {
    const t = setup(1);
    const { ctx, scheduler } = t;
    const proc = Object.assign(new EventEmitter(), { connected: true, send: () => {} });
    const handover = createRestartHandover({
      port: 4777, scheduler, watcherResumes: () => false, updaterBusy: () => false, log: () => {}, proc: proc as HandoverProcess,
      beforeExit: () => {}, exit: () => {},
      onOpen: () => { ctx.restart ??= waitingRestart(undefined, "new_version"); scheduler.drain(); },
      onStay: (u) => stayAfterHandover(ctx, u),
    });
    const idle = otherRestartIdle(() => restartIdle(scheduler), () => handover.held(), () => false);
    ctx.settingsRestart = settingsRestartFor(ctx, { idle, broken: () => handover.broken(), supervised: () => true, everyMs: 3_600_000, beforeExit: () => {}, exit: () => {}, log: () => {} });
    expect(ctx.settingsRestart.request()).toBe("started");
    const id = t.submit();
    handover.restart();
    proc.emit("message", { type: "warming" });
    proc.emit("message", { type: "stay", updates });
    return { ...t, id };
  }

  it("cancels the restart for a changed setting, so the queue starts again", () => {
    const { ctx, scheduler, id } = badStart(false);
    expect(ctx.restart).toBeUndefined();
    expect(scheduler.queue().active.map((a) => a.runId)).toEqual([id]);
    // and a new one cannot be asked for: it could never happen
    expect(ctx.settingsRestart.request()).toBe("unsupervised");
    expect(scheduler.draining).toBe(false);
  });

  it("says why it cannot restart", () => {
    const { ctx } = badStart(false);
    Object.assign(ctx, { fileConfig: ctx.config, listen: ctx.config().server.listen });
    expect(restartView(ctx)).toMatchObject({ canRestart: false, manual: expect.stringContaining("the recovery is incomplete") });
  });

  it("keeps the restart for a changed setting when the server can still restart", () => {
    const { ctx, scheduler, id } = badStart(true);
    expect(ctx.restart?.why).toBe("settings");
    expect(scheduler.queue().pending.map((p) => p.runId)).toEqual([id]);
    ctx.settingsRestart.stop();
  });
});
