import { describe, expect, it } from "vitest";
import { SpikeLog, SPIKE_FRESH_MS, SPIKE_MB, topAllocations, v8Profiler, type ProfileNode } from "../src/memory-spikes.js";

const node = (functionName: string, selfSize: number, children: ProfileNode[] = [], url = "file:///home/someone/app/dist/engine/state.js"): ProfileNode =>
  ({ callFrame: { functionName, url, lineNumber: 9 }, selfSize: selfSize * 1_048_576, children });

const PROFILE = node("(root)", 0, [node("collect", 5, [node("loadRun", 600)]), node("other", 40, [], "node:fs")], "");

describe("topAllocations", () => {
  it("names the largest callers first, without the folders of the machine", () => {
    expect(topAllocations(PROFILE, 2)).toEqual([
      "600 MB loadRun engine/state.js:10 < collect engine/state.js:10",
      "40 MB other node:fs:10",
    ]);
    expect(topAllocations(PROFILE).join()).not.toContain("someone");
  });
});

describe("SpikeLog", () => {
  const setup = () => {
    const lines: string[] = [];
    const calls: string[] = [];
    let mb = 1000;
    let time = 0;
    const log = new SpikeLog({
      log: (m) => lines.push(m),
      read: () => mb * 1_048_576,
      now: () => time,
      everyMs: 3_600_000,
      profiler: { start: async () => void calls.push("start"), stop: async () => (calls.push("stop"), PROFILE) },
    });
    return { log, lines, calls, memory: (v: number) => (mb = v), later: (ms: number) => (time += ms) };
  };

  it("says nothing while the memory climbs less than a spike", async () => {
    const t = setup();
    await t.log.start();
    t.memory(1000 + SPIKE_MB - 1);
    await t.log.check();
    t.log.stop();
    expect(t.lines).toEqual([]);
    expect(t.calls).toEqual(["start"]);
  });

  it("measures the climb from the lowest value and names the callers", async () => {
    const t = setup();
    await t.log.start();
    t.memory(900);
    await t.log.check();
    t.memory(900 + SPIKE_MB);
    await t.log.check();
    await t.log.check(); // the same value is not reported twice
    t.log.stop();
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain(`rose from 900 MB to ${900 + SPIKE_MB} MB`);
    expect(t.lines[0]).toContain("600 MB loadRun engine/state.js:10");
    expect(t.calls).toEqual(["start", "stop", "start"]);
  });

  it("starts the record afresh after a quiet time, without a line", async () => {
    const t = setup();
    await t.log.start();
    t.later(SPIKE_FRESH_MS);
    await t.log.check();
    t.log.stop();
    expect(t.lines).toEqual([]);
    expect(t.calls).toEqual(["start", "stop", "start"]);
  });

  it("says once that there is no profiler, and does not fail", async () => {
    const lines: string[] = [];
    const log = new SpikeLog({ log: (m) => lines.push(m), profiler: { start: async () => { throw new Error("no inspector"); }, stop: async () => undefined } });
    await log.start();
    expect(lines).toEqual(["health: memory spikes are not recorded: no inspector"]);
  });

  it("sees memory that was already freed again, with the real profiler", async () => {
    const profiler = v8Profiler();
    await profiler.start();
    function hungryForTheTest() {
      let total = 0;
      for (let i = 0; i < 300; i++) total += new Array(32_768).fill(i).length;
      return total;
    }
    hungryForTheTest();
    const head = await profiler.stop();
    expect(topAllocations(head!).join()).toContain("hungryForTheTest");
  });
});
