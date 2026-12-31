// test-budget: the last case runs the real merge_develop step twice (before and after the upgrade) against a local bare remote.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitflowRefusal, SIGNING_GITFLOW_DIGEST, SIGNING_MAIN_GITFLOW_DIGEST, upgradeGitflowSteps } from "../src/engine/gitflow-upgrade.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { entryFor, withShippedSet } from "./helpers/gitflow-shapes.js";

// A run saved before signing (#1820) has the old merge steps: no signature gate, no signing flag, no signed rebuild. On resume it
// gets the current steps, so "require signed commits" holds for it as well.
const current = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
// The scripts of the shipped flow before signing (the fixture is that copy, from git HEAD of that change).
const before: { develop: string[]; main: string[] } = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-signing.json"), "utf8"));
const digest = (a: string[]) => createHash("sha256").update(JSON.stringify(a)).digest("hex");

const shell = (f: Flow, id: string): ShellStep => {
  const s = f.steps.find((x) => x.id === id);
  if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
  return s;
};
/** The current flow as an old run saved it: the old scripts, no signing flags, no sign_rebuild and no route to it. */
const savedBeforeSigning = (): Flow => {
  // the develop and main steps have the fields the shipped flow had then (no signing flag, no route to sign_rebuild)
  const f = withShippedSet(withShippedSet(current, "develop", entryFor("develop", SIGNING_GITFLOW_DIGEST), before.develop), "main", entryFor("main", SIGNING_MAIN_GITFLOW_DIGEST), before.main);
  f.steps = f.steps.filter((s) => s.id !== "sign_rebuild");
  for (const s of f.steps) {
    if (s.type !== "shell") continue;
    delete s.sign;
    if (s.routes) s.routes = s.routes.filter((r) => r.goto !== "sign_rebuild" && !/SIGN_STOP/.test(r.if));
  }
  return f;
};

describe("a run saved before signing", () => {
  it("the fingerprints are the ones of the shipped flow before signing", () => {
    expect(digest(before.develop)).toBe(SIGNING_GITFLOW_DIGEST);
    expect(digest(before.main)).toBe(SIGNING_MAIN_GITFLOW_DIGEST);
  });

  it("gets the current merge, test, push and merge_main steps, and the signed rebuild they jump to", () => {
    const saved = savedBeforeSigning();
    expect(upgradeGitflowSteps(saved)).toBe(true);
    for (const id of ["merge_develop", "test_develop", "push_develop", "merge_main", "sign_rebuild"]) {
      expect(saved.steps.find((s) => s.id === id)).toEqual(current.steps.find((s) => s.id === id));
    }
    expect(shell(saved, "merge_develop").sign).toBe(true);
    expect(shell(saved, "merge_main").sign).toBe(true);
    expect(gitflowRefusal(saved)).toBeUndefined();
    expect([...saved.steps.map((s) => s.id)].sort((a, b) => a.localeCompare(b))).toEqual([...current.steps.map((s) => s.id)].sort((a, b) => a.localeCompare(b)));
    // the upgraded flow is still a valid flow
    expect(() => parseFlow(JSON.stringify(saved))).not.toThrow();
  });

  it("is upgraded once: the current steps are not replaced again", () => {
    const saved = savedBeforeSigning();
    expect(upgradeGitflowSteps(saved)).toBe(true);
    expect(upgradeGitflowSteps(saved)).toBe(false);
  });

  describe("with the real merge_develop step", () => {
    let tmp: string, remote: string, work: string, runDir: string, fake: string;
    const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
    const merge = (flow: Flow, required: boolean, stepId = "merge_develop") =>
      runShellStepAlone({
        flow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(tmp, "locks"), fakeTools: fake,
        ...(required ? { env: { FACTORY_REQUIRE_SIGNED: "yes" } } : {}),
        vars: { develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue: "1", merge_batch_size: "1" },
      });

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), "scf-upgrade-signing-"));
      remote = join(tmp, "remote.git");
      fake = join(tmp, "fake");
      work = join(tmp, "work");
      runDir = join(tmp, "runs", "r1");
      mkdirSync(fake);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
      writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
      spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
      const seed = join(tmp, "seed");
      spawnSync("git", ["clone", "-q", remote, seed]);
      writeFileSync(join(seed, "a.txt"), "a\n");
      for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) spawnSync("git", a, { cwd: seed });
      spawnSync("git", ["clone", "-q", remote, work]);
      git("config", "user.name", "t");
      git("config", "user.email", "t@t");
      git("checkout", "-q", "-b", "feature/r1");
      writeFileSync(join(work, "one"), "one\n");
      git("add", ".");
      git("commit", "-qm", "unsigned work");
      git("push", "-q", "origin", "feature/r1");
      writeFileSync(join(runDir, "feature-branch"), "feature/r1\n");
    });
    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    it("the old step merges an unsigned branch; the upgraded step refuses it when signed commits are required", async () => {
      const saved = savedBeforeSigning();
      const old = await merge(saved, true);
      expect(old.exitCode, old.output + old.stderr).toBe(0);
      expect(old.output).toContain("MERGED: feature/r1 into develop");

      expect(upgradeGitflowSteps(saved)).toBe(true);
      const remoteBefore = spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
      const upgraded = await merge(saved, true);
      expect(upgraded.exitCode).toBe(1);
      expect(upgraded.output).toContain("UNSIGNED:");
      expect(upgraded.output).toContain("Nothing was merged");
      expect(git("rev-parse", "develop")).toBe(git("rev-parse", "origin/develop"));
      expect(spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim()).toBe(remoteBefore);
    });

    it("a run saved after an unsigned merge was tested, resumed at push_develop, does not push it", async () => {
      const saved = savedBeforeSigning();
      const old = await merge(saved, false);
      expect(old.exitCode, old.output + old.stderr).toBe(0);
      // What test_develop left behind before the run was stopped: the tested commit, recorded.
      writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
      const remoteBefore = spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();

      expect(upgradeGitflowSteps(saved)).toBe(true);
      const push = await merge(saved, true, "push_develop");
      expect(push.exitCode, push.output + push.stderr).toBe(1);
      expect(push.output).toContain("UNSIGNED:");
      expect(push.output).toContain("Nothing was pushed");
      expect(spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim()).toBe(remoteBefore);
    });
  });
});
