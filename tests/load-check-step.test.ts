// test-budget: each case starts real sh processes (the load check of a test step, or the tests before any change through runShellStepAlone) and a fake vitest; about 30 s alone here, the cost of the real chain.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The load check in the generated test steps, run for real with a fake `vitest`. No server, no agent, no governor
// (so nothing is waited for).
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);

// It logs its arguments; full runs are counted. Files in $FAKE: TIMEOUT_<n> (full run n fails by a timeout),
// ASSERT_<n> (full run n fails by an assertion), MIX (a timeout and an assertion), ALONE_FAILS, ALONE_SILENT (exit 0,
// no line about passed tests), HANG_<n> (full run n ends as the watchdog does).
const FAKE_VITEST = `#!/bin/sh
echo "$*" >> "$FAKE/calls.log"
timeout() { echo " FAIL  tests/a.test.ts > a > slow"; echo "Error: Test timed out in 5000ms."; }
case "$*" in
  *tests/*)
    if [ -f "$FAKE/ALONE_SILENT" ]; then echo "done"; exit 0; fi
    if [ -f "$FAKE/ALONE_FAILS" ]; then echo "output of the run alone"; timeout; exit 1; fi
    echo " Test Files  1 passed (1)"; echo "      Tests  1 passed (1)"; exit 0 ;;
esac
n=$(grep -vc tests/ "$FAKE/calls.log")
if [ -f "$FAKE/HANG_$n" ]; then timeout; echo "test-silence: stopped — no output for 20 min, twice"; exit 125; fi
if [ -f "$FAKE/MIX" ]; then timeout; echo " FAIL  tests/b.test.ts > b > works"; echo "AssertionError: expected 1 to be 2"; exit 1; fi
if [ -f "$FAKE/ASSERT_$n" ]; then echo " FAIL  tests/b.test.ts > b > works"; echo "AssertionError: expected timeout to equal 5000"; exit 1; fi
if [ -f "$FAKE/TIMEOUT_$n" ]; then timeout; exit 1; fi
echo "all passed"
`;

describe("the load check of a test step", () => {
  let tmp: string, work: string, fake: string, runDir: string;
  const env = (extra: Record<string, string>) => ({
    ...process.env, PATH: `${join(fake, "bin")}${delimiter}${process.env.PATH}`, FAKE: fake, FACTORY_TOOLS: TOOLS, FACTORY_RUN_ID: "r1",
    FACTORY_VAR_TEST_CMD: "vitest run", FACTORY_VAR_QUICK_TEST_CMD: "", FACTORY_VAR_TEST_SLOTS: "0", FACTORY_VAR_REUSE_TEST_RESULTS: "no",
    FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_TEST_SILENCE_MINUTES: "0", FACTORY_ENV_STOP_FILE: join(fake, "env-stop"),
    FACTORY_TEST_SLOT_WAIT_DIR: "",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
  });
  const step = (id: string, extra: Record<string, string> = {}) => {
    rmSync(join(fake, "calls.log"), { force: true });
    const r = spawnSync("sh", ["-c", script(id).replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env: env(extra) });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  // The tests before any change, through the engine's own harness (#2095): the real command, environment and tools.
  const baselineAlone = () =>
    runShellStepAlone({
      flow, stepId: "baseline_tests", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000,
      vars: { test_cmd: "vitest run", quick_test_cmd: "", test_slots: "0", reuse_test_results: "no", develop_branch: "develop", test_silence_minutes: "0" },
      env: { FAKE: fake, FACTORY_ENV_STOP_FILE: join(fake, "env-stop"), FACTORY_TEST_SLOT_WAIT_DIR: "", FACTORY_RED_BASE: "" },
    });
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trimEnd().split("\n") : []);
  const fullRuns = () => calls().filter((c) => c === "run").length;
  const set = (...names: string[]) => names.forEach((n) => writeFileSync(join(fake, n), ""));
  const stop = () => (existsSync(join(fake, "env-stop")) ? readFileSync(join(fake, "env-stop"), "utf8") : undefined);
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env: env({}) }).stdout.trim();
  const lastLine = (out: string) => out.trimEnd().split("\n").at(-1);
  const ALONE = "run --no-file-parallelism tests/a.test.ts";

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "load-check-step-"));
    work = join(tmp, "work"); fake = join(tmp, "fake"); runDir = join(tmp, "runs", "r1");
    mkdirSync(join(work, "tests"), { recursive: true });
    mkdirSync(join(fake, "bin"), { recursive: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST, { mode: 0o755 });
    writeFileSync(join(work, "tests", "a.test.ts"), "a\n");
    writeFileSync(join(work, "tests", "b.test.ts"), "b\n");
    git("init", "-q", "-b", "develop");
    git("add", "."); git("commit", "-qm", "start");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a timeout that passes alone: no failure, the whole suite runs again", () => {
    set("TIMEOUT_1");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run", ALONE, "run"]);
    expect(r.out).toContain("load check: failed on load, passed alone");
    expect(r.out).toContain("load check: no reading of the load governor");
    expect(stop()).toBeUndefined();
    expect(existsSync(join(runDir, "tests.first.log"))).toBe(true);
    expect(existsSync(join(runDir, "failed-tests.txt"))).toBe(false);
  });

  it("a second failure on load ends the run: the machine was too busy", () => {
    set("TIMEOUT_1", "TIMEOUT_2");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run", ALONE, "run", ALONE]);
    expect(stop()).toMatch(/^the machine was too busy: /);
  });

  it("a timeout that fails alone too is a failing test of the pass (the one fix step gets it), with the output of the run alone last", () => {
    set("TIMEOUT_1", "ALONE_FAILS");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run", ALONE]);
    expect(r.out).toContain("load check: they fail alone too (exit 1)");
    expect(r.out.slice(r.out.indexOf("they fail alone too"))).toContain("output of the run alone");
    expect(lastLine(r.out)).toBe("Error: Test timed out in 5000ms.");
    expect(stop()).toBeUndefined();
    // a failing run_tests no longer sends the story back (#1755): the pass goes on and the failure is a blocking finding of the one list
    expect(flow.steps.find((s) => s.id === "run_tests")).toMatchObject({ on_failure: "test_budget_1" });
  });

  it("a mix of a timeout and an assertion goes to the fix step with no run alone", () => {
    set("MIX");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run"]);
    expect(r.out).toContain("load check: not every failing test failed by a timeout");
    expect(stop()).toBeUndefined();
  });

  it("a test command with no per-file run changes nothing and says so", () => {
    writeFileSync(join(work, "t.sh"), "vitest run\n");
    set("TIMEOUT_1");
    const r = step("run_tests", { FACTORY_VAR_TEST_CMD: "sh ./t.sh" });
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run"]);
    expect(r.out).toContain("load check: this test command cannot run single test files");
  });

  it("a run alone that proves nothing leaves the step as without the check", () => {
    set("TIMEOUT_1", "ALONE_SILENT");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run", ALONE]);
    expect(r.out).toContain("cannot tell that the run alone ran the tests");
    expect(r.out).not.toContain("they fail alone too");
    // the failed run's own output comes last
    expect(lastLine(r.out)).toBe("Error: Test timed out in 5000ms.");
    expect(stop()).toBeUndefined();
  });

  it("after a run stopped for silence twice, a timeout that passes alone goes on", () => {
    set("HANG_1");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run", ALONE, "run"]);
    expect(stop()).toBeUndefined();
  });

  it("a run stopped for silence whose tests fail alone goes to the fix step: no hang stop, the output of the run alone last", () => {
    set("HANG_1", "ALONE_FAILS");
    const r = step("run_tests");
    expect(r.status, r.out).not.toBe(0);
    expect(calls()).toEqual(["run", ALONE]);
    expect(r.out).toContain("load check: they fail alone too");
    expect(stop()).toBeUndefined();
    expect(lastLine(r.out)).toBe("Error: Test timed out in 5000ms.");
  });

  it("a run stopped for silence with a run alone that is unfinished keeps the hang stop", () => {
    set("HANG_1");
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST.replace('case "$*" in', 'if [ "$*" = "run --no-file-parallelism tests/a.test.ts" ]; then exit 125; fi\ncase "$*" in'), { mode: 0o755 });
    const r = step("run_tests");
    expect(r.status, r.out).not.toBe(0);
    expect(stop()).toMatch(/^the tests hung/);
  });

  it("after a quick test command, the calmer run is the full command", () => {
    set("TIMEOUT_1");
    const r = step("run_tests", { FACTORY_VAR_QUICK_TEST_CMD: "vitest run --silent", FACTORY_VAR_FLOW_CHECK: "off" });
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run --silent", "run --silent --no-file-parallelism tests/a.test.ts", "run"]);
  });

  it("a failed-first run that fails on load goes on to the whole suite; a second failure on load is too busy", () => {
    writeFileSync(join(runDir, "failed-tests.txt"), "tests/b.test.ts\tb > works\n");
    // the failed-first run names a file, so the fake treats it as a run of chosen files
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST.replace('case "$*" in', 'if [ "$*" = "run tests/b.test.ts" ]; then timeout; exit 1; fi\ncase "$*" in'), { mode: 0o755 });
    set("TIMEOUT_1");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(1);
    expect(calls()).toEqual(["run tests/b.test.ts", ALONE, "run", ALONE]);
    expect(stop()).toMatch(/^the machine was too busy/);
  });

  // These steps ran failing tests once more. After a failure on load, the calmer run is that second run.
  it.each(["fixed_tests", "test_develop", "test_back"])("%s: a failure on load takes no fix attempt and no third run", (id) => {
    // fixed_tests only runs with a red baseline; the check against the baseline is not what is tested here
    if (id === "fixed_tests") writeFileSync(join(runDir, "baseline-red.json"), "{}");
    set("TIMEOUT_1");
    const r = step(id, id === "fixed_tests" ? { FACTORY_TOOLS: toolsWithoutBaseline() } : {});
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run", ALONE, "run"]);
    expect(r.out).not.toContain("running them once more");
  });

  // The tests before any change rerun a failure once, and only once (#2095).
  it("baseline_tests: a failing run is tried once more and passes the second time", async () => {
    writeFileSync(join(runDir, "issue-body.md"), "Add a button.\n");
    set("ASSERT_1");
    const r = await baselineAlone();
    expect(r.timedOut || r.cancelled, r.output).toBe(false);
    expect(r.exitCode, r.output).toBe(0);
    expect(fullRuns()).toBe(2);
    expect(r.output.match(/running them once more/g)).toHaveLength(1);
    expect(r.output).toContain("passed the second time");
    expect(existsSync(join(runDir, "tests.first.log"))).toBe(true);
  });

  it("baseline_tests: a second failure ends the step, with no third run", async () => {
    writeFileSync(join(runDir, "issue-body.md"), "Add a button.\n");
    set("ASSERT_1", "ASSERT_2");
    const r = await baselineAlone();
    expect(r.timedOut || r.cancelled, r.output).toBe(false);
    expect(r.exitCode, r.output).not.toBe(0);
    expect(fullRuns()).toBe(2);
    expect(r.output.match(/running them once more/g)).toHaveLength(1);
    expect(r.output).not.toContain("passed the second time");
    expect(existsSync(join(runDir, "tests.first.log"))).toBe(false);
  });

  it("a timeout that fails alone is not run once more", () => {
    set("TIMEOUT_1", "ALONE_FAILS");
    const r = step("test_back");
    expect(r.status, r.out).not.toBe(0);
    expect(calls()).toEqual(["run", ALONE]);
  });

  it("a failure that is not by timeouts runs once more; a timeout on that second run is checked, and the calmer run follows", () => {
    set("ASSERT_1", "TIMEOUT_2");
    const r = step("test_back");
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run", "run", ALONE, "run"]);
    expect(r.out).toContain("running them once more");
    expect(r.out).toContain("load check: failed on load, passed alone");
  });

  it("a timeout on the ordinary second run that fails alone goes to the fix step", () => {
    set("ASSERT_1", "TIMEOUT_2", "ALONE_FAILS");
    const r = step("test_back");
    expect(r.status, r.out).not.toBe(0);
    expect(calls()).toEqual(["run", "run", ALONE]);
    expect(stop()).toBeUndefined();
  });

  it("test_develop that is too busy gives up develop", () => {
    set("TIMEOUT_1", "TIMEOUT_2");
    const tools = toolsWithoutBaseline();
    writeFileSync(join(tools, "area-lock"), '#!/bin/sh\necho "$*" >> "$FAKE/lock.log"\n', { mode: 0o755 });
    const r = step("test_develop", { FACTORY_TOOLS: tools });
    expect(r.status, r.out).toBe(1);
    expect(stop()).toMatch(/^the machine was too busy/);
    expect(readFileSync(join(fake, "lock.log"), "utf8")).toBe("release r1 @develop\n");
    expect(existsSync(join(runDir, "develop-tested"))).toBe(false);
  });

  it("baseline_tests has the load check only for quarantined tests", () => {
    expect(script("baseline_tests").match(/^\s*if .*load_check "\$cmd".*$/gm)).toEqual([expect.stringContaining('load_check "$cmd" quarantine')]);
    for (const id of ["baseline_main", "pretest_tests", "test_main"]) expect(script(id), id).not.toContain("load-check.mjs");
    // run_tests_2 is not in this flow any more (#1755)
    expect(flow.steps.some((s) => s.id === "run_tests_2")).toBe(false);
    for (const id of ["run_tests", "run_tests_1", "fixed_tests", "test_develop", "test_back"]) expect(script(id), id).toContain("load-check.mjs");
  });

  /** The real tools, but a baseline-tests that does nothing and an area-lock that can be replaced. */
  function toolsWithoutBaseline(): string {
    const dir = join(tmp, "tools");
    if (!existsSync(dir)) {
      cpSync(TOOLS, dir, { recursive: true });
      writeFileSync(join(dir, "baseline-tests"), "#!/usr/bin/env node\n", { mode: 0o755 });
      // the checks of tools/ load the built library from ../dist, which is next to the copy's parent: link the real one
      symlinkSync(resolve("dist"), join(tmp, "dist"));
    }
    return dir;
  }
});
