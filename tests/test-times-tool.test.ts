import { spawnSync } from "node:child_process";
import { chmodSync, existsSync,mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
// @ts-expect-error -- plain JavaScript tool, no types
import { findReport, fromJson, fromJunit, keep, summarize } from "../tools/test-times.mjs";
import { QuietJsonReporter, reportOptions } from "../vitest.config.js";

type Entry = { file: string; tests: number; time: number; result: string };
const fixture = (name: string) => resolve("tests/fixtures/test-times", name);
const text = (name: string) => readFileSync(fixture(name), "utf8");
const json = (name: string) => JSON.parse(text(name)) as unknown;
const entry = (file: string, tests: number, time: number, result: string): Entry => ({ file, tests, time, result });

let tmp: string, work: string, runDir: string, marker: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-times-"));
  work = join(tmp, "work");
  runDir = join(tmp, "data", "runs", "r1");
  mkdirSync(work);
  mkdirSync(runDir, { recursive: true });
  marker = join(runDir, "tests.marker");
  writeFileSync(marker, "");
  age(marker, 10);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const age = (file: string, seconds: number) => utimesSync(file, new Date(Date.now() - seconds * 1000), new Date(Date.now() - seconds * 1000));
const put = (path: string, body: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
};
const times = () => JSON.parse(readFileSync(join(runDir, "test-times.json"), "utf8")) as { version: number; source: string; total: unknown; files: Entry[] };

describe("fromJson", () => {
  it("reads a vitest report: relative paths under the working folder, times and results", () => {
    expect(fromJson(json("vitest-report.json"), "/work/repo")).toEqual([
      entry("tests/fast.test.ts", 2, 0.25, "passed"),
      entry("tests/slow.test.ts", 2, 3, "failed"),
      entry("/elsewhere/off.test.ts", 1, 0, "skipped"),
    ]);
  });

  it("takes a jest time from perfStats, else from the test durations", () => {
    expect(fromJson(json("jest-results.json"), work)).toEqual([entry("src/a.test.js", 1, 2.5, "passed"), entry("src/b.test.js", 2, 0.3, "passed")]);
  });

  it("gives one entry to a file that several test projects ran: tests and times added, worst result kept", () => {
    expect(fromJson(json("vitest-projects.json"), "/work/repo")).toEqual([
      entry("tests/shared.test.ts", 3, 0.75, "failed"),
      entry("tests/other.test.ts", 1, 0.1, "passed"),
    ]);
  });

  it("knows what is not a report, and never gives a negative time", () => {
    for (const other of [{}, [], null, { testResults: "x" }, { testResults: [{}] }]) expect(fromJson(other, work)).toBeUndefined();
    const odd = { testResults: [{ name: "a", status: "failed", startTime: 9, endTime: 1, assertionResults: [{ duration: -5 }] }, { name: "b" }] };
    expect(fromJson(odd, work)).toEqual([entry("a", 1, 0, "failed"), entry("b", 0, 0, "skipped")]);
  });
});

describe("fromJunit", () => {
  it("reads a Gradle report as one file, and nothing from its test output", () => {
    expect(fromJunit([text("TEST-com.acme.FooTest.xml")], work)).toEqual([entry("com.acme.FooTest", 3, 2.5, "failed")]);
  });

  it("groups pytest cases by their file", () => {
    expect(fromJunit([text("junit-pytest.xml")], work)).toEqual([
      entry("tests/test_a.py", 2, 0.75, "failed"),
      entry("tests/test_b.py", 1, 3, "passed"),
      entry("tests/test_c.py", 1, 0, "skipped"),
    ]);
  });

  it("finds the files of a default pytest report from the class names; an unknown one keeps its class name", () => {
    for (const f of ["test_a.py", "test_b.py", "test_broken.py"]) put(join(work, "tests", f), "");
    expect(fromJunit([text("junit-pytest-default.xml")], work)).toEqual([
      entry("tests/test_a.py", 2, 0.75, "failed"),
      entry("tests/test_b.py", 1, 1, "passed"),
      entry("gone.test_z.TestZ", 1, 0.125, "passed"),
      entry("tests/test_broken.py", 1, 0, "failed"),
    ]);
    // Without the files the class names still keep the modules apart.
    expect((fromJunit([text("junit-pytest-default.xml")], tmp) as Entry[]).map((e) => e.file)).toEqual(["tests.test_a", "tests.test_a.TestInside", "tests.test_b", "gone.test_z.TestZ", "tests.test_broken"]);
  });

  it("adds the same name of two reports together, decodes entities and takes the case times without a suite time", () => {
    const one = '<testsuite name="A &amp; B"><testcase name="x" time="1"/></testsuite>';
    const two = '<testsuite name="A &amp; B" tests="2" errors="1" time="2"/>';
    expect(fromJunit([one, two], work)).toEqual([entry("A & B", 3, 3, "failed")]);
  });

  it("does not count a suite that only holds other suites", () => {
    const nested = '<testsuites><testsuite name="all" tests="1" time="5"><testsuite name="in" tests="1" time="5"><testcase name="x"/></testsuite></testsuite></testsuites>';
    expect(fromJunit([nested], work)).toEqual([entry("in", 1, 5, "passed")]);
    expect(fromJunit(["<testsuite", "not xml", '<testsuite name="pytest" tests="0"/>'], work)).toEqual([]);
  });
});

describe("summarize", () => {
  it("puts the slowest first and adds up the total", () => {
    const s = summarize([entry("a", 1, 0.1, "passed"), entry("b", 2, 0.2, "skipped")], "json", new Date(0));
    expect(s).toEqual({ version: 1, source: "json", at: "1970-01-01T00:00:00.000Z", total: { files: 2, tests: 3, time: 0.3, result: "passed" }, files: [entry("b", 2, 0.2, "skipped"), entry("a", 1, 0.1, "passed")] });
    expect(summarize([entry("a", 1, 1, "passed"), entry("b", 1, 1, "failed")], "json").total.result).toBe("failed");
    expect(summarize([entry("a", 1, 1, "skipped")], "junit").total.result).toBe("skipped");
  });
});

describe("findReport and keep", () => {
  const own = () => join(runDir, "test-report.json");

  it("prefers the report in the run folder", () => {
    put(own(), text("vitest-report.json"));
    put(join(work, "junit.xml"), text("junit-pytest.xml"));
    expect(findReport(marker, runDir, work)).toEqual({ source: "json", files: [own()] });
  });

  it("finds JUnit reports in subfolders, not in node_modules, before a JSON report in the working folder", () => {
    put(join(work, "build", "test-results", "TEST-a.xml"), text("TEST-com.acme.FooTest.xml"));
    put(join(work, "node_modules", "x", "junit.xml"), "<testsuite/>");
    put(join(work, "test-results.json"), text("jest-results.json"));
    expect(findReport(marker, runDir, work)).toEqual({ source: "junit", files: [join(work, "build", "test-results", "TEST-a.xml")] });
  });

  it("uses the newest test report JSON of the working folder when there is nothing else", () => {
    put(join(work, "jest-results.json"), text("jest-results.json"));
    put(join(work, "vitest-report.json"), '{"something":"else"}');
    age(join(work, "jest-results.json"), 5);
    put(join(work, "package.json"), "{}");
    expect(keep(marker, runDir, work)).toEqual({ written: true });
    expect(times().files.map((f) => f.file)).toEqual(["src/a.test.js", "src/b.test.js"]);
  });

  it("ignores reports from before the tests, and writes nothing without a report", () => {
    for (const f of [own(), join(work, "junit.xml"), join(work, "test-report.json")]) {
      put(f, text("vitest-report.json"));
      age(f, 60);
    }
    expect(findReport(marker, runDir, work)).toBeUndefined();
    expect(keep(marker, runDir, work)).toEqual({ written: false });
    expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
  });

  it("writes the times of a report", () => {
    put(own(), text("vitest-report.json"));
    expect(keep(marker, runDir, "/work/repo")).toEqual({ written: true });
    expect(times()).toMatchObject({ version: 1, source: "json", total: { files: 3, tests: 5, time: 3.25, result: "failed" } });
    expect(times().files[0]).toEqual(entry("tests/slow.test.ts", 2, 3, "failed"));
  });

  it.each([
    ["no report", undefined],
    ["an unreadable report", "{"],
    ["JSON that is not a report", "{}"],
  ])("a later test run with %s leaves no times of the earlier one", (_name, body) => {
    put(own(), text("vitest-report.json"));
    expect(keep(marker, runDir, "/work/repo")).toEqual({ written: true });
    age(own(), 60);
    if (body !== undefined) put(own(), body);
    keep(marker, runDir, work);
    expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
  });

  it.each([
    ["broken JSON", "test-report.json", "{"],
    ["other JSON", "test-report.json", "{}"],
    ["broken XML", "junit.xml", "<testsuite"],
  ])("writes nothing for %s", (_name, file, body) => {
    put(join(file === "junit.xml" ? work : runDir, file), body);
    expect(keep(marker, runDir, work)).toEqual({ written: false, error: "not a test report" });
    expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
    expect(existsSync(join(runDir, "test-times.json.tmp"))).toBe(false);
  });

  it("the command line prints one line for a broken report and exits 0; bad usage exits 2", () => {
    put(own(), "{ secret text");
    const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("tools/test-times.mjs"), ...args], { cwd: work, encoding: "utf8" });
    const r = cli(marker, runDir);
    expect([r.status, r.stdout]).toEqual([0, "test-times: the report could not be read (not a test report)\n"]);
    expect(cli().status).toBe(2);
  });
});

describe("the vitest report setting", () => {
  it("changes nothing without the variable, and keeps the usual reporters with it", () => {
    expect(reportOptions({})).toEqual({});
    const without = reportOptions({ FACTORY_TEST_REPORT_DIR: runDir }).reporters!;
    expect(without.slice(0, -1).every((r) => typeof r === "string")).toBe(true);
    expect(without.at(-1)).toBeInstanceOf(QuietJsonReporter);
  });

  const run = async (outputFile: string) => {
    const log = vi.fn();
    const reporter = new QuietJsonReporter({ outputFile });
    reporter.onInit({ config: { root: work, passWithNoTests: true }, snapshot: { summary: {} }, logger: { log, warn: log } } as never);
    await reporter.onTestRunEnd([]);
    return log;
  };

  it("writes the report without printing anything", async () => {
    const file = join(runDir, "test-report.json");
    expect(await run(file)).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ testResults: [] });
  });

  it("does not fail the run when the report cannot be written", async () => {
    writeFileSync(join(runDir, "a-file"), "");
    expect(await run(join(runDir, "a-file", "test-report.json"))).not.toHaveBeenCalled();
  });
});

describe("the test steps", () => {
  const stepOf = (file: string, id: string) => (parse(readFileSync(resolve(file), "utf8")) as { steps: { id: string; run: string }[] }).steps.find((s) => s.id === id)!.run;
  const sh = (run: string, testCmd: string) =>
    spawnSync("sh", ["-c", run.replaceAll("{{run.dir}}", runDir)], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "", FACTORY_TOOLS: resolve("tools"), FACTORY_RUN_ID: "r1", FACTORY_VAR_TEST_CMD: testCmd, FIXTURE: fixture("vitest-report.json"),
        FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_NICE: "0", FACTORY_ENV_STOP_FILE: join(runDir, "stop.txt"),
        FACTORY_DOCKER_BIN: "/nonexistent-docker", FACTORY_DOCKER_PLATFORM: "linux",
      },
    });
  const failing = 'cp "$FIXTURE" "$FACTORY_TEST_REPORT_DIR/test-report.json"; exit 3';

  it("a failing generated step keeps its exit code and still keeps the times", () => {
    const r = sh(stepOf("flows/issue-gitflow.yaml", "run_tests"), failing);
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(times().files).toHaveLength(3);
    expect(r.stdout).not.toContain("test-times:");
    expect(r.stdout).not.toContain("test-sizes:");
    expect(times()).toMatchObject({ sizes: { medium: { files: 3 } }, files: [{ size: "medium" }, { size: "medium" }, { size: "medium" }] });
    expect(existsSync(join(runDir, "test-sizes.json"))).toBe(true);
  });

  // The step removes the old file itself: without Docker, or without node, it can end before the tool runs.
  it("every test step removes the times of an earlier one before its tests run", () => {
    const check = 'test ! -e "$FACTORY_TEST_REPORT_DIR/test-times.json" && test ! -e "$FACTORY_TEST_REPORT_DIR/test-sizes.json"';
    for (const file of ["flows/issue-gitflow.yaml", "blocks/run-tests.yaml"]) {
      put(join(runDir, "test-times.json"), "old");
      put(join(runDir, "test-sizes.json"), "old");
      const r = sh(stepOf(file, "run_tests"), check);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
    }
  });

  // A step with no test command ends before it runs anything: the times of an earlier step must not survive it.
  it.each(["flows/issue-gitflow.yaml", "blocks/run-tests.yaml"])("%s leaves no earlier times when it finds no test command", (file) => {
    put(join(runDir, "test-times.json"), "old");
    put(join(runDir, "test-sizes.json"), "old");
    const r = sh(stepOf(file, "run_tests"), "");
    expect(r.stdout + r.stderr).toMatch(/no test command found/);
    expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
    expect(existsSync(join(runDir, "test-sizes.json"))).toBe(false);
  });

  it("keeps the times when the tests that failed last time still fail and the step ends early", () => {
    writeFileSync(join(runDir, "failed-tests.txt"), "tests/slow.test.ts\ttwo\n");
    put(join(work, "tests", "slow.test.ts"), "");
    put(join(work, "package.json"), '{"scripts":{"test":"vitest run"}}');
    // A stand-in for npx and vitest: it writes the report, names the failing test and fails.
    put(join(work, "bin", "npx"), `#!/bin/sh\ncp "$FIXTURE" "$FACTORY_TEST_REPORT_DIR/test-report.json"\necho " FAIL  tests/slow.test.ts > two"\nexit 1\n`);
    chmodSync(join(work, "bin", "npx"), 0o755);
    const run = `PATH="${join(work, "bin")}:$PATH"\n${stepOf("flows/issue-gitflow.yaml", "run_tests")}`;
    const r = sh(run, "npx vitest run");
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain("the whole suite did not run");
    expect(times().total).toMatchObject({ files: 3, result: "failed" });
  });

  it("a broken report does not change a passing run of the run-tests block", () => {
    const r = sh(stepOf("blocks/run-tests.yaml", "run_tests"), 'echo "{" > "$FACTORY_TEST_REPORT_DIR/test-report.json"');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("test-times: the report could not be read");
    expect(existsSync(join(runDir, "test-times.json"))).toBe(false);
  });
});
