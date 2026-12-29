import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { adminRun, testCountsOf, userRun } from "../src/server/user-view.js";
import { clearForNewTry, isTestRunMarker, lockWaitLine, readLockWaits, readTestRuns, removeLockWaits, removeTestRuns, TEST_RUNS_LEGACY_CONTENT, TEST_RUNS_PENDING_NAME,unrecordedTestRuns } from "../src/steps/slot-waits.js";

const tool = resolve("tools/test-slot");
let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "test-counts-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const folder = () => mkdtempSync(join(tmp, "d-"));
const ownMarkers = (dir: string) => readdirSync(dir).filter((n) => TEST_RUNS_PENDING_NAME.test(n));

const slotEnv = (records: string, extra: Record<string, string>) => ({
  ...process.env, FACTORY_IN_TEST_SLOT: "", FACTORY_TEST_SLOT_KIND: "", FACTORY_TEST_SLOT_AGENT: "", FACTORY_TEST_SLOT_TRACK_FILE: "",
  FACTORY_WORKSPACE: "", FACTORY_TEST_SLOT_WAIT_DIR: records, FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0",
  FACTORY_TEST_SLOT_STRICT: "", ...extra,
});

describe("tools/test-slot: the record of test runs (test-runs)", () => {
  /** Runs test-slot with a record folder, as if not inside another test-slot. */
  const go = (extra: Record<string, string>, command: string[] = ["true"], o: { slots?: string; records?: string } = {}) => {
    const records = o.records ?? folder();
    const r = spawnSync(tool, [o.slots ?? folder(), ...command], { env: slotEnv(records, extra), encoding: "utf8" });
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
    expect(ownMarkers(records)).toHaveLength(1);
    // the old name too, a file: what an older Foundry reads and keeps after a rollback
    expect(lstatSync(join(records, "test-runs.pending")).isFile()).toBe(true);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("does not run the command when the pending record cannot be written", () => {
    const blocker = join(tmp, "file");
    writeFileSync(blocker, "");
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", `touch "${ran}"`], { records: join(blocker, "sub") });
    expect(r.status).toBe(75);
    expect(existsSync(ran)).toBe(false);
  });

  it("leaves only the old name, which says nothing, behind a command that started and finished", () => {
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"]);
    expect(r.text).toBe("full\n");
    expect(readdirSync(r.records).sort()).toEqual(["test-runs", "test-runs.pending"]);
    expect(readFileSync(join(r.records, "test-runs.pending"), "utf8")).toBe(TEST_RUNS_LEGACY_CONTENT);
    expect(readTestRuns(r.records)).toEqual({ full: 1 });
  });

  it("keeps a pending record left by an earlier command as not known (#1660)", () => {
    const records = folder();
    writeFileSync(join(records, "test-runs.pending"), "below\n");
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(readFileSync(join(records, "test-runs"), "utf8")).toBe("full\n");
    expect(existsSync(join(records, "test-runs.missing"))).toBe(false);
    expect(readFileSync(join(records, "test-runs.pending"), "utf8")).toBe("below\n");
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

  it("runs next to an old pending record even when test-runs.missing cannot be written", () => {
    const records = folder();
    writeFileSync(join(records, "test-runs.pending"), "below\n");
    mkdirSync(join(records, "test-runs.missing"));
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", `touch "${ran}"`], { records });
    expect(r.status).toBe(0);
    expect(existsSync(ran)).toBe(true);
    expect(readFileSync(join(records, "test-runs.pending"), "utf8")).toBe("below\n");
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("leaves the pending record of a command running at the same time alone (#1664)", () => {
    const records = folder();
    const other = join(records, "test-runs.1-99999.pending");
    writeFileSync(other, "full\n");
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records })).toMatchObject({ status: 0, text: "full\n" });
    expect(readFileSync(other, "utf8")).toBe("full\n");
    expect(readdirSync(records).sort()).toEqual(["test-runs", "test-runs.1-99999.pending", "test-runs.pending"]);
    expect(readTestRuns(records)).toBeUndefined();
    rmSync(other);
    expect(readTestRuns(records)).toEqual({ full: 1 });
  });

  it("keeps no own file behind a command that cannot start, and counts nothing (#1664)", () => {
    const r = go({ FACTORY_TEST_SLOT_KIND: "full", FACTORY_TEST_NICE: "0" }, ["no-such-command-xyz"]);
    expect(r.status).toBe(127);
    expect(readdirSync(r.records)).toEqual(["test-runs.pending"]);
    expect(readTestRuns(r.records)).toEqual({});
  });

  // Real test-slot processes with one fs call replaced, to make a moment that cannot be timed from outside.
  const patched = (name: string, body: string): Record<string, string> => {
    const file = join(tmp, `${name}.mjs`);
    writeFileSync(file, `import fs from "node:fs";\nimport { syncBuiltinESMExports } from "node:module";\n${body}\nsyncBuiltinESMExports();\n`);
    return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` };
  };
  /** Dies (SIGKILL) after the command started and before its line is in. */
  const dies = () => patched("dies", `const append = fs.appendFileSync;
fs.appendFileSync = (file, ...rest) => (String(file).endsWith("test-runs") ? process.kill(process.pid, "SIGKILL") : append(file, ...rest));`);

  it("is not known, also to an older reader, after test-slot dies before the line is in, next to a clean command (#1664)", () => {
    const records = folder();
    expect(go({ FACTORY_TEST_SLOT_KIND: "full", ...dies() }, ["true"], { records }).status).toBeNull();
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).text).toBe("full\n");
    clearForNewTry(records);
    // an older Foundry goes by this name only, and keeps it
    expect(lstatSync(join(records, "test-runs.pending")).isFile()).toBe(true);
    expect(ownMarkers(records)).toHaveLength(1);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("keeps the evidence of a command that dies while others run at the same time (#1664)", async () => {
    const records = folder();
    const run = (extra: Record<string, string>) =>
      new Promise<number | null>((done, failed) => {
        const child = spawn(tool, [folder(), "true"], { env: slotEnv(records, { FACTORY_TEST_SLOT_KIND: "full", ...extra }), stdio: "ignore" });
        child.on("error", failed);
        child.on("exit", (code) => done(code));
      });
    expect(await Promise.all([run({}), run(dies()), run({}), run({})])).toEqual([0, null, 0, 0]);
    expect(readFileSync(join(records, "test-runs"), "utf8")).toBe("full\n".repeat(3));
    expect(lstatSync(join(records, "test-runs.pending")).isFile()).toBe(true);
    expect(ownMarkers(records)).toHaveLength(1);
    expect(readTestRuns(records)).toBeUndefined();
  });

  it("does not run the command when the old name cannot be made, as on a full disk (#1664)", () => {
    const full = patched("full", `const write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  if (String(file).endsWith(".pending.tmp")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  return write(file, ...rest);
};`);
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full", ...full }, ["sh", "-c", `touch "${ran}"`]);
    expect(r.status).toBe(75);
    expect(existsSync(ran)).toBe(false);
    expect(readdirSync(r.records)).toEqual([]);
  });

  it("keeps the pending record an older version makes while the old name is being published (#1664)", () => {
    // the older command writes its record just before the new name is put in place, then dies
    const older = patched("older", `for (const name of ["linkSync", "renameSync"]) {
  const publish = fs[name];
  fs[name] = (from, to) => {
    if (String(to).endsWith("test-runs.pending")) fs.writeFileSync(to, "full\\n");
    return publish(from, to);
  };
}`);
    const r = go({ FACTORY_TEST_SLOT_KIND: "full", ...older }, ["true"]);
    expect(r).toMatchObject({ status: 0, text: "full\n" });
    expect(readFileSync(join(r.records, "test-runs.pending"), "utf8")).toBe("full\n");
    expect(readdirSync(r.records).sort()).toEqual(["test-runs", "test-runs.pending"]);
    expect(readTestRuns(r.records)).toBeUndefined();
  });

  it("makes the old name also where there are no hard links (#1664)", () => {
    const noLinks = patched("nolinks", `fs.linkSync = () => {
  throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
};`);
    const r = go({ FACTORY_TEST_SLOT_KIND: "full", ...noLinks }, ["true"]);
    expect(r).toMatchObject({ status: 0, text: "full\n" });
    expect(readFileSync(join(r.records, "test-runs.pending"), "utf8")).toBe(TEST_RUNS_LEGACY_CONTENT);
    expect(readTestRuns(r.records)).toEqual({ full: 1 });
  });

  it("does not run the command when something that is no file has the old name (#1664)", () => {
    const records = folder();
    mkdirSync(join(records, "test-runs.pending")); // an older cleanup would remove it
    const ran = join(tmp, "ran");
    const r = go({ FACTORY_TEST_SLOT_KIND: "full" }, ["sh", "-c", `touch "${ran}"`], { records });
    expect(r.status).toBe(75);
    expect(existsSync(ran)).toBe(false);
  });

  it("keeps its own pending record when a command at the same time finishes cleanly (#1664)", () => {
    const records = folder();
    const other = join(records, "test-runs.1-99999.pending");
    writeFileSync(other, "full\n");
    mkdirSync(join(records, "test-runs"));
    mkdirSync(join(records, "test-runs.missing"));
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(ownMarkers(records)).toHaveLength(2);
    rmSync(other);
    rmSync(join(records, "test-runs"), { recursive: true });
    rmSync(join(records, "test-runs.missing"), { recursive: true });
    expect(go({ FACTORY_TEST_SLOT_KIND: "full" }, ["true"], { records }).status).toBe(0);
    expect(ownMarkers(records)).toHaveLength(1);
    expect(readTestRuns(records)).toBeUndefined();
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

  it.each([["test-runs.5-6.pending", true], ["test-runs.x.pending", false]])("a folder holding only %s: %j (#1664)", (name, unknown) => {
    const runDir = folder();
    mkdirSync(join(runDir, "slot-waits", "002-x"), { recursive: true });
    writeFileSync(join(runDir, "slot-waits", "002-x", name), "full\n");
    expect(unrecordedTestRuns(runDir, [])).toBe(unknown);
  });

  it("passes over the old name that test-slot itself makes, but not one an older version left (#1664)", () => {
    const runDir = folder();
    mkdirSync(join(runDir, "slot-waits", "002-x"), { recursive: true });
    const file = join(runDir, "slot-waits", "002-x", "test-runs.pending");
    writeFileSync(file, TEST_RUNS_LEGACY_CONTENT);
    expect(unrecordedTestRuns(runDir, [])).toBe(false);
    writeFileSync(file, "");
    expect(unrecordedTestRuns(runDir, [])).toBe(true);
  });

  it("finds no records where there is no folder", () => {
    const runDir = folder();
    expect(unrecordedTestRuns(runDir, [])).toBe(false);
    mkdirSync(join(runDir, "slot-waits"));
    writeFileSync(join(runDir, "slot-waits", "stray"), "");
    expect(unrecordedTestRuns(runDir, [])).toBe(false);
  });

  it("is not known when a folder cannot be looked into", () => {
    const runDir = folder();
    mkdirSync(join(runDir, "slot-waits"));
    symlinkSync("loop", join(runDir, "slot-waits", "loop")); // listing it fails with ELOOP, also as root
    expect(unrecordedTestRuns(runDir, [])).toBe(true);
    expect(unrecordedTestRuns(runDir, ["/r/logs/loop.log"])).toBe(false);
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

  it("counts `over` and treats a writer's own .missing marker as not known (#2015)", () => {
    const d = folder();
    writeFileSync(join(d, "test-runs"), "alone\nover\nalone\nover \nnew-word\n");
    expect(readTestRuns(d)).toEqual({ alone: 2, over: 1 });
    writeFileSync(join(d, "test-runs.over-123-456.missing"), "");
    expect(isTestRunMarker("test-runs.over-123-456.missing")).toBe(true);
    expect(readTestRuns(d)).toBeUndefined();
    removeTestRuns(d);
    expect(readdirSync(d)).toEqual([]);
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

  it.each([
    ["test-runs.pending", true], ["test-runs.missing", true], ["test-runs.17-42.pending", true],
    ["test-runs", false], ["test-runs.pending.x", false], ["xtest-runs.1-2.pending", false], ["test-runs.-1.pending", false],
    ["test-runs.x.pending", false], ["test-runs.1-2.pending.tmp", false],
  ])("%s is a marker: %j (#1664)", (name, marker) => {
    const d = folder();
    writeFileSync(join(d, "test-runs"), "full\n");
    if (name !== "test-runs") writeFileSync(join(d, name), "");
    expect(isTestRunMarker(name)).toBe(marker);
    expect(readTestRuns(d)).toEqual(marker ? undefined : { full: 1 });
  });

  it("keeps a command's pending record for a new try and removes it with the records (#1664)", () => {
    const d = folder();
    for (const n of ["test-runs", "test-runs.missing", "test-runs.pending", "test-runs.1-2.pending", "1-1.leftovers", "junk"]) writeFileSync(join(d, n), "");
    clearForNewTry(d);
    expect(readdirSync(d).sort()).toEqual(["1-1.leftovers", "test-runs", "test-runs.1-2.pending", "test-runs.missing", "test-runs.pending"]);
    removeTestRuns(d);
    expect(readdirSync(d)).toEqual(["1-1.leftovers"]);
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
