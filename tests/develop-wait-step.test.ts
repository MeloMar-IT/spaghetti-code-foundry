import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { takesAppPlaceFirst, waitsForTurn } from "../src/engine/execute.js";
import { parseFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The wait for the merge turn of develop (#1590): merge_develop / merge_back only try the lock, wait_develop / wait_back wait.
// The generated flow's own steps run against the real area-lock and a local bare remote. One remote is built per file and
// copied for each merge case; the lock-failure cases need no repository at all.
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const stepDef = (id: string) => flow.steps.find((s) => s.id === id) as ShellStep;
const PAIRS = [["merge_develop", "wait_develop"], ["merge_back", "wait_back"]] as const;

describe("the steps of the wait", () => {
  it.each(PAIRS)("%s only tries the lock; %s waits, without a token and without git", (mergeId, waitId) => {
    const merge = stepDef(mergeId);
    const wait = stepDef(waitId);
    expect(merge.run.match(/--wait-sec \S+/g)).toEqual(["--wait-sec 0);"]);
    expect(merge.routes).toContainEqual({ if: "^WAIT_DEVELOP\\s*$", goto: waitId });
    expect(wait).toMatchObject({ jump_only: true, on_success: mergeId });
    expect(wait.repo_access).toBeUndefined();
    expect(wait.run).not.toMatch(/\b(git|gh)\b/);
  });

  it("wait_back gives up to hotfix_done", () => {
    expect(stepDef("wait_back").routes).toContainEqual({ if: "^DEVELOP_BEHIND:", goto: "hotfix_done" });
  });

  it("takes no place for heavy steps only for the waits of the built-in flow", () => {
    const at = { depth: 0, flow };
    for (const [merge, wait] of PAIRS) expect([waitsForTurn({ id: wait }, at), waitsForTurn({ id: merge }, at)]).toEqual([true, false]);
    expect(waitsForTurn({ id: "wait_develop_move" }, at)).toBe(true);
    expect(waitsForTurn({ id: "wait_develop" }, { depth: 1, flow })).toBe(false);
    expect(waitsForTurn({ id: "wait_develop" }, { depth: 0, flow: { ...flow, name: "my-own" } })).toBe(false);
  });

  it("a turn wait with an App's token takes no place for heavy steps before it runs (#1972); a merge with one does", () => {
    const at = { depth: 0, flow };
    expect(takesAppPlaceFirst({ id: "wait_develop_move" }, at, true)).toBe(false);
    expect(takesAppPlaceFirst({ id: "merge_develop" }, at, true)).toBe(true);
    expect(takesAppPlaceFirst({ id: "merge_develop" }, at, false)).toBe(false);
  });
});

/** A folder of tools whose area-lock fails with `code`. */
function brokenLock(tmp: string, code: number): Record<string, string> {
  const dir = join(tmp, `tools-${code}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "area-lock"), `#!/bin/sh\necho "area-lock: failed"\nexit ${code}\n`);
  chmodSync(join(dir, "area-lock"), 0o755);
  return { FACTORY_TOOLS: dir };
}

describe("merge_develop, merge_back and their waits: lock failures (no repository)", () => {
  let tmp: string, runDir: string, ws: string, bin: string, lockDir: string;
  const step = (stepId: string, env: Record<string, string> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: ws, runDir, runId: "r2", lockDir, fakeTools: bin,
      env: { AREA_LOCK_POLL_MS: "50", FACTORY_HOTFIX: "on", ...env },
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", merge_batch_size: "2" },
    });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-wait-fail-"));
    runDir = join(tmp, "run"); ws = join(tmp, "ws"); bin = join(tmp, "bin"); lockDir = join(tmp, "locks");
    for (const d of [runDir, ws, bin]) mkdirSync(d);
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    writeFileSync(join(runDir, "hotfix"), "");
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n"); // never the real GitHub
    chmodSync(join(bin, "gh"), 0o755);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a wait that times out stops the story, and leaves develop behind in a hotfix", async () => {
    const env = brokenLock(tmp, 1);
    const story = await step("wait_develop", env);
    expect(story.exitCode).toBe(1);
    expect(story.output).toContain("develop stayed locked for 8 hours");
    const hotfix = await step("wait_back", env);
    expect(hotfix.exitCode).toBe(0);
    expect(hotfix.output).toContain("DEVELOP_BEHIND: develop stayed locked too long");
  });

  it("a lock that fails in another way is never taken for a wait", async () => {
    const env = brokenLock(tmp, 2);
    for (const id of ["merge_develop", "wait_develop"]) {
      const r = await step(id, env);
      expect(r.exitCode, r.output).toBe(1);
      expect(r.output).toContain("could not take the merge turn of develop");
      expect(r.output).not.toContain("WAIT_DEVELOP");
    }
    for (const id of ["merge_back", "wait_back"]) {
      expect((await step(id, env)).output).toContain("DEVELOP_BEHIND: could not take the merge turn of develop");
    }
  });
});

describe("merge_develop, merge_back and their waits: the real lock and a local remote", () => {
  let template: string;
  let tmp: string, work: string, runDir: string, holderDir: string, lockDir: string, bin: string;
  let stop: AbortController;
  const running: Promise<unknown>[] = [];

  beforeAll(() => {
    // one remote: main, develop (= main) and feature/6-x with one commit; copied for every case
    template = mkdtempSync(join(tmpdir(), "scf-wait-tpl-"));
    const remote = join(template, "remote.git"), seed = join(template, "seed");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    spawnSync("git", ["init", "-q", "-b", "main", seed]);
    const g = (...a: string[]) => spawnSync("git", a, { cwd: seed, encoding: "utf8" });
    g("config", "user.name", "t"); g("config", "user.email", "t@t");
    g("remote", "add", "origin", remote);
    writeFileSync(join(seed, "a.txt"), "a\n");
    g("add", "."); g("commit", "-qm", "start"); g("push", "-q", "origin", "main", "main:develop");
    g("checkout", "-q", "-b", "feature/6-x");
    writeFileSync(join(seed, "f.txt"), "feature\n");
    g("add", "."); g("commit", "-qm", "implement #6"); g("push", "-q", "origin", "feature/6-x");
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));

  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const lock = (...a: string[]) =>
    spawnSync(join(TOOLS, "area-lock"), a, { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" } });
  const holderTakes = () => lock("acquire", "r1", holderDir, "@develop", "--wait-sec", "0");
  const holders = () => lock("list").stdout;
  const offerFile = () => join(lockDir, "acme_app", ".batch", "offer", "r2.json");
  /** Starts a step; it is stopped and awaited in afterEach, also when the test fails. */
  const step = (stepId: string, env: Record<string, string> = {}) => {
    const p = runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r2", lockDir, fakeTools: bin, signal: stop.signal,
      env: { AREA_LOCK_POLL_MS: "50", FACTORY_HOTFIX: "on", ...env },
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", merge_batch_size: "2" },
    });
    running.push(p);
    return p;
  };
  /** Waits until the step under test says that it waits (area-lock writes the file). */
  const untilItWaits = async () => {
    const end = Date.now() + 10_000;
    while (!existsSync(join(runDir, "area-wait.json"))) {
      if (Date.now() > end) throw new Error("the step never waited");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-wait-"));
    const remote = join(tmp, "remote.git");
    cpSync(join(template, "remote.git"), remote, { recursive: true });
    work = join(tmp, "work"); runDir = join(tmp, "run"); holderDir = join(tmp, "holder"); lockDir = join(tmp, "locks"); bin = join(tmp, "bin");
    for (const d of [runDir, holderDir, bin]) mkdirSync(d);
    for (const d of [runDir, holderDir]) writeFileSync(join(d, "run.json"), JSON.stringify({ status: "running" }));
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n"); // never the real GitHub
    chmodSync(join(bin, "gh"), 0o755);
    spawnSync("git", ["clone", "-q", remote, work]);
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("checkout", "-q", "-b", "feature/6-x", "origin/feature/6-x");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    stop = new AbortController();
    running.length = 0;
  });
  afterEach(async () => {
    stop.abort();
    await Promise.allSettled(running);
    lock("release", "r1");
    lock("release", "r2");
    rmSync(tmp, { recursive: true, force: true });
  });

  it("goes to the wait while another run holds develop, waits, and merges with the turn", async () => {
    holderTakes();
    const bounced = await step("merge_develop");
    expect(bounced.exitCode, bounced.output).toBe(0);
    expect(bounced.output).toMatch(/^WAIT_DEVELOP$/m);
    expect(bounced.output).toContain("waiting for run r1");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    expect(existsSync(join(runDir, "develop-before"))).toBe(false);
    const offered = readFileSync(offerFile(), "utf8");
    // sent back again with the same work: the offer keeps its time, so its place among the candidates
    await step("merge_develop");
    expect(JSON.parse(readFileSync(offerFile(), "utf8")).at).toBe(JSON.parse(offered).at);

    const waiting = step("wait_develop");
    await untilItWaits();
    lock("release", "r1");
    const waited = await waiting;
    expect(waited.exitCode, waited.output).toBe(0);
    expect(waited.output).toContain("LOCKED: @develop");
    expect(holders()).toContain("r2  @develop");
    expect(existsSync(offerFile())).toBe(true); // merge_develop withdraws it, so a cut in between loses nothing

    const merged = await step("merge_develop"); // the run holds the turn already
    expect(merged.output).toContain("MERGED: feature/6-x into develop");
    expect(merged.output).not.toContain("WAIT_DEVELOP");
    expect(existsSync(offerFile())).toBe(false);
  });

  it("merge_back goes to wait_back and then merges main into develop", async () => {
    writeFileSync(join(runDir, "hotfix"), "");
    holderTakes();
    const bounced = await step("merge_back");
    expect(bounced.output).toMatch(/^WAIT_DEVELOP$/m);
    expect(existsSync(join(runDir, "develop-behind"))).toBe(false);

    const waiting = step("wait_back");
    await untilItWaits();
    lock("release", "r1");
    const waited = await waiting;
    expect(waited.exitCode, waited.output).toBe(0);
    expect(waited.output).not.toContain("DEVELOP_BEHIND");
    expect((await step("merge_back")).output).toContain("UP_TO_DATE: develop already has main");
  });
});
