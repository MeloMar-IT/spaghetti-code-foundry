import { spawnSync } from "node:child_process";
import { chmodSync, existsSync,mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Vitest } from "vitest/node";
import { parse } from "yaml";
// @ts-expect-error -- plain JavaScript tool, no types
import { keepJunit } from "../tools/test-lanes.mjs";
// @ts-expect-error -- plain JavaScript tool, no types
import { findReport, fromJson, fromJunit, keep, summarize } from "../tools/test-times.mjs";
import { JUNIT_FILE, QuietJsonReporter, QuietJunitReporter, reportOptions } from "../vitest.config.js";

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
    expect(without.slice(0, -2).every((r) => typeof r === "string")).toBe(true);
    expect(without.at(-2)).toBeInstanceOf(QuietJsonReporter);
    expect(without.at(-1)).toBeInstanceOf(QuietJunitReporter);
    expect(JUNIT_FILE).toMatch(/(^|\/)junit[^/]*\.xml$/);
    expect(isAbsolute(JUNIT_FILE) || JUNIT_FILE.startsWith("..")).toBe(false);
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

describe("the JUnit report of a Foundry test run", () => {
  const fakeCtx = (log: () => void, formatError: () => { output: string } = () => ({ output: "AssertionError: boom" })): Vitest =>
    ({ config: { root: work }, logger: { log, warn: log, error: log, formatError }, getProjectByName: () => undefined }) as unknown as Vitest;
  const junitReporter = () => reportOptions({ FACTORY_TEST_REPORT_DIR: runDir }).reporters!.at(-1) as QuietJunitReporter;
  const failingFile = (name: string, suite: string, test: string) => {
    const t = { type: "test", name: test, mode: "run", result: { state: "fail", errors: [{ message: "boom" }], duration: 1 }, annotations: [], artifacts: [], benchmarks: [] };
    const passing = { type: "test", name: "works", mode: "run", result: { state: "pass", duration: 1 }, annotations: [], artifacts: [], benchmarks: [] };
    const s = { type: "suite", name: suite, mode: "run", result: { state: "fail" }, tasks: [t, passing] };
    return { task: { name, filepath: join(work, name), type: "suite", mode: "run", result: { state: "fail", duration: 2 }, tasks: [s] } } as never;
  };
  const baseline = () => spawnSync(process.execPath, [resolve("tools/baseline-tests"), "red", marker, runDir], {
    cwd: work, encoding: "utf8", timeout: 30_000,
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("FACTORY_BASE_"))),
  });

  it("is written into the work folder, prints nothing, and baseline-tests names the failing test", async () => {
    const log = vi.fn();
    const reporter = junitReporter();
    await reporter.onInit(fakeCtx(log));
    await reporter.onTestRunEnd([failingFile("tests/a.test.ts", "group", "fails")]);
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(join(work, JUNIT_FILE))).toBe(true);
    const r = baseline();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("tests/a.test.ts.group > fails");
    expect(r.stdout).not.toContain("could not be named");
  });

  it("does not fail the run when the report cannot be written", async () => {
    writeFileSync(join(work, ".test-reports"), "");
    const log = vi.fn();
    const reporter = junitReporter();
    await reporter.onInit(fakeCtx(log));
    await reporter.onTestRunEnd([failingFile("tests/a.test.ts", "group", "fails")]);
    expect(log).not.toHaveBeenCalled();
  });

  it("leaves no file behind when the report fails halfway", async () => {
    const reporter = junitReporter();
    await reporter.onInit(fakeCtx(vi.fn(), () => { throw new Error("cannot format"); }));
    await reporter.onTestRunEnd([failingFile("tests/a.test.ts", "group", "fails")]);
    expect(existsSync(join(work, JUNIT_FILE))).toBe(false);
  });

  const junitOf = (file: string, test: string) =>
    `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests" tests="1" failures="1" errors="0" time="1">\n<testsuite name="${file}" tests="1" failures="1" errors="0" skipped="0" time="1">\n<testcase classname="${file}" name="${test}" time="1">\n<failure message="boom">boom</failure>\n</testcase>\n</testsuite>\n</testsuites>\n`;

  it("keeps the failures of both lanes readable", () => {
    mkdirSync(join(work, ".test-reports"));
    writeFileSync(join(work, ".test-reports", "junit.xml"), junitOf("tests/a.test.ts", "one"));
    expect(keepJunit(work, marker, "main")).toBe(1);
    expect(existsSync(join(work, ".test-reports", "junit-lane-main.xml"))).toBe(true);
    writeFileSync(join(work, ".test-reports", "junit.xml"), junitOf("tests/b.test.ts", "two"));
    const r = baseline();
    expect(r.stdout).toContain("tests/a.test.ts.one");
    expect(r.stdout).toContain("tests/b.test.ts.two");
  });

  it.each(["junit.xml", "junit-lane-main.xml", "junit-github.xml"])("is ignored by git: %s", (name) => {
    const r = spawnSync("git", ["check-ignore", "-q", "--", `.test-reports/${name}`], { cwd: resolve("."), timeout: 10_000 });
    expect(r.status).toBe(0);
  });
});

// The real chain: one vitest run of a failing file through the repository's reporter config, then the readers.
// test-budget: the single vitest run (a few seconds) is the cost; every other case reads files.
describe("the JUnit report of a real vitest run", () => {
  const cleanEnv = (drop: (key: string) => boolean) => Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop(k)));
  let dir: string;
  let chain: { status: number | null; out: string; reportExists: boolean; before: string; kept: number; after: string };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "junit-chain-"));
    const work = join(dir, "work");
    const run = join(dir, "run");
    mkdirSync(join(work, "tests"), { recursive: true });
    mkdirSync(run, { recursive: true });
    const mark = join(run, "tests.marker");
    writeFileSync(mark, "");
    age(mark, 10);
    // The repository's own reporter setting, read from the environment of the run.
    writeFileSync(join(work, "vitest.config.mjs"), `import { reportOptions } from ${JSON.stringify(resolve("vitest.config.ts"))};\nexport default { test: { globals: true, include: ["tests/*.test.js"], ...reportOptions(process.env) } };\n`);
    writeFileSync(join(work, "tests", "a.test.js"), 'describe("group", () => {\n  it("fails", () => { expect(1).toBe(2); });\n  it("works", () => { expect(1).toBe(1); });\n});\n');
    const red = () => spawnSync(process.execPath, [resolve("tools/baseline-tests"), "red", mark, run], {
      cwd: work, encoding: "utf8", timeout: 30_000, env: cleanEnv((k) => k.startsWith("FACTORY_BASE_")),
    });
    const vitest = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", "--root", work, "--config", join(work, "vitest.config.mjs")], {
      cwd: work, encoding: "utf8", timeout: 60_000, env: { ...cleanEnv((k) => k.startsWith("VITEST")), FACTORY_TEST_REPORT_DIR: run },
    });
    const reportExists = existsSync(join(work, JUNIT_FILE));
    const before = red().stdout;
    // The second lane: its failures are kept under their own name, and the main lane's report is still read.
    const kept = keepJunit(work, mark, "main");
    writeFileSync(join(work, ".test-reports", "junit.xml"), '<testsuites><testsuite name="tests/b.test.ts" tests="1" failures="1" errors="0" skipped="0" time="1"><testcase classname="tests/b.test.ts" name="two" time="1"><failure message="boom">boom</failure></testcase></testsuite></testsuites>\n');
    chain = { status: vitest.status, out: vitest.stdout + vitest.stderr, reportExists, before, kept, after: red().stdout };
  }, 90_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes the report into the work folder, and prints no JUnit line", () => {
    expect(chain.status).toBe(1);
    expect(chain.reportExists).toBe(true);
    expect(chain.out).not.toContain("JUNIT report written");
  });

  it("baseline-tests names the failing test of the real run", () => {
    expect(chain.before).toContain("tests/a.test.js.group > fails");
    expect(chain.before).not.toContain("could not be named");
  });

  it("keeps the failures of both lanes readable", () => {
    expect(chain.kept).toBe(1);
    expect(chain.after).toContain("tests/a.test.js.group > fails");
    expect(chain.after).toContain("tests/b.test.ts.two");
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
