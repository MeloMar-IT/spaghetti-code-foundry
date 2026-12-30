import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { APPROVED_FILE, CHANGE_FILE, readChangeFacts } from "../src/merge-approval.js";

// The shell steps of the outside approval (#1722), run one by one against a local bare remote: no server, no agent.
const load = (name: string): Flow => parseFlow(readFileSync(resolve("flows", `${name}.yaml`), "utf8"));
const gitflow = load("issue-gitflow");
const release = load("release-daily");
type Loose = { id: string; type: string; run?: string; routes?: { if: string; goto: string }[]; on_success?: string; on_failure?: string; repo_access?: boolean; outside?: Record<string, unknown>; jump_only?: boolean };
const stepOf = (flow: Flow, id: string): Loose => flow.steps.find((s) => s.id === id) as unknown as Loose;
const goto = (flow: Flow, id: string, text: string) => stepOf(flow, id).routes?.find((r) => new RegExp(r.if, "m").test(text))?.goto;

describe("the steps of the outside approval", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteRef = (ref: string) => spawnSync("git", ["--git-dir", remote, "rev-parse", ref], { encoding: "utf8" }).stdout.trim();
  const commit = (file: string, text: string, msg: string) => { writeFileSync(join(work, file), text); git("add", "."); git("commit", "-qm", msg); };
  const step = (flow: Flow, stepId: string, o: { vars?: Record<string, string>; env?: Record<string, string | undefined>; fakeTools?: string } = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir, ...(o.fakeTools ? { fakeTools: o.fakeTools } : {}), ...(o.env ? { env: o.env } : {}),
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", delete_merged_branches: "no", test_slots: "0", merge_approval_gate: "", ...o.vars },
    });
  const approve = (sha: string) => writeFileSync(join(runDir, APPROVED_FILE), `${sha}\n`);
  const noSleep = () => {
    const dir = join(tmp, "fake");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return dir;
  };

  // The repository and its remote are made once; every case works on a copy of them (one git call to point the copy at its own remote).
  let template: string;
  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), "approval-delivery-template-"));
    tmp = template;
    work = join(template, "work"); remote = join(template, "remote.git");
    mkdirSync(work);
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("remote", "add", "origin", remote);
    commit("a.txt", "a\n", "start"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    commit("f.txt", "one\ntwo\n", "implement #6");
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "approval-delivery-"));
    cpSync(join(template, "work"), join(tmp, "work"), { recursive: true });
    cpSync(join(template, "remote.git"), join(tmp, "remote.git"), { recursive: true });
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "runs", "r1"); lockDir = join(tmp, "locks");
    mkdirSync(runDir, { recursive: true });
    git("remote", "set-url", "origin", remote);
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("merge_approval_facts", () => {
    it("with no setting it only says so and writes nothing", async () => {
      const r = await step(gitflow, "merge_approval_facts");
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("outside approval: off — no approval gate is set (merge_approval_gate)");
      expect(r.output).toMatch(/^MERGE_APPROVAL: off$/m);
      expect(existsSync(join(runDir, CHANGE_FILE))).toBe(false);
    });

    it("with the setting it writes the facts of HEAD", async () => {
      const r = await step(gitflow, "merge_approval_facts", { vars: { merge_approval_gate: "sec-board" } });
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).not.toContain("MERGE_APPROVAL: off");
      const head = git("rev-parse", "HEAD");
      expect(r.output).toContain(`asking about commit ${head} (1 files, +2 -0; security gate off)`);
      expect(readChangeFacts(runDir)).toEqual({
        commit: head, base: git("rev-parse", "develop"), files: 1, added: 2, removed: 0, gates: [{ name: "security-gate", state: "off", accepted: 0 }],
      });
    });

    it("a story that needs the outside approval is never offered for a batch; with no setting it is", () => {
      git("push", "-q", "origin", "feature/6-x");
      const offered = (gate: string): boolean => {
        const env = { ...process.env, FACTORY_RUN_ID: "r1", FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_FEATURE_PREFIX: "feature/", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_MERGE_BATCH_SIZE: "4", FACTORY_VAR_MERGE_APPROVAL_GATE: gate };
        const r = spawnSync("node", [resolve("tools/develop-batch.mjs"), "offer", runDir], { cwd: work, env, encoding: "utf8" });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        return existsSync(join(lockDir, "acme_app", ".batch", "offer", "r1.json"));
      };
      expect(offered("")).toBe(true);
      expect(offered("sec-board")).toBe(false); // the saved offer goes too
      expect(offered(" \t")).toBe(true); // blanks are no setting, as in the steps
    });

    it("with the security gate on and not passed for HEAD it stops and writes nothing", async () => {
      const r = await step(gitflow, "merge_approval_facts", { vars: { merge_approval_gate: "sec-board", merge_gate_cmds: "true" } });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the security gate has not passed commit");
      expect(existsSync(join(runDir, CHANGE_FILE))).toBe(false);
    });

    it("with the security gate on and passed for HEAD it says so", async () => {
      mkdirSync(join(runDir, "merge-gate"));
      writeFileSync(join(runDir, "merge-gate", "approved"), `${git("rev-parse", "HEAD")}\n`);
      const r = await step(gitflow, "merge_approval_facts", { vars: { merge_approval_gate: "sec-board", merge_gate_cmds: "true" } });
      expect(r.exitCode, r.output).toBe(0);
      expect(readChangeFacts(runDir)?.gates).toEqual([{ name: "security-gate", state: "passed", accepted: 0 }]);
    });

    it("a hotfix is judged against main", async () => {
      git("push", "-q", "origin", "develop:main");
      const r = await step(gitflow, "hotfix_approval_facts", { vars: { merge_approval_gate: "sec-board" } });
      expect(r.exitCode, r.output).toBe(0);
      expect(readChangeFacts(runDir)?.base).toBe(git("rev-parse", "develop"));
    });
  });

  describe("push_develop", () => {
    const merge = () => {
      git("checkout", "-q", "-B", "develop", "origin/develop");
      git("merge", "--no-ff", "-q", "-m", "Merge #6: x", "feature/6-x");
      writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
    };
    const tip = () => git("rev-parse", "feature/6-x");

    it("pushes when the approved commit is the merge commit that is pushed", async () => {
      merge();
      // the facts the approval was asked about (their base is the develop tip the push checks, #2014)
      expect((await step(gitflow, "merge_approval_facts", { vars: { merge_approval_gate: "sec-board" } })).exitCode).toBe(0);
      approve(git("rev-parse", "HEAD"));
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode, r.output).toBe(0);
      expect(remoteRef("develop")).toBe(git("rev-parse", "HEAD"));
    });

    it("refuses a commit that was not approved, and pushes nothing", async () => {
      merge();
      approve(git("rev-parse", "develop~1")); // a yes for another commit
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("develop")).toBe(before);
    });

    it("refuses with no approval at all", async () => {
      merge();
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("merge_approval_gate is set");
      expect(remoteRef("develop")).toBe(before);
    });

    it("a new commit after the yes needs a new yes: the old approval no longer matches the tip", async () => {
      const old = tip();
      git("checkout", "-q", "feature/6-x");
      commit("f.txt", "one\ntwo\nthree\n", "one more");
      merge();
      approve(old);
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("develop")).toBe(before);
    });

    it("refuses when the yes names the feature tip, not the merge commit that would be pushed", async () => {
      merge();
      approve(tip());
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("develop")).toBe(before);
    });

    it("refuses an extra commit on develop after the yes: the tested commit is not the approved one", async () => {
      merge();
      approve(git("rev-parse", "HEAD"));
      commit("extra.txt", "x\n", "an unapproved commit on develop");
      writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("develop")).toBe(before);
    });

    it("with no setting it pushes as before, whatever approval file is there", async () => {
      merge();
      approve("0".repeat(40));
      const r = await step(gitflow, "push_develop", { fakeTools: noSleep() });
      expect(r.exitCode, r.output).toBe(0);
      expect(remoteRef("develop")).toBe(git("rev-parse", "HEAD"));
    });

    it("a file in the run folder cannot stand in for the server's copy named by the environment", async () => {
      merge();
      approve(git("rev-parse", "HEAD")); // what a step could write into the files folder
      const copy = join(tmp, "server-copy");
      writeFileSync(copy, `${"1".repeat(40)}\n`); // the read-only copy the server gave: another commit
      const before = remoteRef("develop");
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, env: { FACTORY_MERGE_APPROVAL_FILE: copy }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(remoteRef("develop")).toBe(before);
    });

    it("a batch commit is refused when the setting is set", async () => {
      merge();
      writeFileSync(join(runDir, "batch-landed"), `${git("rev-parse", "HEAD")} b1 3\n`);
      const r = await step(gitflow, "push_develop", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("a batch commit has no outside approval");
    });
  });

  describe("push_main", () => {
    const setup = () => {
      git("push", "-q", "origin", "develop:main");
      git("checkout", "-q", "-B", "hotfix/6-x", "origin/main");
      commit("h.txt", "fix\n", "hotfix #6");
      git("checkout", "-q", "-B", "main", "origin/main");
      git("merge", "--no-ff", "-q", "-m", "Merge hotfix", "hotfix/6-x");
      writeFileSync(join(runDir, "hotfix"), "");
      writeFileSync(join(runDir, "hotfix-branch"), "hotfix/6-x\n");
      writeFileSync(join(runDir, "main-tested"), `${git("rev-parse", "HEAD")}\n`);
    };
    const opts = (gate: string) => ({ vars: { merge_approval_gate: gate }, env: { FACTORY_HOTFIX: "on" } });

    it("refuses a hotfix that was not approved", async () => {
      setup();
      const before = remoteRef("main");
      const r = await step(gitflow, "push_main", opts("sec-board"));
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("main")).toBe(before);
    });

    it("pushes the main merge commit that was approved", async () => {
      setup();
      approve(git("rev-parse", "HEAD"));
      const r = await step(gitflow, "push_main", opts("sec-board"));
      expect(r.exitCode, r.output).toBe(0);
      expect(remoteRef("main")).toBe(git("rev-parse", "HEAD"));
    });

    it("with no setting it pushes as before", async () => {
      setup();
      const r = await step(gitflow, "push_main", opts(""));
      expect(r.exitCode, r.output).toBe(0);
    });
  });

  describe("version_push", () => {
    const setup = () => {
      git("checkout", "-q", "-B", "develop", "origin/develop");
      commit("package.json", "{}\n", "Release 1.0.1: raise the version");
      writeFileSync(join(runDir, "feature-branch"), "");
      writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
    };
    it("refuses a version commit that was not approved, and pushes nothing", async () => {
      setup();
      const before = remoteRef("develop");
      const r = await step(release, "version_push", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside approval did not say yes to commit");
      expect(remoteRef("develop")).toBe(before);
    });
    it("final_merge refuses a local release while the setting is set, and main does not move", async () => {
      git("push", "-q", "origin", "develop:main");
      const before = remoteRef("main");
      writeFileSync(join(runDir, "final-sha"), `${git("rev-parse", "HEAD")}\n`);
      const r = await step(release, "final_merge", { vars: { merge_approval_gate: "sec-board", github_repo: "local:x-00000000" }, env: { FACTORY_LOCAL_REPO_DIR: work } });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("a local release is not delivered, and main was not changed");
      expect(remoteRef("main")).toBe(before);
      expect(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/main"], { cwd: work }).status).not.toBe(0);
    });
    it("pushes the version commit that was approved", async () => {
      setup();
      expect((await step(release, "version_approval_facts", { vars: { merge_approval_gate: "sec-board" } })).exitCode).toBe(0);
      approve(git("rev-parse", "HEAD"));
      const r = await step(release, "version_push", { vars: { merge_approval_gate: "sec-board" }, fakeTools: noSleep() });
      expect(r.exitCode, r.output).toBe(0);
      expect(remoteRef("develop")).toBe(git("rev-parse", "HEAD"));
    });
  });
});

describe("the paths that publish without a gate step", () => {
  const text = (flow: Flow, id: string): string => String(stepOf(flow, id).run);
  it("a local release is not delivered when the setting is set, and main is not merged into develop by a story", () => {
    expect(text(release, "final_merge")).toContain("the repository needs an outside approval before a merge (merge_approval_gate): a local release is not delivered");
    expect(text(gitflow, "feature_branch")).toContain("merge_approval_gate is set: every commit that reaches $dev needs the outside approval");
  });
  it("test_main also records the tested commit when GitHub's verdict ends the step early", () => {
    expect(text(gitflow, "test_main").match(/> "\{\{run\.dir\}\}\/main-tested"/g)?.length).toBe(2);
  });
});

describe("the wiring of the generated flows", () => {
  it("the setting is a declared var with a description, in both flows", () => {
    for (const flow of [gitflow, release]) {
      expect(flow.vars?.merge_approval_gate).toBe("");
      expect(flow.var_info?.merge_approval_gate).toMatchObject({ label: "Outside approval gate", kind: "text" });
    }
  });

  it("the outside approval sits right before each push: develop after the risky gate, main after test_main", () => {
    expect(stepOf(gitflow, "risky_gate_develop").on_success).toBe("merge_approval_facts");
    expect(goto(gitflow, "merge_approval_facts", "MERGE_APPROVAL: off")).toBe("push_develop");
    expect(stepOf(gitflow, "merge_approval").on_success).toBe("merge_approval_turn");
    expect(stepOf(gitflow, "merge_approval_turn").on_success).toBe("push_develop");
    expect(stepOf(gitflow, "test_main").on_success).toBe("hotfix_approval_facts");
    expect(goto(gitflow, "hotfix_approval_facts", "MERGE_APPROVAL: off")).toBe("push_main");
    expect(stepOf(gitflow, "hotfix_approval").on_success).toBe("push_main");
    expect(goto(gitflow, "backmerge_approval_facts", "MERGE_APPROVAL: off")).toBe("push_back");
  });

  it("a conflict resolution, a retest and a repair go through the scan; the final merge is what the approval names", () => {
    expect(stepOf(gitflow, "finish_merge").on_success).toBe("merged_scan_gate");
    expect(stepOf(gitflow, "check_merge").on_success).toBe("merged_scan_gate");
    expect(goto(gitflow, "red_develop", "RETEST")).toBe("merge_develop");
    expect(goto(gitflow, "risky_approve", "NEXT: merge_develop")).toBe("merge_develop");
    expect(goto(gitflow, "risky_approve", "NEXT: push_back")).toBe("backmerge_approval_facts");
    expect(stepOf(gitflow, "risky_gate_back").on_success).toBe("backmerge_approval_facts");
    expect(stepOf(release, "version_tests").on_success).toBe("version_approval_facts");
    expect(goto(release, "version_approval_facts", "MERGE_APPROVAL: off")).toBe("version_push");
  });

  it("the approval steps ask for the exact commit and have no on_failure; the facts steps have no repository access", () => {
    for (const [flow, id] of [[gitflow, "merge_approval"], [gitflow, "hotfix_approval"], [gitflow, "backmerge_approval"], [release, "version_approval"]] as const) {
      const s = stepOf(flow, id);
      expect(s.type).toBe("approval");
      expect(s.outside).toMatchObject({ gate: "{{vars.merge_approval_gate}}", wait_for: "approval", exact_commit: true, every_sec: 60, wait_sec: 86400 });
      expect(s.on_failure).toBeUndefined();
      expect(stepOf(flow, `${id}_facts`).repo_access).toBeUndefined();
      expect(stepOf(flow, `${id}_facts`).run).toContain("merge-approval.mjs");
    }
  });

  it("the SonarQube delivery of release-daily is not delivered when the setting is set", () => {
    expect(stepOf(release, "sonar_deliver_merge").run).toContain("the repository needs an outside approval before a merge (merge_approval_gate)");
  });
});
