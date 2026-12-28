import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone, type StepHarnessResult } from "../src/flow/step-harness.js";
// @ts-expect-error a tool without types
import { noteGithubTry } from "../tools/batch-limits.mjs";

// The wiring of the batch search on GitHub (#1864), in the real flow steps. The decisions (limits, counts, the held line)
// are unit tests in develop-batch-limits.test.ts. Here the engine's helper is played by answerGithub(): it writes the files that
// tools/github-ci.mjs writes, for the commit that is checked out. test_develop holds no sign-in: a commit without an answer ends the
// visit with BATCH_GITHUB, and the step runs again.
// test-budget: about 22 s — each case runs the real merge_develop, several test_develop visits and push_develop on git clones.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

describe("the batch search uses GitHub for each test run", () => {
  let base: string; // a bare remote with one commit on develop, built once for the file
  let tmp: string, remote: string, lockDir: string, fake: string, count: string;

  const dir = (run: string) => join(tmp, "runs", run);
  const work = (run: string) => join(tmp, "work", run);
  const git = (run: string, ...a: string[]) => spawnSync("git", a, { cwd: work(run), encoding: "utf8" }).stdout.trim();
  const develop = () => spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
  const developFiles = () => spawnSync("git", ["--git-dir", remote, "ls-tree", "--name-only", "develop"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const suites = () => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean) : []);
  const vars = (issue: string) => ({
    develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue, reuse_test_results: "yes", delete_merged_branches: "no",
    test_slots: "0", merge_batch_size: "4",
    // Records the story files it saw; a tree with the file "bad" fails.
    test_cmd: `echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`,
  });
  const step = (run: string, stepId: string, outputs: Array<[string, string]> = []): Promise<StepHarnessResult> =>
    runShellStepAlone({ flow, stepId, workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: fake, vars: vars(run.slice(1)), outputs });

  const story = (run: string, file: string) => {
    mkdirSync(dir(run), { recursive: true });
    writeFileSync(join(dir(run), "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", remote, work(run)]);
    git(run, "config", "user.name", "t"); git(run, "config", "user.email", "t@t");
    git(run, "checkout", "-q", "-b", `feature/${run}`);
    writeFileSync(join(work(run), file), `${run}\n`);
    git(run, "add", "."); git(run, "commit", "-qm", `implement ${run}`); git(run, "push", "-q", "origin", `feature/${run}`);
    writeFileSync(join(dir(run), "feature-branch"), `feature/${run}\n`);
  };
  /** The story waits for the merge turn: its offer (what merge_develop writes) and the waiter file of area-lock. */
  const wait = (run: string) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${fake}:${process.env.PATH}`, FACTORY_RUN_ID: run, FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir };
    for (const [k, v] of Object.entries(vars(run.slice(1)))) env[`FACTORY_VAR_${k.toUpperCase()}`] = v;
    const r = spawnSync("node", [resolve("tools/develop-batch.mjs"), "offer", dir(run)], { cwd: work(run), env, encoding: "utf8" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const waiting = join(lockDir, "acme_app", ".waiting");
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, `${run}.json`), JSON.stringify({ runId: run, runDir: dir(run), areas: ["@develop"], at: new Date().toISOString() }));
  };
  const offerFile = (run: string) => join(lockDir, "acme_app", ".batch", "offer", `${run}.json`);

  /** What the engine's helper leaves for the commit that is checked out: github-tests.json, and the answer kept for the commit. */
  const answerGithub = (run: string, mode: "answer" | "none" = "answer") => {
    const sha = git(run, "rev-parse", "HEAD");
    const bad = git(run, "ls-tree", "--name-only", "HEAD").split("\n").includes("bad");
    const result = mode === "none"
      ? { sha, status: "none", reason: "no answer in time" }
      : { sha, status: bad ? "failed" : "passed", runs: [{ name: "CI", conclusion: bad ? "failure" : "success" }], report: "FAIL bad" };
    writeFileSync(join(dir(run), "github-tests.json"), JSON.stringify(result));
    if (mode === "answer") {
      mkdirSync(join(dir(run), "github-answers"), { recursive: true });
      // The real helper writes one ledger line for each try it sends; a commit that already has an answer is not sent again.
      if (!existsSync(join(dir(run), "github-answers", `${sha}.json`))) noteGithubTry(dir(run), sha, Date.now());
      writeFileSync(join(dir(run), "github-answers", `${sha}.json`), JSON.stringify(result));
    }
  };
  /** One visit of test_develop: the helper first (as the engine does), then the step. */
  const visit = async (run: string, mode: "answer" | "none" | "skip" = "answer") => {
    if (mode !== "skip") answerGithub(run, mode);
    return step(run, "test_develop");
  };
  /** Visits until the step does not ask for GitHub any more. The output of all visits is joined. */
  const search = async (run: string) => {
    let last = await visit(run);
    let all = last.output;
    for (let n = 0; /^BATCH_GITHUB$/m.test(last.output) && n < 20; n++) {
      last = await visit(run);
      all += last.output;
    }
    return { last, all };
  };
  const merged = async (run = "r1") => {
    const r = await step(run, "merge_develop");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    return r;
  };

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "batch-gh-base-"));
    const bare = join(base, "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", bare]);
    const seed = join(base, "seed");
    spawnSync("git", ["clone", "-q", bare, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) spawnSync("git", a, { cwd: seed });
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "batch-gh-"));
    remote = join(tmp, "remote.git");
    cpSync(join(base, "remote.git"), remote, { recursive: true });
    lockDir = join(tmp, "locks"); fake = join(tmp, "fake"); count = join(tmp, "suites");
    mkdirSync(fake);
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a red batch of 4 needs no test run here while GitHub answers", async () => {
    story("r1", "one"); story("r2", "two"); story("r3", "bad"); story("r4", "four");
    wait("r2"); wait("r3"); wait("r4");
    await merged();
    const { last, all } = await search("r1");
    expect(last.exitCode, last.output + last.stderr).toBe(0);
    expect(suites()).toHaveLength(0);
    expect(all).toContain("goes to GitHub");
    expect(all).toContain("on GitHub");
    expect(all).toContain("develop held for");
    const push = await step("r1", "push_develop");
    expect(push.exitCode, push.output + push.stderr).toBe(0);
    expect(push.output).toMatch(/BATCH: r1 passed [0-9a-f]{40} stories #1,#2,#4/);
    expect(developFiles()).toEqual(["a.txt", "four", "one", "two"]);
    expect(readFileSync(join(dir("r1"), "develop-tested"), "utf8").trim()).toBe(develop());
  });

  it("the leading story fails alone: no second test of that commit, also after a resume; red_develop starts the fix", async () => {
    story("r1", "bad"); story("r2", "two");
    wait("r2");
    const before = develop();
    await merged();
    const { last, all } = await search("r1");
    expect(last.exitCode).toBe(1);
    expect(last.output).toContain("=== summary ===");
    expect(last.output).toContain("not tested again");
    expect(all).toContain("this story alone");
    expect(suites()).toHaveLength(0);
    expect(readFileSync(join(dir("r1"), "batch-alone-red"), "utf8")).toBe(git("r1", "rev-parse", "HEAD"));
    expect(existsSync(join(dir("r1"), "batch.json"))).toBe(false);
    expect(existsSync(join(dir("r1"), "develop-tested"))).toBe(false);
    expect(develop()).toBe(before);
    // The batch is gone and the step runs again (an interruption): still no test run.
    const again = await step("r1", "test_develop");
    expect(again.exitCode).toBe(1);
    expect(again.output).toContain("not tested again");
    expect(suites()).toHaveLength(0);
    const red = await step("r1", "red_develop", [["test_develop", last.output]]);
    expect(red.output).not.toMatch(/^RETEST$/m);
    expect(red.output).toContain("fix attempt 1 of 2");
  });

  it("GitHub gives no answer for one commit of the search: that commit runs here, and the next one goes to GitHub again", async () => {
    story("r1", "one"); story("r2", "two"); story("r3", "three"); story("r4", "bad");
    wait("r2"); wait("r3"); wait("r4");
    await merged();
    expect((await visit("r1")).output).toMatch(/^BATCH_GITHUB$/m); // the four are red on GitHub; the first two come next, not yet answered
    const here = await visit("r1", "none"); // a transient gap: no answer for the first two, so they run here
    expect(suites()).toHaveLength(1);
    expect(here.output).toMatch(/^BATCH_GITHUB$/m); // the first three are asked of GitHub again
    const last = await visit("r1");
    expect(last.exitCode, last.output + last.stderr).toBe(0);
    expect(last.output).toContain("passed on GitHub");
    expect(last.output).toMatch(/develop held for \d+ min by the batch search, 3 test runs \(2 on GitHub, 1 on this computer\)/);
    expect(suites()).toHaveLength(1);
    const push = await step("r1", "push_develop");
    expect(push.output).toMatch(/BATCH: r1 passed [0-9a-f]{40} stories #1,#2,#3/);
  });

  it("the helper fails without writing a result: the commit is tested here, the step does not go round again", async () => {
    story("r1", "one"); story("r2", "bad");
    wait("r2");
    await merged();
    const first = await visit("r1"); // red for both; the own merge comes next, handed to the helper
    expect(first.output).toMatch(/^BATCH_GITHUB$/m);
    // The helper failed: github-tests.json is still the answer for the earlier commit.
    const second = await visit("r1", "skip");
    expect(second.output).not.toMatch(/^BATCH_GITHUB$/m);
    expect(second.output).toContain("GitHub gave no result for this commit");
    expect(second.exitCode, second.output + second.stderr).toBe(0);
    expect(suites()).toHaveLength(1);
  });

  it("test_develop counts both full runs of the batch loop before they start, and tells the watchdog where to count a rerun", () => {
    const step = flow.steps.find((x) => x.id === "test_develop");
    const text = step?.type === "shell" ? step.run : "";
    const loop = text.split("  # A signed batch is not merged here")[0] ?? "";
    const times = (where: string, what: string) => where.split(what).length - 1;
    for (const what of ['develop-batch.mjs" ran ', 'FACTORY_BATCH_RUN_DIR="{{run.dir}}" FACTORY_TEST_SLOT_KIND=']) {
      expect(times(loop, what), what).toBe(2);
      expect(times(text, what), what).toBe(2); // none outside the loop
    }
  });

  it("the flow allows one visit for each GitHub test of the search", () => {
    const s = flow.steps.find((x) => x.id === "test_develop");
    expect(s?.max_visits).toBe(40);
    expect(s?.routes).toContainEqual({ if: "^BATCH_GITHUB\\s*$", goto: "test_develop" });
  });
});
