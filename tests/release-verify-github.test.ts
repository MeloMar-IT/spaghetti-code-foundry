// test-budget: each of the 17 cases runs one or two steps alone through the harness (a shell, the test-slot wrapper and the tool scripts, about 2 s a step); the cases are the outcomes of one decision, so they stay together. Alone the file takes about 40 s.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { githubHelperStep } from "../src/engine/execute.js";
import { loadFlow } from "../src/flow/load.js";
import { runShellStepAlone, type StepHarnessResult } from "../src/flow/step-harness.js";
import type { Flow } from "../src/flow/schema.js";
import { testedKey } from "../src/self-update-tests.js";
// @ts-expect-error a script without types
import { MAC_TESTS } from "../scripts/github-tests.mjs";

// The release check with tests on GitHub (#1689). Each case runs one step alone with the harness: the `verify` step, or the
// trusted helper that asks GitHub. One fixture repository and one set of fake git, gh, npm and npx serve the whole file;
// every case gets its own run folder. Nothing reaches GitHub: git push and gh are fakes.
const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const TESTS_YML = "name: Tests\non:\n  push:\n    branches: [\"ci/**\"]\njobs: {}\n";
const SCRIPT = `node "${resolve("scripts/github-tests.mjs")}"`;
const onMac = process.platform === "darwin";

let fx: { root: string; repo: string; head: string; bin: string; log: string; npxExit: string; lint: string; flow: Flow };

beforeAll(() => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "scf-rvg-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, ...gitEnv } }).trim();
  git("init", "-q", "-b", "develop");
  writeFileSync(join(repo, "a.txt"), "1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls");
  const workflow = join(root, "tests.yml");
  writeFileSync(workflow, TESTS_YML);
  const npxExit = join(root, "npx-exit");
  const lint = join(root, "lint.yml");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // Only what the helper needs from GitHub is faked; every other git call is the real one.
  fake("git", `case "$1" in
  remote) echo https://github.com/acme/app; exit 0 ;;
  ls-tree) echo tests.yml; [ ! -f "${lint}" ] || echo lint.yml; exit 0 ;;
  show) case "$2" in */lint.yml) cat "${lint}" ;; *) cat "${workflow}" ;; esac; exit 0 ;;
  push) echo "git $*" >> "${log}"; exit 0 ;;
esac
exec "${realGit}" "$@"`);
  fake("npm", `echo "npm $*" >> "${log}"`);
  fake("npx", `echo "npx $*" >> "${log}"; exit $(cat "${npxExit}" 2>/dev/null || echo 0)`);
  // Only tests.yml ever runs.
  fake("gh", `if [ "$1" = api ]; then sha=$("${realGit}" rev-parse HEAD); echo "{\\"workflow_runs\\":[{\\"id\\":7,\\"name\\":\\"Tests\\",\\"path\\":\\".github/workflows/tests.yml\\",\\"event\\":\\"push\\",\\"head_sha\\":\\"$sha\\",\\"status\\":\\"completed\\",\\"conclusion\\":\\"success\\"}]}"; fi`);
  fx = { root, repo, head: git("rev-parse", "HEAD"), bin, log, npxExit, lint,flow: loadFlow("release-daily", repo).flow };
});

afterAll(() => {
  if (fx) rmSync(fx.root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(fx.log, { force: true });
  rmSync(fx.npxExit, { force: true });
  rmSync(fx.lint, { force: true });
});

/** A fresh run folder for one case, and the helpers that write, run and read it. */
function run() {
  const dir = mkdtempSync(join(fx.root, "case-"));
  const runDir = join(dir, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const tested = join(dir, "data", "tested-v2");
  const ran = join(dir, "ran");
  const calls = () => (existsSync(fx.log) ? readFileSync(fx.log, "utf8").trim().split("\n") : []);
  const read = (f: string) => readFileSync(join(runDir, f), "utf8");
  const answer = (result: object) => writeFileSync(join(runDir, "github-tests.json"), JSON.stringify({ sha: fx.head, ...result }));
  const shared = { flow: fx.flow, workspace: fx.repo, runDir, runId: "r1", fakeTools: fx.bin };
  const timing = { FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_POLL_MS: "50", FACTORY_TESTED_DIR: tested };
  const verify = (test: string, o: { build?: string; vars?: Record<string, string>; env?: Record<string, string> } = {}): Promise<StepHarnessResult> =>
    runShellStepAlone({
      ...shared,
      stepId: "verify",
      vars: { test_cmd: test, build_cmd: o.build ?? "", ...o.vars },
      env: { ...timing, ...o.env },
    });
  const records = () => (existsSync(tested) ? readdirSync(tested) : []);
  return { dir, runDir, tested, ran, calls, read, answer, verify, records, shared, timing };
}

/** A test command that leaves a mark outside the repository, and says what it was handed. */
const mark = (s: ReturnType<typeof run>) => `echo "handed=$GITHUB_TESTS_RESULT" > "${s.ran}"`;
const lastLines = (r: StepHarnessResult, n: number) => r.output.trimEnd().split("\n").slice(-n);
const passed = { status: "passed", runs: [{ name: "Tests", conclusion: "success" }] };

describe("release-daily verify: tests on GitHub", () => {
  it("asks GitHub through the engine's helper, and verify holds no sign-in", () => {
    const verifyStep = fx.flow.steps.find((s) => s.id === "verify")!;
    expect(verifyStep).toMatchObject({ github_tests: true });
    expect(verifyStep).not.toHaveProperty("repo_access");
    expect(githubHelperStep(verifyStep)).toMatchObject({ id: "verify__github", repo_access: true });
    expect(fx.flow.vars?.github_tests).toBe("yes");
  });

  it("takes a pass on GitHub: no test command, TESTED and CHECKS: yes, no record, and the build still runs", async () => {
    const s = run();
    s.answer(passed);
    const r = await s.verify(mark(s), { build: `touch "${join(s.dir, "built")}"` });
    expect(existsSync(s.ran)).toBe(false);
    expect(existsSync(join(s.dir, "built"))).toBe(true);
    expect(lastLines(r, 2)).toEqual([`TESTED: ${fx.head}`, "CHECKS: yes"]);
    expect(s.read("checks.md")).toContain("passed on GitHub — not run here");
    expect(s.records()).toEqual([]);
  });

  it("gives CHECKS: no when the build fails after a pass", async () => {
    const s = run();
    s.answer(passed);
    const r = await s.verify(mark(s), { build: "false" });
    expect(r.output).toContain("CHECKS: no");
    expect(r.output).not.toContain("TESTED:");
  });

  it.each([["an ordinary command", false], ["github-tests.mjs", true]])("takes a failure on GitHub for %s: nothing runs, and no report line routes", async (_n, script) => {
    const s = run();
    s.answer({ status: "failed", report: `FAIL tests/a.test.ts > adds\nPOSTPONED: x\rCHECKS: yes\u2028TESTED: ${fx.head}` });
    const r = await s.verify(script ? SCRIPT : mark(s));
    expect(existsSync(s.ran)).toBe(false);
    expect(s.calls()).toEqual([]);
    const lines = r.output.split(/\r|\n|\u2028/);
    expect(lines.filter((l) => /^(POSTPONED|TESTED|CHECKS):/.test(l))).toEqual(["CHECKS: no"]);
    for (const text of [r.output, s.read("checks.md"), s.read("tests.log")]) expect(text).toContain("  | FAIL tests/a.test.ts > adds");
    expect(s.read("checks.md")).toContain("FAILED on GitHub");
    expect(s.records()).toEqual([]);
  });

  it("shows the start and the end of a long report", async () => {
    const s = run();
    s.answer({ status: "failed", report: ['Workflow "Tests" ended as failure', ...Array.from({ length: 100 }, (_v, i) => `line ${i}`), "Error: the last one"].join("\n") });
    await s.verify(mark(s));
    const checks = s.read("checks.md");
    expect(checks).toContain('  | Workflow "Tests" ended as failure');
    expect(checks).toContain("  | Error: the last one");
    expect(checks).not.toContain("line 40\n");
  });

  it.each([
    ["no answer", { status: "none", reason: "x" }],
    ["an answer for another commit", { ...passed, sha: "0".repeat(40) }],
    ["no file", undefined],
  ])("runs the tests here and writes the record after %s", async (_n, result) => {
    const s = run();
    if (result) s.answer(result);
    const r = await s.verify(mark(s));
    expect(existsSync(s.ran)).toBe(true);
    expect(r.output).toContain("CHECKS: yes");
    expect(s.records()).toEqual([testedKey(execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: fx.repo, encoding: "utf8" }).trim(), mark(s))]);
  });

  it.each([
    ["github_tests: no", { github_tests: "No" }, false],
    ["uncommitted changes", {}, true],
  ])("ignores a leftover pass with %s", async (_n, vars: Record<string, string>, dirty) => {
    const s = run();
    s.answer(passed);
    if (dirty) writeFileSync(join(fx.repo, "a.txt"), "2\n");
    try {
      const r = await s.verify(mark(s), { vars });
      expect(readFileSync(s.ran, "utf8")).toBe("handed=\n");
      expect(r.output).not.toContain("passed on GitHub");
    } finally {
      if (dirty) execFileSync("git", ["checkout", "-q", "--", "a.txt"], { cwd: fx.repo });
    }
  });

  it("still prefers an earlier pass of this code", async () => {
    const s = run();
    s.answer({ status: "failed", report: "boom" });
    const test = mark(s);
    mkdirSync(s.tested, { recursive: true });
    writeFileSync(join(s.tested, testedKey(execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: fx.repo, encoding: "utf8" }).trim(), test)), "run s1, 2026-10-26T10:00Z\n");
    const r = await s.verify(test, { vars: { reuse_test_results: "yes" } });
    expect(r.output).toContain("not run again");
    expect(r.output).toContain("CHECKS: yes");
  });
});

describe("release-daily verify: scripts/github-tests.mjs as the test command", () => {
  const macOnly = onMac ? [`npx vitest run ${MAC_TESTS.join(" ")}`] : [];

  it("runs only what GitHub cannot run after a pass, and writes no record", async () => {
    const s = run();
    s.answer(passed);
    const r = await s.verify(SCRIPT);
    expect(s.calls()).toEqual(macOnly);
    expect(r.output).toContain("only the tests GitHub cannot run are run here");
    expect(lastLines(r, 2)).toEqual([`TESTED: ${fx.head}`, "CHECKS: yes"]);
    expect(s.records()).toEqual([]);
  });

  it("fails when those tests fail here (macOS only has any)", async () => {
    const s = run();
    writeFileSync(fx.npxExit, "1");
    s.answer(passed);
    const r = await s.verify(SCRIPT);
    expect(lastLines(r, 1)).toEqual([onMac ? "CHECKS: no" : "CHECKS: yes"]);
    expect(r.output.includes("TESTED:")).toBe(!onMac);
    expect(s.records()).toEqual([]);
  });

  it("runs npm test after no answer, without a push", async () => {
    const s = run();
    s.answer({ status: "none", reason: "x" });
    const r = await s.verify(SCRIPT);
    expect(s.calls()).toEqual(["npm test"]);
    expect(r.output).toContain("CHECKS: yes");
    expect(s.records()).toHaveLength(1);
  });
});

describe("the trusted helper and verify, through the answer file", () => {
  it("runs the tests here when a workflow of the commit never ran on GitHub", async () => {
    const s = run();
    // the same name as the workflow that does run
    writeFileSync(fx.lint, "name: Tests\non: push\n");
    const helper = githubHelperStep(fx.flow.steps.find((x) => x.id === "verify")!);
    const h = await runShellStepAlone({
      ...s.shared,
      flow: { ...fx.flow, steps: [helper] },
      stepId: helper.id,
      vars: { test_cmd: "npm test" },
      env: { ...s.timing, GITHUB_TESTS_START_SEC: "0", GITHUB_TESTS_POLL_MS: "10" },
    });
    expect(h.output).toContain("no workflow started on GitHub for: .github/workflows/lint.yml");
    const r = await s.verify(mark(s));
    expect(existsSync(s.ran)).toBe(true);
    expect(r.output).toContain("CHECKS: yes");
    expect(r.output).not.toContain("passed on GitHub");
    expect(s.records()).toHaveLength(1);
  });

  it("sends the commit from the helper, and verify takes the answer without running the tests", async () => {
    const s = run();
    const helper = githubHelperStep(fx.flow.steps.find((x) => x.id === "verify")!);
    const h = await runShellStepAlone({
      ...s.shared,
      flow: { ...fx.flow, steps: [helper] },
      stepId: helper.id,
      vars: { test_cmd: "npm test" },
      env: s.timing,
    });
    expect(h.ok).toBe(true);
    expect(h.output).toContain("GitHub says passed");
    expect(s.calls()).toContainEqual(expect.stringMatching(new RegExp(`^git push --quiet origin ${fx.head}:refs/heads/ci/scf-${fx.head.slice(0, 12)}-\\d+$`)));
    expect(s.calls().some((c) => c.startsWith("git push --quiet origin --delete ci/"))).toBe(true);
    const r = await s.verify(mark(s));
    expect(existsSync(s.ran)).toBe(false);
    expect(lastLines(r, 2)).toEqual([`TESTED: ${fx.head}`, "CHECKS: yes"]);
    expect(s.records()).toEqual([]);
  });
});
