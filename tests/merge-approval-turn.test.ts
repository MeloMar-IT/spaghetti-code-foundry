import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { waitsForTurn } from "../src/engine/execute.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { APPROVED_FILE } from "../src/merge-approval.js";

// test-budget: every case runs a real step against a real area-lock and a bare git remote (about 0.7 s each); the retry cases use a fake sleep.
// The merge turn of develop is given up while the outside gate is asked and taken again after the yes (#2014).
// The steps run one by one against the real area-lock and a local git repository.
const load = (name: string): Flow => parseFlow(readFileSync(resolve("flows", `${name}.yaml`), "utf8"));
const gitflow = load("issue-gitflow");
const release = load("release-daily");
type Loose = { id: string; run?: string; routes?: { if: string; goto: string }[]; on_success?: string; on_failure?: string; repo_access?: boolean; timeout_sec?: number };
const stepOf = (flow: Flow, id: string): Loose => flow.steps.find((s) => s.id === id) as unknown as Loose;
const GATE = { merge_approval_gate: "sec-board" };

describe("the turn around the outside approval", () => {
  let tmp: string, work: string, runDir: string, holderDir: string, lockDir: string;
  let stop: AbortController;
  const running: Promise<unknown>[] = [];
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const lock = (...a: string[]) =>
    spawnSync(resolve("tools/area-lock"), a, { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" } });
  const step = (flow: Flow, stepId: string, o: { vars?: Record<string, string>; env?: Record<string, string> } = {}) => {
    const p = runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir, signal: stop.signal,
      env: { AREA_LOCK_POLL_MS: "50", ...o.env },
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", test_slots: "0", merge_approval_gate: "", ...o.vars },
    });
    running.push(p);
    return p;
  };
  const approve = (sha: string) => writeFileSync(join(runDir, APPROVED_FILE), `${sha}\n`);
  const holds = () => lock("list").stdout;
  const brokenRelease = () => {
    const dir = join(tmp, "broken");
    mkdirSync(dir);
    writeFileSync(join(dir, "area-lock"), "#!/bin/sh\necho area-lock: failed\nexit 2\n");
    chmodSync(join(dir, "area-lock"), 0o755);
    writeFileSync(join(dir, "merge-approval.mjs"), "");
    return { FACTORY_TOOLS: dir };
  };
  const untilItWaits = async () => {
    const end = Date.now() + 10_000;
    while (!existsSync(join(runDir, "area-wait.json"))) {
      if (Date.now() > end) throw new Error("the step never waited");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "approval-turn-"));
    work = join(tmp, "work"); runDir = join(tmp, "run"); holderDir = join(tmp, "holder"); lockDir = join(tmp, "locks");
    for (const d of [work, runDir, holderDir]) mkdirSync(d);
    for (const d of [runDir, holderDir]) writeFileSync(join(d, "run.json"), JSON.stringify({ status: "running" }));
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    writeFileSync(join(work, "a.txt"), "a\n");
    git("add", "."); git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD"); // the facts read the change against origin/develop
    writeFileSync(join(work, "f.txt"), "one\ntwo\n");
    git("add", "."); git("commit", "-qm", "story");
    stop = new AbortController();
    running.length = 0;
  });
  afterEach(async () => {
    stop.abort();
    await Promise.allSettled(running);
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("<id>_facts gives up @develop only", () => {
    it("with the setting on it keeps the code areas and lets go of @develop", async () => {
      expect(lock("acquire", "r1", runDir, "src", "--wait-sec", "0").status).toBe(0);
      expect(lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0").status).toBe(0);
      const r = await step(gitflow, "merge_approval_facts", { vars: GATE });
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("gave up the merge turn of develop while the outside gate is asked");
      expect(holds()).toContain("src");
      expect(holds()).not.toContain("@develop");
    });

    it("with no setting @develop stays held", async () => {
      expect(lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0").status).toBe(0);
      const r = await step(gitflow, "merge_approval_facts");
      expect(r.output).toContain("MERGE_APPROVAL: off");
      expect(holds()).toContain("@develop");
    });

    it("with the security gate not passed the facts fail and @develop stays held", async () => {
      expect(lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0").status).toBe(0);
      const r = await step(gitflow, "merge_approval_facts", { vars: { ...GATE, merge_gate_cmds: "true" } });
      expect(r.exitCode).toBe(1);
      expect(holds()).toContain("@develop");
    });

    it("a release that fails stops before the gate is asked", async () => {
      const r = await step(gitflow, "merge_approval_facts", { vars: GATE, env: brokenRelease() });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the outside gate was not asked");
    });
  });

  describe("merge_approval_turn", () => {
    it("takes a free turn when HEAD is the approved commit", async () => {
      approve(git("rev-parse", "HEAD"));
      const r = await step(gitflow, "merge_approval_turn", { vars: GATE });
      expect(r.exitCode, r.output).toBe(0);
      expect(holds()).toContain("@develop");
    });

    it("waits for the holder, then takes the turn", async () => {
      approve(git("rev-parse", "HEAD"));
      expect(lock("acquire", "r9", holderDir, "@develop", "--wait-sec", "0").status).toBe(0);
      const p = step(gitflow, "merge_approval_turn", { vars: GATE });
      await untilItWaits();
      lock("release", "r9");
      const r = await p;
      expect(r.exitCode, r.output).toBe(0);
      expect(holds()).toMatch(/r1/);
    });

    it("a turn that stays taken ends the story and pushes nothing", async () => {
      approve(git("rev-parse", "HEAD"));
      expect(lock("acquire", "r9", holderDir, "@develop", "--wait-sec", "0").status).toBe(0);
      const r = await step(gitflow, "merge_approval_turn", { vars: GATE, env: { FACTORY_APPROVAL_TURN_WAIT_SEC: "0" } });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("stayed locked too long");
      expect(r.output).toContain("nothing was pushed");
    });

    it("another commit than the approved one is refused", async () => {
      approve("d".repeat(40));
      const r = await step(gitflow, "merge_approval_turn", { vars: GATE });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("did not say yes");
    });

    it("a workspace on another branch is refused", async () => {
      approve(git("rev-parse", "HEAD"));
      git("checkout", "-q", "-b", "other");
      const r = await step(gitflow, "merge_approval_turn", { vars: GATE });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("not on develop");
    });
  });

  it("backmerge_approval_turn that cannot get the turn leaves develop behind", async () => {
    approve(git("rev-parse", "HEAD"));
    expect(lock("acquire", "r9", holderDir, "@develop", "--wait-sec", "0").status).toBe(0);
    const r = await step(gitflow, "backmerge_approval_turn", { vars: GATE, env: { FACTORY_APPROVAL_TURN_WAIT_SEC: "0" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/^DEVELOP_BEHIND: /m);
    expect(readFileSync(join(runDir, "develop-behind"), "utf8")).toContain("stayed locked too long");
    expect(stepOf(gitflow, "backmerge_approval_turn").routes).toContainEqual({ if: "^DEVELOP_BEHIND:", goto: "hotfix_done" });
  });

  it("version_approval_turn with a wrong commit fails into version_end", async () => {
    approve("d".repeat(40));
    const r = await step(release, "version_approval_turn", { vars: GATE });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("VERSION: not raised —");
    expect(stepOf(release, "version_approval_turn").on_failure).toBe("version_end");
  });

  it("the wiring: approval, turn, push; a hotfix has no turn to give up", () => {
    for (const [flow, id, push] of [[gitflow, "merge_approval", "push_develop"], [gitflow, "backmerge_approval", "push_back"], [release, "version_approval", "version_push"]] as const) {
      expect(stepOf(flow, id).on_success).toBe(`${id}_turn`);
      expect(stepOf(flow, `${id}_turn`).on_success).toBe(push);
      expect(stepOf(flow, `${id}_turn`).repo_access).toBeUndefined();
      expect(stepOf(flow, `${id}_turn`).timeout_sec).toBeGreaterThan(0);
    }
    expect(stepOf(gitflow, "hotfix_approval").on_success).toBe("push_main");
    expect(stepOf(gitflow, "hotfix_approval_turn")).toBeUndefined();
    const at = { depth: 0, flow: gitflow };
    expect([waitsForTurn({ id: "merge_approval_turn" }, at), waitsForTurn({ id: "backmerge_approval_turn" }, at)]).toEqual([true, true]);
  });

  it("every facts step that gives up @develop has an approval that goes on to a turn step", () => {
    for (const flow of [gitflow, release]) {
      for (const s of flow.steps.filter((x) => x.id.endsWith("_facts") && x.id.includes("approval"))) {
        const id = s.id.replace(/_facts$/, "");
        const gives = stepOf(flow, s.id).run?.includes('area-lock" release "$FACTORY_RUN_ID" @develop') ?? false;
        expect(stepOf(flow, id).on_success?.endsWith("_turn") ?? false).toBe(gives);
      }
    }
  });
});

// The push steps with the approval on, against a local remote (#2014): a develop that was rewound after the facts is not pushed over.
describe("the push after the approval checks the develop tip the facts name", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string;
  let stop: AbortController;
  const running: Promise<unknown>[] = [];
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteRef = (ref: string) => spawnSync("git", ["--git-dir", remote, "rev-parse", ref], { encoding: "utf8" }).stdout.trim();
  const step = (flow: Flow, stepId: string) => {
    const p = runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir, signal: stop.signal,
      env: { AREA_LOCK_POLL_MS: "50" },
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", test_slots: "0", delete_merged_branches: "no", ...GATE },
    });
    running.push(p);
    return p;
  };
  const lock = (...a: string[]) =>
    spawnSync(resolve("tools/area-lock"), a, { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" } });
  const approved = async () => {
    const r0 = await step(gitflow, "merge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "approval-base-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "run"); lockDir = join(tmp, "locks");
    mkdirSync(work); mkdirSync(runDir);
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("remote", "add", "origin", remote);
    writeFileSync(join(work, "a.txt"), "older\n"); git("add", "."); git("commit", "-qm", "older");
    writeFileSync(join(work, "a.txt"), "start\n"); git("add", "."); git("commit", "-qm", "start");
    git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    writeFileSync(join(work, "f.txt"), "one\ntwo\n"); git("add", "."); git("commit", "-qm", "implement #6");
    git("checkout", "-q", "develop");
    git("merge", "--no-ff", "-q", "-m", "Merge #6: x", "feature/6-x");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
    stop = new AbortController();
    running.length = 0;
  });
  afterEach(async () => {
    stop.abort();
    await Promise.allSettled(running);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("pushes the approved merge when develop has not moved since the facts", async () => {
    const r0 = await step(gitflow, "merge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
    const r = await step(gitflow, "push_develop");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("PUSHED: develop");
    expect(remoteRef("refs/heads/develop")).toBe(git("rev-parse", "HEAD"));
  });

  it("an approval without its facts pushes nothing", async () => {
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
    const before = remoteRef("refs/heads/develop");
    const r = await step(gitflow, "push_develop");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("the facts of the outside approval are missing — nothing was pushed");
    expect(remoteRef("refs/heads/develop")).toBe(before);
  });

  it("a develop rewound after the facts is not pushed over: MOVED, and the remote keeps its tip", async () => {
    const r0 = await step(gitflow, "merge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
    // develop^ is the base the facts name (a rewind to it is no change); develop^^ is an earlier commit, a real rewind
    const older = git("rev-parse", "develop^^");
    spawnSync("git", ["--git-dir", remote, "update-ref", "refs/heads/develop", older]);
    const r = await step(gitflow, "push_develop");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/^MOVED$/m);
    expect(remoteRef("refs/heads/develop")).toBe(older);
  });

  it("the back-merge push refuses the same rewind: MOVED, and the remote keeps its tip", async () => {
    const r0 = await step(gitflow, "backmerge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
    writeFileSync(join(runDir, "back-tested"), `${git("rev-parse", "HEAD")}\n`);
    const older = git("rev-parse", "develop^^");
    spawnSync("git", ["--git-dir", remote, "update-ref", "refs/heads/develop", older]);
    const r = await step(gitflow, "push_back");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/^MOVED$/m);
    expect(remoteRef("refs/heads/develop")).toBe(older);
  });

  it("a push that already landed finishes on a rerun", async () => {
    await approved();
    const r1 = await step(gitflow, "push_develop");
    expect(r1.exitCode, r1.output).toBe(0);
    expect(r1.output).toContain("PUSHED: develop");
    const l = lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0");
    expect(l.status, l.stdout + l.stderr).toBe(0);
    const head = git("rev-parse", "HEAD");
    const r2 = await step(gitflow, "push_develop");
    expect(r2.exitCode, r2.output).toBe(0);
    expect(r2.output).not.toMatch(/^MOVED$/m);
    expect(r2.output).toContain("already has the approved commit");
    expect(r2.output).toContain("PUSHED: develop");
    expect(r2.output).toContain(`COMMIT: ${head}`);
    expect(lock("list").stdout).not.toContain("@develop");
    expect(remoteRef("refs/heads/develop")).toBe(head);
  });

  it("the back-merge push finishes the same way on a rerun", async () => {
    const r0 = await step(gitflow, "backmerge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
    writeFileSync(join(runDir, "back-tested"), `${git("rev-parse", "HEAD")}\n`);
    const r1 = await step(gitflow, "push_back");
    expect(r1.exitCode, r1.output).toBe(0);
    const r2 = await step(gitflow, "push_back");
    expect(r2.exitCode, r2.output).toBe(0);
    expect(r2.output).not.toMatch(/^MOVED$/m);
    expect(r2.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(r2.output).toContain("PUSHED:");
    expect(remoteRef("refs/heads/develop")).toBe(git("rev-parse", "HEAD"));
  });

  it("a remote tip past the approved commit still merges again", async () => {
    await approved();
    const r1 = await step(gitflow, "push_develop");
    expect(r1.exitCode, r1.output).toBe(0);
    const head = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const past = spawnSync("git", ["--git-dir", remote, "commit-tree", tree, "-p", head, "-m", "later"], {
      encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    }).stdout.trim();
    expect(past).not.toBe("");
    spawnSync("git", ["--git-dir", remote, "update-ref", "refs/heads/develop", past]);
    const r2 = await step(gitflow, "push_develop");
    expect(r2.exitCode, r2.output).toBe(0);
    expect(r2.output).toMatch(/^MOVED$/m);
    expect(remoteRef("refs/heads/develop")).toBe(past);
  });

});

// The snippet's wiring in release-daily only reads the flow file: no repository or process, so no fixture.
describe("release-daily's push steps carry the approval snippet", () => {
  it.each(["version_push", "sonar_deliver_push"])("%s checks the develop tip and retries the read", (id) => {
    const run = stepOf(release, id).run ?? "";
    expect(run, id).toContain("already has the approved commit");
    expect(run, id).toContain("after 3 tries");
  });
});
