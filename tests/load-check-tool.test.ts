import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error plain JavaScript without types
const tool = await import("../tools/load-check.mjs");
const { aloneResult, busyStop, failuresFromJson, failuresFromJunit, judge, snapshot, TIMEOUT, waitCalm } = tool;

let tmp: string, root: string, runDir: string, marker: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "load-check-"));
  root = join(tmp, "work"); runDir = join(tmp, "run"); marker = join(runDir, "tests.marker");
  mkdirSync(root); mkdirSync(runDir);
  writeFileSync(marker, "");
  utimesSync(marker, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const log = (...lines: string[]) => writeFileSync(join(runDir, "tests.log"), `${lines.join("\n")}\n`);
const report = (suites: unknown[]) => writeFileSync(join(runDir, "test-report.json"), JSON.stringify({ testResults: suites }));
const junit = (body: string, name = "junit.xml") => writeFileSync(join(root, name), `<testsuites><testsuite name="s">${body}</testsuite></testsuites>`);
const ask = (cmd = "vitest run") => judge(marker, runDir, cmd, { root, exists: (f: string) => /\.(ts|py)$/.test(f) });
const failedSuite = (file: string, ...messages: string[]) => ({ name: file, status: "failed", assertionResults: [{ fullName: `t ${messages[0]}`, status: "failed", failureMessages: messages }] });
const TIMED = "Error: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value.";
const ONE = "vitest run --no-file-parallelism 'tests/a.test.ts'";

describe("what a timeout looks like", () => {
  it.each([
    "Error: Test timed out in 5000ms.", "Error: Hook timed out in 10000ms.", 'thrown: "Exceeded timeout of 5000 ms for a test.', "Failed: Timeout >5.0s",
    "Failed: Timeout (>5.0s) from pytest-timeout.", "E   TimeoutError", "panic: test timed out after 10m0s", "org.junit.runners.model.TestTimedOutException: test timed out after 5 milliseconds",
    "java.util.concurrent.TimeoutException: slow() timed out after 1 second", "org.awaitility.core.ConditionTimeoutException: Condition not fulfilled", "java.util.concurrent.TimeoutException at ATest.java:12",
  ])("%s", (text) => expect(TIMEOUT.test(text)).toBe(true));

  it.each(["AssertionError: expected timeout to equal 5000", "Error: the timeout option is not known", "AssertionError: Test timed out in 5ms", "expected: <TimeoutException> but was: <null>", ""])(
    "not: %s", (text) => expect(TIMEOUT.test(text)).toBe(false));
});

describe("judge", () => {
  it("only timeouts in a JSON report give the command for those files with one worker", () => {
    report([failedSuite("tests/a.test.ts", TIMED)]);
    log("some output with no failure lines");
    expect(ask()).toEqual({ ok: true, command: ONE, targets: ["tests/a.test.ts"], failures: [expect.objectContaining({ target: "tests/a.test.ts" })] });
  });

  it("does not use the list of failed tests, which may be old", () => {
    writeFileSync(join(runDir, "failed-tests.txt"), "tests/old.test.ts\told\n");
    report([failedSuite("tests/a.test.ts", TIMED)]);
    log("");
    expect(ask().command).toBe(ONE);
  });

  it.each([
    ["a timeout and an assertion", [failedSuite("tests/a.test.ts", TIMED), failedSuite("tests/b.test.ts", "AssertionError: expected 1 to be 2")]],
    ["a timeout and an assertion in one test", [failedSuite("tests/a.test.ts", TIMED, "AssertionError: x")]],
    ["a failure without a message", [{ name: "tests/a.test.ts", status: "failed", assertionResults: [{ status: "failed", failureMessages: [] }] }]],
  ])("%s", (_name, suites) => {
    report(suites);
    log("");
    expect(ask()).toEqual({ ok: false, why: "not every failing test failed by a timeout" });
  });

  it("a hook that timed out fails the whole file", () => {
    report([{ name: "tests/a.test.ts", status: "failed", message: "Hook timed out in 10000ms.", assertionResults: [] }]);
    log("");
    expect(ask().ok).toBe(true);
  });

  it("an assertion in the log counts even when the report holds only timeouts", () => {
    report([failedSuite("tests/a.test.ts", TIMED)]);
    log(" FAIL  tests/b.test.ts > b > works", "AssertionError: expected timeout to equal 5000");
    expect(ask().why).toBe("not every failing test failed by a timeout");
  });

  it("JUnit reports: timeouts by message or by type; an old report does not count", () => {
    junit('<testcase classname="tests/a.test.ts" name="slow"><failure message="Test timed out in 5000ms." type="Error"/></testcase>');
    log("");
    expect(ask().command).toBe(ONE);
    utimesSync(join(root, "junit.xml"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(ask().why).toBe("no failing test could be named");
  });

  it("a surefire error is a timeout by its type; tags inside CDATA do not count", () => {
    const [f] = failuresFromJunit('<testsuite errors="1"><testcase classname="com.acme.ATest" name="slow"><error message="" type="org.junit.runners.model.TestTimedOutException"><![CDATA[<failure message="x"/>]]></error></testcase></testsuite>', root);
    expect(f).toMatchObject({ target: "com.acme.ATest", type: "org.junit.runners.model.TestTimedOutException" });
    junit('<testcase classname="com.acme.ATest" name="slow"><error type="java.util.concurrent.TimeoutException">x</error></testcase>');
    log("");
    expect(ask("./gradlew test")).toMatchObject({ ok: true, command: "./gradlew --max-workers=1 test --tests 'com.acme.ATest'" });
  });

  it("a report that counts failures it does not name is not only timeouts", () => {
    writeFileSync(join(root, "junit.xml"), '<testsuite errors="1" failures="1"><testcase classname="tests/a.test.ts" name="s"><failure message="Test timed out in 5ms"/></testcase></testsuite>');
    log("");
    expect(ask().ok).toBe(false);
  });

  it("a JSON report with no test failure shape has no failures", () => {
    expect(failuresFromJson({ nothing: 1 }, root)).toBeUndefined();
  });

  it.each([
    ["vitest, one error for two tests", "vitest run", [" FAIL  tests/a.test.ts > a > one", " FAIL  tests/a.test.ts > a > two", "Error: Test timed out in 60000ms.", "      Tests  2 failed | 3 passed (5)"]],
    ["jest", "jest", ["FAIL tests/a.test.ts (6.1 s)", "  ● a › slow", "", '    thrown: "Exceeded timeout of 5000 ms for a test.', "Tests:       1 failed, 1 total"]],
    ["pytest", "pytest", ["FAILED tests/test_a.py::test_b - Failed: Timeout >5.0s", "==== 1 failed, 2 passed in 6.00s ===="]],
    ["go", "go test ./...", ["panic: test timed out after 10m0s", "running tests:", "FAIL\texample.com/m/pkg\t600.1s", "FAIL"]],
    ["gradle", "./gradlew test", ["ATest > slow() FAILED", "    java.util.concurrent.TimeoutException at ATest.java:12", "1 test completed, 1 failed", "> Task :test FAILED"]],
    ["maven", "mvn test", ["[ERROR] com.acme.ATest.slow -- Time elapsed: 1.01 s <<< ERROR!", "java.util.concurrent.TimeoutException: slow() timed out after 1 second", "[ERROR] Errors: ", "[ERROR]   ATest.slow » Timeout slow() timed out after 1 second", "[ERROR] Tests run: 3, Failures: 0, Errors: 1, Skipped: 0"]],
  ])("the log: %s", (_name, cmd, lines) => {
    log(...lines);
    expect(ask(cmd)).toMatchObject({ ok: true });
  });

  it("pytest gets -rA, which names the tests that passed", () => {
    log("FAILED tests/test_a.py::test_b - Failed: Timeout >5.0s");
    expect(ask("pytest -q").command).toBe("pytest -q 'tests/test_a.py' -rA");
  });

  const slow = [" FAIL  tests/a.test.ts > a > slow", "Error: Test timed out in 5000ms."];
  it.each([
    ["a failure with nothing to read", "vitest run", [...slow, "⎯⎯⎯", " FAIL  tests/b.test.ts > b > x", "⎯⎯⎯"]],
    ["a go package that did not build", "go test ./...", ["panic: test timed out after 1s", "FAIL\tm/a\t1s", "FAIL\tm/b [build failed]"]],
    ["a gradle compile task that failed", "./gradlew test", ["ATest > slow() FAILED", "    java.util.concurrent.TimeoutException at A", "> Task :x:compileTestJava FAILED"]],
    ["a vitest error outside the tests", "vitest run", [...slow, "     Errors  1 error"]],
  ])("rules out %s", (_name, cmd, lines) => {
    log(...lines);
    expect(ask(cmd).why).toBe("not every failing test failed by a timeout");
  });

  it("falls back when the runner counts more failures than can be named", () => {
    log(...slow, "      Tests  2 failed (2)");
    expect(ask().why).toBe("not every failing test could be named");
    log(...slow, " Test Files  2 failed (2)");
    expect(ask().why).toBe("not every failing test file could be named");
  });

  it("falls back when one of the files cannot be run on its own", () => {
    log(...slow, " FAIL  ../x.test.ts > b > slow", "Error: Test timed out in 5000ms.");
    expect(ask().why).toBe("not every failing test file can be run on its own");
  });

  it("says when the command has no run of single files, or cannot be held to one worker", () => {
    log(...slow);
    expect(ask("make test").why).toBe("this test command cannot run single test files");
    expect(judge(marker, runDir, "npm test", { root, exists: () => true, packageJson: { scripts: { test: "jest -w 4" } } }).why).toBe("this test command cannot be held to one worker");
  });

  it("silence: needs a named test file, and stopped processes", () => {
    const hung = "test-silence: stopped — no output for 20 min, twice";
    log("running", hung);
    expect(ask().why).toBe("the tests were stopped for silence and no test file can be named");
    log(...slow, "", hung);
    expect(ask().ok).toBe(true);
    log(...slow, "test-silence: stopped — no output for 20 min, and some processes of the tests could not be stopped");
    expect(ask().why).toContain("still there");
  });

  it("a fresh report that cannot be read is an error (the check could not run)", () => {
    writeFileSync(join(runDir, "test-report.json"), "{");
    log(...slow);
    expect(() => ask()).toThrow();
  });
});

describe("the run alone", () => {
  let alone: string;
  beforeEach(() => { alone = join(tmp, "alone"); mkdirSync(alone); });
  const A = "tests/a.test.ts", B = "tests/b.test.ts";
  const result = (targets: string[], text: string, code = 0) => aloneResult(targets, alone, text, code, root);
  const jsonAlone = (...files: string[]) => writeFileSync(join(alone, "test-report.json"), JSON.stringify({ testResults: files.map((name) => ({ name, status: "passed", assertionResults: [{ status: "passed" }] })) }));

  it("passes only when every file is shown to have run", () => {
    snapshot(alone, root);
    expect(result([A], "      Tests  1 passed (1)")).toBe("passed");
    expect(result([A, B], "      Tests  3 passed (3)")).toBe("unproven");
    expect(result([A, B], " Test Files  2 passed (2)")).toBe("passed");
    expect(result([A, B], ` ✓ ${A} (1 test)`)).toBe("unproven");
    expect(result([A, B], ` ✓ ${A} (1 test)\nPASS ${B}`)).toBe("passed");
    expect(result([A], "")).toBe("unproven");
    expect(result(["m/a", "m/b"], "ok  \tm/a\t0.1s\nok  \tm/b\t0.2s")).toBe("passed");
    expect(result(["m/a"], "ok  \tm/a\t(cached)")).toBe("unproven");
    expect(result(["ATest"], "[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 1 s -- in com.acme.ATest")).toBe("passed");
    expect(result(["tests/test_a.py", "tests/test_b.py"], "PASSED tests/test_a.py::t\nPASSED tests/test_b.py::t")).toBe("passed");
  });

  it("a report of this run must hold every file", () => {
    snapshot(alone, root);
    jsonAlone(A);
    expect(result([A], "")).toBe("passed");
    expect(result([A, B], " Test Files  2 passed (2)")).toBe("unproven");
  });

  it("a passing report of an earlier run does not count when this run writes none", () => {
    writeFileSync(join(root, "junit.xml"), `<testsuite name="${A}" tests="1"><testcase name="x"/></testsuite>`);
    snapshot(alone, root);
    expect(result([A], "no tests ran")).toBe("unproven");
  });

  it("without the note of what was there before, no report counts", () => {
    writeFileSync(join(root, "junit.xml"), `<testsuite name="${A}" tests="1"><testcase name="x"/></testsuite>`);
    expect(result([A], "")).toBe("unproven");
  });

  it("tells tests that fail from a run that did not finish or could not run", () => {
    snapshot(alone, root);
    const failing = ` FAIL  ${A} > a > slow\nError: Test timed out in 5000ms.`;
    expect(result([A], failing, 1)).toBe("failed");
    for (const code of [75, 124, 125, 127, 143]) expect(result([A], failing, code), String(code)).toBe("unfinished");
    expect(result([A], "CACError: Unknown option", 1)).toBe("unfinished");
    expect(result(["m/a"], "FAIL\tm/a [build failed]", 1)).toBe("unfinished");
  });
});

describe("waitCalm", () => {
  let governorDir: string, waitDir: string, clock: number, slept: number[];
  beforeEach(() => {
    governorDir = join(tmp, "governor"); waitDir = join(tmp, "waits");
    mkdirSync(governorDir); mkdirSync(waitDir);
    clock = 1_000_000_000_000; slept = [];
  });
  const state = (s: object, ageMs = 0) => writeFileSync(join(governorDir, "state.json"), JSON.stringify({ calm: 0, at: new Date(clock - ageMs).toISOString(), ...s }));
  const wait = (waitMs: number, onSleep: () => void = () => {}) =>
    waitCalm({ governorDir, waitDir, waitMs, pollMs: 30_000, now: () => clock, sleep: async (ms: number) => { slept.push(ms); clock += ms; onSleep(); } });

  it("does not wait without a fresh reading, or when the machine is calm", async () => {
    expect(await wait(60_000)).toContain("no reading");
    state({ workers: 2 }, 5 * 60_000);
    expect(await wait(60_000)).toContain("no reading");
    state({ calm: 3, runs: 2 });
    expect(await wait(60_000)).toBe("the machine is calm");
    expect(slept).toEqual([]);
    expect(readdirSync(waitDir)).toEqual([]);
  });

  it.each([{ hot: 1 }, { severe: 1 }, { paused: "2027-01-01T00:00:00Z" }, { tests: 1 }, { workers: 2 }, { strain: 1 }])("waits while %j, and records a pause", async (busy) => {
    state(busy);
    expect(await wait(30 * 60_000, () => slept.length === 24 && state({}))).toBe("waited 2 min for a calmer machine");
    expect(Math.max(...slept)).toBe(5000);
    expect(readdirSync(waitDir)).toEqual([expect.stringMatching(/^\d+-\d+-pause\.done$/)]);
  });

  it("goes on after the longest wait", async () => {
    state({ workers: 2 });
    expect(await wait(0)).toContain("still busy after 0 min");
    expect(await wait(60_000, () => state({ workers: 2 }))).toBe("still busy after 1 min — running the whole suite again anyway");
  });
});

describe("busyStop", () => {
  it("writes the reason where the engine reads it", () => {
    const file = join(tmp, "stop");
    expect(busyStop(runDir, file)).toMatch(/^the machine was too busy: /);
    expect(readFileSync(file, "utf8")).toMatch(/^the machine was too busy: .*\n$/);
    busyStop(runDir, "");
    expect(existsSync(join(runDir, "env-stop.txt"))).toBe(true);
  });
});
