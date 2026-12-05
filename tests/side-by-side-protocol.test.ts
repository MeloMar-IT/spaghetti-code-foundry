// The side-by-side protocol (#1112) with in-process fake children and a fake clock: no process, socket or fixed wait.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sideBySide, type SideBySideOptions, type SideBySideResult } from "../src/supervise-side-by-side.js";
import { progressOf, type Exit } from "../src/supervise.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A test double with the members sideBySide uses. `onSend` may answer, as a server does. */
class FakeChild extends EventEmitter {
  pid: number | undefined = 1;
  connected = true;
  sent: object[] = [];
  killed: string[] = [];
  constructor(private onSend: (m: object, self: FakeChild) => void = () => {}) {
    super();
  }
  send(m: object, cb?: (e: Error | null) => void): boolean {
    this.sent.push(m);
    cb?.(null);
    this.onSend(m, this);
    return true;
  }
  disconnect(): void {
    this.connected = false;
  }
  kill(signal: string): boolean {
    this.killed.push(signal);
    queueMicrotask(() => this.die(null, signal as NodeJS.Signals));
    return true;
  }
  die(code: number | null, signal: NodeJS.Signals | null): void {
    this.connected = false;
    this.emit("exit", code, signal);
  }
  say(m: object): void {
    this.emit("message", m);
  }
}

const typeOf = (m: object): unknown => ("type" in m ? m.type : undefined);
/** A running server that answers `cancelled` at once. */
const answering = (m: object, self: FakeChild) => {
  if (typeOf(m) === "cancel") self.say({ type: "cancelled" });
};

/** Runs sideBySide with fakes. The fake clock moves by `advance`; the poll is every 100 ms. */
function harness(o: { old?: FakeChild; over?: Partial<SideBySideOptions> } = {}) {
  const old = o.old ?? new FakeChild(answering);
  const warm: FakeChild[] = [];
  const logs: string[] = [];
  const oldExit = new Promise<Exit>((r) => old.once("exit", (code, signal) => r({ code, signal })));
  let stop: () => void = () => {};
  const result = sideBySide({
    old: old as unknown as ChildProcess,
    oldExit,
    spawnWarm: () => {
      const w = new FakeChild();
      warm.push(w);
      return w as unknown as ChildProcess;
    },
    progress: progressOf,
    allowedMs: () => 1_000,
    stallMs: 500,
    maxMs: 5_000,
    pollMs: 100,
    cancelMs: 300,
    freePort: async () => 4321,
    onStop: (s) => (stop = s),
    log: (m) => logs.push(m),
    ...o.over,
  });
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const newChild = (): FakeChild => {
    const w = warm[0];
    if (!w) throw new Error("no new version was started");
    return w;
  };
  return { old, result, flush, newChild, logs, stop: () => stop(), advance: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

describe("sideBySide with fake children", () => {
  it("tells the old server to wait, then to stop once the new version is ready, and takes over after its exit", async () => {
    const h = harness();
    await h.flush();
    const w = h.newChild();
    w.say({ type: "stage", stage: "index" });
    w.say({ type: "ready" });
    expect(h.old.sent).toEqual([{ type: "warming" }, { type: "stop" }]);
    h.old.die(75, null);
    const r = await h.result;
    expect(r.kind).toBe("taken");
    expect(w.killed).toEqual([]);
  });

  it("does not stop a slow start that keeps reporting progress, past the first wait", async () => {
    const h = harness();
    await h.flush();
    const w = h.newChild();
    for (let t = 0; t < 4_000; t += 200) {
      await h.advance(200);
      w.say({ type: "stage", stage: "index" });
    }
    expect(w.killed).toEqual([]);
    expect(h.old.sent).toEqual([{ type: "warming" }]);
    w.say({ type: "ready" });
    expect(h.old.sent.at(-1)).toEqual({ type: "stop" });
    h.old.die(75, null);
    expect((await h.result).kind).toBe("taken");
  });

  it("cancels a silent start, waits for the answer, then stops the new version", async () => {
    const h = harness();
    await h.flush();
    await h.advance(1_100);
    const r = await h.result;
    expect(r).toMatchObject({ kind: "failed", why: "timeout", detail: "silent", oldGone: false, cancelled: true });
    expect(h.old.sent.at(-1)).toEqual({ type: "cancel" });
    expect(h.newChild().killed).toEqual(["SIGTERM"]);
  });

  it("calls a start that goes quiet after progress a stall, and says the stage", async () => {
    const h = harness();
    await h.flush();
    h.newChild().say({ type: "stage", stage: "index" });
    await h.advance(600);
    expect(await h.result).toMatchObject({ kind: "failed", detail: "stall", stage: "index", cancelled: true });
  });

  it("does not count a late cancel answer: the timeout decides, and nothing is put back", async () => {
    // the old server answers 400 ms later, after the 300 ms the supervisor waits
    const old = new FakeChild((m, self) => {
      if (typeOf(m) === "cancel") setTimeout(() => self.say({ type: "cancelled" }), 400);
    });
    const h = harness({ old });
    await h.flush();
    await h.advance(1_000 + 300 + 50);
    const r = await h.result;
    expect(r).toMatchObject({ kind: "failed", oldGone: false, cancelled: false });
    expect(old.killed).toEqual([]);
  });

  it("reports the cancel as not confirmed when a server never answers", async () => {
    const h = harness({ old: new FakeChild() });
    await h.flush();
    await h.advance(1_000 + 300 + 50);
    expect(await h.result).toMatchObject({ kind: "failed", cancelled: false, oldGone: false });
  });

  it("counts a new version that exits before ready, and cancels the old server first", async () => {
    const h = harness();
    await h.flush();
    h.newChild().die(1, null);
    const r = await h.result;
    expect(r).toMatchObject({ kind: "failed", why: "exit", detail: "exit", cancelled: true });
    expect(h.old.sent.at(-1)).toEqual({ type: "cancel" });
  });

  it("stops the new version and says so when the old server exits during the warm-up", async () => {
    const h = harness();
    await h.flush();
    h.old.die(75, null);
    expect(await h.result).toEqual({ kind: "old-ended" });
    expect(h.newChild().killed).toEqual(["SIGTERM"]);
  });

  it("stops the new version when the supervisor stops", async () => {
    const h = harness();
    await h.flush();
    h.stop();
    const r: SideBySideResult = await h.result;
    expect(r).toEqual({ kind: "stopped" });
    expect(h.newChild().killed).toEqual(["SIGTERM"]);
  });

  it("says no start when no port can be taken", async () => {
    const h = harness({ over: { freePort: async () => Promise.reject(new Error("no port")) } });
    expect(await h.result).toEqual({ kind: "no-start" });
    expect(h.old.sent).toEqual([]);
  });
});
