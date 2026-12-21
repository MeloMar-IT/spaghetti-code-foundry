// A hand merge found through the real chain (#1684): the real push_feature script pushes a branch to a bare remote, a
// person merges it into develop there and deletes the branch, and the first watcher check finds it. The fake gh answers
// the compare from that remote's history, so nothing about the merge is planted. One unmerged branch is the control.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { protectedBranchEnv } from "../src/engine/guards.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const T = "claude-factory";
const FAILED = "factory:failed";
const DONE = "factory:done";

const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const pushStep = flow.steps.find((s) => s.id === "push_feature")!;

let gh: ReturnType<typeof fakeGithub>;
let tmp: string, remote: string, work: string, runDir: string;
let savedHome: string | undefined;
let guard: Record<string, string>;
const env = () => ({
  ...process.env, ...guard, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  FACTORY_VAR_FEATURE_PREFIX: "feature/", FACTORY_VAR_GITHUB_REPO: "acme/app",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
});
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: work, encoding: "utf8", env: env() });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};
const commit = (path: string, text: string) => {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text);
  git("add", "-A");
  git("commit", "-qm", `work on ${path}`);
};
/** The real push_feature script, run in the work folder against the bare remote; returns its output. */
const runPush = () => {
  const script = String((pushStep as { run?: string }).run).replaceAll("{{run.dir}}", runDir);
  const r = spawnSync("sh", ["-c", script], { cwd: work, encoding: "utf8", env: env() });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return r.stdout + r.stderr;
};

// The watcher, as in watch-acted-on-github.test.ts.
const runsDir = () => join(gh.tmp, "runs");
const newScheduler = () => {
  const s = new Scheduler({ runsDir: runsDir(), config: () => ConfigSchema.parse({ protected_branches: ["main"] }), claudeBin });
  s.drain();
  return s;
};
const watcher = (scheduler: Scheduler) => new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), status_comment: false }), {
  scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {},
});
const ctx = (w: Watcher, scheduler: Scheduler) => ({
  config: () => ConfigSchema.parse({ watchers: [w.cfg] }), scheduler,
  watchers: { tracked: () => [{ watcher: w.cfg, status: w.status, issues: w.tracked }], statuses: () => [] },
}) as unknown as ApiContext;
const itemsOf = (w: Watcher, scheduler: Scheduler, n: number) =>
  turnFor(ctx(w, scheduler)).all.filter((i) => i.next.issue === n || i.next.runId === `r${n}`);
const edits = () => gh.ghLog().split("\n").filter((l) => l.startsWith("gh issue edit"));

/** A failed run of issue n whose push step printed `output`. */
const plant = (n: number, output: string) => {
  const dir = join(runsDir(), `r${n}`);
  mkdirSync(dir, { recursive: true });
  saveRun({
    runId: `r${n}`, flow: oldFlowFor({}), flowDef: { name: oldFlowFor({}), steps: [] }, task: "t",
    vars: { github_repo: "acme/app", issue: String(n), develop_branch: "develop" }, repo: gh.tmp, status: "failed", runDir: dir,
    reason: "boom", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0,
    history: [{ id: "push_feature", ok: true, output }], state: { next: "ask_for_info", steps: {}, visits: {} },
  } as unknown as RunSummary);
};

beforeAll(() => { gh = fakeGithub(); });
afterAll(() => gh.restore());

/** Clears what one case leaves in the shared fake: the gh log and its side files, runs and the hand-merge record. */
const resetFake = () => {
  for (const f of readdirSync(gh.tmp)) if (f.startsWith("gh.log")) rmSync(join(gh.tmp, f), { force: true });
  writeFileSync(join(gh.tmp, "gh.log"), "");
  for (const f of ["runs", "hand-merged.json"]) rmSync(join(gh.tmp, f), { recursive: true, force: true });
};

beforeEach(() => {
  resetFake();
  tmp = mkdtempSync(join(tmpdir(), "hand-merge-chain-"));
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  guard = protectedBranchEnv(["main"], true);
  remote = join(tmp, "remote.git");
  work = join(tmp, "work");
  runDir = join(tmp, "run");
  mkdirSync(work);
  mkdirSync(runDir);
  mkdirSync(runsDir(), { recursive: true });
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: work, env: env() });
  git("remote", "add", "origin", remote);
  commit("a.txt", "a\n");
  git("push", "-q", "origin", "HEAD:refs/heads/develop");
  git("fetch", "-q", "origin");
  process.env.FAKE_GH_PERMISSION = "write";
  process.env.FAKE_GH_LABEL_FILTER = "1";
  process.env.FAKE_GH_COMPARE_GIT = remote;
});
afterEach(() => {
  for (const k of ["FAKE_GH_ISSUES", "FAKE_GH_COMPARE_GIT", "FAKE_GH_PERMISSION", "FAKE_GH_LABEL_FILTER"]) delete process.env[k];
  process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

describe("a branch merged by hand and deleted before the first check (#1684)", () => {
  it("is found at the first check: the done label is written and the item leaves Your turn; an unmerged branch stays", async () => {
    // The story: feature/1-x is pushed by the real step, its commit is the work.
    git("checkout", "-q", "-b", "feature/1-x");
    commit("b.txt", "b\n");
    const merged = runPush();
    const mergedSha = git("rev-parse", "HEAD");
    expect(merged).toContain(`pushed commit ${mergedSha}`);

    // The control: a branch with its own commit that is never merged.
    git("checkout", "-q", "-b", "feature/6-x", "origin/develop");
    commit("c.txt", "c\n");
    git("push", "-q", "origin", "feature/6-x");
    const openSha = git("rev-parse", "HEAD");

    // A person merges feature/1-x into develop on GitHub and deletes the branch, before any check.
    git("checkout", "-q", "-B", "develop", "origin/develop");
    git("merge", "--no-ff", "-q", "-m", "Merge #5", "feature/1-x");
    git("push", "-q", "origin", "develop");
    git("push", "-q", "origin", "--delete", "feature/1-x");

    plant(5, merged);
    plant(6, `pushed feature/6-x\npushed commit ${openSha}`);
    process.env.FAKE_GH_ISSUES = JSON.stringify([5, 6].map((number) => ({ number, title: `issue ${number}`, state: "OPEN", labels: [{ name: T }, { name: FAILED }] })));

    const scheduler = newScheduler();
    const w = watcher(scheduler);
    await w.tick();
    expect(w.status.lastError).toBeUndefined();

    // The branch is compared first (404: it is deleted), then the pushed commit (#1698).
    const log = gh.ghLog();
    expect(log).toContain("compare/develop...feature/1-x?");
    expect(log).toContain(`compare/develop...${mergedSha}`);
    expect(log.indexOf("compare/develop...feature/1-x?")).toBeLessThan(log.indexOf(`compare/develop...${mergedSha}`));
    expect(itemsOf(w, scheduler, 5)).toEqual([]);
    expect(edits()).toHaveLength(1);
    expect(edits()[0]).toContain(`--add-label ${DONE}`);
    expect(itemsOf(w, scheduler, 6)).toHaveLength(1);
  });
});

describe("a branch rewritten and force-pushed by a person, then merged (#1698)", () => {
  it("is found through its name; an unmerged rewrite stays", async () => {
    const rewrite = () => {
      git("commit", "--amend", "-qm", "amended");
      git("push", "-q", "--force", "origin", "HEAD");
    };
    git("checkout", "-q", "-b", "feature/1-x");
    commit("b.txt", "b\n");
    const out5 = runPush();
    const old5 = git("rev-parse", "HEAD");
    rewrite();
    expect(git("rev-parse", "HEAD")).not.toBe(old5);

    // The control: rewritten and force-pushed, never merged.
    git("checkout", "-q", "-b", "feature/6-x", "origin/develop");
    commit("c.txt", "c\n");
    const out6 = runPush();
    rewrite();

    // The merge on GitHub; the branch is kept.
    git("checkout", "-q", "-B", "develop", "origin/develop");
    git("merge", "--no-ff", "-q", "-m", "Merge #5", "feature/1-x");
    git("push", "-q", "origin", "develop");

    plant(5, out5);
    plant(6, out6);
    process.env.FAKE_GH_ISSUES = JSON.stringify([5, 6].map((number) => ({ number, title: `issue ${number}`, state: "OPEN", labels: [{ name: T }, { name: FAILED }] })));

    const scheduler = newScheduler();
    const w = watcher(scheduler);
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(gh.ghLog()).toContain("compare/develop...feature/1-x?");
    expect(gh.ghLog()).not.toContain(`compare/develop...${old5}`);
    expect(itemsOf(w, scheduler, 5)).toEqual([]);
    expect(edits()).toHaveLength(1);
    expect(edits()[0]).toContain(`--add-label ${DONE}`);
    expect(itemsOf(w, scheduler, 6)).toHaveLength(1);
  });
});
