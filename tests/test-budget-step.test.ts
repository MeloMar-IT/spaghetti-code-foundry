import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";

// The generated budget step, run for real with a fake `vitest` that reports a 30 s file without waiting.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = String((flow.steps.find((s) => s.id === "test_budget_1") as { run?: string }).run);
const FAKE_VITEST = `#!/bin/sh
echo "$*" >> "$FAKE/calls.log"
echo "{\\"testResults\\":[{\\"name\\":\\"$PWD/$2\\",\\"startTime\\":1000,\\"endTime\\":31000,\\"assertionResults\\":[]}]}" > "$FACTORY_TEST_REPORT_DIR/test-report.json"
`;

describe("the time budget step", () => {
  let tmp: string, work: string, fake: string, runDir: string, start: string;
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env, PATH: `${join(fake, "bin")}${delimiter}${process.env.PATH}`, FAKE: fake, HOME: tmp, FACTORY_TOOLS: resolve("tools"),
    FACTORY_VAR_TEST_CMD: "vitest run", FACTORY_VAR_TEST_SLOTS: "0", FACTORY_VAR_TEST_FILE_BUDGET_SEC: "20", FACTORY_VAR_PROPOSE_TESTING_DOC: "yes",
    FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_WORKSPACE: "",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
  });
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env: env() }).stdout.trim();
  const step = (extra: Record<string, string> = {}) => {
    rmSync(join(fake, "calls.log"), { force: true });
    const r = spawnSync("sh", ["-c", script.replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env: env(extra) });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout.trimEnd().split("\n");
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
    add("a.txt");
    git("init", "-q", "-b", "develop");
    git("add", ".");
    git("commit", "-qm", "start");
    start = git("rev-parse", "HEAD");
  });
  beforeEach(() => {
    git("checkout", "-qf", "develop");
    git("clean", "-qfd");
    mkdirSync(join(work, "tests"), { recursive: true });
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("runs a new test file alone and says it is over, leaving the step's times alone", () => {
    add("tests/slow.test.ts");
    writeFileSync(join(runDir, "test-times.json"), "full run");
    expect(step()).toContain("OVER  tests/slow.test.ts  30 s (budget 20 s) — no test-budget: reason in the file");
    expect(calls()).toEqual(["run tests/slow.test.ts"]);
    expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe("full run");
  });

  it("shows the reason in the file", () => {
    add("tests/slow.test.ts", "// test-budget: a real server\n");
    expect(step().join("\n")).toContain("reason in the file: a real server");
  });

  it("checks every changed file, also more than ten", () => {
    for (let i = 0; i < 11; i++) add(`tests/f${i}.test.ts`);
    expect(step()).toContain("11 file(s) over the budget.");
    expect(calls()).toHaveLength(11);
  });

  it("sees a test file committed on a local feature branch", () => {
    git("update-ref", "refs/remotes/origin/develop", start);
    git("checkout", "-q", "-b", "feature");
    add("tests/done.test.ts");
    git("add", ".");
    git("commit", "-qm", "done");
    expect(step().join("\n")).toContain("no new or changed test files");
    expect(step({ FACTORY_VAR_GITHUB_REPO: "local:x" }).join("\n")).toContain("OVER  tests/done.test.ts");
  });

  it("says in one line why it did not check", () => {
    expect(step()).toEqual(["time budget: not checked — no new or changed test files"]);
    add("tests/slow.test.ts");
    expect(step({ FACTORY_VAR_TEST_FILE_BUDGET_SEC: "0" })).toEqual(["time budget: off (test_file_budget_sec is 0)"]);
    expect(step({ FACTORY_VAR_TEST_CMD: "make test" })).toEqual(["time budget: not checked — `make test` cannot run one test file alone"]);
    expect(step({ FACTORY_VAR_TEST_CMD: "go test ./..." })).toEqual(["time budget: not checked — go test runs a whole package, not one file"]);
    expect(calls()).toEqual([]);
  });

  it("writes the TESTING.md tip only when there is none and it is on", () => {
    step();
    expect(note()).toBe(true);
    step({ FACTORY_VAR_PROPOSE_TESTING_DOC: "no" });
    expect(note()).toBe(false);
    step();
    mkdirSync(join(work, "docs"), { recursive: true });
    add("docs/TESTING.md");
    step();
    expect(note()).toBe(false);
  });
});
