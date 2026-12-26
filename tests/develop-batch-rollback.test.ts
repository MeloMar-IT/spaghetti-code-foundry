// test-budget: the step cases run the real merge_develop step with a real clone and a local bare remote.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
// @ts-expect-error a tool without types
import { restoreDevelop } from "../tools/develop-batch.mjs";

// The rollback of a batch that could not be made (#1910): develop goes back to the story's own merge and no batch record stays,
// or merge_develop stops.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const TOOL = resolve("tools/develop-batch.mjs");

describe("restoreDevelop", () => {
  const first = "a".repeat(40);
  const fake = (at: string, failOn = "") => {
    const calls: string[][] = [];
    const g = (...args: string[]) => {
      calls.push(args);
      if (args[0] === failOn) throw new Error(`git ${failOn} failed`);
      return args[0] === "rev-parse" ? at : "";
    };
    return { g, calls };
  };

  it("checks out the own merge and returns when HEAD is there", () => {
    const { g, calls } = fake(first);
    expect(() => restoreDevelop(first, g)).not.toThrow();
    expect(calls[0]).toEqual(["checkout", "-q", "-f", "-B", "develop", first]);
  });

  it("throws when HEAD is on another commit, naming both", () => {
    const other = "b".repeat(40);
    const { g } = fake(other);
    expect(() => restoreDevelop(first, g)).toThrow(/bbbbbbb.*aaaaaaa/);
  });

  it("throws when the checkout fails", () => {
    const { g } = fake(first, "checkout");
    expect(() => restoreDevelop(first, g)).toThrow("git checkout failed");
  });
});

describe("merge_develop when the batch cannot be made", () => {
  let tmp: string, remote: string, lockDir: string, fake: string;
  const dir = (run: string) => join(tmp, "runs", run);
  const work = (run: string) => join(tmp, "work", run);
  const git = (run: string, ...a: string[]) => spawnSync("git", a, { cwd: work(run), encoding: "utf8" }).stdout.trim();
  const develop = () => spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
  const vars = (issue: string) => ({
    develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue, reuse_test_results: "yes", delete_merged_branches: "no",
    test_slots: "0", merge_batch_size: "4", test_cmd: "true",
  });
  const step = (run: string, stepId: string) =>
    runShellStepAlone({ flow, stepId, workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: fake, vars: vars(run.slice(1)) });

  /** A run with its own clone, on its feature branch (pushed once in beforeAll). */
  const story = (run: string) => {
    mkdirSync(dir(run), { recursive: true });
    writeFileSync(join(dir(run), "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", remote, work(run)]);
    git(run, "config", "user.name", "t"); git(run, "config", "user.email", "t@t");
    git(run, "checkout", "-q", "-b", `feature/${run}`, `origin/feature/${run}`);
    writeFileSync(join(dir(run), "feature-branch"), `feature/${run}\n`);
  };
  /** What a run does while it waits in merge_develop: its offer, and the waiter file of area-lock. */
  const wait = (run: string) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${fake}${delimiter}${process.env.PATH}`, FACTORY_RUN_ID: run, FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir };
    for (const [k, v] of Object.entries(vars(run.slice(1)))) env[`FACTORY_VAR_${k.toUpperCase()}`] = v;
    const r = spawnSync("node", [TOOL, "offer", dir(run)], { cwd: work(run), env, encoding: "utf8" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const waiting = join(lockDir, "acme_app", ".waiting");
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, `${run}.json`), JSON.stringify({ runId: run, runDir: dir(run), areas: ["@develop"], at: new Date().toISOString() }));
  };
  const batchPath = () => join(dir("r1"), "batch.json");
  /** The state after a failed plan: develop is the own merge (parents: develop and the story), the other story is not in it. */
  const onOwnMerge = () => {
    expect(git("r1", "rev-parse", "HEAD^1")).toBe(git("r1", "rev-parse", "origin/develop"));
    expect(git("r1", "rev-parse", "HEAD^2")).toBe(git("r1", "rev-parse", "feature/r1"));
    expect(existsSync(join(work("r1"), "two"))).toBe(false);
  };

  // The remote (develop and the two story branches) is built once; every case gets a copy of it.
  let template = "";
  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), "batch-rb-tpl-"));
    const tplRemote = join(template, "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", tplRemote]);
    const seed = join(template, "seed");
    spawnSync("git", ["clone", "-q", tplRemote, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: seed });
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) g(...a);
    for (const [run, file] of [["r1", "one"], ["r2", "two"]] as const) {
      g("checkout", "-q", "-b", `feature/${run}`, "develop");
      writeFileSync(join(seed, file), `${run}\n`);
      g("add", "."); g("commit", "-qm", `implement ${run}`); g("push", "-q", "origin", `feature/${run}`);
    }
    rmSync(seed, { recursive: true, force: true });
  });
  afterAll(() => {
    if (template) rmSync(template, { recursive: true, force: true });
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "batch-rb-"));
    remote = join(tmp, "remote.git"); lockDir = join(tmp, "locks"); fake = join(tmp, "fake");
    mkdirSync(fake);
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
    cpSync(join(template, "remote.git"), remote, { recursive: true });
    story("r1"); story("r2");
    wait("r2");
  });
  afterEach(() => {
    const locked = join(batchPath(), "sub");
    if (existsSync(locked)) chmodSync(locked, 0o700);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("a failed write of the batch record: develop is the own merge again, nothing is left, the story is tested on its own", async () => {
    const before = develop();
    mkdirSync(join(batchPath(), "keep"), { recursive: true }); // a path the record cannot be written to
    writeFileSync(join(batchPath(), "keep", "x"), "x\n");
    const r = await step("r1", "merge_develop");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(r.output).toContain("this story is tested on its own");
    expect(r.output).toContain("MERGED:");
    expect(r.output).not.toContain("are tested together");
    expect(existsSync(batchPath())).toBe(false);
    onOwnMerge();
    expect(develop()).toBe(before);
  });

  it.skipIf(process.getuid?.() === 0)("a batch record that cannot be removed stops the step", async () => {
    const before = develop();
    mkdirSync(join(batchPath(), "sub"), { recursive: true });
    writeFileSync(join(batchPath(), "sub", "x"), "x\n");
    chmodSync(join(batchPath(), "sub"), 0o500); // the file in it cannot be deleted
    const r = await step("r1", "merge_develop");
    expect(r.exitCode, r.output + r.stderr).not.toBe(0);
    expect(r.output).not.toContain("MERGED:");
    expect(develop()).toBe(before);
  });

  it("a develop that cannot be put back stops the step", async () => {
    const before = develop();
    mkdirSync(join(batchPath(), "keep"), { recursive: true });
    writeFileSync(join(batchPath(), "keep", "x"), "x\n");
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(fake, "git"), [
      "#!/bin/sh",
      `real='${real}'`,
      'case " $* " in *"(feature/r2)"*) : > "$("$real" rev-parse --git-dir)/scf-test-no-checkout" ;; esac',
      `if [ "$1" = checkout ] && [ -e "$("$real" rev-parse --git-dir)/scf-test-no-checkout" ]; then echo "fake git: checkout refused" >&2; exit 1; fi`,
      'exec "$real" "$@"',
      "",
    ].join("\n"), { mode: 0o755 });
    const r = await step("r1", "merge_develop");
    expect(r.exitCode, r.output + r.stderr).not.toBe(0);
    expect(r.output).toContain("is not back on this story's own merge");
    expect(r.output).not.toContain("MERGED:");
    expect(develop()).toBe(before);
  });
});
