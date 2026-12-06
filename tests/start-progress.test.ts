import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BEAT_MS, startProgress } from "../src/start-progress.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("startProgress", () => {
  it("sends each stage and then beats until done", () => {
    const sent: object[] = [];
    const p = startProgress({ send: (m) => sent.push(m), everyMs: 100 });
    p.stage("boot");
    expect(sent).toEqual([{ type: "stage", stage: "boot" }]);
    vi.advanceTimersByTime(300);
    expect(sent.slice(1)).toEqual([{ type: "beat" }, { type: "beat" }, { type: "beat" }]);
    p.stage("index");
    vi.advanceTimersByTime(100);
    expect(sent.slice(4)).toEqual([{ type: "stage", stage: "index" }, { type: "beat" }]);
    p.done();
    p.done();
    p.stage("listen");
    vi.advanceTimersByTime(1_000);
    expect(sent).toHaveLength(6);
  });

  it("never throws, also when sending fails", () => {
    const send = vi.fn(() => {
      throw new Error("closed");
    });
    const p = startProgress({ send, everyMs: 100 });
    expect(() => p.stage("boot")).not.toThrow();
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    expect(send).toHaveBeenCalledTimes(4);
    p.done();
  });

  it("does nothing without a guarding supervisor", () => {
    const p = startProgress({ env: {} });
    expect(() => p.stage("boot")).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    p.done();
  });

  it("beats at least every 10 seconds", () => {
    expect(BEAT_MS).toBeLessThan(10_000);
  });
});
