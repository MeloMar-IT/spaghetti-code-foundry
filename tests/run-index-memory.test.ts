import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { dropIndexSlot, indexSlotOf, noteRunWritten, saveRun, SLIM_RUN, type RunSummary } from "../src/engine/state.js";

// #913: the run index lives as long as the server. What it keeps of a run must not hold on to the long
// strings it was cut from, or the server's memory grows with all the output it has ever seen.

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const RUNS = 60;
const CAPTURED = 500_000; // what a shell step holds of a long output before it is cut for the run record
const runsDir = "/nowhere/runs-913";

/** A run as the engine hands it over: step outputs and the task are cuts of longer strings. */
function run(i: number): RunSummary {
  const captured = () => Buffer.alloc(CAPTURED, "a").toString();
  return {
    runId: `r${i}`, flow: "f", status: "failed", runDir: join(runsDir, `r${i}`), repo: "/x", totalCostUsd: 0,
    startedAt: "2026-01-01T00:00:00.000Z", task: captured().slice(0, 2_000), vars: { issue: captured().slice(0, 20) },
    state: { next: null, steps: {}, visits: {} },
    history: [{ id: "test", type: "shell", visit: 1, ok: false, output: captured().slice(-20_000), startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, logFile: "x" }],
  } as unknown as RunSummary;
}

const heap = (): number => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};

describe("the run index in memory", () => {
  // No retry: a second try would measure on top of what the first one still holds, and pass.
  it("keeps its own copies, not the long strings they were cut from", { retry: 0 }, () => {
    const before = heap();
    for (let i = 0; i < RUNS; i++) noteRunWritten(join(runsDir, `r${i}`), run(i), { stat: false });
    const grown = heap() - before;
    const entry = indexSlotOf(runsDir, "r0")!.entry!;
    expect(entry.slim.history![0]!.output!.length).toBeGreaterThan(1_000);
    // holding the parents would be 60 × 3 × 500,000 characters (90 MB); the copies are a few MB
    expect(grown).toBeLessThan(20 * 1024 * 1024);
    for (let i = 0; i < RUNS; i++) dropIndexSlot(join(runsDir, `r${i}`, "run.json"));
  });

  it("still marks the kept run as slim, so it cannot be saved", () => {
    noteRunWritten(join(runsDir, "r1"), run(1), { stat: false });
    const slim = indexSlotOf(runsDir, "r1")!.entry!.slim;
    expect((slim as unknown as Record<symbol, unknown>)[SLIM_RUN]).toBe(true);
    expect(() => saveRun(slim as unknown as RunSummary)).toThrow("a slim run cannot be saved");
    dropIndexSlot(join(runsDir, "r1", "run.json"));
  });
});
