import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";

// Quarantine in the generated test steps, run for real with a fake `vitest`. No server, no agent, no governor.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);

// The whole suite fails by a timeout while $FAKE/TIMEOUT is there; alone the file passes unless $FAKE/ALONE_FAILS is.
const FAKE_VITEST = `#!/bin/sh
fail() { echo " FAIL  tests/a.test.ts > a > slow"; echo "Error: Test timed out in 5000ms."; exit 1; }
case "$*" in
  *tests/*) [ -f "$FAKE/ALONE_FAILS" ] && fail; echo " Test Files  1 passed (1)"; echo "      Tests  1 passed (1)"; exit 0 ;;
esac
[ -f "$FAKE/TIMEOUT" ] && fail
echo "all passed"
`;
const KEY = "tests/a.test.ts\ta slow";

describe("quarantine in the test steps", () => {
  let tmp: string, work: string, fake: string;
  const env = (extra: Record<string, string>) => ({
    ...process.env, PATH: `${join(fake, "bin")}${delimiter}${process.env.PATH}`, FAKE: fake, FACTORY_TOOLS: resolve("tools"),
    FACTORY_VAR_TEST_CMD: "vitest run", FACTORY_VAR_QUICK_TEST_CMD: "", FACTORY_VAR_TEST_SLOTS: "0", FACTORY_VAR_REUSE_TEST_RESULTS: "yes",
    FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_TEST_SILENCE_MINUTES: "0", FACTORY_ENV_STOP_FILE: join(fake, "env-stop"),
    FACTORY_TEST_SLOT_WAIT_DIR: "", FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_VAR_QUARANTINE_MAX: "5", FACTORY_VAR_QUARANTINE_PROTECTED: "",
    FACTORY_VAR_STATIC_CHECK_CMD: "off", FACTORY_VAR_FLOW_CHECK: "no",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
  });
  const step = (id: string, run = "r1", extra: Record<string, string> = {}) => {
    const runDir = join(tmp, "runs", run);
    mkdirSync(runDir, { recursive: true });
    const r = spawnSync("sh", ["-c", script(id).replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env: env({ FACTORY_RUN_ID: run, ...extra }) });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env: env({}) }).stdout.trim();
  const state = () => JSON.parse(readFileSync(join(tmp, "quarantine.json"), "utf8")).repos["o/r"].tests;
  const quarantine = () => writeFileSync(join(tmp, "quarantine.json"), JSON.stringify({ version: 1, repos: { "o/r": { tests: { [KEY]: { target: "tests/a.test.ts", test: "a > slow", targets: ["tests/a.test.ts"], runs: [], since: new Date().toISOString(), until: new Date(Date.now() + 86_400_000).toISOString(), issue: 7 } } } } }));
  const set = (name: string) => writeFileSync(join(fake, name), "");

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "quarantine-step-"));
    work = join(tmp, "work"); fake = join(tmp, "fake");
    mkdirSync(join(work, "tests"), { recursive: true });
    mkdirSync(join(fake, "bin"), { recursive: true });
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST, { mode: 0o755 });
    writeFileSync(join(work, "tests", "a.test.ts"), "a\n");
    git("init", "-q", "-b", "develop");
    git("add", "."); git("commit", "-qm", "start");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("counts the load failures of three runs and quarantines; a clean run starts the count again", () => {
    set("TIMEOUT");
    step("run_tests", "r1");
    rmSync(join(fake, "TIMEOUT"));
    step("run_tests", "r2");
    expect(state()).toEqual({});
    set("TIMEOUT");
    for (const run of ["r3", "r4", "r5"]) step("run_tests", run);
    expect(state()[KEY].since).toBeTruthy();
    expect(state()[KEY].runs.map((r: { run: string }) => r.run)).toEqual(["r3", "r4", "r5"]);
  });

  it("a quarantined test that passes alone does not block the story's steps, and its result is shown", () => {
    quarantine();
    set("TIMEOUT");
    const r = step("run_tests");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("FAIL  tests/a.test.ts > a > slow");
    expect(r.out).toContain("quarantine: tests/a.test.ts > a > slow failed by a timeout and passed alone");
    expect(r.out).toContain("result: PASSED except quarantined tests");
    const base = step("baseline_tests", "r2");
    expect(base.status, base.out).toBe(0);
    expect(base.out).toContain("result: PASSED except quarantined tests");
    // such a pass is never remembered as a tested tree
    expect(existsSync(join(tmp, "tested-v2"))).toBe(false);
  });

  it("a quarantined test that fails alone too still blocks", () => {
    quarantine();
    set("TIMEOUT"); set("ALONE_FAILS");
    expect(step("run_tests").status).toBe(1);
  });

  it("the tests on the merge with develop count a quarantined test", () => {
    quarantine();
    set("TIMEOUT");
    const r = step("test_develop");
    expect(r.status, r.out).toBe(1);
    expect(r.out).not.toContain("PASSED except quarantined");
  });
});
