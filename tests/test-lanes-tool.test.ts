import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { hangLine, keepJsonReport, keepJunit, laneSettings, laneSpawn, mergeLaneReports, mergeReports, planLanes, runLanes } from "../tools/test-lanes.mjs";

type Lane = { name: "main" | "large"; files: number; command: string; limitSec: number };
type Plan = { fallback?: string; lanes?: Lane[]; largeSlots?: number; notes?: string[] };
type Res = { code: number; lastLine: string; noLargeSlot?: boolean };

let tmp: string, data: string, work: string, runDir: string;
const put = (path: string, body = "") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};
const history = (id: string, times: Record<string, number>, vars: object = { github_repo: "Acme/App" }) => {
  put(join(data, "runs", id, "run.json"), JSON.stringify({ vars }));
  put(join(data, "runs", id, "test-times.json"), JSON.stringify({ version: 1, files: Object.entries(times).map(([file, time]) => ({ file, tests: 1, time, result: "passed" })) }));
};
const env = (more: Record<string, string> = {}) => ({ FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_TEST_REPORT_DIR: runDir, ...more });
const plan = (cmd: string, more: Record<string, string> = {}): Plan => planLanes({ cmd, env: env(more), runDir, root: work });
const files = (...names: string[]) => names.forEach((n) => put(join(work, n), "x"));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-lanes-"));
  data = join(tmp, "data");
  work = join(tmp, "work");
  runDir = join(data, "runs", "r9");
  mkdirSync(work);
  mkdirSync(runDir, { recursive: true });
  files("tests/big.test.ts", "tests/a.test.ts", "tests/b.test.ts");
  history("r1", { "tests/big.test.ts": 30, "tests/a.test.ts": 0.2, "tests/b.test.ts": 3 });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("laneSettings", () => {
  it("has safe defaults and names a bad value", () => {
    const s = laneSettings({});
    expect([s.on, s.largeSlots, s.limits, s.notes]).toEqual([true, 1, { small: 60, medium: 300, large: 900 }, []]);
    const bad = laneSettings({ FACTORY_VAR_TEST_LIMIT_LARGE_SEC: "abc", FACTORY_VAR_LARGE_TEST_SLOTS: "-1", FACTORY_VAR_TEST_LIMIT_SMALL_SEC: "86401", FACTORY_VAR_TEST_LANES: "maybe" });
    expect(bad.limits).toEqual({ small: 60, medium: 300, large: 900 });
    expect(bad.largeSlots).toBe(1);
    expect(bad.on).toBe(true);
    expect(bad.notes).toHaveLength(4);
    expect(bad.notes[0]).toContain("using yes");
    expect(laneSettings({ FACTORY_VAR_TEST_LANES: "no", FACTORY_VAR_LARGE_TEST_SLOTS: "0", FACTORY_VAR_TEST_LIMIT_MEDIUM_SEC: "0" })).toMatchObject({ on: false, largeSlots: 0, limits: { medium: 0 } });
  });
});

describe("planLanes", () => {
  it("makes lane main (all but the large files) and lane large, with limits from the sizes", () => {
    const p = plan("vitest run");
    expect(p.fallback).toBeUndefined();
    expect(p.lanes!.map((l) => l.name)).toEqual(["main", "large"]);
    expect(p.lanes![0]!.command).toContain("--exclude 'tests/big.test.ts'");
    expect(p.lanes![1]!.command).toMatch(/'tests\/big\.test\.ts'$/);
    // main: 1 small x 60 + (1 medium + 1 for new files) x 300; large: 1 x 900
    expect([p.lanes![0]!.limitSec, p.lanes![1]!.limitSec, p.lanes![0]!.files, p.lanes![1]!.files]).toEqual([660, 900, 2, 1]);
    expect(p.largeSlots).toBe(1);
  });

  it("works with npm test and a vitest script", () => {
    put(join(work, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const p = plan("npm test");
    expect(p.lanes![0]!.command).toMatch(/^npm test -- /);
    expect(p.lanes![1]!.command).toMatch(/^npm test -- /);
  });

  it("takes the limits from the settings; 0 is no limit", () => {
    const p = plan("vitest run", { FACTORY_VAR_TEST_LIMIT_SMALL_SEC: "10", FACTORY_VAR_TEST_LIMIT_MEDIUM_SEC: "20", FACTORY_VAR_TEST_LIMIT_LARGE_SEC: "0", FACTORY_VAR_LARGE_TEST_SLOTS: "3" });
    expect([p.lanes![0]!.limitSec, p.lanes![1]!.limitSec, p.largeSlots]).toEqual([50, 0, 3]);
    expect(plan("vitest run", { FACTORY_VAR_TEST_LIMIT_MEDIUM_SEC: "0" }).lanes![0]!.limitSec).toBe(0);
    expect(plan("vitest run", { FACTORY_VAR_TEST_LIMIT_LARGE_SEC: "abc" }).notes![0]).toContain("test_limit_large_sec");
  });

  it("takes a marker and a rule as large, and leaves out a large file that is gone", () => {
    put(join(work, "tests/a.test.ts"), "// test-size: large\n");
    put(join(work, "tests/e2e/c.test.ts"), "x");
    history("r2", { "tests/e2e/c.test.ts": 0.1, "tests/gone.test.ts": 50 });
    const p = plan("vitest run", { FACTORY_VAR_TEST_SIZE_RULES: "tests/e2e/** large" });
    expect(p.lanes![1]!.command).toContain("'tests/a.test.ts'");
    expect(p.lanes![1]!.command).toContain("'tests/e2e/c.test.ts'");
    expect(p.lanes![1]!.command).not.toContain("gone");
    expect(p.lanes![0]!.command).not.toContain("gone");
  });

  it("still plans the main lane when every known file is large, so a file never timed runs", () => {
    history("r3", { "tests/a.test.ts": 20, "tests/b.test.ts": 20 });
    history("r4", { "tests/a.test.ts": 20, "tests/b.test.ts": 20 });
    files("tests/new-failing.test.ts"); // never timed: not in any history, so it is medium and runs in the main lane
    const p = plan("vitest run");
    expect(p.lanes!.map((l) => l.name)).toEqual(["main", "large"]);
    expect(p.lanes![0]!.files).toBe(0); // "known" files: the new one is not in any history, and vitest runs it anyway
    // the main lane leaves out only the large files it knows; the new file is not excluded
    expect(p.lanes![0]!.command).toContain("tests/big.test.ts");
    expect(p.lanes![0]!.command).not.toContain("new-failing");
    expect(p.lanes![1]!.command).toContain("tests/a.test.ts");
  });

  it.each([
    ["test_lanes is no", "vitest run", { FACTORY_VAR_TEST_LANES: "no" }, "off (test_lanes is no)"],
    ["test_sizes is no", "vitest run", { FACTORY_VAR_TEST_SIZES: "no" }, "off (test_sizes is no)"],
    ["a daily check", "vitest run", { FACTORY_TEST_SLOT_STRICT: "1" }, "daily check"],
    ["a track file", "vitest run", { FACTORY_TEST_SLOT_TRACK_FILE: "/x" }, "daily check"],
    ["go", "go test ./...", {}, "is not vitest or jest"],
    ["maven", "mvn test", {}, "is not vitest or jest"],
    ["no report folder", "vitest run", { FACTORY_TEST_REPORT_DIR: "" }, "FACTORY_TEST_REPORT_DIR"],
    ["no large file", "vitest run", { FACTORY_VAR_TEST_SIZE_RULES: "tests/big.test.ts small" }, "no large test file"],
  ])("falls back: %s", (_n, cmd, more, text) => {
    const p = plan(cmd, more);
    expect(p.lanes).toBeUndefined();
    expect(p.fallback).toContain(text);
  });

  it("falls back without earlier times, and for jest with a config file", () => {
    rmSync(join(data, "runs", "r1"), { recursive: true });
    expect(plan("vitest run").fallback).toContain("no earlier test times");
    history("r1", { "tests/big.test.ts": 30, "tests/a.test.ts": 0.2 });
    put(join(work, "jest.config.js"), "module.exports = {};");
    expect(plan("jest").fallback).toContain("no command for all but the large files");
  });
});

describe("laneSpawn", () => {
  const where = { toolsDir: "/t", slotsDir: "/s", reportDir: "/r", largeSlots: 2, execPath: "node" };
  it("gives lane main no machine slot, its own report folder and its limit", () => {
    const s = laneSpawn({ name: "main", files: 2, command: "vitest run --exclude 'x'", limitSec: 660 }, where);
    expect(s.argv).toEqual(["node", "/t/test-env", "silence", "/t/test-slot", "/s", "sh", "-c", "vitest run --exclude 'x'"]);
    expect(s.env).toEqual({ FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_REPORT_DIR: "/r/test-lanes/main", FACTORY_TEST_SLOT_LIMIT_SEC: "660" });
    expect(laneSpawn({ name: "main", files: 2, command: "c", limitSec: 0 }, where).env.FACTORY_TEST_SLOT_LIMIT_SEC).toBeNull();
  });

  it("nests the large slot (strict, after the workspace slot) inside the outer test-slot", () => {
    const s = laneSpawn({ name: "large", files: 1, command: "c 'x'", limitSec: 900 }, where);
    expect(s.env).toEqual({ FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_REPORT_DIR: "/r/test-lanes/large", FACTORY_TEST_SLOT_KIND: null, FACTORY_TEST_SLOT_LIMIT_SEC: null });
    expect(s.argv.slice(0, 5)).toEqual(["node", "/t/test-env", "silence", "/t/test-slot", "/s"]);
    expect(s.argv.slice(5)).toEqual(["env", "FACTORY_VAR_TEST_SLOTS=2", "FACTORY_TEST_NICE=0", "FACTORY_WORKSPACE=", "FACTORY_TEST_SLOT_STRICT=1", "FACTORY_TEST_SLOT_LIMIT_SEC=900", "/t/test-slot", "/s/large", "sh", "-c", "c 'x'"]);
    expect(laneSpawn({ name: "large", files: 1, command: "c", limitSec: 0 }, where).argv.join(" ")).not.toContain("LIMIT_SEC");
  });
});

describe("mergeReports", () => {
  it("joins the results, adds the counts and fails when one lane failed", () => {
    const a = { numTotalTests: 3, numFailedTests: 0, startTime: 20, success: true, testResults: [{ name: "a" }] };
    const b = { numTotalTests: 2, numFailedTests: 1, startTime: 10, success: false, testResults: [{ name: "b" }] };
    expect(mergeReports([a, b])).toEqual({ numTotalTests: 5, numFailedTests: 1, startTime: 10, success: false, testResults: [{ name: "a" }, { name: "b" }] });
    expect(() => mergeReports([a, { nothing: 1 }])).toThrow();
  });
});

describe("hangLine", () => {
  it("knows the watchdog's line", () => {
    expect(hangLine("test-silence: stopped — no output for 20 min, twice")).toContain("twice");
    expect(hangLine("2 passed")).toBeUndefined();
  });
});

const lane = (name: "main" | "large"): Lane => ({ name, files: 1, command: `run ${name}`, limitSec: 0 });
const two: Plan = { lanes: [lane("main"), lane("large")], largeSlots: 1, notes: [] };
const harness = (results: Record<string, Res[] | Error>) => {
  const out: string[] = [];
  const calls: string[] = [];
  const spawnLane = async (l: Lane, slots: number): Promise<Res> => {
    calls.push(`${l.name}:${slots}`);
    const r = results[l.name];
    if (r instanceof Error) throw r;
    return r!.shift()!;
  };
  return { out, calls, opts: { spawnLane, write: (s: string) => out.push(s) } };
};
const ok: Res = { code: 0, lastLine: "done" };

describe("runLanes", () => {
  it("prints a line for each lane and passes when both pass", async () => {
    const h = harness({ main: [ok], large: [ok] });
    expect(await runLanes(two, h.opts)).toBe(0);
    expect(h.calls).toEqual(["main:1", "large:1"]);
    expect(h.out.filter((l) => l.startsWith("test lanes:"))).toEqual([
      "test lanes: small and medium files (1 known) — no machine test slot, limit none",
      "test lanes: large files (1) — large lane, at most 1 at once, limit none",
    ]);
  });

  it("takes the first code that is not 0, and runs the large lane after a failed main lane", async () => {
    const h = harness({ main: [{ code: 3, lastLine: "x" }], large: [{ code: 1, lastLine: "y" }] });
    expect(await runLanes(two, h.opts)).toBe(3);
    expect(h.calls).toEqual(["main:1", "large:1"]);
  });

  it("does not run the large lane after a hang, and prints the hang line last", async () => {
    const hang = "test-silence: stopped — no output for 20 min, twice";
    const h = harness({ main: [{ code: 1, lastLine: hang }], large: [] });
    expect(await runLanes(two, { ...h.opts, finish: () => ["a note"] })).toBe(1);
    expect(h.calls).toEqual(["main:1"]);
    expect(h.out.slice(-3)).toEqual(["test lanes: the large lane did not run — the other lane hung", "a note", hang]);
  });

  it("runs the large lane without a large slot when none could be taken (and says so)", async () => {
    const h = harness({ main: [ok], large: [{ code: 75, lastLine: "x", noLargeSlot: true }, ok] });
    expect(await runLanes(two, h.opts)).toBe(0);
    expect(h.calls).toEqual(["main:1", "large:1", "large:0"]);
    expect(h.out).toContain("test lanes: no large-lane slot came free — the large files run without one");
    // a 75 from the workspace limit (not the large slot) stays a failure
    const w = harness({ main: [ok], large: [{ code: 75, lastLine: "x" }] });
    expect(await runLanes(two, w.opts)).toBe(75);
    expect(w.calls).toEqual(["main:1", "large:1"]);
  });

  it("fails the step when the second lane cannot start, and asks for the full suite when the first cannot", async () => {
    const h = harness({ main: [ok], large: new Error("no") });
    expect(await runLanes(two, h.opts)).toBe(1);
    expect(h.out.join("\n")).toContain("the large lane could not start");
    const f = harness({ main: new Error("no"), large: [ok] });
    await expect(runLanes(two, f.opts)).rejects.toMatchObject({ notStarted: true });
    expect(f.calls).toEqual(["main:1"]);
  });

  it("never lets a report problem change the exit code", async () => {
    const h = harness({ main: [{ code: 4, lastLine: "" }], large: [ok] });
    const boom = () => {
      throw Object.assign(new Error("x"), { code: "EIO" });
    };
    expect(await runLanes(two, { ...h.opts, between: boom, finish: boom })).toBe(4);
    expect(h.out.join("\n")).toContain("could not be kept apart (EIO)");
    expect(h.out.join("\n")).toContain("could not be merged (EIO)");
  });

  it("stops between lanes when asked to, and that is a failure even when every lane so far passed", async () => {
    const h = harness({ main: [ok], large: [] });
    let n = 0;
    expect(await runLanes(two, { ...h.opts, stopped: () => (n++ > 0 ? 130 : 0) })).toBe(130);
    expect(h.calls).toEqual(["main:1"]);
    expect(h.out).toContain("test lanes: stopped before every lane ran");
  });

  it("an empty main lane (the runner found no file outside the large ones) counts as passed", async () => {
    const h = harness({ main: [{ code: 1, lastLine: "No test files found, exiting with code 1", noTests: true }], large: [ok] });
    expect(await runLanes(two, h.opts)).toBe(0);
    expect(h.out).toContain("test lanes: no test files are left for the main lane — only the large files ran");
  });

  it("an empty main lane with a real failure elsewhere keeps that failure", async () => {
    const h = harness({ main: [{ code: 1, lastLine: "x", noTests: true }], large: [{ code: 2, lastLine: "y" }] });
    expect(await runLanes(two, h.opts)).toBe(2);
  });
});

describe("the lane reports", () => {
  const laneReport = (name: string, body: unknown) => put(join(runDir, "test-lanes", name, "test-report.json"), JSON.stringify(body));
  const r = (n: string) => ({ numTotalTests: 1, success: true, testResults: [{ name: n }] });

  it("merges them into test-report.json", () => {
    laneReport("main", r("a"));
    laneReport("large", r("b"));
    expect(mergeLaneReports(runDir, ["main", "large"])).toEqual([]);
    const merged = JSON.parse(readFileSync(join(runDir, "test-report.json"), "utf8"));
    expect(merged.testResults.map((t: { name: string }) => t.name)).toEqual(["a", "b"]);
    expect(merged.numTotalTests).toBe(2);
    expect(existsSync(join(runDir, "test-report.json.tmp"))).toBe(false);
  });

  it("writes nothing when a lane has no usable report, and names the lane", () => {
    laneReport("main", r("a"));
    put(join(runDir, "test-lanes", "large", "test-report.json"), "{not json");
    const notes = mergeLaneReports(runDir, ["main", "large"]) as string[];
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("the large lane wrote no usable report");
    expect(existsSync(join(runDir, "test-report.json"))).toBe(false);
  });

  it("keeps the old file and says so when the write or the rename fails", () => {
    laneReport("main", r("a"));
    put(join(runDir, "test-report.json"), "old");
    const full = { writeFileSync: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); }, renameSync: () => {}, rmSync };
    expect((mergeLaneReports(runDir, ["main"], { disk: full }) as string[])[0]).toContain("ENOSPC");
    expect(readFileSync(join(runDir, "test-report.json"), "utf8")).toBe("old");
    const noRename = { writeFileSync, renameSync: () => { throw Object.assign(new Error("x"), { code: "EXDEV" }); }, rmSync };
    expect((mergeLaneReports(runDir, ["main"], { disk: noRename }) as string[])[0]).toContain("EXDEV");
    expect(readFileSync(join(runDir, "test-report.json"), "utf8")).toBe("old");
    expect(existsSync(join(runDir, "test-report.json.tmp"))).toBe(false);
  });

  it("moves a JSON report that a runner wrote to a fixed path into the lane's folder, and only a test report", () => {
    const marker = join(runDir, "tests.marker");
    put(marker);
    utimesSync(marker, 1000, 1000);
    const report = JSON.stringify({ success: true, testResults: [{ name: "a" }] });
    put(join(work, "test-report.json"), report); // a runner that ignores FACTORY_TEST_REPORT_DIR
    for (const lane of ["main", "large", "other"]) mkdirSync(join(runDir, "test-lanes", lane), { recursive: true });
    expect(keepJsonReport(work, marker, "main", runDir)).toBe(1);
    expect(existsSync(join(work, "test-report.json"))).toBe(false);
    expect(readFileSync(join(runDir, "test-lanes", "main", "test-report.json"), "utf8")).toBe(report);
    // the next lane writes the same fixed path: its report goes to its own folder
    put(join(work, "test-report.json"), JSON.stringify({ success: true, testResults: [{ name: "b" }] }));
    expect(keepJsonReport(work, marker, "large", runDir)).toBe(1);
    // a lane that already has its own report keeps it
    put(join(work, "test-report.json"), report);
    expect(keepJsonReport(work, marker, "large", runDir)).toBe(0);
    // a file that is not a test report stays where it is
    rmSync(join(work, "test-report.json"));
    put(join(work, "test-report.json"), JSON.stringify({ something: 1 }));
    expect(keepJsonReport(work, marker, "other", runDir)).toBe(0);
    expect(existsSync(join(work, "test-report.json"))).toBe(true);
  });

  it("renames the JUnit reports of a lane after the marker, so the next lane keeps its own", () => {
    const marker = join(runDir, "tests.marker");
    put(marker);
    utimesSync(marker, 1000, 1000);
    put(join(work, "junit.xml"), "main");
    put(join(work, "build/TEST-a.xml"), "main");
    put(join(work, "node_modules/x/junit.xml"), "no");
    put(join(work, "old/junit.xml"), "old");
    utimesSync(join(work, "old/junit.xml"), 10, 10);
    put(join(work, "other.xml"), "no");
    expect(keepJunit(work, marker, "main")).toBe(2);
    expect(existsSync(join(work, "junit.xml"))).toBe(false);
    expect(readFileSync(join(work, "junit-lane-main.xml"), "utf8")).toBe("main");
    expect(readFileSync(join(work, "build/TEST-a-lane-main.xml"), "utf8")).toBe("main");
    expect(existsSync(join(work, "node_modules/x/junit.xml"))).toBe(true);
    expect(existsSync(join(work, "old/junit.xml"))).toBe(true);
    put(join(work, "junit.xml"), "large"); // the next lane writes the same path
    expect(keepJunit(work, marker, "main")).toBe(1); // the renamed one is not renamed again
    expect(keepJunit(work, join(runDir, "no-marker"), "main")).toBe(0);
  });
});
