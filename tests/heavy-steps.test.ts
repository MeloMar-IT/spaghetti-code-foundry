// The heavy-step limit of run containers (#1571): a counter with a waiting list, in the server process. Unit tests, no child process.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { heavyWaitLine, HeavySlots, HeavyWaitCancelled, withHeavySlot, type HeavySlot } from "../src/containers/heavy-steps.js";

const settle = () => new Promise<void>((r) => setImmediate(r));

let tmp: string;
let log: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-heavy-"));
  log = join(tmp, "step.log");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("HeavySlots", () => {
  it("holds the limit with N+1 takes and goes on when one is given back", async () => {
    const s = new HeavySlots();
    const got: HeavySlot[] = [];
    const takes = [1, 2, 3].map((n) => s.take(2).then((slot) => (got.push(slot), n)));
    await settle();
    expect(got).toHaveLength(2);
    expect(s.inUse()).toBe(2);
    expect(s.waiting()).toBe(1);
    got[0]!.release();
    await Promise.all(takes);
    expect(got).toHaveLength(3);
    expect(s.inUse()).toBe(2);
    expect(s.waiting()).toBe(0);
  });

  it("means no limit at 0", async () => {
    const s = new HeavySlots();
    const slots = await Promise.all([1, 2, 3, 4, 5].map(() => s.take(0)));
    expect(s.inUse()).toBe(5);
    expect(s.waiting()).toBe(0);
    for (const x of slots) x.release();
    expect(s.inUse()).toBe(0);
  });

  it("applies the newest limit to the waiters, to and from 0", async () => {
    const s = new HeavySlots();
    const held = await s.take(1);
    let got = false;
    const waiter = s.take(1).then((x) => ((got = true), x));
    await settle();
    expect(got).toBe(false);
    const other = await s.take(0); // limit 0 lets the waiter in
    await waiter;
    expect(got).toBe(true);
    expect(s.inUse()).toBe(3);
    // 0 -> 1 with 3 running: a new take waits, the running ones stay
    let late = false;
    const lateTake = s.take(1).then((x) => ((late = true), x));
    await settle();
    expect(late).toBe(false);
    expect(s.inUse()).toBe(3);
    held.release();
    other.release();
    await settle();
    expect(late).toBe(false); // 1 running, limit 1
    (await waiter).release();
    (await lateTake).release();
    expect(s.inUse()).toBe(0);
  });

  it("is first come, first served", async () => {
    const s = new HeavySlots();
    const held = await s.take(1);
    const order: string[] = [];
    const a = s.take(1).then((x) => (order.push("a"), x));
    const b = s.take(1).then((x) => (order.push("b"), x));
    await settle();
    held.release();
    expect(s.tryTake(1)).toBeUndefined(); // b still waits: nobody jumps ahead
    const sa = await a;
    await settle();
    expect(order).toEqual(["a"]);
    sa.release();
    (await b).release();
    expect(order).toEqual(["a", "b"]);
    expect(s.inUse()).toBe(0);
  });

  it("gives a place back only once", async () => {
    const s = new HeavySlots();
    const a = await s.take(2);
    const b = await s.take(2);
    a.release();
    a.release();
    expect(s.inUse()).toBe(1);
    b.release();
    expect(s.inUse()).toBe(0);
  });

  it("ends the wait of an aborted waiter and keeps no place", async () => {
    const s = new HeavySlots();
    const held = await s.take(1);
    const c = new AbortController();
    const waiter = s.take(1, c.signal);
    await settle();
    c.abort();
    await expect(waiter).rejects.toBeInstanceOf(HeavyWaitCancelled);
    expect(s.waiting()).toBe(0);
    held.release();
    expect(s.inUse()).toBe(0);
  });

  it("refuses an already aborted signal, also when a place is free", async () => {
    const s = new HeavySlots();
    const c = new AbortController();
    c.abort();
    await expect(s.take(1, c.signal)).rejects.toBeInstanceOf(HeavyWaitCancelled);
    expect(s.inUse()).toBe(0);
  });

  it("takeNow goes above the limit", async () => {
    const s = new HeavySlots();
    const held = await s.take(1);
    const kept = s.takeNow();
    expect(s.inUse()).toBe(2);
    held.release();
    kept.release();
    expect(s.inUse()).toBe(0);
  });
});

describe("withHeavySlot", () => {
  const limit = (slots: HeavySlots, n = 1) => ({ slots, limit: n });

  it("gives the place back on success and on failure, and logs nothing when a place is free", async () => {
    const s = new HeavySlots();
    expect(await withHeavySlot(limit(s), { logFile: log }, async () => "ok", () => "no")).toBe("ok");
    expect(s.inUse()).toBe(0);
    await expect(withHeavySlot(limit(s), { logFile: log }, () => Promise.reject(new Error("boom")), () => "no")).rejects.toThrow("boom");
    expect(s.inUse()).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it("waits, logs the wait and when it goes on", async () => {
    const s = new HeavySlots();
    const held = s.takeNow();
    let called = false;
    const run = withHeavySlot(limit(s), { logFile: log }, async () => ((called = true), "done"), () => "no");
    await settle();
    expect(called).toBe(false);
    expect(readFileSync(log, "utf8")).toBe(heavyWaitLine(1, 1) + "\n");
    held.release();
    expect(await run).toBe("done");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines[0]).toBe(heavyWaitLine(1, 1));
    expect(lines[1]).toMatch(/^▶ a place is free/);
    expect(s.inUse()).toBe(0);
  });

  it("returns the cancelled result when the run is cancelled during the wait", async () => {
    const s = new HeavySlots();
    const held = s.takeNow();
    const c = new AbortController();
    let called = false;
    const run = withHeavySlot(limit(s), { logFile: log, signal: c.signal }, async () => ((called = true), "done"), () => "cancelled");
    await settle();
    c.abort();
    expect(await run).toBe("cancelled");
    expect(called).toBe(false);
    expect(s.inUse()).toBe(1);
    const text = readFileSync(log, "utf8");
    expect(text).toContain(heavyWaitLine(1, 1));
    expect(text).toContain("cancelled");
    held.release();
  });

  it("does not start when the signal aborts right after the grant", async () => {
    const s = new HeavySlots();
    const held = s.takeNow();
    const c = new AbortController();
    let called = false;
    const run = withHeavySlot(limit(s), { logFile: log, signal: c.signal }, async () => ((called = true), "done"), () => "cancelled");
    await settle();
    held.release();
    c.abort(); // before the waiting step goes on
    expect(await run).toBe("cancelled");
    expect(called).toBe(false);
    expect(s.inUse()).toBe(0);
  });

  it("lets a step that already runs in at once, above the limit", async () => {
    const s = new HeavySlots();
    const held = s.takeNow();
    const r = await withHeavySlot(limit(s), { logFile: log, running: true }, async () => s.inUse(), () => -1);
    expect(r).toBe(2);
    expect(s.inUse()).toBe(1);
    expect(existsSync(log)).toBe(false);
    held.release();
  });

  it("still works when the log cannot be written", async () => {
    const s = new HeavySlots();
    const held = s.takeNow();
    const run = withHeavySlot(limit(s), { logFile: join(tmp, "missing", "x.log") }, async () => "done", () => "no");
    await settle();
    held.release();
    expect(await run).toBe("done");
    expect(s.inUse()).toBe(0);
  });
});
