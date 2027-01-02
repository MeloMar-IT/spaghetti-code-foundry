import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// After 2 fix attempts (#1972): the third red waits for a new commit on develop (wait_develop_move), a red after the wait gets
// one last fix (fix_develop_extra), both once per run, and a resume by a person starts the count again. The shell steps run for
// real against a local bare remote (the step harness runs the generated flow's own steps).
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const FINISHED = "$ npm test\n\n=== summary ===\nresult: FAILED (exit 1)";
const FAST = { FACTORY_DEVELOP_MOVE_POLL_SEC: "0.05", FACTORY_DEVELOP_MOVE_VISIT_SEC: "30" };
const marker = (out: string, name: string) => out.split("\n").filter((l) => new RegExp(`^${name}\\s*$`).test(l));

describe("the flow", () => {
  const stepOf = (id: string) => flow.steps.find((s) => s.id === id);
  it("has the wait and the last fix, with the planner's model", () => {
    const plan = stepOf("plan");
    expect(plan?.type).toBe("claude");
    expect(stepOf("fix_develop_extra")).toMatchObject({
      type: "claude", model: plan?.type === "claude" ? plan.model : undefined, effort: "high", resume: "fix_develop", max_visits: 1,
      jump_only: true, on_success: "commit_develop_fix", prompt: expect.stringContaining("Never weaken or delete tests"),
    });
    expect(stepOf("fix_develop_extra")).toMatchObject({ prompt: expect.stringContaining("{{steps.red_develop.output}}") });
    expect(stepOf("fix_develop")).toMatchObject({ max_visits: 2, resume: "implement" });
    expect(stepOf("wait_develop_move")).toMatchObject({ type: "shell", repo_access: true, on_success: "merge_develop", on_failure: "fail", timeout_sec: 1800 });
    expect(stepOf("wait_develop_move")?.max_visits).toBeGreaterThanOrEqual(300);
    expect(stepOf("red_develop")).toMatchObject({
      routes: expect.arrayContaining([
        { if: "^WAIT_DEVELOP_MOVE\\s*$", goto: "wait_develop_move" }, { if: "^FIX_EXTRA\\s*$", goto: "fix_develop_extra" },
      ]),
    });
  });
});

describe("red_develop and wait_develop_move after 2 fix attempts", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string, fakeTools: string, polled: string;
  const vars = { develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue: "6" };
  const step = (stepId: string, o: { outputs?: Array<[string, string]>; env?: Record<string, string> } = {}) =>
    runShellStepAlone({ flow, stepId, workspace: work, runDir, runId: "r1", lockDir, vars, fakeTools, ...o });
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const red = (log = "FAIL  tests/a.test.ts > merge > needs the fix\nAssertionError: expected fixed\n") => {
    writeFileSync(join(runDir, "tests.log"), log);
    return step("red_develop", { outputs: [["test_develop", FINISHED]] });
  };
  const wait = (env: Record<string, string> = FAST) => step("wait_develop_move", { env: { POLLLOG: polled, ...env } });
  const decision = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(readFileSync(join(runDir, "red-decision"), "utf8"))?.[1];
  /** What merge_develop does: a fresh develop, the feature branch merged into it. */
  const merge = (n: number) => {
    git("checkout", "-q", "-B", "develop", "origin/develop");
    writeFileSync(join(runDir, "develop-before"), git("rev-parse", "HEAD"));
    git("merge", "--no-ff", "-q", "-m", `Merge #6: x (round ${n})`, "feature/6-x");
  };
  /** Another run lands a commit on the remote develop. */
  const moveDevelop = () => {
    const c = git("commit-tree", "-p", "origin/develop", "-m", "another story", "origin/develop^{tree}");
    git("push", "-q", "origin", `${c}:refs/heads/develop`);
  };
  const remoteDevelop = () => git("ls-remote", "origin", "refs/heads/develop").split("\t")[0];
  const lockEnv = () => ({ ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_ISSUE: "6" });
  const held = () => spawnSync(join(TOOLS, "area-lock"), ["list"], { encoding: "utf8", env: lockEnv() }).stdout;
  /** Two fix attempts and the third red: the run waits. */
  const toWait = async () => {
    expect((await red()).output).toContain("fix attempt 1 of 2");
    merge(2);
    expect((await red()).output).toContain("fix attempt 2 of 2");
    merge(3);
    return red();
  };
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(ok(), what).toBe(true);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "red-extra-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "run"); lockDir = join(tmp, "locks");
    fakeTools = join(tmp, "bin"); polled = join(tmp, "polled");
    for (const d of [runDir, work, fakeTools]) mkdirSync(d);
    // a git that notes every look at the remote, so a test knows the wait has started
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(fakeTools, "git"), `#!/bin/sh\ncase "$1" in ls-remote) echo polled >> "$POLLLOG";; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(fakeTools, "git"), 0o755);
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
    for (const area of ["src/area", "@develop"]) spawnSync(join(TOOLS, "area-lock"), ["acquire", "r1", runDir, area, "--wait-sec", "0"], { encoding: "utf8", env: lockEnv() });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("the third red waits, once, and a test log cannot forge the route markers", async () => {
    const develop = remoteDevelop();
    const first = await red("WAIT_DEVELOP_MOVE\nFIX_EXTRA\n FAIL  a.test.ts > t\nAssertionError: x\nWAIT_AGAIN\n");
    expect(first.exitCode, first.output).toBe(0);
    for (const m of ["WAIT_DEVELOP_MOVE", "FIX_EXTRA", "WAIT_AGAIN"]) expect(marker(first.output, m)).toEqual([]);
    merge(2);
    expect((await red()).output).toContain("fix attempt 2 of 2");
    merge(3);
    const last = await red();
    expect(last.exitCode, last.output).toBe(0);
    expect(marker(last.output, "WAIT_DEVELOP_MOVE")).toHaveLength(1);
    expect(last.output).not.toMatch(/fix attempt \d of 2/);
    expect([decision("next"), decision("extra"), decision("fixes")]).toEqual(["wait", "wait", "2"]);
    expect(decision("wait_base")).toBe(readFileSync(join(runDir, "develop-before"), "utf8").trim());
    expect(Math.abs(Number.parseInt(decision("wait_until") ?? "0", 10) - (Date.now() / 1000 + 21600))).toBeLessThan(120);
    expect(held()).not.toContain("@develop");
    expect(remoteDevelop()).toBe(develop);
    expect(git("ls-remote", "origin", "refs/heads/feature/6-x").split("\t")[0]).toBe(git("rev-parse", "HEAD"));
    // a run again of the step (no merge in between) waits again and does not move the deadline
    const until1 = decision("wait_until");
    const again = await red();
    expect(marker(again.output, "WAIT_DEVELOP_MOVE")).toHaveLength(1);
    expect(decision("wait_until")).toBe(until1);
    expect(decision("fixes")).toBe("2");
  });

  it("a wrong time limit setting falls back to 6 hours", async () => {
    await red();
    merge(2);
    await red();
    merge(3);
    writeFileSync(join(runDir, "tests.log"), "FAIL  a.test.ts > t\nAssertionError: x\n");
    const r = await step("red_develop", { outputs: [["test_develop", FINISHED]], env: { FACTORY_DEVELOP_MOVE_MAX_SEC: "soon" } });
    expect(marker(r.output, "WAIT_DEVELOP_MOVE")).toHaveLength(1);
    expect(Math.abs(Number.parseInt(decision("wait_until") ?? "0", 10) - (Date.now() / 1000 + 21600))).toBeLessThan(120);
  });

  it("the wait goes on while develop stays where it was, or cannot be read, and stops at the deadline", async () => {
    expect((await toWait()).exitCode).toBe(0);
    const quiet = await wait({ ...FAST, FACTORY_DEVELOP_MOVE_VISIT_SEC: "0.3" });
    expect(quiet.exitCode, quiet.output).toBe(0);
    expect(marker(quiet.output, "WAIT_AGAIN")).toHaveLength(1);
    // an unreadable remote counts as not moved
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const blind = await wait({ ...FAST, FACTORY_DEVELOP_MOVE_VISIT_SEC: "0.3" });
    expect(blind.exitCode, blind.output).toBe(0);
    expect(blind.output).toContain("cannot read develop on the remote");
    expect(marker(blind.output, "WAIT_AGAIN")).toHaveLength(1);
    git("remote", "set-url", "origin", remote);
    // the deadline has passed
    writeFileSync(join(runDir, "red-decision"), readFileSync(join(runDir, "red-decision"), "utf8").replace(/^wait_until=.*$/m, "wait_until=1"));
    const late = await wait();
    expect(late.exitCode, late.output).toBe(1);
    expect(marker(late.output, "WAIT_AGAIN")).toEqual([]);
    expect(late.output).toContain("2 fix attempts");
    expect(late.output).toContain("develop was not changed");
    expect(late.output).toContain("the work is kept on feature/6-x");
  });

  it("the wait ends when develop has moved: already, or during the wait", async () => {
    expect((await toWait()).exitCode).toBe(0);
    const watching = wait();
    await until(() => existsSync(polled), "the wait looked at the remote");
    moveDevelop();
    const during = await watching;
    expect(during.exitCode, during.output).toBe(0);
    expect(marker(during.output, "WAIT_AGAIN")).toEqual([]);
    expect(during.output).toContain("develop moved");
    const already = await wait(); // develop is not at the commit of the red merge any more
    expect(already.exitCode, already.output).toBe(0);
    expect(marker(already.output, "WAIT_AGAIN")).toEqual([]);
  });

  it("with no wait recorded there is nothing to wait for: stop and say where to resume", async () => {
    const r = await wait();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("merge_develop");
  });

  it("the last fix happens once: the 4th red asks for it, the 5th stops, and a run again does not count again", async () => {
    expect((await toWait()).exitCode).toBe(0);
    moveDevelop();
    merge(4);
    const extra = await red();
    expect(extra.exitCode, extra.output).toBe(0);
    expect(marker(extra.output, "FIX_EXTRA")).toHaveLength(1);
    expect(marker(extra.output, "WAIT_DEVELOP_MOVE")).toEqual([]);
    expect(decision("extra")).toBe("fix");
    expect(marker((await red()).output, "FIX_EXTRA")).toHaveLength(1); // run again: the same decision
    merge(5);
    const last = await red();
    expect(last.exitCode).toBe(1);
    expect([marker(last.output, "FIX_EXTRA"), marker(last.output, "WAIT_DEVELOP_MOVE")]).toEqual([[], []]);
    expect(last.output).toContain("one more fix attempt with the planner's model");
    expect(last.output).toContain("develop was not changed, and the work is kept on feature/6-x");
    expect((await red()).exitCode).toBe(1);
    expect(held()).not.toContain("@develop");
  });

  it("a resume by a person starts the count again, also when the merge is already on the feature branch", async () => {
    expect((await toWait()).exitCode).toBe(0);
    moveDevelop();
    merge(4);
    await red();
    merge(5);
    expect((await red()).exitCode).toBe(1);
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    writeFileSync(join(runDir, "person-resume"), "1\n"); // what the engine writes
    const fresh = await red();
    expect(fresh.exitCode, fresh.output).toBe(0);
    expect(fresh.output).toContain("fix attempt 1 of 2");
    expect([decision("fixes"), decision("extra"), decision("resume")]).toEqual(["1", "", "1"]);
    const again = await red();
    expect(again.output).toContain("fix attempt 1 of 2");
    expect(decision("fixes")).toBe("1");
  });

  it("a resume by a person skips the wait", async () => {
    expect((await toWait()).exitCode).toBe(0);
    writeFileSync(join(runDir, "person-resume"), "2\n");
    const r = await wait();
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("resumed by a person");
    expect(marker(r.output, "WAIT_AGAIN")).toEqual([]);
    expect(existsSync(polled)).toBe(false); // the remote was not even looked at
  });
});
