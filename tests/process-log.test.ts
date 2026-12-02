import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyRedactor } from "../src/credentials/redact.js";
import { runProcess, type ProcessMeter } from "../src/steps/process.js";

// A switchable log stream: when `failingLog` is set, the log is a stream whose first write fails (only after output was received).
const mocked = vi.hoisted(() => ({ failingLog: undefined as (() => unknown) | undefined }));
vi.mock("node:fs", async (orig) => {
  const real = (await orig()) as typeof import("node:fs");
  return { ...real, createWriteStream: (...a: Parameters<typeof real.createWriteStream>) => (mocked.failingLog ? mocked.failingLog() : real.createWriteStream(...a)) };
});

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "process-log-"));
});
afterEach(() => {
  mocked.failingLog = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

const run = (script: string, logFile: string, extra: { meter?: ProcessMeter; timeoutMs?: number } = {}) =>
  runProcess(process.execPath, ["-e", script], { cwd: tmp, logFile, redactor: emptyRedactor, ...extra });

describe("the log file of a process", () => {
  it("holds the output of a process that ran", async () => {
    const log = join(tmp, "l.log");
    const r = await run('console.log("hello")', log);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("hello\n");
  });

  it("fails the step, and stops the process, when the log cannot be written", async () => {
    const started = Date.now();
    await expect(run("setTimeout(() => {}, 30000)", join(tmp, "missing-folder", "l.log"))).rejects.toThrow(/could not write the log file/);
    expect(Date.now() - started).toBeLessThan(10000);
  });
});

describe("the output a process keeps", () => {
  const noisy = 'const l = "x".repeat(100) + "\\n"; process.stderr.write("oops\\n"); for (let i = 0; i < 500; i++) process.stdout.write(l.repeat(100));';
  const opts = (log: string) => ({ cwd: tmp, logFile: log, redactor: emptyRedactor });

  it("keeps the asked tails, while the log and onLine get everything", async () => {
    const log = join(tmp, "l.log");
    let lines = 0;
    const r = await runProcess(process.execPath, ["-e", noisy], { ...opts(log), keep: { stdout: 0, stderr: 100 }, onLine: () => lines++ });
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("oops\n");
    expect(r.cut).toEqual({ stdout: true });
    expect(lines).toBe(50_000);
    expect(statSync(log).size).toBe(5_050_005);
  });

  it("keeps all of it when nothing is set", async () => {
    const r = await run(noisy, join(tmp, "l.log"));
    expect(r.stdout).toHaveLength(5_050_000);
    expect(r.cut).toBeUndefined();
  });

  it("hands every piece to onText, and a failing onText breaks nothing", async () => {
    const got = { stdout: "", stderr: "" };
    const r = await runProcess(process.execPath, ["-e", 'process.stdout.write("a\\nb"); process.stderr.write("e")'], {
      ...opts(join(tmp, "l.log")),
      onText: (stream, text) => {
        got[stream] += text;
        throw new Error("no");
      },
    });
    expect(got).toEqual({ stdout: "a\nb", stderr: "e" });
    expect([r.stdout, r.stderr, r.exitCode]).toEqual(["a\nb", "e", 0]);
  });

  it("skips a line longer than maxLine", async () => {
    const lines: string[] = [];
    await runProcess(process.execPath, ["-e", 'process.stdout.write("one\\n" + "x".repeat(300000) + "\\ntwo")'], { ...opts(join(tmp, "l.log")), maxLine: 1000, onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["one", "two"]);
  });
});

describe("a log that is slower than the process", () => {
  const BYTES = 4_000_000;
  const print = `process.stdout.write("x".repeat(${BYTES}))`;

  it("holds the process back, so little waits in memory, and nothing is lost", async () => {
    let written = 0;
    let most = 0;
    let slow: Writable | undefined;
    mocked.failingLog = () =>
      (slow = new Writable({
        write(chunk: Buffer, _enc, cb) {
          most = Math.max(most, slow!.writableLength);
          written += chunk.length;
          setImmediate(cb);
        },
      }));
    const r = await run(print, join(tmp, "l.log"));
    expect(r.exitCode).toBe(0);
    expect(written).toBe(BYTES);
    expect(most).toBeLessThan(500_000);
  });

  /** A log that takes nothing until `open()`. `full` resolves at the first write. */
  function stuckLog() {
    let release: (() => void) | undefined;
    let isOpen = false;
    let seen!: () => void;
    const full = new Promise<void>((done) => (seen = done));
    mocked.failingLog = () =>
      new Writable({
        highWaterMark: 16,
        write(_chunk, _enc, cb) {
          if (isOpen) return cb();
          release = () => cb();
          seen();
        },
      });
    const open = () => {
      isOpen = true;
      release?.();
    };
    return { full, open };
  }

  it("can still be cancelled while the log is full", async () => {
    const log = stuckLog();
    const stop = new AbortController();
    const meter: ProcessMeter = {};
    const running = runProcess(process.execPath, ["-e", `${print}; setTimeout(() => {}, 30000)`], {
      cwd: tmp, logFile: join(tmp, "l.log"), redactor: emptyRedactor, signal: stop.signal, meter,
    });
    await log.full;
    stop.abort();
    // the meter is filled once the pipes are read to their end: that happens though the log never drained
    await vi.waitFor(() => expect(meter.ms).toBeDefined(), { timeout: 10_000, interval: 20 });
    log.open();
    expect((await running).aborted).toBe(true);
  });

  it("fails the step when the log fails while it is full", async () => {
    mocked.failingLog = () =>
      new Writable({
        highWaterMark: 16,
        write(_chunk, _enc, cb) {
          setImmediate(() => cb(Object.assign(new Error("disk full"), { code: "ENOSPC" })));
        },
      });
    await expect(run(`${print}; setTimeout(() => {}, 30000)`, join(tmp, "l.log"))).rejects.toThrow(/could not write the log file \(ENOSPC\)/);
  });
});

describe("the meter of a process", () => {
  it("is filled by a normal run: the time and the bytes printed", async () => {
    const meter: ProcessMeter = {};
    await run('console.log("hello")', join(tmp, "l.log"), { meter });
    expect(typeof meter.ms).toBe("number");
    expect(meter.printedBytes).toBe(6);
  });

  it("counts a timed-out process", async () => {
    const meter: ProcessMeter = {};
    const r = await run("setTimeout(() => {}, 5000)", join(tmp, "l.log"), { meter, timeoutMs: 100 });
    expect(r.timedOut).toBe(true);
    expect(meter.ms).toBeGreaterThanOrEqual(100);
  });

  it("holds what was printed when the log cannot be written", async () => {
    mocked.failingLog = () =>
      new Writable({
        write(_chunk, _enc, cb) {
          cb(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
        },
      });
    const meter: ProcessMeter = {};
    await expect(run('process.stdout.write("x".repeat(1000)); setTimeout(() => {}, 30000)', join(tmp, "l.log"), { meter })).rejects.toThrow(/could not write the log file \(ENOSPC\)/);
    expect(meter.printedBytes).toBe(1000);
    expect(typeof meter.ms).toBe("number");
  });

  it("replaces stale values when the program is not there", async () => {
    const meter: ProcessMeter = { ms: 99999, printedBytes: 99999 };
    await expect(runProcess(join(tmp, "no-such-program"), [], { cwd: tmp, logFile: join(tmp, "l.log"), redactor: emptyRedactor, meter })).rejects.toThrow(/failed to start/);
    expect(meter.printedBytes).toBe(0);
    expect(meter.ms).toBeLessThan(99999);
  });
});
