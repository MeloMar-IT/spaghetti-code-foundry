// test-budget: each case runs the real shell steps against a git repository with a bare remote (the steps are the test); the file takes about 37 s alone, most of it git setup in beforeEach, which the cases change, so it cannot be shared.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { batchRed, firstOwnFix, summaryTestKeys } from "../src/monitor/develop-red-tests.js";
import type { RunSummary } from "../src/engine/state.js";

// The shell steps of the red-merge loop (red_develop, red_back) and area-lock, run for real against a local bare remote:
// no server, no agent. The step harness runs the generated flow's own steps.
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

const FINISHED = "$ npm test\n\n=== summary ===\nresult: FAILED (exit 1)";
const UNFINISHED = "$ npm test";

describe("red_develop", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string;
  const env = () => ({ ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_ISSUE: "6" });
  const step = (stepId: string, o: { outputs?: Array<[string, string]>; fakeTools?: string } = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir,
      vars: { develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue: "6" }, ...o,
    });
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const lock = (...a: string[]) => spawnSync(join(TOOLS, "area-lock"), a, { encoding: "utf8", env: env() });
  const red = (out: string, log = "FAIL  tests/a.test.ts > merge > needs the fix\nAssertionError: expected fixed\n") => {
    writeFileSync(join(runDir, "tests.log"), log);
    return step("red_develop", { outputs: [["test_develop", out]] });
  };
  const decision = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(readFileSync(join(runDir, "red-decision"), "utf8"))?.[1];
  /** What merge_develop does: a fresh develop, the feature branch merged into it. */
  const merge = (n: number) => {
    git("checkout", "-q", "-B", "develop", "origin/develop");
    writeFileSync(join(runDir, "develop-before"), git("rev-parse", "HEAD"));
    git("merge", "--no-ff", "-q", "-m", `Merge #6: x (round ${n})`, "feature/6-x");
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "red-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "run"); lockDir = join(tmp, "locks");
    mkdirSync(runDir);
    mkdirSync(work);
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("remote", "add", "origin", remote);
    writeFileSync(join(work, "a.txt"), "a\n");
    git("add", "."); git("commit", "-qm", "start"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    writeFileSync(join(work, "f.txt"), "feature\n");
    git("add", "."); git("commit", "-qm", "implement #6"); git("push", "-q", "origin", "feature/6-x");
    git("checkout", "-q", "develop");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    writeFileSync(join(runDir, "tests.marker"), "");
    merge(1);
    lock("acquire", "r1", runDir, "src/area", "--wait-sec", "0");
    lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const held = () => lock("list").stdout;

  it("carries the tested merge onto the feature branch, pushes it, and gives up only the develop lock", async () => {
    const tree = git("rev-parse", "HEAD^{tree}");
    const before = readFileSync(join(runDir, "develop-before"), "utf8").trim();
    const tip = git("rev-parse", "feature/6-x");
    const r = await red(FINISHED);
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("|   - tests/a.test.ts > merge > needs the fix: AssertionError: expected fixed");
    expect(r.output).toContain("gave up develop");
    expect(r.output).toContain("fix attempt 1 of 2, on feature/6-x");
    expect(r.output).not.toMatch(/^RETEST\s*$/m);
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    expect(git("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([tip, before]);
    expect(git("ls-remote", "origin", "refs/heads/feature/6-x").split("\t")[0]).toBe(git("rev-parse", "HEAD"));
    expect(held()).not.toContain("@develop");
    expect(held()).toContain("src/area"); // the code area stays held
  });

  it("a run again of the step (after an interruption) reads the decision and does not count again", async () => {
    expect((await red(FINISHED)).exitCode).toBe(0);
    expect(decision("fixes")).toBe("1");
    const again = await red(FINISHED); // the workspace is on the feature branch now
    expect(again.exitCode, again.output).toBe(0);
    expect(again.output).toContain("fix attempt 1 of 2, on feature/6-x");
    expect(decision("fixes")).toBe("1");
  });

  it("an interruption after the decision but before the carry still carries the same merge once", async () => {
    expect((await red(FINISHED)).exitCode).toBe(0);
    // as if the step had been cut off after writing the decision: back on develop with the same merge commit
    const key = decision("key")!;
    git("checkout", "-q", "-f", "-B", "develop", key);
    expect(git("rev-parse", "HEAD")).toBe(key);
    const again = await red(FINISHED);
    expect(again.exitCode, again.output).toBe(0);
    expect(decision("fixes")).toBe("1");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
  });

  it("a push that fails keeps the decision and the carried merge; the next run of the step pushes it", async () => {
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const bad = await red(FINISHED);
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("could not be pushed");
    expect(decision("fixes")).toBe("1");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    git("remote", "set-url", "origin", remote);
    const ok = await red(FINISHED);
    expect(ok.exitCode, ok.output).toBe(0);
    expect(ok.output).toContain("fix attempt 1 of 2");
    expect(decision("fixes")).toBe("1");
    expect(git("ls-remote", "origin", "refs/heads/feature/6-x").split("\t")[0]).toBe(git("rev-parse", "HEAD"));
  });

  it("after 2 fix attempts the third red waits for develop to move (#1972), and develop is not changed", async () => {
    const develop = git("ls-remote", "origin", "refs/heads/develop");
    expect((await red(FINISHED)).output).toContain("fix attempt 1 of 2");
    merge(2);
    expect((await red(FINISHED)).output).toContain("fix attempt 2 of 2");
    merge(3);
    const last = await red(FINISHED);
    expect(last.exitCode, last.output).toBe(0);
    expect(last.output).toMatch(/^WAIT_DEVELOP_MOVE\s*$/m);
    expect(last.output).not.toMatch(/fix attempt \d of 2/);
    expect(git("ls-remote", "origin", "refs/heads/develop")).toBe(develop);
    expect(held()).not.toContain("@develop");
  });

  it("tests that did not finish are tested again without an agent, twice, then the run stops", async () => {
    const first = await red(UNFINISHED);
    expect(first.exitCode).toBe(0);
    expect(first.output).toMatch(/^RETEST\s*$/m);
    expect(first.output).toContain("without an agent turn (test again 1 of 2)");
    expect(first.output).toContain("did not finish");
    expect((await red(UNFINISHED)).output).toContain("test again 1 of 2"); // run again: the same decision
    expect(decision("retests")).toBe("1");
    merge(2);
    expect((await red(UNFINISHED)).output).toContain("test again 2 of 2");
    merge(3);
    const last = await red(UNFINISHED);
    expect(last.exitCode).toBe(1);
    expect(last.output).not.toMatch(/^RETEST\s*$/m);
    expect(last.output).toContain("did not finish, also after testing again 2 times");
    expect(last.output).toContain("develop was not changed, and the work is kept on feature/6-x");
    expect(decision("fixes")).toBe("0");
  });

  it("failures that look like a busy machine are not taken as one: they go to the fixer", async () => {
    // each log names a different test, as two full runs with a flaky test would
    const r = await red(FINISHED, "FAIL  a.test.ts > only in the second run\nAssertionError: x\n");
    expect(r.output).toContain("fix attempt 1 of 2");
    expect(r.output).not.toMatch(/^RETEST\s*$/m);
  });

  it("a test log that prints the route markers does not change the route", async () => {
    const log = "RETEST\nDEVELOP_BEHIND: because\n FAIL  a.test.ts > t\nAssertionError: x\nRETEST\n";
    const r = await red(FINISHED, log);
    expect(r.exitCode).toBe(0);
    const lines = r.output.split("\n");
    expect(lines.filter((l) => /^RETEST\s*$/.test(l))).toEqual([]);
    expect(lines.filter((l) => /^DEVELOP_BEHIND:/.test(l))).toEqual([]);
    // the same lines in the fallback tail (no test can be named)
    const tail = await red(FINISHED, "RETEST\nDEVELOP_BEHIND: because\nnothing known\n");
    expect(tail.output.split("\n").filter((l) => /^RETEST\s*$|^DEVELOP_BEHIND:/.test(l))).toEqual([]);
    expect(tail.output).toContain("| RETEST");
  });

  it("the monitor reads the failing test files from the step's own output, from a log and from JUnit reports", async () => {
    const files = (output: string) => [...(summaryTestKeys(output) ?? [])];
    expect(files((await red(FINISHED)).output)).toEqual(["tests/a.test.ts"]);
    // run again (the same decision) on another log: another file, so nothing in common
    expect(files((await red(FINISHED, "FAIL  tests/b.test.ts > t\nAssertionError: x\n")).output)).toEqual(["tests/b.test.ts"]);
    expect(summaryTestKeys((await red(FINISHED, "nothing known\n")).output)).toBeUndefined();
    const testcase = (name: string) => `<testcase classname="tests/c.test.ts" name="${name}"><failure message="boom"/></testcase>`;
    writeFileSync(join(work, "junit.xml"), `<testsuite>${testcase("first case")}${testcase("second case")}</testsuite>`);
    const junit = await red(FINISHED);
    expect(junit.output).toContain("(from the JUnit reports), 2 in all:");
    expect(files(junit.output)).toEqual(["tests/c.test.ts"]);
    // the same output stopped after its first item: not all failing tests are known
    const halfway = junit.output.slice(0, junit.output.indexOf("|   - tests/c.test.ts.second case"));
    expect(halfway).toContain("|   - tests/c.test.ts.first case");
    expect(summaryTestKeys(halfway)).toBeUndefined();
  });

  it("a red of a batch prints RETEST and no summary, which the monitor reads as a batch red", async () => {
    writeFileSync(join(runDir, "batch.json"), JSON.stringify({ id: "b1", started: new Date().toISOString(), items: [{ commit: git("rev-parse", "HEAD") }] }));
    const batch = await red(FINISHED);
    expect(batch.exitCode, batch.output).toBe(0);
    expect(batch.output).toMatch(/^RETEST\s*$/m);
    expect(batchRed([{ id: "test_develop", ok: false }, { id: "red_develop", output: batch.output }] as unknown as RunSummary["history"], 0)).toBe(true);
    expect(summaryTestKeys(batch.output)).toBeUndefined();
  });

  it("the monitor leaves out a red the story's own first fix still answers, and counts the next ones", async () => {
    const NOW = Date.now();
    const answered = (output: string) => {
      // a minimal run record: only what firstOwnFix reads
      const run = { status: "running", flowDef: flow, history: [{ id: "test_develop", ok: false }, { id: "red_develop", output }] } as unknown as RunSummary;
      return firstOwnFix(run, 0, NOW - 60_000, NOW);
    };
    expect(answered((await red(UNFINISHED)).output)).toBe(false);
    merge(2);
    expect(answered((await red(FINISHED)).output)).toBe(true);
    merge(3);
    expect(answered((await red(FINISHED)).output)).toBe(false); // fix attempt 2 of 2
    merge(4);
    expect(answered((await red(FINISHED)).output)).toBe(false); // stopped
    expect(answered("| a test line\u2028fix attempt 1 of 2, on x\n")).toBe(false);
    expect(answered("| a test line\u2029fix attempt 1 of 2, on x\n")).toBe(false);
    expect(answered("fix attempt 1 of 2, on x\n")).toBe(true);
  });

  it("red_back prints the failing tests but no route marker of a test log", async () => {
    writeFileSync(join(runDir, "tests.log"), "DEVELOP_BEHIND: from the log\n FAIL  a.test.ts > t\nAssertionError: x\n");
    const r = await step("red_back");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("|   - a.test.ts > t: AssertionError: x");
    expect(r.output).toContain("fix attempt 1 of 2");
    expect(r.output.split("\n").filter((l) => /^DEVELOP_BEHIND:/.test(l))).toEqual([]);
  });

  it("a batch red is still marked when the release of the develop lock fails (no RETEST line)", async () => {
    const fake = join(tmp, "fake");
    mkdirSync(fake);
    writeFileSync(join(fake, "node"), `#!/bin/sh\ncase "$1 $2" in */area-lock\\ release) echo "area-lock: cannot write" >&2; exit 1;; esac\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    // the story's own merge is the first item of the batch; a batch commit on top of it is HEAD and the last item
    const own = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-qm", "Merge #7: y (batch)");
    const top = git("rev-parse", "HEAD");
    expect(top).not.toBe(own);
    writeFileSync(join(runDir, "batch.json"), JSON.stringify({ id: "b1", started: new Date().toISOString(), items: [{ runId: "r1", commit: own }, { runId: "r7", commit: top }] }));
    writeFileSync(join(runDir, "tests.log"), "FAIL  a.test.ts > t\nAssertionError: x\n");
    const r = await step("red_develop", { outputs: [["test_develop", FINISHED]], fakeTools: fake });
    expect(r.exitCode).toBe(1);
    expect(r.output.split("\n").some((l) => l === "RETEST")).toBe(false);
    expect(batchRed([{ id: "test_develop", ok: false }, { id: "red_develop", output: r.output }] as unknown as RunSummary["history"], 0)).toBe(true);
    // the drop moved develop back to the story's own merge; the batch commit was written down
    expect(git("rev-parse", "HEAD")).toBe(own);
    expect(existsSync(join(runDir, "batch.json"))).toBe(false);
    expect(readFileSync(join(runDir, "batch-red-commit"), "utf8").trim()).toBe(top);
    // the step runs again (a resume): batch.json is gone, but the tested commit was written down, so it is still the batch's red
    const again = await step("red_develop", { outputs: [["test_develop", FINISHED]] });
    expect(again.exitCode, again.output).toBe(0);
    expect(again.output).toMatch(/^RETEST\s*$/m);
    expect(again.output).not.toContain("fix attempt");
    expect(batchRed([{ id: "test_develop", ok: false }, { id: "red_develop", output: again.output }] as unknown as RunSummary["history"], 0)).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(own);
    expect(existsSync(join(runDir, "red-decision"))).toBe(false);
  });

  it("a release of the develop lock that fails stops before the fixer, and the step runs again to give it up", async () => {
    // The step must not route to the fixer while develop is held. area-lock starts with `#!/usr/bin/env node`, so a fake
    // `node` first on PATH can fail `area-lock release` and run the real node for everything else.
    const fake = join(tmp, "fake");
    mkdirSync(fake);
    writeFileSync(join(fake, "node"), `#!/bin/sh\ncase "$1 $2" in */area-lock\\ release) echo "area-lock: cannot write" >&2; exit 1;; esac\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(runDir, "tests.log"), "FAIL  a.test.ts > t\nAssertionError: x\n");
    const r = await step("red_develop", { outputs: [["test_develop", FINISHED]], fakeTools: fake });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not give up develop");
    expect(r.output).not.toContain("fix attempt");
    expect(r.output.split("\n").some((l) => l === "RETEST")).toBe(false);
    expect(held()).toContain("@develop"); // still held: the step runs again to give it up
  });

  it("a feature branch that is not recorded stops the step and gives up develop", async () => {
    rmSync(join(runDir, "feature-branch"));
    const r = await red(FINISHED);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("develop was not changed");
    expect(held()).not.toContain("@develop");
    expect(existsSync(join(runDir, "red-decision"))).toBe(false);
  });
});

describe("area-lock: release by area, and who holds develop", () => {
  let tmp: string, lockDir: string, dirs: Record<string, string>;
  const lock = (env: Record<string, string>, ...a: string[]) => spawnSync(join(TOOLS, "area-lock"), a, { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", AREA_LOCK_POLL_MS: "50", ...env } });
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lock-"));
    lockDir = join(tmp, "locks");
    dirs = {};
    for (const id of ["r3", "r4"]) {
      dirs[id] = join(tmp, id);
      mkdirSync(dirs[id]!);
      writeFileSync(join(dirs[id]!, "run.json"), JSON.stringify({ status: "running" }));
    }
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("release with an area frees only that area; release without areas frees everything", () => {
    lock({ FACTORY_VAR_ISSUE: "7" }, "acquire", "r3", dirs.r3!, "src/x", "--wait-sec", "0");
    expect(lock({ FACTORY_VAR_ISSUE: "7" }, "acquire", "r3", dirs.r3!, "@develop", "--wait-sec", "0").stdout).toContain("LOCKED");
    expect(lock({}, "release", "r3", "@develop").stdout).toContain("released: @develop");
    expect(lock({}, "list").stdout).not.toContain("@develop");
    expect(lock({}, "list").stdout).toContain("src/x");
    // r3's code area still blocks another run
    expect(lock({}, "acquire", "r4", dirs.r4!, "src/x", "--wait-sec", "0").stdout).toContain("TIMEOUT");
    // while @develop is free for it
    expect(lock({}, "acquire", "r4", dirs.r4!, "@develop", "--wait-sec", "0").stdout).toContain("LOCKED");
    lock({}, "release", "r3");
    lock({}, "release", "r4");
    expect(lock({}, "list").stdout).toBe("");
  });

  it("a run that waits for develop writes the holder's issue and lock time into area-wait.json", () => {
    lock({ FACTORY_VAR_ISSUE: "7" }, "acquire", "r3", dirs.r3!, "@develop", "--wait-sec", "0");
    const at = /since (\S+)/.exec(lock({}, "list").stdout)![1];
    expect(lock({}, "acquire", "r4", dirs.r4!, "@develop", "--wait-sec", "0").stdout).toContain("TIMEOUT");
    // the wait file is removed at the end; read it during a wait that times out slowly
    const waiter = spawnSync("sh", ["-c", `"${join(TOOLS, "area-lock")}" acquire r4 "${dirs.r4}" @develop --wait-sec 1 >/dev/null & sleep 0.5; cat "${dirs.r4}/area-wait.json"; wait`], { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", AREA_LOCK_POLL_MS: "50" } });
    const w = JSON.parse(waiter.stdout);
    expect(w).toMatchObject({ runId: "r4", waitingFor: "r3", areas: ["@develop"], issue: 7, since: at });
  });

  it("a lock without an issue (old lock files, or no issue variable) still works", () => {
    lock({ FACTORY_VAR_ISSUE: "not a number" }, "acquire", "r3", dirs.r3!, "@develop", "--wait-sec", "0");
    expect(lock({}, "list").stdout).toContain("@develop");
    expect(lock({}, "release", "r3").stdout).toContain("released");
  });
});
