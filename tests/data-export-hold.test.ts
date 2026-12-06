// The export hold (#1098) with a fake scheduler, a fake clock and ticks by hand.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { releaseStartHold, settingsRestartFor } from "../src/server/api-restart.js";
import { EXPORT_LEASE_MS, ExportHold, ExportHoldRefused, exportHoldFor, type ExportHoldOptions } from "../src/server/data-export-hold.js";

const holds: ExportHold[] = [];
afterEach(() => holds.splice(0).forEach((h) => h.stop()));

function fake(runs: Record<string, string> = {}) {
  const steps = new Map(Object.entries(runs));
  const ended = new Map<string, { status: string; reason?: string }>();
  const finish = (id: string, status = "succeeded", reason?: string) => {
    steps.delete(id);
    ended.set(id, { status, reason });
  };
  const scheduler = {
    queue: () => ({ active: [...steps.keys()].map((runId) => ({ runId })), pending: [], concurrency: 1 }) as any,
    currentStep: (id: string) => steps.get(id),
    get: (id: string) => ended.get(id) as any,
    interrupt: vi.fn(async (ids: string[], _ms?: number, _o?: { resume?: (q: any) => boolean }) => {
      for (const id of ids) finish(id, "cancelled", RESTART_INTERRUPTED);
      return true;
    }),
    retryResumes: vi.fn(() => true),
  };
  return { steps, scheduler, finish };
}

function make(runs: Record<string, string> = {}, over: Partial<ExportHoldOptions> = {}) {
  const f = fake(runs);
  const clock = { now: 1_000_000 };
  const state = { busy: false };
  const hold = vi.fn();
  const release = vi.fn();
  const audit = vi.fn();
  const h = new ExportHold({
    scheduler: f.scheduler, hold, release, audit, refused: () => undefined, busy: () => state.busy,
    watcherResumes: (s) => s === "watched", log: () => {}, now: () => clock.now, everyMs: 3_600_000, ...over,
  });
  holds.push(h);
  return { ...f, h, clock, state, hold, release, audit };
}

describe("ExportHold", () => {
  it("holds once, lists the active runs, and refuses a second one", () => {
    const t = make({ a: "implement" });
    const view = t.h.start("admin", 10);
    expect(view).toMatchObject({ state: "waiting", waitMinutes: 10, active: [{ runId: "a", step: "implement", uncuttable: false }], pid: process.pid });
    expect(t.hold).toHaveBeenCalledTimes(1);
    expect(t.audit).toHaveBeenCalledWith("admin", "data-export-hold", "wait 10 min; 1 active runs");
    expect(() => t.h.start("admin", 10)).toThrow(/another export holds/);
  });

  it("refuses with the given reason and holds nothing", () => {
    const t = make({}, { refused: () => "a restart waits" });
    expect(() => t.h.start("admin", 10)).toThrow(new ExportHoldRefused("a restart waits"));
    expect(t.hold).not.toHaveBeenCalled();
    expect(t.h.active()).toBe(false);
  });

  it("counts a run that ends in time as finished, and is ready only when the resumes are saved", async () => {
    const t = make({ a: "implement" });
    t.h.start("admin", 10);
    t.finish("a");
    t.scheduler.retryResumes.mockReturnValue(false);
    await t.h.tick();
    expect(t.h.view()).toMatchObject({ state: "waiting", finished: ["a"], stopped: [] });
    t.scheduler.retryResumes.mockReturnValue(true);
    await t.h.tick();
    expect(t.h.view()).toMatchObject({ state: "ready", readyAt: expect.any(String) });
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
  });

  it("is not ready while a watcher or monitor check still runs", async () => {
    const t = make();
    t.state.busy = true;
    t.h.start("admin", 10);
    await t.h.tick();
    expect(t.h.view()!.state).toBe("waiting");
    t.state.busy = false;
    await t.h.tick();
    expect(t.h.view()!.state).toBe("ready");
  });

  it("stops the remaining runs after the wait, and resumes those no watcher resumes", async () => {
    const t = make({ a: "implement" });
    t.h.start("admin", 1);
    await t.h.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    t.clock.now += 60_000;
    await t.h.tick();
    const [ids, , o] = t.scheduler.interrupt.mock.calls[0]!;
    expect(ids).toEqual(["a"]);
    expect(o!.resume!({ source: "watched" })).toBe(false);
    expect(o!.resume!({ source: "ui" })).toBe(true);
    await t.h.tick();
    expect(t.h.view()).toMatchObject({ state: "ready", stopped: ["a"], finished: [] });
  });

  it("cuts nothing while a run is in a push step", async () => {
    const t = make({ a: "push_develop", b: "implement" });
    t.h.start("admin", 0);
    await t.h.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    t.steps.set("a", "test");
    await t.h.tick();
    expect(t.scheduler.interrupt.mock.calls[0]![0]).toEqual(["a", "b"]);
  });

  it("sorts each run by how it ended when the interrupt takes several ticks", async () => {
    const t = make({ a: "implement", b: "implement", c: "implement" });
    t.scheduler.interrupt.mockImplementationOnce(async () => {
      t.finish("a", "cancelled", RESTART_INTERRUPTED);
      return false;
    });
    t.scheduler.interrupt.mockImplementationOnce(async () => false);
    t.h.start("admin", 0); // the first tick runs here
    await vi.waitFor(() => expect(t.h.view()!.stopped).toEqual(["a"]));
    expect(t.h.view()).toMatchObject({ state: "stopping", finished: [] });
    await t.h.tick();
    expect(t.scheduler.interrupt).toHaveBeenCalledTimes(2);
    t.finish("b"); // it succeeded although it was asked to stop
    t.finish("c", "cancelled", RESTART_INTERRUPTED);
    await t.h.tick();
    expect(t.h.view()).toMatchObject({ state: "ready", stopped: ["a", "c"], finished: ["b"] });
  });

  it("releases once, audits the counts, and renews only the current hold", () => {
    const t = make();
    const { id, until } = t.h.start("admin", 10);
    t.clock.now += 1000;
    expect(Date.parse(t.h.renew(id).until)).toBe(Date.parse(until) + 1000);
    expect(() => t.h.renew("other")).toThrow(ExportHoldRefused);
    expect(t.h.release("other", "admin")).toMatchObject({ released: false });
    expect(t.release).not.toHaveBeenCalled();
    expect(t.h.release(id, "admin")).toMatchObject({ released: true });
    expect(t.h.release(id, "admin")).toMatchObject({ released: false });
    expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.audit).toHaveBeenLastCalledWith("admin", "data-export-release", "by request; 0 finished, 0 stopped");
    expect(t.h.active()).toBe(false);
    expect(() => t.h.renew(id)).toThrow(/has ended/);
  });

  it("ends by itself when it is not renewed", async () => {
    const t = make();
    const { id } = t.h.start("admin", 10);
    t.clock.now += EXPORT_LEASE_MS;
    await t.h.tick();
    expect(t.h.active()).toBe(false);
    expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.audit).toHaveBeenLastCalledWith("admin", "data-export-release", "time limit; 0 finished, 0 stopped");
    expect(() => t.h.renew(id)).toThrow(/has ended/);
  });

  it("ends by the time limit also while an interrupt is pending, and changes nothing after", async () => {
    const t = make({ a: "implement" });
    let done!: (ok: boolean) => void;
    t.scheduler.interrupt.mockImplementationOnce(() => new Promise<boolean>((r) => (done = r)));
    t.h.start("admin", 0);
    t.clock.now += EXPORT_LEASE_MS;
    await t.h.tick();
    expect(t.release).toHaveBeenCalledTimes(1);
    t.finish("a", "cancelled", RESTART_INTERRUPTED);
    done(true);
    await Promise.resolve();
    expect(t.h.view()).toBeUndefined();
    expect(t.release).toHaveBeenCalledTimes(1);
  });
});

function fakeCtx(over: Record<string, unknown> = {}) {
  const scheduler = { ...fake().scheduler, drain: vi.fn(), resume: vi.fn() };
  const watchers = { stopAll: vi.fn(), sync: vi.fn(), checksBusy: () => false };
  const ctx = { scheduler, watchers, opts: { log: () => {} }, config: () => ({ watchers: [] }), diagLog: () => {}, ...over } as any;
  return { ctx, scheduler, watchers };
}

/** The hold of a fake server context, without a timer that outlives the test and without audit lines. */
function holdOf(ctx: any) {
  const h = exportHoldFor(ctx);
  holds.push(h);
  return h;
}

describe("exportHoldFor", () => {
  const savedHome = process.env.FACTORY_HOME;
  afterEach(() => void (process.env.FACTORY_HOME = savedHome));

  it("drains and stops the watchers and the monitor, and starts them again", () => {
    const { ctx, scheduler, watchers } = fakeCtx();
    const h = holdOf(ctx);
    const { id } = h.start("cli", 10);
    expect(scheduler.drain).toHaveBeenCalled();
    expect(watchers.stopAll).toHaveBeenCalledWith();
    h.release(id, "cli");
    expect(scheduler.resume).toHaveBeenCalled();
    expect(watchers.sync).toHaveBeenCalled();
  });

  it("leaves the drain to a restart or a held start on release", () => {
    const restart = fakeCtx();
    const a = holdOf(restart.ctx);
    const first = a.start("cli", 10);
    restart.ctx.restart = { why: "settings", since: "now" };
    a.release(first.id, "cli");
    expect(restart.scheduler.resume).not.toHaveBeenCalled();
    expect(restart.watchers.sync).toHaveBeenCalled();

    const held = fakeCtx();
    const b = holdOf(held.ctx);
    const second = b.start("cli", 10);
    held.ctx.startHeld = { since: "now" };
    b.release(second.id, "cli");
    expect(held.scheduler.resume).not.toHaveBeenCalled();
    expect(held.watchers.sync).not.toHaveBeenCalled();
  });

  it("leaves the watchers alone on a server without them", () => {
    const { ctx, watchers } = fakeCtx({ opts: { watchers: false, log: () => {} } });
    const h = holdOf(ctx);
    h.release(h.start("cli", 10).id, "cli");
    expect(watchers.stopAll).not.toHaveBeenCalled();
    expect(watchers.sync).not.toHaveBeenCalled();
  });

  it("refuses during a restart and a held start", () => {
    expect(() => holdOf(fakeCtx({ restart: { why: "settings", since: "now" } }).ctx).start("cli", 1)).toThrow(/a restart waits/);
    expect(() => holdOf(fakeCtx({ startHeld: { since: "now" } }).ctx).start("cli", 1)).toThrow(/new version is held/);
  });

  it("keeps the drain when a settings restart is cancelled or a held start is released during a hold", () => {
    const { ctx, scheduler } = fakeCtx();
    const sr = settingsRestartFor(ctx, { idle: () => false, beforeExit: () => {}, log: () => {}, supervised: () => true, everyMs: 3_600_000 });
    holdOf(ctx).start("cli", 10);
    sr.request();
    expect(sr.cancel()).toBe(true);
    ctx.startHeld = { since: "now" };
    expect(releaseStartHold(ctx)).toBe(true);
    expect(scheduler.resume).not.toHaveBeenCalled();
  });
});

describe("WatcherManager.checksBusy", () => {
  it("stays true while a check of a stopped watcher runs", () => {
    let busy = true;
    const m = new WatcherManager({ scheduler: {} as any, runsDir: "/nowhere", repo: "/nowhere", config: () => ({ watchers: [] }) as any, log: () => {} });
    (m as any).running.set("w", { watcher: { stop: () => {}, busy: () => busy, cfg: {} } });
    m.stopAll();
    expect(m.checksBusy()).toBe(true);
    busy = false;
    expect(m.checksBusy()).toBe(false);
  });
});
