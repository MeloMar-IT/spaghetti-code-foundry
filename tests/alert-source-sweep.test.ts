import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeAlertSources, supplyAlertSource, suppliedAlertSources, type AlertSource, type AlertSourceHandle, type PluginAlert } from "../src/alert-sources/contract.js";
import type { Alert } from "../src/reliability/alerts.js";
import { sendAlerts } from "../src/server/alert-service.js";
import { pollAlertSources, startAlertSourceSweep } from "../src/server/alert-source-sweep.js";
import type { ApiContext } from "../src/server/server.js";
import { fakeAlertSource } from "./fixtures/fake-alert-source.js";

const OWNER = "sweep-owner";
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  disposeAlertSources(OWNER);
});

const handle = (name: string, poll: () => Promise<Alert[]>): AlertSourceHandle => ({ name, plugin: "p", poll });
const mapped = (key: string): Alert => ({ key: `plugin|fake|${key}`, kind: "plugin", title: "fake · t", text: "x" });
const gate = () => {
  let release: (v: Alert[]) => void = () => {};
  const promise = new Promise<Alert[]>((r) => { release = r; });
  return { promise, release };
};
/** Starts a sweep that polls at most once on its own (a long interval); the test drives `tick`. */
function sweep(deps: Parameters<typeof startAlertSourceSweep>[0]) {
  const s = startAlertSourceSweep(deps, 3_600_000);
  stops.push(s.stop);
  return s;
}

describe("the alert source sweep", () => {
  it("polls and sends nothing without a source", async () => {
    const sent: Alert[][] = [];
    const logs: string[] = [];
    const s = sweep({ sources: () => [], send: async (a) => (sent.push(a), a.length), log: (m) => logs.push(m) });
    await s.tick();
    expect(sent).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("does not poll when it is off", async () => {
    const f = fakeAlertSource();
    supplyAlertSource({ owner: OWNER, plugin: "p", source: f.source, report: () => {} });
    const s = sweep({ sources: () => suppliedAlertSources(), send: async () => 0, log: () => {}, off: () => true });
    await s.tick();
    expect(f.calls).toEqual([]);
  });

  it("drops a late answer when it was turned off while the poll was held", async () => {
    const g = gate();
    let off = false;
    const sent: Alert[][] = [];
    const s = sweep({ sources: () => [handle("fake", () => g.promise)], send: async (a) => (sent.push(a), 1), log: () => {}, off: () => off });
    const running = s.tick();
    off = true;
    g.release([mapped("a1")]);
    await running;
    expect(sent).toEqual([]);
  });

  it("drops a late answer after stop()", async () => {
    const g = gate();
    const sent: Alert[][] = [];
    const s = sweep({ sources: () => [handle("fake", () => g.promise)], send: async (a) => (sent.push(a), 1), log: () => {} });
    const running = s.tick();
    s.stop();
    g.release([mapped("a1")]);
    await running;
    expect(sent).toEqual([]);
  });

  it("sends the alerts of the other sources when one throws", async () => {
    const sent: Alert[][] = [];
    const s = sweep({ sources: () => [handle("bad", () => Promise.reject(new Error("x"))), handle("fake", async () => [mapped("a1")])], send: async (a) => (sent.push(a), 1), log: () => {} });
    await s.tick();
    expect(sent).toEqual([[mapped("a1")]]);
  });

  it("does not poll again while a poll is held", async () => {
    const g = gate();
    let polls = 0;
    const s = sweep({ sources: () => [handle("fake", () => (polls++, g.promise))], send: async () => 0, log: () => {} });
    const first = s.tick();
    const second = s.tick();
    g.release([]);
    await Promise.all([first, second]);
    expect(polls).toBe(1);
  });

  it("logs a failing send once, and the next tick still sends", async () => {
    const logs: string[] = [];
    let fail = true;
    const sent: Alert[][] = [];
    const s = sweep({
      sources: () => [handle("fake", async () => [mapped("a1")])],
      send: async (a) => {
        if (fail) throw new TypeError("x");
        sent.push(a);
        return 1;
      },
      log: (m) => logs.push(m),
    });
    await s.tick();
    await s.tick();
    expect(logs).toEqual(["! alert sources: TypeError"]);
    fail = false;
    await s.tick();
    expect(sent).toHaveLength(1);
  });

  it("goes on after a delivery that does not finish in time, and logs it once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const logs: string[] = [];
      let sends = 0;
      let finish: (n: number) => void = () => {};
      const s = sweep({
        sources: () => [handle("fake", async () => [mapped("a1")])],
        send: () => (sends++, new Promise<number>((r) => { finish = r; })),
        log: (m) => logs.push(m),
        sendMs: 1000,
      });
      // the first tick (at start) is held by a delivery that does not end; the clock moves past its deadline
      await vi.advanceTimersByTimeAsync(1000);
      expect(logs).toEqual(["! alert sources: delivery did not finish in 1 s"]);
      // the hung delivery still counts: no second delivery starts, so they never pile up
      await s.tick();
      expect(sends).toBe(1);
      // once it settles, the next tick delivers again
      finish(1);
      await vi.advanceTimersByTimeAsync(0);
      const third = s.tick();
      await vi.advanceTimersByTimeAsync(0);
      finish(1);
      await third;
      expect(sends).toBe(2);
      expect(logs).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cancel a slow delivery at its deadline, only when the sweep is stopped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const signals: AbortSignal[] = [];
      const s = sweep({
        sources: () => [handle("fake", async () => [mapped("a1")])],
        send: (_a, signal) => {
          if (signal) signals.push(signal);
          return new Promise<number>(() => {});
        },
        log: () => {},
        sendMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      // the deadline passed: the delivery goes on, its alerts are not cut
      expect(signals[0]!.aborted).toBe(false);
      // a second sweep that is stopped while its delivery runs: the first delivery still blocks its own sweep, so use a fresh one
      const t = sweep({
        sources: () => [handle("fake", async () => [mapped("a1")])],
        send: (_a, signal) => {
          if (signal) signals.push(signal);
          return new Promise<number>(() => {});
        },
        log: () => {},
        sendMs: 60_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toHaveLength(2);
      expect(signals[1]!.aborted).toBe(false);
      t.stop();
      expect(signals[1]!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() settles only when the cancelled delivery is over, its cleanup included", async () => {
    let signal: AbortSignal | undefined;
    let finish: (n: number) => void = () => {};
    let cleaned = false;
    const s = sweep({
      sources: () => [handle("fake", async () => [mapped("a1")])],
      send: (_a, sig) => {
        signal = sig;
        // the delivery finishes its cleanup (releasing keys) only after the cancel
        return new Promise<number>((r) => { finish = (n) => { cleaned = true; r(n); }; });
      },
      log: () => {},
    });
    // wait for the event: the delivery started
    while (!signal) await new Promise((r) => setTimeout(r, 5));
    const stopped = s.stop();
    expect(signal.aborted).toBe(true);
    let settled = false;
    void stopped.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish(0);
    await stopped;
    expect(cleaned).toBe(true);
    expect(settled).toBe(true);
  });

  it("pollAlertSources keeps the answers in source order", async () => {
    const out = await pollAlertSources([handle("a", async () => [mapped("1")]), handle("b", () => Promise.reject(new Error("x"))), handle("c", async () => [mapped("2")])]);
    expect(out.map((a) => a.key)).toEqual(["plugin|fake|1", "plugin|fake|2"]);
  });
});

describe("the sweep through sendAlerts", () => {
  let dir: string;
  const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "alert-sweep-"));
    process.env.FACTORY_HOME = dir;
    delete process.env.FACTORY_NO_NOTIFY;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
    if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
  });

  it("gives one notice of kind alert over two sweeps", async () => {
    const notices: { kind: string; title: string }[] = [];
    const ctx = { config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5 }, server: {} }), notices: { record: (r: { kind: string; title: string }[]) => notices.push(...r) }, diagLog: () => {} } as unknown as ApiContext;
    const alerts: PluginAlert[] = [{ key: "a1", title: "Disk full", text: "The disk of db-1 is full." }];
    const source: AlertSource = { name: "fake", poll: () => alerts };
    supplyAlertSource({ owner: OWNER, plugin: "p", source, report: () => {} });
    const s = sweep({ sources: () => suppliedAlertSources(), send: (a) => sendAlerts(ctx, a), log: () => {} });
    await s.tick();
    await s.tick();
    expect(notices).toMatchObject([{ kind: "alert", title: "fake · Disk full" }]);
  });
});
