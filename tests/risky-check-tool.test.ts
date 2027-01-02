// test-budget: about 22 s on a busy machine; the cases that run the tool start real processes in temporary repositories.
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs tool without types
import { backstopLate, budgetsAfter, cannotCheckReason, classify, deadlineOf, goTestsIn, javaReportDir, pausedNow, proofOf, reportCommand, startedAtOf, waitBudgetOf, waitsForSlot, watchTick } from "../tools/risky-check.mjs";
import { outputErrorLines } from "../src/errors.js";
import { readTestRuns } from "../src/steps/slot-waits.js";
import { cleanup, project, temp } from "./helpers/risky.js";

afterAll(cleanup);

describe("risky-check: pure parts", () => {
  it("adds the report flags of each runner", () => {
    expect(reportCommand("vitest", "c")).toBe('c --reporter=default --reporter=json --outputFile.json="$FACTORY_TEST_REPORT_DIR/test-report.json"');
    expect(reportCommand("jest", "c")).toBe('c --json --outputFile="$FACTORY_TEST_REPORT_DIR/test-report.json"');
    expect(reportCommand("pytest", "c")).toBe('c --junitxml="$FACTORY_TEST_REPORT_DIR/junit.xml"');
    expect(reportCommand("maven", "c")).toBe("c -DdisableXmlReport=false");
    expect(reportCommand("gradle", "c")).toBe('c --rerun-tasks --no-build-cache -I "$FACTORY_RISKY_GRADLE_INIT" -Dfactory.reportDir="$FACTORY_TEST_REPORT_DIR"');
    expect(reportCommand("go", "c", "./pkg")).toBe(
      "go list -f '{{range .TestGoFiles}}{{println .}}{{end}}{{range .XTestGoFiles}}{{println .}}{{end}}' './pkg' > \"$FACTORY_TEST_REPORT_DIR/go-files.txt\" && c -count=1 -json > \"$FACTORY_TEST_REPORT_DIR/go-test.jsonl\"",
    );
    expect(reportCommand("make", "c")).toBe("");
  });

  it("scopes Java reports to the module of the test file", () => {
    expect(javaReportDir("maven", "src/test/java/com/acme/FooTest.java", "/d")).toBe("target/surefire-reports");
    expect(javaReportDir("maven", "api/src/test/java/com/acme/FooTest.java", "/d")).toBe("api/target/surefire-reports");
    expect(javaReportDir("gradle", "src/test/java/com/acme/FooTest.java", "/d")).toBe("/d/_test");
    expect(javaReportDir("gradle", "api/core/src/test/kotlin/FooTest.kt", "/d")).toBe("/d/_api_core_test");
  });

  it("finds only real Go test declarations", () => {
    const source = [
      "func TestA(t *testing.T) {}", "// func TestComment(t *testing.T) {}", "/*\nfunc TestBlock(t *testing.T) {}\n*/",
      "var s = `\nfunc TestRaw(t *testing.T) {}\n`", "func BenchmarkX(b *testing.B) {}", "func ExampleY() {}", "func helper(t *testing.T) {}",
      'var q = "/*"', "func Test_b(t *testing.T) {}",
    ].join("\n");
    expect(goTestsIn(source)).toEqual(["TestA", "Test_b"]);
  });

  it.each([
    [{ late: true, status: 0 }, "timeout"],
    // A busy machine: the deadline passed while the slot tool still waited, or just after it gave up.
    [{ late: true, queued: true, status: null, signal: "SIGTERM" }, "no-slot"],
    [{ late: true, queued: true, status: 75 }, "no-slot"],
    [{ error: new Error("x") }, "no-proof"],
    [{ status: null, signal: "SIGTERM" }, "timeout"],
    // Only a test-slot line that says it waited and found no slot is a wait: the machine slot, a workspace slot, the machine slot of a workspace.
    [{ status: 75, lastLine: "test-slot: no free slot after 5 s and FACTORY_TEST_SLOT_STRICT is set — not running" }, "no-slot"],
    [{ status: 75, lastLine: "test-slot: no free workspace w-1 slot after 5 s — not running" }, "no-slot"],
    [{ status: 75, lastLine: "test-slot: no free machine slot after 5 s — not running" }, "no-slot"],
    [{ status: 75 }, "no-proof"],
    [{ status: 75, lastLine: "test-slot: the slots folder cannot be used (EACCES) and FACTORY_TEST_SLOT_STRICT is set — not running" }, "no-proof"],
    // The output of a test that started can say anything.
    [{ status: 75, started: true, lastLine: "test-slot: no free slot after 5 s and FACTORY_TEST_SLOT_STRICT is set — not running" }, "no-proof"],
    [{ status: 124, lastLine: "test-slot: stopped after 2 s — the time limit is 2 s" }, "timeout"],
    [{ status: 124, lastLine: "other" }, "failed"],
    [{ status: 127 }, "no-proof"],
    [{ status: 1 }, "failed"],
    [{ status: 0, proof: { report: false } }, "no-proof"],
    [{ status: 0, proof: { report: true, result: "absent" } }, "not-run"],
    [{ status: 0, proof: { report: true, result: "skipped" } }, "not-run"],
    [{ status: 0, proof: { report: true, result: "failed" } }, "failed"],
    [{ status: 0, proof: { report: true, result: "passed" } }, "passed"],
  ])("classifies %j as %s", (run, result) => {
    expect(classify(run).result).toBe(result);
  });

  it.each([
    [["passed", "no-slot", "pending"], true],
    [["failed", "no-slot"], true],
    [["no-slot", "no-proof"], false],
    [["timeout", "no-slot"], false],
    [["passed"], false],
  ])("waitsForSlot %j is %s", (results, wait) => {
    expect(waitsForSlot(results.map((result) => ({ result })))).toBe(wait);
  });

  it("reads the deadline", () => {
    expect(deadlineOf(undefined)).toEqual({ seconds: 3000 });
    expect(deadlineOf("20")).toEqual({ seconds: 20 });
    for (const bad of ["0", "7201", "x"]) expect(deadlineOf(bad)).toMatchObject({ seconds: 3000, note: expect.any(String) });
  });

  it("reads the wait budget", () => {
    expect(waitBudgetOf(undefined)).toEqual({ seconds: 5400 });
    expect(waitBudgetOf("")).toEqual({ seconds: 5400 });
    expect(waitBudgetOf("0")).toEqual({ seconds: 0 });
    expect(waitBudgetOf("21600")).toEqual({ seconds: 21600 });
    for (const bad of ["21601", "-1", "1.5", "x"]) expect(waitBudgetOf(bad)).toMatchObject({ seconds: 5400, note: expect.any(String) });
  });

  describe("backstop", () => {
    const base = { nowMs: 1_000_000, spawnAt: 900_000, startedMs: 950_000, pauseFresh: false, waitLeftMs: 60_000, workLeftMs: 30_000, marginMs: 10_000 };
    it("stops a run only when its working time is over the budget by the margin", () => {
      expect(backstopLate({ ...base, nowMs: 950_000 + 40_000 })).toBe(false);
      expect(backstopLate({ ...base, nowMs: 950_000 + 40_001 })).toBe(true);
    });
    it("does not count a fresh pause", () => {
      expect(backstopLate({ ...base, pauseFresh: true })).toBe(false);
    });
    it("waits for the started file as long as the wait budget and the margin", () => {
      expect(backstopLate({ ...base, startedMs: 0, nowMs: 900_000 + 70_000 })).toBe(false);
      expect(backstopLate({ ...base, startedMs: 0, nowMs: 900_000 + 70_001 })).toBe(true);
    });
    it("sees a pause only from a fresh record of the child's own pid", () => {
      const dir = temp();
      const now = 5_000_000;
      const record = join(dir, "1-4242-pause.wait");
      writeFileSync(record, "");
      utimesSync(record, (now - 5000) / 1000, (now - 5000) / 1000);
      expect(pausedNow(dir, 4242, now)).toBe(true);
      expect(pausedNow(dir, 4243, now)).toBe(false);
      utimesSync(record, (now - 16_000) / 1000, (now - 16_000) / 1000);
      // a stale record: the stop applies
      expect(pausedNow(dir, 4242, now)).toBe(false);
      expect(pausedNow(join(dir, "missing"), 4242, now)).toBe(false);
    });
  });

  it("reads the start in milliseconds when test-slot wrote them, else in seconds", () => {
    const dir = temp();
    const file = join(dir, "started");
    expect(startedAtOf(file)).toBe(0);
    writeFileSync(file, "1000\n");
    expect(startedAtOf(file)).toBe(1_000_000);
    writeFileSync(`${file}.ms`, "1000800\n");
    expect(startedAtOf(file)).toBe(1_000_800);
  });

  it("charges a test with its exact working time, so short tests do not use up the budget early", () => {
    // a 2 s working budget; the first test starts at .800 s and takes 600 ms
    let left = { waitLeftMs: 5000, workLeftMs: 2000 };
    left = budgetsAfter(left, { waitedMs: 0, workedMs: 600 });
    expect(left).toEqual({ waitLeftMs: 5000, workLeftMs: 1400 });
    // the next test still has its 1.4 s: it is not rejected at once (the check needs 1 s)
    expect(Math.floor(left.workLeftMs / 1000)).toBe(1);
    // and a test can never take the budget below zero
    expect(budgetsAfter(left, { waitedMs: 9000, workedMs: 9000 })).toEqual({ waitLeftMs: 0, workLeftMs: 0 });
  });

  // These use fake readers; the real pause chain (risky-check -> test-slot) is tested in risky-check-slots.test.ts.
  describe("the backstop's look at pause and start", () => {
    it("does not kill a test whose long pause ends between the two reads", () => {
      // the pause record is read while it is still there; test-slot then publishes the new start and closes the record
      const state = { record: true, startedMs: 950_000 };
      const tick = watchTick({
        nowMs: 1_000_000,
        spawnAt: 900_000,
        readPauseFresh: () => {
          const fresh = state.record;
          state.startedMs = 990_000;
          state.record = false;
          return fresh;
        },
        readStartedMs: () => state.startedMs,
        waitLeftMs: 60_000,
        workLeftMs: 30_000,
        marginMs: 10_000,
      });
      expect(tick).toEqual({ startedMs: 990_000, late: false });
    });

    it("reads the new start when the pause record is already gone", () => {
      // the record is gone: the start was published before it was removed, so the read sees the new start
      const state = { record: false, startedMs: 990_000 };
      const tick = watchTick({ nowMs: 1_000_000, spawnAt: 900_000, readPauseFresh: () => state.record, readStartedMs: () => state.startedMs, waitLeftMs: 60_000, workLeftMs: 30_000, marginMs: 10_000 });
      expect(tick).toEqual({ startedMs: 990_000, late: false });
    });

    it("still stops a test that overruns with no pause", () => {
      const tick = watchTick({ nowMs: 1_000_000, spawnAt: 900_000, readPauseFresh: () => false, readStartedMs: () => 950_000, waitLeftMs: 60_000, workLeftMs: 30_000, marginMs: 10_000 });
      expect(tick).toEqual({ startedMs: 950_000, late: true });
    });
  });

  it("always gives a reason for a cannot-check", () => {
    expect(cannotCheckReason({ noSlot: 2 })).toBe("2 chain test(s) got no test slot within the wait");
    expect(cannotCheckReason({ timeout: 1 })).toContain("ran out of working time");
    expect(cannotCheckReason({ noProof: 1, pending: 3 })).toContain("no proof");
    expect(cannotCheckReason({ blocked: true })).toContain("configuration");
    expect(cannotCheckReason({ reportFailed: true })).toContain("report");
    expect(cannotCheckReason({ error: true })).toContain("error");
    expect(cannotCheckReason({})).toBe("the check could not finish");
  });

  it("puts the reason into the error lines the monitor shows", () => {
    const output = ["NO SLOT  a.test.js — no test slot came free", `risky: cannot check — ${cannotCheckReason({ noSlot: 1 })}`, "RISKY: cannot-check"].join("\n");
    expect(outputErrorLines(output)).toContain("risky: cannot check — 1 chain test(s) got no test slot within the wait");
  });

  const proof = (runner: string, name: string, text: string, old = false) => {
    const dir = temp();
    const marker = join(dir, "marker");
    writeFileSync(marker, "");
    writeFileSync(join(dir, name), text);
    if (old) utimesSync(join(dir, name), 1000, 1000);
    const python = runner === "pytest";
    return proofOf({ runner, kind: python ? "python" : "file", target: python ? "test_a.py" : "a.test.js", dir, marker, root: dir });
  };
  const json = (file: string, ...statuses: (string | undefined)[]) =>
    JSON.stringify({ testResults: [{ name: file, status: "passed", assertionResults: statuses.map((status) => ({ status })) }] });
  const vitest = (text: string, old = false) => proof("vitest", "test-report.json", text, old);

  it("takes only a passed case of the file itself from a JSON report", () => {
    expect(vitest(json("a.test.js", "passed", "skipped"))).toEqual({ report: true, result: "passed" });
    expect(vitest(json("extra.a.test.js", "passed"))).toEqual({ report: true, result: "absent" });
    for (const statuses of [[], ["skipped", "todo"], [undefined], ["unknown"]]) expect(vitest(json("a.test.js", ...statuses))).toEqual({ report: true, result: "skipped" });
    expect(vitest(json("a.test.js", "passed", "failed"))).toEqual({ report: true, result: "failed" });
    expect(vitest(json("a.test.js", "passed"), true)).toEqual({ report: false });
    for (const bad of ["{", "{}"]) expect(vitest(bad)).toEqual({ report: false });
  });

  it("needs real test cases in a JUnit report", () => {
    const junit = (body: string) => proof("pytest", "junit.xml", `<testsuites><testsuite name="pytest" tests="1">${body}</testsuite></testsuites>`);
    expect(junit('<testcase classname="test_a" file="test_a.py" name="t"/>')).toEqual({ report: true, result: "passed" });
    expect(junit('<testcase file="test_a.py" name="t"><skipped/></testcase>')).toEqual({ report: true, result: "skipped" });
    expect(junit('<testcase file="test_a.py" name="t"><failure/></testcase>')).toEqual({ report: true, result: "failed" });
    // counters alone are no proof
    expect(proof("pytest", "junit.xml", '<testsuite name="s" file="test_a.py" tests="3"></testsuite>')).toEqual({ report: true, result: "absent" });
    expect(proof("pytest", "junit.xml", '<testsuite><testcase file="test_a.py" name="t"/>')).toEqual({ report: false });
  });
});

// Each case has its own folders and processes, so they run side by side.
describe.concurrent("risky-check: the tool with fake runners", () => {
  const passing = (file = "a.test.js") => `printf '%s' '{"testResults":[{"name":"${file}","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`;

  it("says ok with a report of this run; a rerun starts clean", async () => {
    const p = project({ runner: ["vitest", passing()] });
    mkdirSync(join(p.runDir, "risky-check", "old"), { recursive: true });
    const r = await p.run("npx vitest run");
    expect(r.out).toContain("passed  a.test.js");
    expect(r.lines.at(-1)).toBe("RISKY: ok");
    expect(r.status).toBe(0);
    expect(p.report()).toMatchObject({ status: "ok", tests: [{ file: "a.test.js", result: "passed" }] });
    expect(existsSync(join(p.runDir, "risky-check", "old"))).toBe(false);
  });

  it.each([
    ["a report of another file", passing("b.test.js"), "NOT RUN", "missing", 1],
    ["no report", "exit 0", "CANNOT CHECK", "cannot-check", 3],
    ["a failing run", "exit 1", "FAILED", "missing", 1],
  ])("does not pass with %s", async (_name, script, line, status, code) => {
    const r = await project({ runner: ["vitest", script] }).run("npx vitest run");
    expect(r.out).toContain(`${line}  a.test.js`);
    expect(r.lines.at(-1)).toBe(`RISKY: ${status}`);
    expect(r.status).toBe(code);
  });

  it("records each chain test run as one `alone` test run (#1936)", async () => {
    // one repository, three runs of the tool
    const both = `touch "$CALLED"; if [ -n "$FAIL" ]; then exit 1; fi; printf '%s' '{"testResults":[{"name":"a.test.js","status":"passed","assertionResults":[{"status":"passed"}]},{"name":"b.test.js","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`;
    const p = project({ tests: ["a.test.js", "b.test.js"], files: { "b.test.js": "" }, runner: ["vitest", both] });

    // a file where the wait folder should be: nothing can be recorded, so no test starts
    const blocked = join(p.root, "blocked");
    writeFileSync(blocked, "x");
    const c = await p.run("npx vitest run", { env: { FACTORY_TEST_SLOT_WAIT_DIR: blocked } });
    expect(existsSync(p.called)).toBe(false);
    expect(c.lines.at(-1)).toBe("RISKY: cannot-check");
    // a run that cannot be recorded is no wait for a slot: it would end at once again and again
    expect(c.out).not.toContain("RISKY_WAIT");
    expect(c.status).toBe(3);

    const waits = join(p.root, "waits");
    mkdirSync(waits);
    const r = await p.run("npx vitest run", { env: { FACTORY_TEST_SLOT_WAIT_DIR: waits } });
    expect(r.lines.at(-1)).toBe("RISKY: ok");
    expect(readFileSync(join(waits, "test-runs"), "utf8")).toBe("alone\nalone\n");
    expect(readTestRuns(waits)).toEqual({ alone: 2 });

    // a test that started counts, whatever its result
    const failWaits = join(p.root, "fail-waits");
    mkdirSync(failWaits);
    const s = await p.run("npx vitest run", { env: { FACTORY_TEST_SLOT_WAIT_DIR: failWaits, FAIL: "1" } });
    expect(s.lines.at(-1)).toBe("RISKY: missing");
    expect(readTestRuns(failWaits)).toEqual({ alone: 2 });
  });

  it("says missing for a chain test that does not exist", async () => {
    const r = await project({ runner: ["vitest", passing()], tests: ["gone.test.js"] }).run("npx vitest run");
    expect(r.lines.at(-1)).toBe("RISKY: missing");
  });

  it("cannot check with a runner it does not know, or a file that is not a test", async () => {
    for (const [test, cmd] of [["a.test.js", "make test"], ["helper.js", "npx vitest run"]] as const) {
      const r = await project({ runner: ["vitest", passing()], tests: [test], files: { "helper.js": "" } }).run(cmd);
      expect(r.out).toContain(`CANNOT CHECK  ${test}`);
      expect(r.lines.at(-1)).toBe("RISKY: cannot-check");
      expect(r.status).toBe(3);
    }
  });

  it("runs nothing without risky_paths", async () => {
    const p = project({ runner: ["vitest", 'touch "$CALLED"'], config: "vars: {}\n" });
    const r = await p.run("npx vitest run");
    expect(r.lines).toEqual(["RISKY: none"]);
    expect(r.status).toBe(0);
    expect(existsSync(p.called)).toBe(false);
  });

  it("never says ok when the report cannot be written or read back", async () => {
    // the run folder is a file
    const p = project({ runner: ["vitest", passing()] });
    const r = await p.run("npx vitest run", { runDir: join(p.dir, "a.test.js") });
    expect(r.lines.at(-1)).toBe("RISKY: cannot-check");
    // the test passes, and then a folder is in the way of the report
    const q = project({ runner: ["vitest", `${passing()}; rm "$RUN_DIR/risky-check.json"; mkdir -p "$RUN_DIR/risky-check.json/x"`] });
    const s = await q.run("npx vitest run", { env: { RUN_DIR: q.runDir } });
    expect(s.out).toContain("passed  a.test.js");
    expect(s.lines.at(-1)).toBe("RISKY: cannot-check");
  });

  const xml = (name: string) => `<testsuite name="${name}" tests="1"><testcase classname="${name}" name="t"/></testsuite>`;
  const surefire = (name: string) => `mkdir -p target/surefire-reports; printf '%s' '${xml(name)}' > target/surefire-reports/TEST-${name}.xml`;
  const java = (script: string) => project({ runner: ["mvn", script], tests: ["src/test/java/com/acme/FooTest.java"], files: { "src/test/java/com/acme/FooTest.java": "" } });

  it("takes Maven's JUnit report of this run, never an older one", async () => {
    expect((await java(surefire("com.acme.FooTest")).run("mvn test")).lines.at(-1)).toBe("RISKY: ok");
    const stale = java("exit 0");
    mkdirSync(join(stale.dir, "target/surefire-reports"), { recursive: true });
    const old = join(stale.dir, "target/surefire-reports/TEST-com.acme.FooTest.xml");
    writeFileSync(old, xml("com.acme.FooTest"));
    const later = new Date(Date.now() + 60_000);
    utimesSync(old, later, later);
    expect((await stale.run("mvn test")).lines.at(-1)).toBe("RISKY: cannot-check");
    expect(existsSync(old)).toBe(false);
    // a fresh report of another class says nothing about this one
    expect((await java(surefire("com.acme.BarTest")).run("mvn test")).lines.at(-1)).toBe("RISKY: missing");
  });

  // The fake lists the one file the build includes, and only answers an uncached run.
  const go = (event: string, tests = ["pkg/a_test.go"], files: Record<string, string> = { "pkg/a_test.go": "package pkg\n// func TestB(t *testing.T) {}\nfunc TestA(t *testing.T) {}\n" }, built = "a_test.go") =>
    project({
      runner: ["go", `case "$1" in list) echo ${built};; *) case "$*" in *-count=1*) printf '%s\\n' '${event}';; *) exit 1;; esac;; esac`],
      tests,
      files,
    });

  it("does not count a configured file that the build leaves out, even with a same-named test in another file", async () => {
    const src = "package pkg\nfunc TestCheck(t *testing.T) {}\n";
    const r = await go('{"Action":"pass","Test":"TestCheck"}', ["pkg/check_windows_test.go"], { "pkg/check_windows_test.go": src, "pkg/check_linux_test.go": src }, "check_linux_test.go").run("go test ./...");
    expect(r.out).toContain("NOT RUN  pkg/check_windows_test.go");
    expect(r.lines.at(-1)).toBe("RISKY: missing");
  });

  it("does not count another module's Maven report of the same class", async () => {
    const xml = '<testsuite name="com.acme.FooTest" tests="1"><testcase classname="com.acme.FooTest" name="t"/></testsuite>';
    const write = (module: string) => `mkdir -p ${module}/target/surefire-reports; printf '%s' '${xml}' > ${module}/target/surefire-reports/TEST-com.acme.FooTest.xml`;
    const files = { "a/src/test/java/com/acme/FooTest.java": "", "b/src/test/java/com/acme/FooTest.java": "" };
    const tests = ["a/src/test/java/com/acme/FooTest.java"];
    // only module b reports: the file of module a has no report of its own
    const onlyB = await project({ runner: ["mvn", write("b")], tests, files }).run("mvn test");
    expect(onlyB.lines.at(-1)).toBe("RISKY: cannot-check");
    // module a reports: it counts
    const own = await project({ runner: ["mvn", write("a")], tests, files }).run("mvn test");
    expect(own.lines.at(-1)).toBe("RISKY: ok");
  });

  it("needs a passed Go test that the configured file declares", async () => {
    expect((await go('{"Action":"pass","Test":"TestA"}').run("go test ./...")).lines.at(-1)).toBe("RISKY: ok");
    expect((await go('{"Action":"pass","Test":"TestB"}').run("go test ./...")).lines.at(-1)).toBe("RISKY: missing");
  });

  it("keeps the finished results when it is interrupted", async () => {
    const p = project({
      runner: ["vitest", `case "$*" in *b.test.js*) touch "$CALLED"; exec sleep 30;; esac; ${passing()}`],
      tests: ["a.test.js", "b.test.js"],
      files: { "b.test.js": "" },
    });
    const r = await p.run("npx vitest run", { killWhen: p.called });
    expect(r.lines.at(-1)).toBe("RISKY: cannot-check");
    expect(p.report()).toMatchObject({ status: "cannot-check", tests: [{ result: "passed" }, { result: "pending" }] });
  });
});

describe("risky-check: the real chain", () => {
  it("drives the tool, a test slot, vitest and its report", async () => {
    const p = project({
      files: { "a.test.js": 'import { expect, it } from "vitest";\nit("runs", () => expect(1).toBe(1));\n', "package.json": '{"type":"module","scripts":{"test":"vitest run"}}' },
      realModules: true,
    });
    const r = await p.run("npm test", { env: { FACTORY_VAR_TEST_SLOTS: "1" } });
    expect(r.out).toContain("passed  a.test.js");
    expect(r.lines.at(-1)).toBe("RISKY: ok");
  });
});
