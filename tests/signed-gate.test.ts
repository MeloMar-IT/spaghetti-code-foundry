// test-budget: real git and ssh-keygen; each case runs the real merge_develop or merge_main step alone (a few seconds in all).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { allowedSignersText, publicKeyOf, signEnv } from "../src/engine/repo-signing.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The signature gate of merge_develop and merge_main (#1820), step by step against a local bare remote. The environment of a
// sign step is built the way the engine builds it: signEnv() and the allowed signers file, plus FACTORY_REQUIRE_SIGNED.
const KEYGEN = "/usr/bin/ssh-keygen";
const gitMinor = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "");
  return m ? Number.parseInt(m[1]!, 10) * 1000 + Number.parseInt(m[2]!, 10) : 0;
})();
const CAN_SIGN = existsSync(KEYGEN) && gitMinor >= 2034;
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

let keys: string;
const makeKey = (name: string): string => {
  const file = join(keys, name);
  const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ssh-keygen failed");
  return file;
};
let repoKey = "";
let otherKey = "";
beforeAll(() => {
  if (!CAN_SIGN) return;
  keys = mkdtempSync(join(tmpdir(), "scf-gate-keys-"));
  repoKey = makeKey("repo");
  otherKey = makeKey("other");
});
afterAll(() => {
  if (keys) rmSync(keys, { recursive: true, force: true });
});

describe.skipIf(!CAN_SIGN)("the signature gate of the merge steps", () => {
  let tmp: string, remote: string, work: string, runDir: string, signDir: string, fake: string;

  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteSha = (branch: string) => spawnSync("git", ["--git-dir", remote, "rev-parse", branch], { encoding: "utf8" }).stdout.trim();
  const signedBy = (key: string) => ["-c", "gpg.format=ssh", "-c", `user.signingKey=${key}`, "-c", "user.name=t", "-c", "user.email=t@t"];
  /** A commit on the current branch of the work clone, signed with `key` or not signed. */
  const commit = (file: string, key?: string) => {
    writeFileSync(join(work, file), `${file}\n`);
    git("add", file);
    const r = spawnSync("git", [...(key ? signedBy(key) : ["-c", "user.name=t", "-c", "user.email=t@t"]), "commit", ...(key ? ["-S"] : []), "-qm", file], { cwd: work, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return git("rev-parse", "HEAD");
  };
  /** A commit whose header says it has a PGP signature (git cannot show it as good here). */
  const pgpCommit = (file: string) => {
    writeFileSync(join(work, file), `${file}\n`);
    git("add", file);
    const tree = git("write-tree");
    const parent = git("rev-parse", "HEAD");
    const body = `tree ${tree}\nparent ${parent}\nauthor t <t@t> 1700000000 +0000\ncommitter t <t@t> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\n${file}\n`;
    const made = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: work, input: body, encoding: "utf8" });
    expect(made.status, made.stderr).toBe(0);
    git("reset", "-q", "--hard", made.stdout.trim());
  };
  const feature = (name: string, make: () => void) => {
    git("checkout", "-q", "-b", name, "origin/develop");
    make();
    git("push", "-q", "origin", name);
    writeFileSync(join(runDir, "feature-branch"), `${name}\n`);
  };
  /** The environment of a sign step: signEnv(), the allowed signers, and the switch. */
  const signStepEnv = (signers: string[] = [], required = true) => {
    writeFileSync(join(signDir, "allowed_signers"), allowedSignersText(publicKeyOf(repoKey), signers));
    writeFileSync(join(signDir, "key"), readFileSync(repoKey, "utf8"), { mode: 0o600 });
    mkdirSync(join(signDir, "hooks"), { recursive: true });
    return { ...signEnv(signDir, {}), ...(required ? { FACTORY_REQUIRE_SIGNED: "yes" } : {}) };
  };
  const pub = (key: string) => publicKeyOf(key);
  const step = (stepId: string, env: Record<string, string | undefined>, vars: Record<string, string> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(tmp, "locks"), fakeTools: fake, env,
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "1", merge_batch_size: "1", ...vars },
    });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-gate-"));
    remote = join(tmp, "remote.git");
    fake = join(tmp, "fake");
    signDir = join(tmp, "sign");
    mkdirSync(fake);
    mkdirSync(signDir);
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    const seed = join(tmp, "seed");
    spawnSync("git", ["clone", "-q", remote, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"], ["push", "-q", "origin", "develop:main"]]) {
      spawnSync("git", a, { cwd: seed });
    }
    work = join(tmp, "work");
    runDir = join(tmp, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", remote, work]);
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /** Nothing was merged: the remote and the local base branch are as before. */
  const untouched = (branch: string, before: string) => {
    expect(remoteSha(branch)).toBe(before);
    expect(git("rev-parse", branch)).toBe(git("rev-parse", `origin/${branch}`));
  };

  it("merges a branch whose commits are all signed by the repository key", async () => {
    feature("feature/r1", () => { commit("one", repoKey); commit("two", repoKey); });
    const r = await step("merge_develop", signStepEnv());
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(r.output).toContain("MERGED: feature/r1 into develop");
    expect(git("cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
  });

  it("refuses a branch with one unsigned commit, names it, and merges nothing", async () => {
    const before = remoteSha("develop");
    feature("feature/r1", () => { commit("one", repoKey); commit("two"); });
    const bad = git("rev-parse", "--short", "HEAD");
    const r = await step("merge_develop", signStepEnv());
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(new RegExp(`^UNSIGNED: ${bad}$`, "m"));
    expect(r.output).toContain("Nothing was merged");
    untouched("develop", before);
  });

  it("refuses a commit signed by a key that is not allowed, and merges it once the key is a signer", async () => {
    const before = remoteSha("develop");
    feature("feature/r1", () => { commit("one", otherKey); });
    const bad = git("rev-parse", "--short", "HEAD");
    const refused = await step("merge_develop", signStepEnv());
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain(`UNSIGNED: ${bad}`);
    untouched("develop", before);

    const ok = await step("merge_develop", signStepEnv([pub(otherKey)]));
    expect(ok.exitCode, ok.output + ok.stderr).toBe(0);
    expect(ok.output).toContain("MERGED: feature/r1 into develop");
  });

  it("refuses a commit with a PGP signature header", async () => {
    const before = remoteSha("develop");
    feature("feature/r1", () => { commit("one", repoKey); pgpCommit("two"); });
    const bad = git("rev-parse", "--short", "HEAD");
    const r = await step("merge_develop", signStepEnv());
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain(`UNSIGNED: ${bad}`);
    untouched("develop", before);
  });

  it("does not check without FACTORY_REQUIRE_SIGNED", async () => {
    feature("feature/r1", () => { commit("one"); });
    const r = await step("merge_develop", signStepEnv([], false));
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(r.output).toContain("MERGED: feature/r1 into develop");
    expect(r.output).not.toContain("UNSIGNED");
  });

  it("merge_main refuses an unsigned hotfix commit, and merges a signed one", async () => {
    const before = remoteSha("main");
    writeFileSync(join(runDir, "hotfix"), "");
    writeFileSync(join(runDir, "hotfix-branch"), "hotfix/1-x\n");
    git("checkout", "-q", "-b", "hotfix/1-x", "origin/main");
    commit("fix");
    git("push", "-q", "origin", "hotfix/1-x");
    const env = { ...signStepEnv(), FACTORY_HOTFIX: "on" };
    const bad = git("rev-parse", "--short", "HEAD");
    const r = await step("merge_main", env);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain(`UNSIGNED: ${bad}`);
    expect(r.output).toContain("Nothing was merged");
    untouched("main", before);

    // Replace the unsigned commit by a signed one (the step left the clone on main).
    git("checkout", "-q", "hotfix/1-x");
    git("reset", "-q", "--hard", "origin/main");
    commit("fix2", repoKey);
    git("push", "-q", "-f", "origin", "hotfix/1-x");
    const ok = await step("merge_main", env);
    expect(ok.exitCode, ok.output + ok.stderr).toBe(0);
    expect(ok.output).toContain("MERGED: hotfix/1-x into main");
  });
});
