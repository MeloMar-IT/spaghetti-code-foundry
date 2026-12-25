import { afterEach, describe, expect, it, vi } from "vitest";
import { mustNotCut, otherRestartIdle, restartIdle, SafeRestart,safeRestartFor, uncuttableRuns, UNCUTTABLE_STEPS, UPDATE_HOLD_MS, watcherResumes, type SafeRestartOptions } from "../src/safe-restart.js";
import { markPlaceWait } from "../src/containers/heavy-steps.js";
import { settingsRestartFor } from "../src/server/api-restart.js";
import { RESTART_CODE } from "../src/supervise.js";

const fake = (runs: Record<string, string>) => {
  const steps = new Map(Object.entries(runs));
  const scheduler = {
    queue: () => ({ active: [...steps.keys()].map((runId) => ({ runId })), pending: [], concurrency: 1 }) as any,
    currentStep: (id: string) => steps.get(id),
    interrupt: vi.fn(async (ids: string[], _ms?: number, _o?: { resume?: (q: any) => boolean }) => {
      for (const id of ids) steps.delete(id);
      return true;
    }),
    retryResumes: vi.fn(() => true),
  };
  return { steps, scheduler };
};

describe("which steps must not be cut", () => {
  it("knows the push, merge and release steps", () => {
    const listed = ["push", "push_feature", "merge_develop", "push_develop", "merge_main", "push_main", "merge_back", "push_back", "release_pr", "publish", "sonar_deliver_merge", "sonar_deliver_push", "version_raise", "version_push"];
    expect([...UNCUTTABLE_STEPS]).toEqual(listed);
    for (const id of listed) expect([mustNotCut(id), mustNotCut(`deliver/${id}`)]).toEqual([true, true]);
    for (const id of ["implement", "test_develop", "wait_develop", "wait_back", "merge","pushx", "", null, undefined]) expect(mustNotCut(id)).toBe(false);
  });

  it("lists only the active runs in such a step", () => {
    const { scheduler } = fake({ a: "push_develop", b: "implement", c: "publish" });
    expect(uncuttableRuns(scheduler)).toEqual([{ runId: "a", step: "push_develop" }, { runId: "c", step: "publish" }]);
  });

  it("knows which interrupted runs a watcher resumes", () => {
    const watchers = [{ id: "w", enabled: true }, { id: "off", enabled: false }];
    expect(watcherResumes("watcher w issue #7", watchers)).toBe(true);
    for (const source of ["watcher off issue #7", "watcher gone issue #7", "watcher w pr #7", "watcher w ci build", "watcher w schedule", "watcher w release-build", "ui", undefined]) {
      expect(watcherResumes(source, watchers)).toBe(false);
    }
  });
});

describe("restartIdle", () => {
  const scheduler = (active: number, pending: number, draining: boolean, saved = true) => ({
    queue: () => ({ active: Array(active).fill({}), pending: Array(pending).fill({}), concurrency: 1 }) as any,
    draining,
    retryResumes: vi.fn(() => saved),
  });

  it("is idle only with no active run, nothing queued that would be lost and every resume saved", () => {
    expect(restartIdle(scheduler(0, 0, false))).toBe(true);
    expect(restartIdle(scheduler(1, 0, true))).toBe(false);
    expect(restartIdle(scheduler(0, 1, false))).toBe(false);
    expect(restartIdle(scheduler(0, 1, true))).toBe(true);
    expect(restartIdle(scheduler(0, 0, true, false))).toBe(false);
  });

  it("does not try to save while a run is active", () => {
    const s = scheduler(1, 0, true);
    restartIdle(s);
    expect(s.retryResumes).not.toHaveBeenCalled();
  });
});

describe("otherRestartIdle", () => {
  it("is never idle while a health restart waits, and does not ask the queue then", () => {
    const state = { health: true, queue: true, busy: false };
    const queueIdle = vi.fn(() => state.queue);
    const idle = otherRestartIdle(queueIdle, () => state.busy, () => state.health);
    expect(idle()).toBe(false);
    expect(queueIdle).not.toHaveBeenCalled();
    state.health = false;
    expect(idle()).toBe(true);
    state.busy = true;
    expect(idle()).toBe(false);
    state.busy = false;
    state.queue = false;
    expect(idle()).toBe(false);
  });
});

describe("SafeRestart", () => {
  const made: SafeRestart[] = [];
  afterEach(() => {
    for (const r of made.splice(0)) r.stop();
    vi.useRealTimers();
  });
  const setup = (runs: Record<string, string>, extra: Partial<SafeRestartOptions> = {}) => {
    const f = fake(runs);
    const calls: string[] = [];
    const lines: string[] = [];
    const drain = vi.fn();
    const beforeExit = vi.fn(() => { calls.push("beforeExit"); });
    const exit = vi.fn((code: number) => { calls.push(`exit ${code}`); });
    const r = new SafeRestart({ scheduler: f.scheduler, drain, beforeExit, exit, log: (m) => lines.push(m), supervised: () => true, ...extra });
    made.push(r);
    return { ...f, r, drain, beforeExit, exit, calls, lines };
  };

  it("does nothing on an unsupervised server", async () => {
    const t = setup({}, { supervised: () => false });
    expect(t.r.request("memory")).toBe("unsupervised");
    await t.r.tick();
    expect(t.drain).not.toHaveBeenCalled();
    expect(t.exit).not.toHaveBeenCalled();
  });

  it("drains once", () => {
    const t = setup({});
    expect(t.r.request("memory")).toBe("started");
    expect(t.r.request("again")).toBe("waiting");
    expect(t.drain).toHaveBeenCalledTimes(1);
    expect(t.r.waiting()).toMatchObject({ reason: "memory" });
  });

  it("does not cut a push step; then it interrupts all runs and exits once", async () => {
    const t = setup({ a: "push_develop", b: "implement" });
    t.r.request("memory");
    await t.r.tick();
    await t.r.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    expect(t.exit).not.toHaveBeenCalled();
    expect(t.lines.filter((l) => l.includes("waits for a (push_develop)"))).toHaveLength(1);
    t.steps.set("a", "report");
    await t.r.tick();
    expect(t.scheduler.interrupt).toHaveBeenCalledTimes(1);
    expect(t.scheduler.interrupt.mock.calls[0]![0]).toEqual(["a", "b"]);
    expect(t.calls).toEqual(["beforeExit", `exit ${RESTART_CODE}`]);
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("is not held by runs that wait for the merge turn (#1590)", async () => {
    const t = setup({ a: "wait_develop", b: "wait_back", c: "implement" });
    t.r.request("memory");
    await t.r.tick();
    expect(t.scheduler.interrupt.mock.calls[0]![0]).toEqual(["a", "b", "c"]);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("is still held by a merge while another run waits for its turn", async () => {
    const t = setup({ a: "merge_develop", b: "wait_develop" });
    t.r.request("memory");
    await t.r.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    t.steps.set("a", "test_develop");
    await t.r.tick();
    expect(t.scheduler.interrupt.mock.calls[0]![0]).toEqual(["a", "b"]);
  });

  it("is not held by a merge that waits for a heavy-step place, and is held once the place is granted (#1590)", async () => {
    // the one heavy place is taken by another step: the run waits for it before its merge step starts
    const t = setup({ a: "merge_develop" });
    markPlaceWait("a", true);
    t.r.request("memory");
    await t.r.tick();
    expect(t.scheduler.interrupt.mock.calls[0]![0]).toEqual(["a"]);
    markPlaceWait("a", false);
    const held = setup({ b: "merge_develop" });
    markPlaceWait("b", true);
    markPlaceWait("b", false);
    held.r.request("memory");
    await held.r.tick();
    expect(held.scheduler.interrupt).not.toHaveBeenCalled();
  });

  it("does not cut a merge or release step", async () => {
    const t = setup({ a: "merge_main", b: "release_pr", c: "implement" });
    t.r.request("memory");
    await t.r.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    expect(t.exit).not.toHaveBeenCalled();
  });

  it("checks by itself on its timer, and exits at once with no active run", async () => {
    vi.useFakeTimers();
    const t = setup({});
    t.r.request("memory");
    expect(t.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.exit).toHaveBeenCalledWith(75);
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
  });

  it("asks for a saved resume only for the runs no watcher resumes", async () => {
    const t = setup({ a: "implement" }, { watcherResumes: (s) => s === "watched" });
    t.r.request("memory");
    await t.r.tick();
    const resume = t.scheduler.interrupt.mock.calls[0]![2]!.resume!;
    expect([resume({ source: "watched" }), resume({ source: "ui" })]).toEqual([false, true]);
  });

  it("tries again when the runs did not stop or interrupt failed", async () => {
    const t = setup({ a: "implement" });
    t.scheduler.interrupt.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("boom"));
    t.r.request("memory");
    await t.r.tick();
    await expect(t.r.tick()).resolves.toBeUndefined();
    expect(t.exit).not.toHaveBeenCalled();
    await t.r.tick();
    expect(t.scheduler.interrupt).toHaveBeenCalledTimes(3);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("waits while the self-updater is busy", async () => {
    let busy = true;
    const t = setup({}, { busy: () => busy });
    t.r.request("memory");
    await t.r.tick();
    expect(t.exit).not.toHaveBeenCalled();
    busy = false;
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("does not exit when the self-updater gets busy while the runs stop", async () => {
    let busy = false;
    let done!: () => void;
    const t = setup({ a: "implement" }, { busy: () => busy });
    t.scheduler.interrupt.mockImplementationOnce(() => new Promise<boolean>((r) => { done = () => { t.steps.clear(); r(true); }; }));
    t.r.request("memory");
    const first = t.r.tick();
    await t.r.tick(); // one check at a time
    expect(t.scheduler.interrupt).toHaveBeenCalledTimes(1);
    busy = true;
    done();
    await first;
    expect(t.beforeExit).not.toHaveBeenCalled();
    expect(t.exit).not.toHaveBeenCalled();
    busy = false;
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("does not exit while a resume is not saved yet", async () => {
    const t = setup({ a: "implement" });
    t.scheduler.retryResumes.mockReturnValueOnce(false);
    t.r.request("memory");
    await t.r.tick();
    expect(t.exit).not.toHaveBeenCalled();
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("stops no run while something holds it; after the release it stops them and exits once", async () => {
    let what: string | undefined = "abc is being built and tested";
    const t = setup({ a: "implement" }, { hold: () => what });
    t.r.request("memory");
    await t.r.tick();
    await t.r.tick();
    expect(t.scheduler.interrupt).not.toHaveBeenCalled();
    expect(t.exit).not.toHaveBeenCalled();
    expect(t.lines.filter((l) => l === "health: waits for the self-update: abc is being built and tested")).toHaveLength(1);
    what = undefined;
    await t.r.tick();
    expect(t.scheduler.interrupt).toHaveBeenCalledTimes(1);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("restarts when the hold lasts too long, and says so once", async () => {
    let now = 1_000;
    const t = setup({ a: "push" }, { hold: () => "abc is being built and tested", now: () => now });
    t.r.request("memory");
    await t.r.tick();
    now += UPDATE_HOLD_MS - 1;
    await t.r.tick();
    expect(t.lines.filter((l) => l.includes("did not finish"))).toEqual([]);
    now += 1;
    await t.r.tick(); // the push step still holds it
    expect(t.exit).not.toHaveBeenCalled();
    t.steps.set("a", "implement");
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
    expect(t.lines.filter((l) => l.includes("did not finish within 45 minutes"))).toHaveLength(1);
  });

  it("does not exit when a hold appears while the runs stop", async () => {
    let what: string | undefined;
    const t = setup({ a: "implement" }, { hold: () => what });
    t.scheduler.interrupt.mockImplementationOnce(async () => {
      t.steps.clear();
      what = "abc is being built and tested";
      return true;
    });
    t.r.request("memory");
    await t.r.tick();
    expect(t.exit).not.toHaveBeenCalled();
    what = undefined;
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("takes a hold that throws as no hold", async () => {
    const t = setup({}, { hold: () => { throw new Error("boom"); } });
    t.r.request("memory");
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("tells about the request once; a hook that throws stops nothing", async () => {
    const onRequest = vi.fn((_reason: string) => { throw new Error("hook"); });
    const t = setup({}, { onRequest });
    expect(t.r.request("memory")).toBe("started");
    t.r.request("again");
    expect(onRequest.mock.calls).toEqual([["memory"]]);
    await t.r.tick();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it("takes over another restart through the context", () => {
    const scheduler = { ...fake({}).scheduler, drain: vi.fn(), resume: vi.fn() };
    const ctx = { scheduler, config: () => ({ watchers: [] }), restart: { why: "settings", since: "x" } } as any;
    const o = { beforeExit: () => {}, log: () => {}, supervised: () => true, exit: () => {} };
    const r = safeRestartFor(ctx, o);
    made.push(r);
    r.request("memory");
    expect(ctx.restart.why).toBe("health");
    expect(scheduler.drain).toHaveBeenCalled();
    expect(settingsRestartFor(ctx, { ...o, idle: () => true }).request()).toBe("other");
  });

  it("starts a fresh wait when no restart waits", () => {
    const scheduler = { ...fake({}).scheduler, drain: vi.fn(), resume: vi.fn() };
    const ctx = { scheduler, config: () => ({ watchers: [] }) } as any;
    const r = safeRestartFor(ctx, { beforeExit: () => {}, log: () => {}, supervised: () => true, exit: () => {} });
    made.push(r);
    const before = Date.now();
    r.request("memory");
    expect(ctx.restart.why).toBe("health");
    expect(Date.parse(ctx.restart.since)).toBeGreaterThanOrEqual(before);
  });
});
