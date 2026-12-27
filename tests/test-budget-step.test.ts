import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { readTestRuns } from "../src/steps/slot-waits.js";

// The generated budget step, run through the step harness with a fake `vitest` that reports a 30 s file without waiting.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const FAKE_VITEST = `#!/bin/sh
echo "$*" >> "$FAKE/calls.log"
echo "{\\"testResults\\":[{\\"name\\":\\"$PWD/$2\\",\\"startTime\\":1000,\\"endTime\\":31000,\\"assertionResults\\":[]}]}" > "$FACTORY_TEST_REPORT_DIR/test-report.json"
`;

describe("the time budget step", () => {
  let tmp: string, work: string, fake: string, runDir: string, start: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const step = async (vars: Record<string, string> = {}, env?: Record<string, string>) => {
    rmSync(join(fake, "calls.log"), { force: true });
    const r = await runShellStepAlone({
      flow, stepId: "test_budget_1", workspace: work, runDir, fakeTools: join(fake, "bin"), env,
      vars: { test_cmd: "vitest run", test_slots: "0", test_file_budget_sec: "20", propose_testing_doc: "yes", github_repo: "o/r", develop_branch: "develop", ...vars },
    });
    expect(r.exitCode, r.output).toBe(0);
    return r.output.trimEnd().split("\n");
  };
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trimEnd().split("\n") : []);
  const add = (name: string, text = "a\n") => writeFileSync(join(work, name), text);
  const note = () => existsSync(join(runDir, "testing-note.md"));

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "test-budget-step-"));
    work = join(tmp, "work");
    fake = join(tmp, "fake");
    runDir = join(tmp, "runs", "r1");
    for (const d of [work, join(fake, "bin"), runDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST, { mode: 0o755 });
    vi.stubEnv("FAKE", fake);
    vi.stubEnv("HOME", tmp);
    add("a.txt");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
    git("add", ".");
    git("commit", "-qm", "start");
    start = git("rev-parse", "HEAD");
  });
  beforeEach(() => {
    git("checkout", "-qf", "develop");
    git("clean", "-qfd");
    mkdirSync(join(work, "tests"), { recursive: true });
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("runs a new test file alone and says it is over, leaving the step's times alone", async () => {
    add("tests/slow.test.ts");
    writeFileSync(join(runDir, "test-times.json"), "full run");
    expect(await step()).toContain("OVER  tests/slow.test.ts  30 s (budget 20 s) — no test-budget: reason in the file");
    expect(calls()).toEqual(["run tests/slow.test.ts"]);
    expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe("full run");
  });

  it("records each file it runs alone, for the slow-step check (#1659)", async () => {
    const record = async (budget = "60") => {
      const records = mkdtempSync(join(tmp, "records-"));
      await step({ test_file_budget_sec: budget }, { FACTORY_TEST_SLOT_WAIT_DIR: records });
      return readTestRuns(records);
    };
    for (let i = 0; i < 3; i++) add(`tests/f${i}.test.ts`);
    expect(await record()).toEqual({ alone: 3 });
    // The fake reports 30 s: over a 20 s budget, each file also counts as `over` (#2015).
    expect(await record("20")).toEqual({ alone: 3, over: 3 });
    git("clean", "-qfd");
    expect(await record()).toEqual({});
  });

  it("shows the reason in the file", async () => {
    add("tests/slow.test.ts", "// test-budget: a real server\n");
    expect((await step()).join("\n")).toContain("reason in the file: a real server");
  });

  it("checks every changed file, also more than ten", async () => {
    for (let i = 0; i < 11; i++) add(`tests/f${i}.test.ts`);
    expect(await step()).toContain("11 file(s) over the budget.");
    expect(calls()).toHaveLength(11);
  });

  it("sees a test file committed on a local feature branch", async () => {
    git("update-ref", "refs/remotes/origin/develop", start);
    git("checkout", "-q", "-b", "feature");
    add("tests/done.test.ts");
    git("add", ".");
    git("commit", "-qm", "done");
    expect((await step()).join("\n")).toContain("no new or changed test files");
    expect((await step({ github_repo: "local:x" })).join("\n")).toContain("OVER  tests/done.test.ts");
  });

  it("says in one line why it did not check", async () => {
    expect(await step()).toEqual(["time budget: not checked — no new or changed test files"]);
    add("tests/slow.test.ts");
    expect(await step({ test_file_budget_sec: "0" })).toEqual(["time budget: off (test_file_budget_sec is 0)"]);
    expect(await step({ test_cmd: "make test" })).toEqual(["time budget: not checked — `make test` cannot run one test file alone"]);
    expect(await step({ test_cmd: "go test ./..." })).toEqual(["time budget: not checked — go test runs a whole package, not one file"]);
    expect(calls()).toEqual([]);
  });

  it("writes the TESTING.md tip only when there is none and it is on", async () => {
    await step();
    expect(note()).toBe(true);
    await step({ propose_testing_doc: "no" });
    expect(note()).toBe(false);
    await step();
    mkdirSync(join(work, "docs"), { recursive: true });
    add("docs/TESTING.md");
    await step();
    expect(note()).toBe(false);
  });
});
