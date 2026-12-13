import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePsRss, PeakMemory, rssTableAsync, treeRssKb, type RssRow } from "../src/steps/proc-memory.js";
import { runProcess, type ProcessMeter } from "../src/steps/process.js";

const row = (pid: number, ppid: number, rssKb: number): RssRow => ({ pid, ppid, rssKb });
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "peak-"));
  dirs.push(d);
  return d;
};

describe("parsePsRss", () => {
  it("reads padded lines and skips headers, bad numbers and short lines", () => {
    const text = ["  PID  PPID   RSS", "  10     1  2048", "x 1 2", "11 10", "12 10 abc", " 13   10   512  "].join("\n");
    expect(parsePsRss(text)).toEqual([row(10, 1, 2048), row(13, 10, 512)]);
  });
});

describe("treeRssKb", () => {
  const table = [row(1, 0, 100), row(10, 1, 1000), row(11, 10, 200), row(12, 11, 30), row(20, 1, 5000)];
  it("sums the root and its descendants and leaves out other trees", () => {
    expect(treeRssKb(table, 10)).toBe(1230);
  });
  it("is undefined when the root is not in the table", () => {
    expect(treeRssKb(table, 99)).toBeUndefined();
  });
});

describe("PeakMemory", () => {
  it("keeps the highest reading", async () => {
    const tables = [[row(10, 1, 100)], [row(10, 1, 300), row(11, 10, 50)], [row(10, 1, 200)]];
    const m = new PeakMemory(10, { table: async () => tables.shift() });
    expect(m.peakKb).toBeUndefined();
    await m.sample();
    await m.sample();
    await m.sample();
    expect(m.peakKb).toBe(350);
  });

  it("ignores a table that is missing, throws, or lacks the root", async () => {
    const answers: (() => Promise<RssRow[] | undefined>)[] = [async () => undefined, async () => { throw new Error("ps failed"); }, async () => [row(5, 1, 9)]];
    const m = new PeakMemory(10, { table: () => answers.shift()!() });
    await m.sample();
    await m.sample();
    await m.sample();
    expect(m.peakKb).toBeUndefined();
  });

  it("skips a reading while another is running", async () => {
    let calls = 0;
    let release: (r: RssRow[]) => void = () => {};
    const m = new PeakMemory(10, { table: () => { calls++; return new Promise<RssRow[]>((r) => (release = r)); } });
    const first = m.sample();
    await m.sample();
    expect(calls).toBe(1);
    release([row(10, 1, 40)]);
    await first;
    expect(m.peakKb).toBe(40);
  });

  it("drops a reading that ends after stop(), and reads nothing after it", async () => {
    let release: (r: RssRow[]) => void = () => {};
    let calls = 0;
    const m = new PeakMemory(10, { table: () => { calls++; return new Promise<RssRow[]>((r) => (release = r)); } });
    const pending = m.sample();
    m.stop();
    release([row(10, 1, 999)]);
    await pending;
    await m.sample();
    expect(m.peakKb).toBeUndefined();
    expect(calls).toBe(1);
  });

  it("reads on its schedule with a fake clock, and none after stop()", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const m = new PeakMemory(10, { firstMs: 1000, everyMs: 5000, table: async () => { calls++; return [row(10, 1, 5)]; } });
      m.start();
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(2);
      m.stop();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts nothing after stop()", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const m = new PeakMemory(10, { firstMs: 1000, table: async () => { calls++; return []; } });
      m.stop();
      m.start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runProcess with a meter", () => {
  it("reads the memory of the real process with ps while it runs, and puts it in the meter", async () => {
    const d = tmp();
    const meter: ProcessMeter = {};
    const stop = new AbortController();
    let child = 0; // the child reports its pid first: a reading counts only once it is seen in the table
    let seenKb = 0;
    await runProcess(process.execPath, ["-e", "console.log(process.pid); setTimeout(() => {}, 60000)"], {
      cwd: d,
      logFile: join(d, "l.log"),
      meter,
      timeoutMs: 30_000, // a bound: the child is also stopped by the abort below
      signal: stop.signal,
      onLine: (line) => {
        child = Number(line);
      },
      memory: {
        firstMs: 10,
        everyMs: 20,
        table: async () => {
          const rows = await rssTableAsync();
          const mine = rows?.find((r) => r.pid === child);
          if (mine && mine.rssKb > 0) {
            seenKb = mine.rssKb;
            stop.abort(); // the reading is taken: the child ends now
          }
          return rows;
        },
      },
    });
    expect(seenKb).toBeGreaterThan(0);
    expect(meter.peakRssKb).toBeGreaterThanOrEqual(seenKb);
    expect(meter.peakRssKb).toBeGreaterThan(1000); // a node process uses more than 1 MB
    expect(meter.memoryUnmeasured).toBeUndefined();
  });

  it("leaves the meter without a memory value when the process ends before the first reading", async () => {
    const d = tmp();
    const meter: ProcessMeter = {};
    await runProcess(process.execPath, ["-e", "0"], { cwd: d, logFile: join(d, "l.log"), meter, memory: { firstMs: 60_000 } });
    expect(meter.peakRssKb).toBeUndefined();
  });

  it("starts no sampler without a meter", async () => {
    const d = tmp();
    let called = false;
    await runProcess(process.execPath, ["-e", "setTimeout(()=>{},100)"], { cwd: d, logFile: join(d, "l.log"), memory: { firstMs: 1, table: async () => { called = true; return []; } } });
    expect(called).toBe(false);
  });
});
