import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { DEVELOP_WAIT_GITFLOW_DIGEST, gitflowRefusal, HISTORICAL_GITFLOW_DIGEST, HOTFIX_WAIT_GITFLOW_DIGEST,PREVIOUS_GITFLOW_DIGEST, upgradeGitflowSteps } from "../src/engine/gitflow-upgrade.js";
import { INCOMPLETE_MARKER, parseFlow } from "../src/flow/load.js";
import { entryFor, withShippedSet } from "./helpers/gitflow-shapes.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// test-budget: the push cases run the real merge, test and push steps against a local bare remote with git and sh (retries wait on a fake sleep); each case takes 2-4 s on a quiet machine, so the file is about 21 s.
// test_develop records the commit it tested (develop-tested); push_develop pushes only that commit. The step harness runs
// the flow's own steps against a local bare remote: no server, no agent.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const stepDef = (id: string) => flow.steps.find((s) => s.id === id) as { run?: string; routes?: { if: string; goto: string }[] };
const script = (id: string): string => String(stepDef(id).run);

describe("test_develop and push_develop: only the tested commit is pushed", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string, sentinel: string;
  const step = (stepId: string, o: { vars?: Record<string, string>; fakeTools?: string } = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir, fakeTools: o.fakeTools,
      vars: {
        develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", reuse_test_results: "no",
        delete_merged_branches: "no", test_slots: "0", test_cmd: `touch "${sentinel}"`, ...o.vars,
      },
    });
  /** The retry of a push waits with `sleep`: a fake one returns at once. */
  const noSleep = () => {
    const dir = join(tmp, "fake");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return dir;
  };
  /** The remote runs `body` for every push to develop. */
  const onPushToDevelop = (body: string) =>
    writeFileSync(join(remote, "hooks", "pre-receive"), `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = refs/heads/develop ]; then\n${body}\n  fi\ndone\n`, { mode: 0o755 });
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteDevelop = () => spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
  const tested = () => (existsSync(join(runDir, "develop-tested")) ? readFileSync(join(runDir, "develop-tested"), "utf8").trim() : undefined);
  const commit = (file: string, text: string, msg: string) => { writeFileSync(join(work, file), text); git("add", "."); git("commit", "-qm", msg); };
  /** What merge_develop does: a fresh develop, the feature branch merged into it. */
  const merge = () => {
    git("checkout", "-q", "-B", "develop", "origin/develop");
    git("merge", "--no-ff", "-q", "-m", "Merge #6: x", "feature/6-x");
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "dtc-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "runs", "r1"); lockDir = join(tmp, "locks"); sentinel = join(tmp, "ran");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(work);
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("remote", "add", "origin", remote);
    commit("a.txt", "a\n", "start"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    commit("f.txt", "feature\n", "implement #6");
    git("checkout", "-q", "develop");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    merge();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("test_develop", () => {
    it("tests the merge on develop and records its commit", async () => {
      const r = await step("test_develop");
      expect(r.exitCode, r.output).toBe(0);
      expect(existsSync(sentinel)).toBe(true);
      expect(tested()).toBe(git("rev-parse", "HEAD"));
      expect(r.output).not.toMatch(/^NOT_ON_DEVELOP\s*$/m);
    });

    it("on the feature branch (as after red_develop): runs no tests, removes an older record, names merge_develop", async () => {
      writeFileSync(join(runDir, "develop-tested"), "old\n");
      const before = remoteDevelop();
      git("checkout", "-q", "feature/6-x");
      commit("f.txt", "fixed\n", "fix");
      const r = await step("test_develop");
      expect(r.exitCode).toBe(0);
      expect(r.output).toMatch(/^NOT_ON_DEVELOP\s*$/m);
      expect(r.output).toContain("merge_develop");
      expect(existsSync(sentinel)).toBe(false);
      expect(tested()).toBeUndefined();
      expect(remoteDevelop()).toBe(before);
    });

    it("on develop, but the feature branch has a commit the merge does not have", async () => {
      git("checkout", "-q", "feature/6-x");
      commit("f.txt", "fixed\n", "fix");
      git("checkout", "-q", "develop");
      const r = await step("test_develop");
      expect(r.output).toMatch(/^NOT_ON_DEVELOP\s*$/m);
      expect(r.output).toContain("has commits that are not in develop");
      expect(existsSync(sentinel)).toBe(false);
      expect(tested()).toBeUndefined();
    });

    it("with an uncommitted change to a tracked file: runs no tests, keeps the change", async () => {
      writeFileSync(join(work, "a.txt"), "changed\n");
      const r = await step("test_develop");
      expect(r.output).toMatch(/^NOT_ON_DEVELOP\s*$/m);
      expect(r.output).toContain("not committed");
      expect(existsSync(sentinel)).toBe(false);
      expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("changed\n");
    });

    it("records nothing when the tests fail", async () => {
      const r = await step("test_develop", { vars: { test_cmd: "false" } });
      expect(r.exitCode).not.toBe(0);
      expect(tested()).toBeUndefined();
    });

    it("records nothing when the tests change a tracked file", async () => {
      const r = await step("test_develop", { vars: { test_cmd: "echo more >> a.txt" } });
      expect(r.exitCode, r.output).toBe(0);
      expect(tested()).toBeUndefined();
    });

    it("local projects publish the tested commit by its id, not by the branch name", () => {
      expect(script("push_develop")).toContain('update "$dev" --sha "$tested"');
      expect(script("push_develop")).toContain('push "$dev" --sha "$tested"');
    });

    it("is wired to fail the run on the guard, and merge_develop forgets the record", () => {
      expect(stepDef("test_develop").routes).toContainEqual({ if: "^NOT_ON_DEVELOP\\s*$", goto: "fail" });
      expect(script("merge_develop")).toContain('rm -f "{{run.dir}}/develop-tested"');
    });
  });

  describe("push_develop", () => {
    const record = (sha = git("rev-parse", "HEAD")) => writeFileSync(join(runDir, "develop-tested"), sha + "\n");

    it("pushes the tested commit", async () => {
      record();
      const r = await step("push_develop");
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain(`COMMIT: ${git("rev-parse", "HEAD")}`);
      expect(remoteDevelop()).toBe(git("rev-parse", "HEAD"));
    });

    it("refuses without a record", async () => {
      const before = remoteDevelop();
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("merge_develop");
      expect(remoteDevelop()).toBe(before);
    });

    it("refuses when develop is not the tested commit", async () => {
      record();
      const before = remoteDevelop();
      commit("b.txt", "b\n", "untested");
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("not the commit that test_develop tested");
      expect(remoteDevelop()).toBe(before);
    });

    it("refuses a fix committed on the feature branch after the merge was tested", async () => {
      record();
      const before = remoteDevelop();
      git("checkout", "-q", "feature/6-x");
      commit("f.txt", "fixed\n", "fix");
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("not on develop");
      expect(r.output).toContain("merge_develop");
      expect(remoteDevelop()).toBe(before);
    });

    it("refuses when the feature branch has a commit the tested merge lacks", async () => {
      record();
      const before = remoteDevelop();
      git("checkout", "-q", "feature/6-x");
      commit("f.txt", "fixed\n", "fix");
      git("checkout", "-q", "develop");
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("has commits that are not in develop");
      expect(remoteDevelop()).toBe(before);
    });

    it("refuses an uncommitted change to a tracked file and keeps it", async () => {
      record();
      const before = remoteDevelop();
      writeFileSync(join(work, "a.txt"), "changed\n");
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("not committed");
      expect(remoteDevelop()).toBe(before);
      expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("changed\n");
    });

    it("pushes the tested commit even when develop moves between the check and a retried push", async () => {
      record();
      const tip = git("rev-parse", "HEAD");
      // The first push fails like a GitHub outage, and develop moves in the workspace meanwhile.
      const hook = join(work, ".git", "hooks", "pre-push");
      writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${tmp}/once" ]; then touch "${tmp}/once"; git commit -q --allow-empty -m late; echo "Internal Server Error" >&2; exit 1; fi\n`);
      chmodSync(hook, 0o755);
      const r = await step("push_develop", { fakeTools: noSleep() });
      expect(r.exitCode, r.output).toBe(0);
      expect(git("rev-parse", "HEAD")).not.toBe(tip);
      expect(remoteDevelop()).toBe(tip);
      expect(r.output).toContain(`COMMIT: ${tip}`);
    });

    it("stops at once, with the reason, when a branch rule on GitHub refuses the push to develop", async () => {
      record();
      const before = remoteDevelop();
      onPushToDevelop('    echo "error: GH013: Repository rule violations found for refs/heads/develop." >&2\n    echo "- Changes must be made through a pull request." >&2\n    exit 1');
      const r = await step("push_develop");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("a branch rule of the repository does not let this account push to develop directly");
      expect(r.output).not.toContain("MOVED"); // not read as "develop moved": no merging again
      expect(remoteDevelop()).toBe(before);
    });

    it("tries the push to develop again when GitHub has a server problem", async () => {
      record();
      onPushToDevelop(`    [ -f "${tmp}/failed-once" ] || { touch "${tmp}/failed-once"; echo "Internal Server Error" >&2; exit 1; }`);
      const r = await step("push_develop", { fakeTools: noSleep() });
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("GitHub had a problem — trying the push again");
      expect(r.output).toContain("PUSHED: develop");
      expect(r.output).not.toMatch(/^MOVED\s*$/m);
      expect(remoteDevelop()).toBe(git("rev-parse", "HEAD"));
    });

    it("sends a moved develop back to merge_develop, by way of the quiet wait", () => {
      expect(stepDef("push_develop").routes).toContainEqual({ if: "^MOVED\\s*$", goto: "wait_quiet_develop" });
      expect(stepDef("wait_quiet_develop")).toMatchObject({ on_success: "merge_develop" });
    });
  });

  describe("runs saved before this change", () => {
    // The three step scripts as the shipped flow had them before the tested-commit check (the fixture is that copy).
    const historical: string[] = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-tested-commit.json"), "utf8"));
    const withScripts = (base: Flow, runs: string[]): Flow => {
      const f = structuredClone(base);
      ["merge_develop", "test_develop", "push_develop"].forEach((id, i) => {
        (f.steps.find((x) => x.id === id) as { run: string }).run = runs[i]!;
      });
      return f;
    };
    const runsOf = (f: Flow) => ["merge_develop", "test_develop", "push_develop"].map((id) => (f.steps.find((x) => x.id === id) as { run: string }).run);

    it("the fingerprint is the one of the shipped flow before the change", () => {
      expect(createHash("sha256").update(JSON.stringify(historical)).digest("hex")).toBe(HISTORICAL_GITFLOW_DIGEST);
    });

    it("a shipped run saved before the change gets the current merge, test and push steps", () => {
      const saved = withScripts(flow, historical);
      expect(upgradeGitflowSteps(saved)).toBe(true); // the runner upgrades before it checks for a refusal
      for (const id of ["merge_develop", "test_develop", "push_develop"]) {
        expect(saved.steps.find((s) => s.id === id)).toEqual(flow.steps.find((s) => s.id === id));
      }
      expect(saved.steps.map((s) => s.id)).toEqual(flow.steps.map((s) => s.id));
      expect(gitflowRefusal(saved)).toBeUndefined();
    });

    it("is left as it is while the shipped flows are being generated", () => {
      const dir = mkdtempSync(join(tmpdir(), "half-gen-"));
      try {
        writeFileSync(join(dir, "issue-gitflow.yaml"), readFileSync("flows/issue-gitflow.yaml", "utf8"));
        writeFileSync(join(dir, INCOMPLETE_MARKER), "");
        const saved = withScripts(flow, historical);
        const before = structuredClone(saved);
        expect(upgradeGitflowSteps(saved, dir)).toBe(false);
        expect(saved).toEqual(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // As a flow saved before the quiet wait: no such step, and MOVED goes straight back to merge_develop.
    // The fields of the steps are the ones the shipped flow had then (MOVED goes to merge_develop): see gitflow-shipped-shapes.json.
    const withoutQuietWait = (f: Flow): Flow => {
      f.steps = f.steps.filter((s) => s.id !== "wait_quiet_develop");
      return f;
    };
    const shippedDevelop = (digest: string, runs: string[]): Flow => withShippedSet(flow, "develop", entryFor("develop", digest), runs);

    it("a historical run without wait_quiet_develop gets it together with the step that jumps to it", () => {
      const saved = withoutQuietWait(shippedDevelop(HISTORICAL_GITFLOW_DIGEST, historical));
      expect(upgradeGitflowSteps(saved)).toBe(true);
      expect(saved.steps.find((s) => s.id === "wait_quiet_develop")).toEqual(flow.steps.find((s) => s.id === "wait_quiet_develop"));
      expect(() => parseFlow(stringify(saved))).not.toThrow();
    });

    // The shipped flow of the tested-commit check, before the quiet wait (the fixture is that copy, from git HEAD).
    const previous: string[] = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-quiet-wait.json"), "utf8"));

    it("the fingerprint is the one of the shipped flow before the quiet wait", () => {
      expect(createHash("sha256").update(JSON.stringify(previous)).digest("hex")).toBe(PREVIOUS_GITFLOW_DIGEST);
    });

    it("a run saved before the quiet wait gets wait_quiet_develop, and its MOVED route goes there", () => {
      const saved = withoutQuietWait(shippedDevelop(PREVIOUS_GITFLOW_DIGEST, previous));
      expect(upgradeGitflowSteps(saved)).toBe(true);
      expect(saved.steps.find((s) => s.id === "wait_quiet_develop")).toEqual(flow.steps.find((s) => s.id === "wait_quiet_develop"));
      expect(saved.steps.find((s) => s.id === "push_develop")).toEqual(flow.steps.find((s) => s.id === "push_develop"));
      // the added step sits behind push_develop; both steps are jump-only with explicit on_success, so the order is free
      expect([...saved.steps.map((s) => s.id)].sort()).toEqual([...flow.steps.map((s) => s.id)].sort());
      expect(gitflowRefusal(saved)).toBeUndefined();
      expect(() => parseFlow(stringify(saved))).not.toThrow();
    });

    it("the upgraded run pushes its MOVED back through the quiet wait, not to merge_develop", () => {
      const saved = withoutQuietWait(shippedDevelop(PREVIOUS_GITFLOW_DIGEST, previous));
      upgradeGitflowSteps(saved);
      const push = saved.steps.find((s) => s.id === "push_develop") as { routes: { if: string; goto: string }[] };
      expect(push.routes).toContainEqual({ if: "^MOVED\\s*$", goto: "wait_quiet_develop" });
    });

    // The shipped flow before the develop wait steps (#1590): merge_develop, test_develop, push_develop and merge_back.
    const beforeWait: string[] = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-develop-wait.json"), "utf8"));
    const savedBeforeWait = (runs: string[] = beforeWait): Flow => {
      const withDevelop = withShippedSet(flow, "develop", entryFor("develop", DEVELOP_WAIT_GITFLOW_DIGEST), runs.slice(0, 3));
      const f = withShippedSet(withDevelop, "back", entryFor("back", HOTFIX_WAIT_GITFLOW_DIGEST), runs.slice(3));
      f.steps = f.steps.filter((s) => s.id !== "wait_develop" && s.id !== "wait_back");
      return f;
    };

    it("the fingerprints are those of the shipped flow before the develop wait steps", () => {
      const digest = (runs: string[]) => createHash("sha256").update(JSON.stringify(runs)).digest("hex");
      expect(digest(beforeWait.slice(0, 3))).toBe(DEVELOP_WAIT_GITFLOW_DIGEST);
      expect(digest(beforeWait.slice(3))).toBe(HOTFIX_WAIT_GITFLOW_DIGEST);
    });

    it("a run saved before the develop wait gets wait_develop, wait_back and the merge steps that go there", () => {
      const saved = savedBeforeWait();
      expect(upgradeGitflowSteps(saved)).toBe(true);
      for (const id of ["merge_develop", "wait_develop", "merge_back", "wait_back"]) {
        expect(saved.steps.find((s) => s.id === id)).toEqual(flow.steps.find((s) => s.id === id));
      }
      expect([...saved.steps.map((s) => s.id)].sort()).toEqual([...flow.steps.map((s) => s.id)].sort());
      expect(() => parseFlow(stringify(saved))).not.toThrow();
    });

    it("an own merge_back is kept while the develop steps are upgraded", () => {
      const own = `${beforeWait[3]}\n# own`;
      const saved = savedBeforeWait([...beforeWait.slice(0, 3), own]);
      expect(upgradeGitflowSteps(saved)).toBe(true);
      expect((saved.steps.find((s) => s.id === "merge_back") as { run: string }).run).toBe(own);
      expect(saved.steps.map((s) => s.id)).toContain("wait_develop");
      expect(saved.steps.map((s) => s.id)).not.toContain("wait_back");
    });

    it("a same-name override that pushes develop unchecked is not rewritten, and is refused", () => {
      const override = withScripts(flow, [runsOf(flow)[0]!, historical[1]!, historical[2]!]);
      const before = structuredClone(override);
      expect(upgradeGitflowSteps(override)).toBe(false);
      expect(override.steps).toEqual(before.steps);
      expect(gitflowRefusal(override)).toContain("without checking the tested commit");
    });

    it("a same-name override that keeps its own check is kept as it is", () => {
      const custom = withScripts(flow, [...historical.slice(0, 2), historical[2]!.replace('"$dev"', '"$dev" # custom\n# develop-tested')]);
      const before = structuredClone(custom);
      expect(upgradeGitflowSteps(custom)).toBe(false);
      expect(custom.steps).toEqual(before.steps);
      expect(gitflowRefusal(custom)).toBeUndefined();
    });

    it("the shipped flow and other flows are left alone", () => {
      const current = structuredClone(flow);
      expect(upgradeGitflowSteps(current)).toBe(false);
      expect(gitflowRefusal(current)).toBeUndefined();
      const other = withScripts(flow, historical);
      other.name = "my-own-flow";
      expect(upgradeGitflowSteps(other)).toBe(false);
      expect(gitflowRefusal(other)).toBeUndefined();
    });
  });
});
