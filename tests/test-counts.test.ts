import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { adminRun, testCountsOf, userRun } from "../src/server/user-view.js";
import { clearForNewTry, lockWaitLine, readLockWaits, readTestRuns, removeLockWaits, removeTestRuns, unrecordedTestRuns } from "../src/steps/slot-waits.js";

const tool = resolve("tools/test-slot");
let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "test-counts-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const folder = () => mkdtempSync(join(tmp, "d-"));

describe("tools/test-slot: the record of test runs (test-runs)", () => {
  /** Runs test-slot with a record folder, as if not inside another test-slot. */
  const go = (extra: Record<string, string>, command: string[] = ["true"], o: { slots?: string; records?: string } = {}) => {
    const records = o.records ?? folder();
    const env = {
      ...process.env, FACTORY_IN_TEST_SLOT: "", FACTORY_TEST_SLOT_KIND: "", FACTORY_TEST_SLOT_AGENT: "", FACTORY_TEST_SLOT_TRACK_FILE: "",
      FACTORY_WORKSPACE: "", FACTORY_TEST_SLOT_WAIT_DIR: records, FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0",
      FACTORY_TEST_SLOT_STRICT: "", ...extra,
    };
    const r = spawnSync(tool, [o.slots ?? folder(), ...command], { env, encoding: "utf8" });
    const file = join(records, "test-runs");
    return { status: r.status, records, text: existsSync(file) && !existsSync(join(records, "test-runs.missing")) ? readFileSync(file, "utf8") : undefined };
  };

  it.each([
    [{ FACTORY_TEST_SLOT_KIND: "full" }, "full\n"],
    [{ FACTORY_TEST_SLOT_KIND: "below" }, "below\n"],
    [{ FACTORY_TEST_SLOT_KIND: "bogus" }, undefined],
    [{}, undefined],
    [{ FACTORY_TEST_SLOT_AGENT: "full" }, "full\n"],
    [{ FACTORY_TEST_SLOT_AGENT: "narrow" }, undefined],
    [{ FACTORY_TEST_SLOT_KIND: "full", FACTORY_IN_TEST_SLOT: "1" }, undefined],
    [{ FACTORY_TEST_SLOT_KIND: "alone" }, "alone\n"],
    [{ FACTORY_TEST_SLOT_KIND: "alone", FACTORY_IN_TEST_SLOT: "1" }, undefined],
    [{ FACTORY_TEST_SLOT_KIND: "alone", FACTORY_TEST_SLOT_AGENT: "narrow" }, undefined],
  ] as [Record<string, string>, string | undefined][])("%j records %j", (extra, text) => {
    expect(go(extra)).toMatchObject({ status: 0, text });
  });

  it("makes a record folder that is not there yet, as in a run container", () => {
    const records = join(folder(), "slot-waits", "003-baseline_tests");
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records })).toMatchObject({ status: 0, text: "full\n" });
  });

  it("counts a command that started and then failed", () => {
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", "exit 3"])).toMatchObject({ status: 3, text: "full\n" });
  });

  it.each(["0", "10"])("counts nothing for a command that cannot start (nice %s)", (nice) => {
    expect(go({ FACTORY_TEST_SLOT_KIND: "full", FACTORY_TEST_NICE: nice }, ["no-such-command-xyz"])).toMatchObject({ status: 127, text: undefined });
  });

  it("counts nothing for an agent's full run that is refused for lack of a slot", () => {
    const slots = folder();
    mkdirSync(join(slots, "slot-1"));
    writeFileSync(join(slots, "slot-1", "pid"), String(process.pid)); // held by this process
    expect(go({ FACTORY_TEST_SLOT_AGENT: "full" }, ["true"], { slots })).toMatchObject({ status: 75, text: undefined });
  });

  it("counts a command once when it runs test-slot itself", () => {
    const inner = `FACTORY_TEST_SLOT_KIND=full "${tool}" "${folder()}" true`;
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", inner])).toMatchObject({ status: 0, text: "full\n" });
  });

  it("says that the record is not complete when the line cannot be added", () => {
    const records = folder();
    mkdirSync(join(records, "test-runs")); // appending to a folder fails
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(existsSync(join(records, "test-runs.missing"))).toBe(true);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("leaves the record not known when the line and the marker both cannot be written", () => {
    const records = folder();
    mkdirSync(join(records, "test-runs"));
    mkdirSync(join(records, "test-runs.missing"));
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records });
    expect(r.status).toBe(0);
    expect(existsSync(join(records, "test-runs.pending"))).toBe(true);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("does not run the command when the pending record cannot be written", () => {
    const records = folder();
    mkdirSync(join(records, "test-runs.pending"));
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", `touch "${ran}"`], { records });
    expect(r.status).toBe(75);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(join(records, "test-runs.missing"))).toBe(false);
  });

  it("leaves no pending record behind a command that started and finished", () => {
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"]);
    expect(r.text).toBe("full\n");
    expect(existsSync(join(r.records, "test-runs.pending"))).toBe(false);
    expect(existsSync(join(r.records, "test-runs.missing"))).toBe(false);
  });

  it("keeps a pending record left by an earlier command as not known (#1660)", () => {
    const records = folder();
    writeFileSync(join(records, "test-runs.pending"), "full\n");
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(readFileSync(join(records, "test-runs"), "utf8")).toBe("full\n");
    expect(existsSync(join(records, "test-runs.missing"))).toBe(true);
    expect(existsSync(join(records, "test-runs.pending"))).toBe(false);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("stays not known after the next command, once the disk has room again (#1660)", () => {
    const records = folder();
    mkdirSync(join(records, "test-runs"));
    mkdirSync(join(records, "test-runs.missing"));
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    rmSync(join(records, "test-runs"), { recursive: true });
    rmSync(join(records, "test-runs.missing"), { recursive: true });
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("does not run the command when a left pending record cannot be marked (#1660)", () => {
    const records = folder();
    writeFileSync(join(records, "test-runs.pending"), "below\n");
    mkdirSync(join(records, "test-runs.missing"));
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", `touch "${ran}"`], { records });
    expect(r.status).toBe(75);
    expect(existsSync(ran)).toBe(false);
    expect(readFileSync(join(records, "test-runs.pending"), "utf8")).toBe("below\n");
  });
});

describe("a restart with parallel steps", () => {
  it("is not known when a folder no history record names holds test run records", () => {
    const runDir = folder();
    const root = join(runDir, "slot-waits");
    // sibling b recorded a suite in the folder of its first log name; after the restart its log name differs
    for (const [name, body] of [["003-b", "full\n"], ["004-a", "full\n"]] as const) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "test-runs"), body);
    }
    expect(unrecordedTestRuns(runDir, ["/r/logs/004-a.log"])).toBe(true);
    expect(unrecordedTestRuns(runDir, ["/r/logs/003-b.log", "/r/logs/004-a.log"])).toBe(false);
  });

  it("is not known for a run whose unfinished step left a pending record", () => {
    const runDir = folder();
    mkdirSync(join(runDir, "slot-waits", "002-x"), { recursive: true });
    writeFileSync(join(runDir, "slot-waits", "002-x", "test-runs.pending"), "full\n");
    expect(unrecordedTestRuns(runDir, [])).toBe(true);
    expect(testCountsOf({ testRecording: 1, testCountsUnknown: true, history: [] })).toBeUndefined();
  });
});

describe("the record of the test runs of a step", () => {
  it("counts the known words only", () => {
    const d = folder();
    expect(readTestRuns(d)).toEqual({});
    writeFileSync(join(d, "test-runs"), "full\nbelow\nfull\nreused\nfull \njunk\n");
    expect(readTestRuns(d)).toEqual({ full: 2, below: 1, reused: 1 });
  });

  it("counts the test files a step ran alone (#1659)", () => {
    const d = folder();
    writeFileSync(join(d, "test-runs"), "full\nalone\nalone\nbelow\n");
    expect(readTestRuns(d)).toEqual({ full: 1, below: 1, alone: 2 });
  });

  it("is not known (never zero) without a folder, for a link, a big file or a line that could not be written", () => {
    expect(readTestRuns(join(tmp, "gone"))).toBeUndefined();
    const linked = folder();
    writeFileSync(join(linked, "other"), "full\n");
    symlinkSync(join(linked, "other"), join(linked, "test-runs"));
    expect(readTestRuns(linked)).toBeUndefined();
    const big = folder();
    writeFileSync(join(big, "test-runs"), "full\n".repeat(20_000));
    expect(readTestRuns(big)).toBeUndefined();
    const missing = folder();
    writeFileSync(join(missing, "test-runs.missing"), "");
    expect(readTestRuns(missing)).toBeUndefined();
  });

  it("stays for a new try of the step and goes once it is in the step's record", () => {
    const d = folder();
    writeFileSync(join(d, "test-runs"), "full\n");
    clearForNewTry(d);
    expect(readTestRuns(d)).toEqual({ full: 1 });
    removeTestRuns(d);
    expect(readdirSync(d)).toEqual([]);
  });
});

describe("the test numbers of a run", () => {
  const step = (more: object = {}) => ({ id: "t", type: "shell", visit: 1, ok: true, output: "", startedAt: "2026-01-01T00:00:00Z", durationMs: 1, logFile: "l", ...more });
  const run = (history: object[], more: object = { testRecording: 1 }) =>
    ({ runId: "r", flow: "f", task: "t", status: "succeeded", startedAt: "2026-01-01T00:00:00Z", vars: {}, flowDef: { name: "f", steps: [] }, history, state: { next: null }, ...more }) as unknown as RunSummary;

  it("sums the full suites and every step's wait; quick runs and reused passes do not count", () => {
    const s = run([
      step({ testRuns: { full: 1, below: 3 }, slotWaitMs: 1000 }), step({ testRuns: { reused: 1 } }),
      step({ type: "claude", testRuns: { full: 2 }, slotWaitMs: 500 }), step({ type: "claude", slotWaitMs: 500 }),
    ]);
    expect(testCountsOf(s)).toEqual({ fullSuites: 3, slotWaitMs: 2000 });
    expect(userRun(s).tests).toEqual({ fullSuites: 3, slotWaitMs: 2000 });
    expect(adminRun(s).tests).toEqual({ fullSuites: 3, slotWaitMs: 2000 });
    expect(userRun(s).history.some((h) => "testRuns" in h)).toBe(false);
  });

  it("is 0 for a recorded run without tests or waits, and ignores bad values", () => {
    expect(testCountsOf(run([]))).toEqual({ fullSuites: 0, slotWaitMs: 0 });
    const bad = [-1, NaN, "2"].map((v) => step({ testRuns: { full: v }, slotWaitMs: v }));
    expect(testCountsOf(run(bad))).toEqual({ fullSuites: 0, slotWaitMs: 0 });
  });

  it.each([
    ["an older run", run([step({ slotWaitMs: 1000 })], {})],
    ["an older run that was resumed", run([step(), step({ testRuns: { full: 1 } })], {})],
    ["a run with a step that could not be recorded", run([step({ testRuns: { full: 1 } }), step({ testRunsMissing: true })])],
  ])("is not known for %s", (_name, s) => {
    expect(testCountsOf(s)).toBeUndefined();
    expect("tests" in userRun(s)).toBe(false);
    expect("tests" in adminRun(s)).toBe(false);
  });
});

describe("the lock waits of a step (#1499)", () => {
  const put = (d: string, name: string, text: string) => writeFileSync(join(d, name), text);

  it("gives undefined for a missing or empty folder", () => {
    expect(readLockWaits(join(tmp, "nope"))).toBeUndefined();
    expect(readLockWaits(folder())).toBeUndefined();
  });

  it("sums the records and ignores half-written ones", () => {
    const d = folder();
    put(d, "1-1.lockwait", "1500\n");
    put(d, "2-2.lockwait", "200\n");
    expect(readLockWaits(d)).toBe(1700);
    put(d, "3-3.lockwait.tmp", "10");
    expect(readLockWaits(d)).toBe(1700);
  });

  it.each(["15", "abc\n", "-5\n", "1.5\n", "0\n", "12345678901\n"])("skips the content %j", (text) => {
    const d = folder();
    put(d, "1-1.lockwait", text);
    expect(readLockWaits(d)).toBeUndefined();
    put(d, "2-2.lockwait", "200\n");
    expect(readLockWaits(d)).toBe(200);
  });

  it("skips a link and a big file", () => {
    const d = folder();
    put(d, "real", "900\n");
    symlinkSync(join(d, "real"), join(d, "4-4.lockwait"));
    put(d, "5-5.lockwait", "1".repeat(39) + "\n");
    expect(readLockWaits(d)).toBeUndefined();
  });

  it("keeps the records for a new try and removes them with removeLockWaits", () => {
    const d = folder();
    put(d, "1-1.lockwait", "300\n");
    put(d, "2-2.lockwait.tmp", "5");
    put(d, "test-runs", "full\n");
    put(d, "other.txt", "x");
    clearForNewTry(d);
    expect(readdirSync(d).sort()).toEqual(["1-1.lockwait", "test-runs"]);
    removeLockWaits(d);
    expect(readdirSync(d)).toEqual(["test-runs"]);
    expect(readLockWaits(d)).toBeUndefined();
    removeLockWaits(join(tmp, "nope")); // never throws
    expect(lockWaitLine(90_000)).toBe("waited 2 min for a lock");
  });
});
