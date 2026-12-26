// test-budget: real git and ssh-keygen; each case runs the real commit or push step of issue-code-daily alone (a few seconds in all).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { allowedSignersText, publicKeyOf, signEnv } from "../src/engine/repo-signing.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The commit and push steps of issue-code-daily (#1910), step by step against a local bare remote.
const KEYGEN = "/usr/bin/ssh-keygen";
const gitMinor = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "");
  return m ? Number.parseInt(m[1]!, 10) * 1000 + Number.parseInt(m[2]!, 10) : 0;
})();
const CAN_SIGN = existsSync(KEYGEN) && gitMinor >= 2034;
const flow = parseFlow(readFileSync(resolve("flows/issue-code-daily.yaml"), "utf8"));
const BRANCH = "factory/daily-x";

let keys = "";
let repoKey = "";
beforeAll(() => {
  if (!CAN_SIGN) return;
  keys = mkdtempSync(join(tmpdir(), "scf-daily-keys-"));
  repoKey = join(keys, "repo");
  const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", repoKey], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ssh-keygen failed");
});
afterAll(() => {
  if (keys) rmSync(keys, { recursive: true, force: true });
});

describe("the push and commit steps of issue-code-daily", () => {
  let tmp: string, remote: string, work: string, runDir: string, signDir: string, fake: string;

  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteGit = (...a: string[]) => spawnSync("git", ["--git-dir", remote, ...a], { encoding: "utf8" }).stdout.trim();
  const ident = ["-c", "user.name=t", "-c", "user.email=t@t"];
  /** A commit on the current branch of `dir`, with `text` in `file`; signed with the repository key when `signed`. */
  const commit = (dir: string, file: string, text: string, signed = false) => {
    writeFileSync(join(dir, file), text);
    spawnSync("git", ["add", file], { cwd: dir });
    const sign = signed ? ["-c", "gpg.format=ssh", "-c", `user.signingKey=${repoKey}`] : [];
    const r = spawnSync("git", [...ident, ...sign, "commit", ...(signed ? ["-S"] : []), "-qm", file], { cwd: dir, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  };
  /** Another clone moves the remote branch ahead. */
  const remoteAhead = (file: string, text: string) => {
    const other = join(tmp, "other");
    spawnSync("git", ["clone", "-q", "-b", BRANCH, remote, other]);
    commit(other, file, text);
    spawnSync("git", ["push", "-q", "origin", BRANCH], { cwd: other });
  };
  const signStepEnv = () => {
    writeFileSync(join(signDir, "allowed_signers"), allowedSignersText(publicKeyOf(repoKey), []));
    writeFileSync(join(signDir, "key"), readFileSync(repoKey, "utf8"), { mode: 0o600 });
    mkdirSync(join(signDir, "hooks"), { recursive: true });
    return signEnv(signDir, {});
  };
  const step = (stepId: string, env: Record<string, string | undefined> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(tmp, "locks"), fakeTools: fake, env,
      vars: { github_repo: "acme/app", issue: "1" },
    });

  // The remote and the work clone are built once; every case gets a copy of the folder.
  let template = "";
  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), "scf-daily-tpl-"));
    const tplRemote = join(template, "remote.git");
    mkdirSync(join(template, "fake"));
    mkdirSync(join(template, "sign"));
    writeFileSync(join(template, "fake", "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", tplRemote]);
    const seed = join(template, "seed");
    spawnSync("git", ["clone", "-q", tplRemote, seed]);
    spawnSync("git", ["checkout", "-q", "-B", "main"], { cwd: seed });
    commit(seed, "base.txt", "base\n");
    spawnSync("git", ["push", "-q", "origin", "main"], { cwd: seed });
    spawnSync("git", ["checkout", "-q", "-b", BRANCH], { cwd: seed });
    spawnSync("git", ["push", "-q", "origin", BRANCH], { cwd: seed });
    rmSync(seed, { recursive: true, force: true });
    mkdirSync(join(template, "runs", "r1"), { recursive: true });
    writeFileSync(join(template, "runs", "r1", "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", "-b", BRANCH, tplRemote, join(template, "work")]);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"]]) spawnSync("git", ["config", k!, v!], { cwd: join(template, "work") });
  });
  afterAll(() => {
    if (template) rmSync(template, { recursive: true, force: true });
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-daily-"));
    cpSync(template, tmp, { recursive: true });
    remote = join(tmp, "remote.git");
    fake = join(tmp, "fake");
    signDir = join(tmp, "sign");
    work = join(tmp, "work");
    runDir = join(tmp, "runs", "r1");
    git("remote", "set-url", "origin", remote);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("push", () => {
    it("pushes a branch that is not on the remote yet", async () => {
      git("checkout", "-q", "-b", "factory/new");
      const sha = commit(work, "one", "1\n");
      const r = await step("push");
      expect(r.exitCode, r.output + r.stderr).toBe(0);
      expect(remoteGit("rev-parse", "factory/new")).toBe(sha);
    });

    it("rebases onto a remote branch that moved ahead", async () => {
      commit(work, "mine", "m\n");
      remoteAhead("theirs", "t\n");
      const before = remoteGit("rev-parse", BRANCH);
      const r = await step("push");
      expect(r.exitCode, r.output + r.stderr).toBe(0);
      expect(remoteGit("rev-parse", `${BRANCH}^`)).toBe(before);
      expect(remoteGit("ls-tree", "--name-only", BRANCH)).toContain("theirs");
      expect(remoteGit("ls-tree", "--name-only", BRANCH)).toContain("mine");
    });

    it("stops on a rebase conflict, pushes nothing and leaves no rebase in progress", async () => {
      const local = commit(work, "same", "mine\n");
      remoteAhead("same", "theirs\n");
      const before = remoteGit("rev-parse", BRANCH);
      const r = await step("push");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the rebase onto origin/");
      expect(remoteGit("rev-parse", BRANCH)).toBe(before);
      expect(existsSync(join(work, ".git", "rebase-merge"))).toBe(false);
      expect(existsSync(join(work, ".git", "rebase-apply"))).toBe(false);
      expect(git("rev-parse", "HEAD")).toBe(local);
    });

    it("aborts a rebase an earlier attempt left in progress, then goes on", async () => {
      commit(work, "same", "mine\n");
      remoteAhead("same", "theirs\n");
      git("fetch", "-q", "origin");
      spawnSync("git", ["rebase", `origin/${BRANCH}`], { cwd: work });
      expect(existsSync(join(work, ".git", "rebase-merge"))).toBe(true);
      const r = await step("push");
      // the conflict comes back, but the old rebase was aborted first and the new one too
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("the rebase onto origin/");
      expect(existsSync(join(work, ".git", "rebase-merge"))).toBe(false);
      expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    });

    it("pushes nothing when the remote cannot be reached", async () => {
      commit(work, "one", "1\n");
      const before = remoteGit("rev-parse", BRANCH);
      git("remote", "set-url", "origin", join(tmp, "missing.git"));
      const r = await step("push");
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("could not fetch from origin");
      expect(remoteGit("rev-parse", BRANCH)).toBe(before);
    });

    describe.skipIf(!CAN_SIGN)("with signing on", () => {
      it("signs the commits its rebase writes again", async () => {
        commit(work, "mine", "m\n", true);
        remoteAhead("theirs", "t\n");
        const r = await step("push", signStepEnv());
        expect(r.exitCode, r.output + r.stderr).toBe(0);
        const allowed = join(signDir, "allowed_signers");
        const good = spawnSync("git", ["--git-dir", remote, "-c", `gpg.ssh.allowedSignersFile=${allowed}`, "log", "-1", "--format=%G?", BRANCH], { encoding: "utf8" });
        expect(good.stdout.trim()).toBe("G");
      });

      it("refuses an unsigned commit and pushes nothing", async () => {
        commit(work, "mine", "m\n");
        const before = remoteGit("rev-parse", BRANCH);
        const r = await step("push", signStepEnv());
        expect(r.exitCode).toBe(1);
        expect(r.output).toContain("UNSIGNED:");
        expect(remoteGit("rev-parse", BRANCH)).toBe(before);
      });

      it("does not trust a stale remote-tracking ref of a branch that was deleted on the remote", async () => {
        commit(work, "mine", "m\n");
        spawnSync("git", ["--git-dir", remote, "branch", "-q", "-D", BRANCH]);
        expect(git("rev-parse", `origin/${BRANCH}`)).not.toBe("");
        const r = await step("push", signStepEnv());
        expect(r.exitCode).toBe(1);
        expect(r.output).toContain("UNSIGNED:");
        expect(remoteGit("rev-parse", "--verify", "-q", BRANCH)).toBe("");
      });
    });
  });

  describe("commit", () => {
    const stage = () => {
      writeFileSync(join(work, "work.txt"), "work\n");
      git("add", "work.txt");
    };

    it("stops with a plain message when git commit fails, and HEAD stays", async () => {
      stage();
      const hooks = join(work, ".git", "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const head = git("rev-parse", "HEAD");
      const r = await step("commit");
      expect(r.exitCode, r.output + r.stderr).toBe(1);
      expect(r.output).toContain("the commit failed");
      expect(git("rev-parse", "HEAD")).toBe(head);
    });

    it("says 'already committed' when nothing is staged and HEAD is this run's commit", async () => {
      writeFileSync(join(work, "x"), "x\n");
      git("add", "x");
      spawnSync("git", [...ident, "commit", "-qm", "Resolve #1\n\nSpaghetti Code Foundry run r1"], { cwd: work });
      const r = await step("commit");
      expect(r.exitCode, r.output + r.stderr).toBe(0);
      expect(r.output).toContain("already committed");
    });

    it("fails when nothing is staged and HEAD is not this run's commit", async () => {
      const r = await step("commit");
      expect(r.exitCode, r.output + r.stderr).toBe(1);
      expect(r.output).toContain("there is nothing to commit");
    });
  });
});
