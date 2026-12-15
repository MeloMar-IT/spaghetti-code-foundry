import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newLogFile, stepLogFile } from "../src/engine/execute.js";
import { lockWaitForRecord, readLockWaits, slotWaitDirOf } from "../src/steps/slot-waits.js";

// Unit tests of the lock waits of a visit (#1499): a minimal engine, no flow run.
type Engine = Parameters<typeof newLogFile>[0];

let tmp: string;
let runDir: string;
let logsDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "lock-wait-visit-"));
  runDir = join(tmp, "run");
  logsDir = join(runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** An engine that has finished `done` steps. The cast is the fixture's only cast: newLogFile reads two fields. */
const engineAfter = (done: number): Engine => ({ logsDir, summary: { runDir, history: Array.from({ length: done }, () => ({})) } }) as unknown as Engine;

describe("a new visit of a step starts clean (#1499)", () => {
  it("removes a lock wait that a crashed attempt left in the folder of the visit", () => {
    // a resume after a crash reuses the folder: the earlier attempt wrote this record
    const folder = slotWaitDirOf(runDir, stepLogFile(logsDir, 0, "merge_develop"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "1-1.lockwait"), "3600000\n");
    writeFileSync(join(folder, "2-2.lockwait.tmp"), "5");
    const file = newLogFile(engineAfter(0), "merge_develop");
    expect(file).toBe(stepLogFile(logsDir, 0, "merge_develop"));
    expect(readLockWaits(folder)).toBeUndefined();
    expect(readdirSync(folder)).toEqual([]);
  });

  it("does the same for a parallel child, which also gets its visit from newLogFile", () => {
    // a parallel child that crashed before any sibling was recorded: its folder still holds its record
    const folder = slotWaitDirOf(runDir, stepLogFile(logsDir, 2, "tests_a"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "1-1.lockwait"), "900000\n");
    newLogFile(engineAfter(2), "tests_a");
    expect(readLockWaits(folder)).toBeUndefined();
  });

  it("creates no folder when there is nothing to clear", () => {
    newLogFile(engineAfter(0), "echo");
    expect(readdirSync(logsDir)).toEqual([]);
  });
});

describe("the lock wait a step record keeps", () => {
  it("is capped at the duration of the step", () => {
    const folder = join(tmp, "waits");
    mkdirSync(folder);
    writeFileSync(join(folder, "1-1.lockwait"), "999999999\n");
    expect(lockWaitForRecord(folder, 5_000)).toBe(5_000);
  });

  it("counts only the part of a wait that is inside the visit", () => {
    const folder = join(tmp, "window");
    mkdirSync(folder);
    // began at 1000 ms and lasted 5000 ms: it ends at 6000
    writeFileSync(join(folder, "1000-1.lockwait"), "5000\n");
    expect(lockWaitForRecord(folder, 10_000, 4_000)).toBe(2_000); // the visit began in the middle of it
    expect(lockWaitForRecord(folder, 10_000, 500)).toBe(5_000); // the visit holds all of it
    expect(lockWaitForRecord(folder, 10_000, 6_000)).toBeUndefined(); // it ended before the visit
    expect(lockWaitForRecord(folder, 1_000, 500)).toBe(500); // the visit ends at 1500: only 500 ms of the wait are in it
    expect(lockWaitForRecord(folder, 1_000, 1_000)).toBe(1_000); // never more than the visit lasted
  });

  it("adds the parts of several waits and ignores a name that is not a time", () => {
    const folder = join(tmp, "several");
    mkdirSync(folder);
    writeFileSync(join(folder, "100-1.lockwait"), "400\n"); // ends at 500: before the visit
    writeFileSync(join(folder, "900-2.lockwait"), "300\n"); // ends at 1200: 200 of it in the visit
    writeFileSync(join(folder, "2000-3.lockwait"), "100\n");
    writeFileSync(join(folder, "99999999999999999999-4.lockwait"), "100\n");
    expect(lockWaitForRecord(folder, 10_000, 1_000)).toBe(300);
  });

  it("is undefined when the step did not wait", () => {
    const folder = join(tmp, "none");
    mkdirSync(folder);
    expect(lockWaitForRecord(folder, 5_000)).toBeUndefined();
    expect(lockWaitForRecord(join(tmp, "missing"), 5_000)).toBeUndefined();
  });
});
