import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { batchNote } from "../src/queue/status-comment.js";
import type { RunSummary } from "../src/engine/state.js";

// Stories tested together before the develop merge (#1001): the flow's own merge_develop, test_develop and push_develop
// against a local bare remote, with a plain shell command as the test runner. Run r1 leads; the other runs "wait" for the
// merge turn (their offer, and the waiter file tools/area-lock writes while it waits).
// test-budget: more than 20 s — the batch cases run real flow steps, and the offer cases need a real clone and remote.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const TOOL = resolve("tools/develop-batch.mjs");

describe("stories tested together before the develop merge", () => {
  let tmp: string, remote: string, lockDir: string, fake: string, count: string;

  const dir = (run: string) => join(tmp, "runs", run);
  const work = (run: string) => join(tmp, "work", run);
  const git = (run: string, ...a: string[]) => spawnSync("git", a, { cwd: work(run), encoding: "utf8" }).stdout.trim();
  const develop = () => spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
  const developFiles = () => spawnSync("git", ["--git-dir", remote, "ls-tree", "--name-only", "develop"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const suites = () => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean) : []);
  const vars = (issue: string, extra: Record<string, string> = {}) => ({
    develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue, reuse_test_results: "yes", delete_merged_branches: "no",
    test_slots: "0", merge_batch_size: "4",
    // Records the story files it saw; a tree with the file "bad" fails.
    test_cmd: `echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`,
    ...extra,
  });
  const step = (run: string, stepId: string, extra: Record<string, string> = {}) =>
    runShellStepAlone({ flow, stepId, workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: fake, vars: vars(run.slice(1), extra) });

  /** A run with its own clone and one pushed commit on its feature branch. */
  const story = (run: string, file: string, text = `${run}\n`) => {
    mkdirSync(dir(run), { recursive: true });
    writeFileSync(join(dir(run), "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", remote, work(run)]);
    git(run, "config", "user.name", "t"); git(run, "config", "user.email", "t@t");
    git(run, "checkout", "-q", "-b", `feature/${run}`);
    writeFileSync(join(work(run), file), text);
    git(run, "add", "."); git(run, "commit", "-qm", `implement ${run}`); git(run, "push", "-q", "origin", `feature/${run}`);
    writeFileSync(join(dir(run), "feature-branch"), `feature/${run}\n`);
  };
  const offerNow = (run: string, extra: Record<string, string> = {}, processEnv: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${fake}${delimiter}${process.env.PATH}`, FACTORY_RUN_ID: run, FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir };
    for (const [k, v] of Object.entries(vars(run.slice(1), extra))) env[`FACTORY_VAR_${k.toUpperCase()}`] = v;
    return spawnSync("node", [TOOL, "offer", dir(run)], { cwd: work(run), env: { ...env, ...processEnv }, encoding: "utf8" });
  };
  const offerDir = () => join(lockDir, "acme_app", ".batch", "offer");
  const offerFile = (run: string) => join(offerDir(), `${run}.json`);
  const offerOf = (run: string) => (existsSync(offerFile(run)) ? (JSON.parse(readFileSync(offerFile(run), "utf8")) as { tip: string; at: string }) : undefined);
  /** An offered story whose saved place is old, so a renewed time shows. */
  const offered = (run: string) => {
    story(run, "two");
    wait(run);
    const saved = { ...offerOf(run)!, at: "2000-01-01T00:00:00.000Z" };
    writeFileSync(offerFile(run), JSON.stringify(saved));
    return saved;
  };
  const loseRemote = (run: string) => git(run, "remote", "set-url", "origin", join(tmp, "gone.git"));
  const commit = (run: string) => {
    appendFileSync(join(work(run), "two"), "more\n");
    git(run, "commit", "-qam", "more");
  };
  /** What a run does while it waits in merge_develop: its offer, and the waiter file of area-lock. */
  const wait = (run: string, extra: Record<string, string> = {}) => {
    const r = offerNow(run, extra);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const waiting = join(lockDir, "acme_app", ".waiting");
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, `${run}.json`), JSON.stringify({ runId: run, runDir: dir(run), areas: ["@develop"], at: new Date().toISOString() }));
  };
  const leaves = (run: string) => rmSync(join(lockDir, "acme_app", ".waiting", `${run}.json`));
  const merged = async (run = "r1") => {
    const r = await step(run, "merge_develop");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    return r;
  };
  const tested = async (run = "r1") => {
    const r = await step(run, "test_develop");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    return r;
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "batch-"));
    remote = join(tmp, "remote.git"); lockDir = join(tmp, "locks"); fake = join(tmp, "fake"); count = join(tmp, "suites");
    mkdirSync(fake);
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    const seed = join(tmp, "seed");
    spawnSync("git", ["clone", "-q", remote, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) spawnSync("git", a, { cwd: seed });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a batch of 3 passes with one full test run; the others find their work in develop", async () => {
    story("r1", "one"); story("r2", "two"); story("r3", "three");
    wait("r2"); wait("r3");
    expect((await merged()).output).toContain("batch r1: #1, #2, #3 are tested together");
    await tested();
    expect(suites()).toHaveLength(1);
    const push = await step("r1", "push_develop");
    expect(push.exitCode, push.output + push.stderr).toBe(0);
    const commit = develop();
    expect(push.output).toContain(`BATCH: r1 passed ${commit} stories #1,#2,#3`);
    expect(commit).toBe(readFileSync(join(dir("r1"), "develop-tested"), "utf8").trim());
    expect(developFiles()).toEqual(["a.txt", "one", "three", "two"]);

    leaves("r2");
    expect((await merged("r2")).output).toMatch(/^BATCH_LANDED$/m);
    const member = await step("r2", "push_develop");
    expect(member.exitCode, member.output + member.stderr).toBe(0);
    expect(member.output).toContain(`BATCH: r1 passed ${commit} stories #1,#2,#3`);
    expect(member.output).toContain(`COMMIT: ${commit}`);
    expect(readFileSync(join(dir("r2"), "batch-note"), "utf8")).toContain(commit.slice(0, 7));
    expect(git("r2", "diff", "--name-only", readFileSync(join(dir("r2"), "develop-before"), "utf8"), readFileSync(join(dir("r2"), "batch-own-merge"), "utf8"))).toBe("two");
    expect(develop()).toBe(commit);
    expect(suites()).toHaveLength(1);
  });

  it("finds the bad story and pushes the other two", async () => {
    story("r1", "one"); story("r2", "bad"); story("r3", "three");
    wait("r2"); wait("r3");
    await merged();
    const t = await tested();
    expect(t.output).toContain("the tests fail with #2");
    const push = await step("r1", "push_develop");
    expect(push.output).toMatch(/BATCH: r1 passed [0-9a-f]{40} stories #1,#3/);
    expect(developFiles()).toEqual(["a.txt", "one", "three"]);

    // The bad story gets its own turn: not batched again with this code, and no bad commit reaches develop.
    leaves("r2"); leaves("r3");
    wait("r3");
    const before = develop();
    const own = await merged("r2");
    expect(own.output).not.toContain("BATCH_LANDED");
    expect(own.output).toContain("the tests failed with this story in batch r1");
    expect((await step("r2", "test_develop")).ok).toBe(false);
    expect(develop()).toBe(before);
  });

  it("a bad last story: the passing stack is known and not tested again", async () => {
    story("r1", "one"); story("r2", "two"); story("r3", "bad");
    wait("r2"); wait("r3");
    await merged();
    await tested();
    // all three (and once more), the first, the first two: then the answer is known
    expect(suites()).toHaveLength(4);
    expect((await step("r1", "push_develop")).ok).toBe(true);
    expect(developFiles()).toEqual(["a.txt", "one", "two"]);
  });

  it("the leading story is the bad one: nothing is pushed, and the others can go without it", async () => {
    story("r1", "bad"); story("r2", "two");
    wait("r2");
    const before = develop();
    await merged();
    const t = await step("r1", "test_develop");
    expect(t.ok).toBe(false);
    expect(t.output).toContain("this story alone");
    expect(existsSync(join(dir("r1"), "develop-tested"))).toBe(false);
    expect(existsSync(join(dir("r1"), "batch.json"))).toBe(false);
    expect(git("r1", "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["a.txt", "bad"]);
    expect(develop()).toBe(before);
  });

  it("leaves a story with a merge conflict out of the batch", async () => {
    story("r1", "same", "one\n"); story("r2", "same", "two\n"); story("r3", "three");
    wait("r2"); wait("r3");
    const m = await merged();
    expect(m.output).toContain("#2 is left out — it has merge conflicts");
    expect(m.output).toContain("#1, #3 are tested together");
    await tested();
    expect((await step("r1", "push_develop")).ok).toBe(true);
    expect(developFiles()).toEqual(["a.txt", "same", "three"]);
    leaves("r2");
    expect((await merged("r2")).output).toMatch(/^CONFLICTS$/m);
    expect(existsSync(join(dir("r2"), "batch-never"))).toBe(true);
  });

  it("holds at most merge_batch_size stories, and 1 turns it off", async () => {
    story("r1", "one"); story("r2", "two"); story("r3", "three");
    wait("r2"); wait("r3");
    expect((await step("r1", "merge_develop", { merge_batch_size: "2" })).output).toContain("#1, #2 are tested together");
    const off = await step("r1", "merge_develop", { merge_batch_size: "1" });
    expect(off.output).not.toContain("batch");
    expect(existsSync(join(dir("r1"), "batch.json"))).toBe(false);
  });

  it("never offers a hotfix, a story with unpushed work or one with a red baseline", () => {
    story("r2", "two"); story("r3", "three"); story("r4", "four");
    writeFileSync(join(dir("r2"), "hotfix"), "");
    appendFileSync(join(work("r3"), "three"), "more\n");
    writeFileSync(join(dir("r4"), "baseline-red.json"), "{}");
    for (const run of ["r2", "r3", "r4"]) {
      wait(run);
      expect(existsSync(join(lockDir, "acme_app", ".batch", "offer", `${run}.json`)), run).toBe(false);
    }
  });

  it("keeps the offer, and its place, when the remote cannot be reached", () => {
    const saved = offered("r2");
    const url = git("r2", "remote", "get-url", "origin");
    loseRemote("r2");
    const r = offerNow("r2");
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toMatch(/saved offer stays/);
    expect(offerOf("r2")).toEqual(saved);
    git("r2", "remote", "set-url", "origin", url);
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")).toEqual(saved);
  });

  it("stops waiting for a remote that does not answer, and keeps the offer", () => {
    const saved = offered("r2");
    // A git whose ls-remote never answers; every other command goes to the real one.
    const pid = join(tmp, "slow-git.pid");
    writeFileSync(join(fake, "git"), `#!/bin/sh\n[ "$1" = ls-remote ] && { echo $$ > "${pid}"; exec sleep 60; }\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
    try {
      const started = Date.now();
      const r = offerNow("r2", {}, { FACTORY_BATCH_REMOTE_TIMEOUT_SEC: "2" });
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toMatch(/ETIMEDOUT.*saved offer stays/);
      expect(offerOf("r2")).toEqual(saved);
    } finally {
      if (existsSync(pid)) spawnSync("kill", [readFileSync(pid, "utf8").trim()]);
      rmSync(join(fake, "git"));
    }
  });

  it("keeps the offer when git cannot inspect the working tree", () => {
    const saved = offered("r2");
    const index = join(work("r2"), ".git", "index");
    const good = readFileSync(index);
    writeFileSync(index, "not an index");
    const r = offerNow("r2");
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toMatch(/git status failed.*saved offer stays/);
    expect(offerOf("r2")).toEqual(saved);
    writeFileSync(index, good);
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")).toEqual(saved);
  });

  it.skipIf(process.getuid?.() === 0)("keeps the offer when its replacement cannot be written", () => {
    const saved = offered("r2");
    chmodSync(offerDir(), 0o500);
    try {
      const r = offerNow("r2");
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toMatch(/saved offer stays/);
      expect(offerOf("r2")).toEqual(saved);
    } finally {
      chmodSync(offerDir(), 0o755);
    }
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")).toEqual(saved);
  });

  it("keeps the offer when the feature-branch record cannot be read", () => {
    const saved = offered("r2");
    git("r2", "checkout", "-q", "--detach");
    rmSync(join(dir("r2"), "feature-branch"));
    mkdirSync(join(dir("r2"), "feature-branch"));
    try {
      const r = offerNow("r2");
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toMatch(/feature-branch record cannot be read.*saved offer stays/);
      expect(offerOf("r2")).toEqual(saved);
    } finally {
      rmSync(join(dir("r2"), "feature-branch"), { recursive: true });
      writeFileSync(join(dir("r2"), "feature-branch"), "feature/r2\n");
      git("r2", "checkout", "-q", "feature/r2");
    }
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")).toEqual(saved);
  });

  it("withdraws an offer for older work when the remote cannot be reached", () => {
    offered("r2");
    commit("r2");
    loseRemote("r2");
    const r = offerNow("r2");
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toMatch(/withdrawn/);
    expect(offerOf("r2")).toBeUndefined();
  });

  it("withdraws the offer when the story is no longer eligible", () => {
    offered("r2");
    writeFileSync(join(dir("r2"), "hotfix"), "");
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")).toBeUndefined();
  });

  it("replaces the offer, with a new time, for a newly pushed commit", () => {
    offered("r2");
    commit("r2");
    git("r2", "push", "-q", "origin", "feature/r2");
    expect(offerNow("r2").status).toBe(0);
    expect(offerOf("r2")?.tip).toBe(git("r2", "rev-parse", "HEAD"));
    expect(offerOf("r2")?.at).not.toMatch(/^2000-/);
  });

  it("does not push a story that stopped waiting: merges again without it", async () => {
    story("r1", "one"); story("r2", "two");
    wait("r2");
    const before = develop();
    await merged();
    await tested();
    leaves("r2");
    const push = await step("r1", "push_develop");
    expect(push.exitCode, push.output).toBe(0);
    expect(push.output).toMatch(/^BATCH_CHANGED$/m);
    expect(develop()).toBe(before);
    await merged();
    await tested();
    expect((await step("r1", "push_develop")).ok).toBe(true);
    expect(developFiles()).toEqual(["a.txt", "one"]);
  });

  it("a failing batch commit that reaches red_develop is never carried to the feature branch", async () => {
    story("r1", "one"); story("r2", "bad");
    wait("r2");
    await merged();
    const r = await step("r1", "red_develop");
    expect(r.output).toMatch(/^RETEST$/m);
    expect(git("r1", "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["a.txt", "one"]);
    expect(git("r1", "ls-tree", "--name-only", "feature/r1").split("\n")).toEqual(["a.txt", "one"]);
  });
});

describe("the status comment names the batch", () => {
  const run = (output: string, status = "succeeded") => ({ status, history: [{ id: "push_develop", output }] }) as unknown as RunSummary;
  it("says the batch and the commit that passed", () => {
    expect(batchNote(run(`BATCH: r1 passed ${"ab".repeat(20)} stories #1,#2\nCOMMIT: x`))).toBe("Tested in batch r1 (#1, #2): the full tests passed on commit abababa.");
    expect(batchNote(run("BATCH: r1 left-out\nPUSHED: develop"))).toContain("batch r1");
    expect(batchNote(run("PUSHED: develop abc"))).toBeUndefined();
    expect(batchNote(run("BATCH: r1 left-out", "failed"))).toBeUndefined();
  });
});
