import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { testedKey } from "../src/self-update-tests.js";

// The test tiers of the generated issue-gitflow steps, run through the step harness with a fake `vitest` and `lint`.
// No server, no agent.
// test-budget: each case runs real shell steps and real git in a temporary folder (about 40 cases); the time is that work, not waiting.
// The change that added the check steps only added names to a list in this file.
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);

describe("the test tiers", () => {
  let tmp: string, work: string, fake: string, runDir: string;
  const step = async (stepId: string, vars: Record<string, string> = {}) => {
    rmSync(join(fake, "calls.log"), { force: true });
    const r = await runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"),
      vars: { test_cmd: "vitest run", quick_test_cmd: "", static_check_cmd: "", test_slots: "0", reuse_test_results: "no", develop_branch: "develop", ...vars },
    });
    return { status: r.exitCode, out: r.output };
  };
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trimEnd().split("\n") : []);
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const passedDir = () => join(tmp, "tested-v2");
  const records = () => (existsSync(passedDir()) ? readdirSync(passedDir()) : []);
  const tree = () => git("rev-parse", "HEAD^{tree}");

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "test-tiers-"));
    work = join(tmp, "work"); fake = join(tmp, "fake"); runDir = join(tmp, "runs", "r1");
    for (const d of [work, join(fake, "bin"), runDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fake, "bin", "vitest"), '#!/bin/sh\necho "$*" >> "$FAKE/calls.log"\n[ ! -f "$FAKE/BUG" ]\n', { mode: 0o755 });
    writeFileSync(join(fake, "bin", "lint"), '#!/bin/sh\n[ ! -f "$FAKE/LINT" ] || { echo "LINT-ERROR"; exit 1; }\n', { mode: 0o755 });
    writeFileSync(join(work, "a.txt"), "a\n");
    vi.stubEnv("FAKE", fake);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("add", "."); git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  // The story's two passes (run_tests, run_tests_1) record a failed static check and still run the tests (#1755); the other test steps stop at it.
  it("a failed static check fails a step that stops at it before any test runs; a passing one lets them run", async () => {
    writeFileSync(join(fake, "LINT"), "");
    const bad = await step("run_tests_3", { static_check_cmd: "lint" });
    expect(bad.status, bad.out).toBe(1);
    expect(bad.out).toContain("LINT-ERROR");
    expect(bad.out).toContain("static checks FAILED (exit 1)");
    expect(calls()).toEqual([]);
    rmSync(join(fake, "LINT"));
    const good = await step("run_tests_3", { static_check_cmd: "lint" });
    expect(good.status, good.out).toBe(0);
    expect(good.out).toContain("static checks passed");
    expect(calls()).toEqual(["run"]);
  });

  it.each(["run_tests", "run_tests_1"])("%s: a failed static check is recorded for the list of findings and the tests still run (#1755)", async (id) => {
    writeFileSync(join(fake, "LINT"), "");
    const bad = await step(id, { static_check_cmd: "lint" });
    expect(bad.status, bad.out).toBe(0);
    expect(bad.out).toContain("static checks FAILED (exit 1) — recorded as a finding; the tests run next");
    expect(calls()).toEqual(["run"]);
    const marker = readFileSync(join(runDir, "static-failed"), "utf8");
    expect(marker).toContain("exit 1");
    expect(marker).toContain("LINT-ERROR");
    // the tests that fail next are a second failure of the same step: the marker stays
    writeFileSync(join(fake, "BUG"), "");
    const both = await step(id, { static_check_cmd: "lint" });
    expect(both.status, both.out).toBe(1);
    expect(existsSync(join(runDir, "static-failed"))).toBe(true);
    // a later pass with a passing check leaves no marker
    rmSync(join(fake, "LINT"));
    rmSync(join(fake, "BUG"));
    const good = await step(id, { static_check_cmd: "lint" });
    expect(good.status, good.out).toBe(0);
    expect(good.out).toContain("static checks passed");
    expect(existsSync(join(runDir, "static-failed"))).toBe(false);
  });

  it.each([
    ["", "static checks: off"],
    ["off", "static checks: off"],
    ["auto", "static checks: none found for this project"],
    ["no-such-check-xyz", "static checks could not run (exit 127) — skipped"],
  ])("static_check_cmd %j says so in one line and the tests run", async (value, line) => {
    const r = await step("run_tests", { static_check_cmd: value });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(line);
    expect(calls()).toEqual(["run"]);
  });

  it("a static check that already fails before the change is off for the story", async () => {
    writeFileSync(join(fake, "LINT"), "");
    const base = await step("baseline_tests", { static_check_cmd: "lint" });
    expect(base.status, base.out).toBe(0);
    expect(base.out).toContain("static checks: off for this story — it already fails before the change (exit 1)");
    expect(existsSync(join(runDir, "static-check-off"))).toBe(true);
    const next = await step("run_tests", { static_check_cmd: "lint" });
    expect(next.status, next.out).toBe(0);
    expect(next.out).toContain("static checks: off for this story");
    expect(next.out).not.toContain("LINT-ERROR");
  });

  it.each(["test_develop", "test_back"])("%s checks a merge an agent changed, and a failure looks like a finished run", async (id) => {
    writeFileSync(join(fake, "LINT"), "");
    writeFileSync(join(runDir, "static-due"), "");
    const r = await step(id, { static_check_cmd: "lint" });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/^=== summary ===$/m);
    expect(r.out).toContain("result: FAILED (static checks, exit 1)");
    expect(calls()).toEqual([]);
    rmSync(join(fake, "LINT"));
    const again = await step(id, { static_check_cmd: "lint" });
    expect(again.status, again.out).toBe(0);
    expect(existsSync(join(runDir, "static-due"))).toBe(false);
  });

  it("the steps after a merge fix ask for the static checks", () => {
    for (const id of ["finish_merge", "finish_back", "check_merge", "check_merge_back", "commit_develop_fix", "commit_back_fix"]) expect(script(id), id).toContain("/static-due");
  });

  it.each([
    ["auto", "affected tests: the full suite runs"],
    ["off", "quick tests: none set"],
    ["no-such-cmd-xyz", "the quick test command could not run (exit 127) — running the full suite"],
    ["./a.txt", "the quick test command could not run (exit 126) — running the full suite"],
  ])("quick_test_cmd %j falls back to the full suite", async (value, line) => {
    const r = await step("run_tests", { quick_test_cmd: value });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(line);
    expect(calls()).toEqual(["run"]);
  });

  it("a quick script that package.json does not have runs the full suite, not the quick one", async () => {
    writeFileSync(join(work, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const missing = await step("run_tests", { quick_test_cmd: "npm run test:quick" });
    expect(missing.status, missing.out).toBe(0);
    expect(missing.out).toContain("quick_test_cmd runs the script test:quick, which package.json does not have — the full suite runs");
    expect(calls()).toEqual(["run"]);
    // A script that package.json has is run as the quick command.
    writeFileSync(join(work, "package.json"), JSON.stringify({ scripts: { "test:quick": "vitest run" } }));
    const present = await step("run_tests", { quick_test_cmd: "npm run test:quick" });
    expect(present.out).toContain("the quick tests of this story");
    expect(present.out).not.toContain("does not have");
  });

  it("disabled or unavailable static checks do not change which tests run", async () => {
    for (const value of ["off", "no-such-check-xyz"]) {
      const r = await step("run_tests", { static_check_cmd: value, quick_test_cmd: "vitest quick" });
      expect(r.status, r.out).toBe(0);
      expect(calls(), value).toEqual(["quick"]);
    }
  });

  it("falls back to the full command, not to the quick one, with a list of failed tests; a real failure stays one", async () => {
    writeFileSync(join(runDir, "failed-tests.txt"), "a.txt\tworks\n");
    const r = await step("run_tests", { quick_test_cmd: "no-such-cmd-xyz" });
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(["run"]);
    writeFileSync(join(fake, "BUG"), "");
    const red = await step("run_tests", { quick_test_cmd: "vitest quick" });
    expect(red.status, red.out).not.toBe(0);
    expect(calls()).toEqual(["quick"]);
  });

  it("ahead of the merge, records the command that really ran", async () => {
    writeFileSync(join(runDir, "trial-merge"), "abc\n");
    writeFileSync(join(runDir, "feature-branch"), "develop\n");
    const reuse = { reuse_test_results: "yes" };
    const quick = await step("pretest_tests", { ...reuse, quick_test_cmd: "vitest quick" });
    expect(quick.out).toContain("tested ahead:");
    expect(records()).toEqual([testedKey(tree(), "vitest quick")]);
    rmSync(passedDir(), { recursive: true });
    writeFileSync(join(runDir, "trial-merge"), "abc\n");
    const fallback = await step("pretest_tests", { ...reuse, quick_test_cmd: "no-such-cmd-xyz" });
    expect(fallback.out).toContain("running the full suite");
    expect(records()).toEqual([testedKey(tree(), "vitest run")]);
  });

  it("reuses a pass recorded without the install step", async () => {
    mkdirSync(passedDir(), { recursive: true });
    writeFileSync(join(passedDir(), testedKey(tree(), "vitest run")), "run earlier, 2026-01-01T00:00Z\n");
    const r = await step("baseline_tests", { test_cmd: "npm ci && vitest run", reuse_test_results: "yes" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("not run again");
    expect(calls()).toEqual([]);
  });

  it("has the setting that lets agents run the quick tests, on by default", () => {
    expect(flow.vars?.agent_quick_tests).toBe("yes");
    expect(flow.var_info?.agent_quick_tests).toMatchObject({ kind: "yes_no", label: expect.any(String), help: expect.stringContaining("quick_test_cmd") });
  });

  describe("the flow check", () => {
    const flowFile = () => {
      mkdirSync(join(work, ".claude-factory", "flows"), { recursive: true });
      writeFileSync(join(work, ".claude-factory", "flows", "x.yaml"),
        "name: x\nsteps:\n  - {id: a, type: shell, run: 'true', on_success: end}\n  - {id: lost, type: shell, run: 'true'}\n");
    };

    it("lists the warnings of a changed flow, and the tests run and pass", async () => {
      flowFile();
      const r = await step("run_tests", { quick_test_cmd: "vitest quick" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("flow check: 1 flow file checked — 1 warning");
      expect(r.out).toContain('nothing reaches step "lost"');
      expect(calls()).toEqual(["quick"]);
    });

    it("runs with static checks empty, ahead of them; and can be turned off", async () => {
      flowFile();
      const on = await step("run_tests");
      expect(on.out).toContain("flow check: 1 flow file");
      expect(on.out.indexOf("flow check:")).toBeLessThan(on.out.indexOf("static checks:"));
      const off = await step("run_tests", { flow_check: "no" });
      expect(off.status, off.out).toBe(0);
      expect(off.out).toContain("flow check: off (flow_check is no)");
      expect(off.out).not.toContain("lost");
    });

    it("when it cannot run, the full command runs, not the quick one, and the step does not fail", async () => {
      git("update-ref", "-d", "refs/remotes/origin/develop");
      const r = await step("run_tests", { quick_test_cmd: "vitest quick" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("flow check: could not run — no origin/develop to compare with; the full test suite runs");
      expect(calls()).toEqual(["run"]);
    });

    it("is in every T0 step, not in test_develop; issue-code-daily says it does not run", () => {
      // run_tests_2 is not in this flow any more (#1755)
      for (const id of ["run_tests", "run_tests_1", "fixed_tests"]) {
        expect(script(id), id).toContain('"$FACTORY_TOOLS/flow-check"');
        expect(script(id), id).toContain('if [ -n "$flow_unchecked" ]; then all_cmd="$cmd"; q=""');
      }
      expect(script("test_develop")).not.toContain("flow-check");
      const daily = parseFlow(readFileSync(resolve("flows/issue-code-daily.yaml"), "utf8"));
      const runs = daily.steps.filter((s) => String((s as { run?: string }).run).includes("flow check: not run — this flow has no T0 static checks"));
      expect(runs.map((s) => s.id)).toEqual(["run_tests"]);
    });
  });

  describe("fixed_tests", () => {
    const report = (...names: string[]) => `<testsuite failures="0">${names.map((n) => `<testcase classname="c" name="${n}"/>`).join("")}</testsuite>`;
    const red = (build = false) => writeFileSync(join(runDir, "baseline-red.json"),
      JSON.stringify({ version: 1, named: build ? [] : ["c.one"], failing: build ? [] : ["c.one"], passed: build ? [] : ["c.two"], ...(build ? { build: true } : {}) }));
    // `vitest <x>` writes the report prepared for x, if any.
    beforeEach(() => {
      writeFileSync(join(fake, "bin", "vitest"), '#!/bin/sh\necho "$*" >> "$FAKE/calls.log"\n[ ! -f "$FAKE/$1.xml" ] || cp "$FAKE/$1.xml" "$FAKE/../work/junit.xml"\n', { mode: 0o755 });
      writeFileSync(join(fake, "run.xml"), report("one", "two"));
    });
    const quick = () => step("fixed_tests", { quick_test_cmd: "vitest quick" });

    it("keeps to the quick tests when their reports show every test needed", async () => {
      red();
      writeFileSync(join(fake, "quick.xml"), report("one", "two"));
      const r = await quick();
      expect(r.status, r.out).toBe(0);
      expect(calls()).toEqual(["quick"]);
      expect(r.out).toContain("FIXED TESTS: ok");
    });

    it.each([["no reports", undefined], ["incomplete reports", report("one")]])("runs the full suite after quick tests with %s", async (_name, xml) => {
      red();
      if (xml) writeFileSync(join(fake, "quick.xml"), xml);
      const r = await quick();
      expect(r.status, r.out).toBe(0);
      expect(calls()).toEqual(["quick", "run"]);
      expect(r.out).toContain("running the full suite");
      // a full run that lost a test still fails
      writeFileSync(join(fake, "run.xml"), report("one"));
      const bad = await quick();
      expect(bad.status, bad.out).toBe(1);
      expect(bad.out).toContain("did not run now");
    });

    it("always runs the full suite for a build fix", async () => {
      red(true);
      const r = await quick();
      expect(r.status, r.out).toBe(0);
      expect(calls()).toEqual(["run"]);
      expect(r.out).toContain("the full suite runs here, not quick_test_cmd");
    });
  });
});

describe("detect-commands check", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "detect-check-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const files = (all: Record<string, string>) => {
    for (const [name, text] of Object.entries(all)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text, { mode: name === "gradlew" ? 0o755 : 0o644 });
    }
  };
  const detect = (kind = "check") => spawnSync(join(TOOLS, "detect-commands"), [kind], { cwd: dir, encoding: "utf8" }).stdout.trim();
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

  it.each<[string, Record<string, string>, string]>([
    ["npm, not installed", { "package.json": pkg({ lint: "x", typecheck: "y" }) }, "npm install && npm run typecheck && npm run lint"],
    ["npm, installed", { "package.json": pkg({ lint: "x" }), "node_modules/.keep": "" }, "npm run lint"],
    ["Go", { "go.mod": "" }, "go vet ./..."],
    ["Cargo", { "Cargo.toml": "" }, "cargo clippy -- -D warnings"],
    ["Gradle", { gradlew: "" }, "./gradlew check -x test"],
    ["Maven", { "pom.xml": "" }, "mvn -q verify -DskipTests"],
    ["ruff", { "pyproject.toml": "[tool.ruff]\n" }, "ruff check ."],
    ["Makefile", { Makefile: "check:\n\ttrue\nlint:\n\ttrue\n" }, "make lint"],
    ["Makefile without lint", { Makefile: "check:\n\ttrue\n" }, ""],
    ["unknown", {}, ""],
    ["Go before Makefile", { "go.mod": "", Makefile: "lint:\n\ttrue\n" }, "go vet ./..."],
    ["pinned", { "go.mod": "", ".claude-factory/config.yaml": 'vars:\n  static_check_cmd: "make vet"\n' }, "make vet"],
    ["pinned off", { "go.mod": "", ".claude-factory/config.yaml": "vars:\n  static_check_cmd: off\n" }, ""],
  ])("%s", (_name, all, expected) => {
    files(all);
    expect(detect()).toBe(expected);
  });

  it("leaves the lint command of Gradle as it was", () => {
    files({ gradlew: "" });
    expect(detect("lint")).toBe("./gradlew check");
  });
});
