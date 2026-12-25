// test-budget: the tool cases are quick; the one full signed-batch case runs real flow steps with real git and ssh-keygen.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { allowedSignersText, publicKeyOf, signEnv } from "../src/engine/repo-signing.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// Signed batches and "require signed commits" in tools/develop-batch.mjs (#1820). The helpers are copies of the ones in
// develop-batch.test.ts (that file does not grow).
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const TOOL = resolve("tools/develop-batch.mjs");
const KEYGEN = "/usr/bin/ssh-keygen";
const gitMinor = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "");
  return m ? Number.parseInt(m[1]!, 10) * 1000 + Number.parseInt(m[2]!, 10) : 0;
})();
const CAN_SIGN = existsSync(KEYGEN) && gitMinor >= 2034;

let keys = "";
let repoKey = "";
beforeAll(() => {
  if (!CAN_SIGN) return;
  keys = mkdtempSync(join(tmpdir(), "scf-batch-keys-"));
  repoKey = join(keys, "repo");
  const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", repoKey], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ssh-keygen failed");
});
afterAll(() => {
  if (keys) rmSync(keys, { recursive: true, force: true });
});

describe("develop-batch.mjs and signed commits", () => {
  let tmp: string, remote: string, lockDir: string, fake: string, count: string, signDir: string;

  const dir = (run: string) => join(tmp, "runs", run);
  const work = (run: string) => join(tmp, "work", run);
  const git = (run: string, ...a: string[]) => spawnSync("git", a, { cwd: work(run), encoding: "utf8" }).stdout.trim();
  const remoteGit = (...a: string[]) => spawnSync("git", ["--git-dir", remote, ...a], { encoding: "utf8" }).stdout.trim();
  const developFiles = () => remoteGit("ls-tree", "--name-only", "develop").split("\n").filter(Boolean);
  const vars = (issue: string, extra: Record<string, string> = {}) => ({
    develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue, reuse_test_results: "yes", delete_merged_branches: "no",
    test_slots: "0", merge_batch_size: "4",
    // a tree with the file "bad" fails
    test_cmd: `echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`,
    ...extra,
  });
  /** The environment of a sign step, built the way the engine builds it. */
  const signStepEnv = () => {
    mkdirSync(join(signDir, "hooks"), { recursive: true });
    writeFileSync(join(signDir, "allowed_signers"), allowedSignersText(publicKeyOf(repoKey), []));
    writeFileSync(join(signDir, "key"), readFileSync(repoKey, "utf8"), { mode: 0o600 });
    return signEnv(signDir, {});
  };
  const step = (run: string, stepId: string, env?: Record<string, string | undefined>) =>
    runShellStepAlone({ flow, stepId, workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: fake, env, vars: vars(run.slice(1)) });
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
  const toolEnv = (run: string, extra: Record<string, string> = {}, processEnv: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${fake}${delimiter}${process.env.PATH}`, FACTORY_RUN_ID: run, FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir };
    for (const [k, v] of Object.entries(vars(run.slice(1), extra))) env[`FACTORY_VAR_${k.toUpperCase()}`] = v;
    delete env.FACTORY_SIGNING; delete env.FACTORY_REQUIRE_SIGNED;
    return { ...env, ...processEnv };
  };
  const tool = (cmd: string, run: string, processEnv: Record<string, string> = {}, cwd = work(run)) =>
    spawnSync("node", [TOOL, cmd, dir(run)], { cwd, env: toolEnv(run, {}, processEnv), encoding: "utf8" });
  const offerFile = (run: string) => join(lockDir, "acme_app", ".batch", "offer", `${run}.json`);
  const wait = (run: string) => {
    const r = tool("offer", run);
    expect(r.status, r.stderr).toBe(0);
    const waiting = join(lockDir, "acme_app", ".waiting");
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, `${run}.json`), JSON.stringify({ runId: run, runDir: dir(run), areas: ["@develop"], at: new Date().toISOString() }));
  };
  const batchOf = (run: string) => JSON.parse(readFileSync(join(dir(run), "batch.json"), "utf8")) as { signed?: true; rebuild?: number; items: { commit: string }[]; lo: number; hi?: number };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "batch-signed-"));
    remote = join(tmp, "remote.git"); lockDir = join(tmp, "locks"); fake = join(tmp, "fake"); count = join(tmp, "suites"); signDir = join(tmp, "sign");
    mkdirSync(fake); mkdirSync(signDir);
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho 'a title'\n", { mode: 0o755 });
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    const seed = join(tmp, "seed");
    spawnSync("git", ["clone", "-q", remote, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) spawnSync("git", a, { cwd: seed });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("with signed commits required", () => {
    it("offer exits 0 and leaves no offer file; an earlier one is removed", () => {
      story("r1", "one");
      wait("r1");
      expect(existsSync(offerFile("r1"))).toBe(true);
      const r = tool("offer", "r1", { FACTORY_REQUIRE_SIGNED: "yes" });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(offerFile("r1"))).toBe(false);
    });

    it("plan makes no batch and says why", () => {
      story("r1", "one"); story("r2", "two");
      wait("r2");
      git("r1", "checkout", "-q", "-B", "develop", "origin/develop");
      git("r1", "merge", "-q", "--no-ff", "--no-edit", "feature/r1");
      const r = tool("plan", "r1", { FACTORY_REQUIRE_SIGNED: "yes" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("signed commits are required");
      expect(existsSync(join(dir("r1"), "batch.json"))).toBe(false);
    });
  });

  describe("signed-due, rebuild, drop and next on their own", () => {
    const bare = (run: string) => {
      mkdirSync(dir(run), { recursive: true });
      return { state: join(dir(run), "batch.json"), marker: join(dir(run), "sign-rebuild") };
    };
    const items = [{ runId: "r1", commit: "a".repeat(40) }, { runId: "r2", commit: "b".repeat(40) }];

    it("signed-due is 0 with nothing, and 3 for a marker, a rebuild or an unreadable batch.json", () => {
      const { state, marker } = bare("r1");
      expect(tool("signed-due", "r1", {}, tmp).status).toBe(0);
      writeFileSync(state, JSON.stringify({ id: "r1", items, lo: 0, results: {} }));
      expect(tool("signed-due", "r1", {}, tmp).status).toBe(0);
      writeFileSync(state, JSON.stringify({ id: "r1", items, lo: 0, results: {}, rebuild: 1 }));
      expect(tool("signed-due", "r1", {}, tmp).status).toBe(3);
      rmSync(state);
      writeFileSync(marker, "r1");
      expect(tool("signed-due", "r1", {}, tmp).status).toBe(3);
      rmSync(marker);
      writeFileSync(state, "{ not json");
      expect(tool("signed-due", "r1", {}, tmp).status).toBe(3);
    });

    it("rebuild with a signed batch and signing not on changes nothing and exits 1", () => {
      const { state, marker } = bare("r1");
      const text = JSON.stringify({ id: "r1", items, lo: 0, hi: 2, results: {}, signed: true, rebuild: 1 });
      writeFileSync(state, text);
      writeFileSync(marker, "r1");
      const r = tool("rebuild", "r1", {}, tmp);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("only while signing is on");
      expect(readFileSync(state, "utf8")).toBe(text);
      expect(readFileSync(marker, "utf8")).toBe("r1");
    });

    it("drop removes the marker and batch.json and writes batch-never", () => {
      story("r1", "one");
      const first = git("r1", "rev-parse", "HEAD");
      const { state, marker } = bare("r1");
      writeFileSync(state, JSON.stringify({ id: "r1", items: [{ runId: "r1", commit: first }], lo: 0, results: {}, signed: true, rebuild: 1 }));
      writeFileSync(marker, "r1");
      const r = tool("drop", "r1");
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(state)).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(dir("r1"), "batch-never"))).toBe(true);
    });

    it("next exits 5 when the marker cannot be written, and keeps the recorded rebuild", () => {
      const { state, marker } = bare("r1");
      const text = JSON.stringify({ id: "r1", items, lo: 0, hi: 2, results: {}, signed: true, rebuild: 1 });
      writeFileSync(state, text);
      mkdirSync(marker); // a folder in the way: the marker cannot be written
      const r = tool("next", "r1", {}, tmp);
      expect(r.status).toBe(5);
      expect(r.stdout).toContain("marker could not be written");
      expect(readFileSync(state, "utf8")).toBe(text);
    });

    it("next exits 4 and writes the marker when a rebuild is recorded", () => {
      const { state, marker } = bare("r1");
      writeFileSync(state, JSON.stringify({ id: "r1", items, lo: 0, hi: 2, results: {}, signed: true, rebuild: 1 }));
      expect(tool("next", "r1", {}, tmp).status).toBe(4);
      expect(readFileSync(marker, "utf8")).toBe("r1");
    });
  });

  it("a batch made without signing has no signed key", async () => {
    story("r1", "one"); story("r2", "two");
    wait("r2");
    const r = await step("r1", "merge_develop");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(batchOf("r1").signed).toBeUndefined();
  });

  describe.skipIf(!CAN_SIGN)("a signed batch that loses a story", () => {
    it("is made again by sign_rebuild, tested again, and only then pushed", async () => {
      story("r1", "one"); story("r2", "bad"); story("r3", "three");
      wait("r2"); wait("r3");
      const sign = signStepEnv();

      const m = await step("r1", "merge_develop", sign);
      expect(m.exitCode, m.output + m.stderr).toBe(0);
      expect(batchOf("r1").signed).toBe(true);
      expect(git("r1", "cat-file", "commit", "HEAD")).toContain("gpgsig");

      // test_develop holds no key: it finds the story and records the rebuild, and merges nothing.
      const t = await step("r1", "test_develop");
      expect(t.exitCode, t.output + t.stderr).toBe(0);
      expect(t.output).toMatch(/^SIGN_REBUILD$/m);
      const recorded = batchOf("r1");
      expect(recorded.rebuild).toBe(1);
      expect(recorded.items.map((i) => i.commit)).toContain(git("r1", "rev-parse", "HEAD"));
      expect(existsSync(join(dir("r1"), "develop-tested"))).toBe(false);
      expect(existsSync(join(dir("r1"), "sign-rebuild"))).toBe(true);

      // Not the commit to push yet.
      const before = remoteGit("rev-parse", "develop");
      const early = await step("r1", "push_develop");
      expect(early.exitCode).toBe(1);
      expect(early.output).toContain("a signed rebuild of the batch is due");
      expect(remoteGit("rev-parse", "develop")).toBe(before);

      // Without signing the rebuild is refused and everything stays.
      const off = await step("r1", "sign_rebuild", {});
      expect(off.exitCode).toBe(1);
      expect(batchOf("r1").rebuild).toBe(1);
      expect(existsSync(join(dir("r1"), "sign-rebuild"))).toBe(true);

      const rebuilt = await step("r1", "sign_rebuild", sign);
      expect(rebuilt.exitCode, rebuilt.output + rebuilt.stderr).toBe(0);
      expect(batchOf("r1").rebuild).toBeUndefined();
      expect(existsSync(join(dir("r1"), "sign-rebuild"))).toBe(false);
      expect(git("r1", "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
      expect(git("r1", "-c", `gpg.ssh.allowedSignersFile=${join(signDir, "allowed_signers")}`, "log", "-1", "--format=%G?", "HEAD")).toBe("G");

      const again = await step("r1", "test_develop");
      expect(again.exitCode, again.output + again.stderr).toBe(0);
      expect(again.output).not.toMatch(/^SIGN_REBUILD$/m);
      const tested = readFileSync(join(dir("r1"), "develop-tested"), "utf8").trim();
      expect(tested).toBe(git("r1", "rev-parse", "HEAD"));

      const push = await step("r1", "push_develop");
      expect(push.exitCode, push.output + push.stderr).toBe(0);
      expect(remoteGit("rev-parse", "develop")).toBe(tested);
      expect(developFiles()).toEqual(["a.txt", "one", "three"]);
      expect(remoteGit("cat-file", "commit", "develop")).toContain("gpgsig");
    });
  });
});
