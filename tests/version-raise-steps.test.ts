import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fixturesOfVersion } from "./data-bundle-fixtures.js";

// The version raise of release-daily (#1845): the shape of the steps, and the steps run alone on real git repositories (a bare remote
// and a clone of it): the raise followed by the data fixture of the new version (#2083), a repeated run, nothing to release, a push that was refused, and the whole chain raise → tests → push → end.
// test-budget: git repositories are made once (a template); every case clones it.
const IDS = ["version_raise", "version_fixture", "version_commit", "version_risky", "version_tests", "version_approval_facts", "version_approval", "version_approval_turn", "version_push", "version_end"];
let root: string, template: string, release: Flow, story: Flow;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", timeout: 60_000 }).trim();

const PKG = (v: string) => `{\n  "name": "demo",\n  "version": "${v}",\n  "type": "module"\n}\n`;
const LOCK = (v: string) => `{\n  "name": "demo",\n  "version": "${v}",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "demo",\n      "version": "${v}"\n    }\n  }\n}\n`;
const LOG = (line: string) => `# Changelog\n\n## Unreleased\n\n${line}\n\n## 0.4.0 — 2026-01-01\n\n- Added (#0): first\n`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-version-raise-"));
  release = loadFlow("release-daily", root).flow;
  story = loadFlow("issue-gitflow", root).flow;
  // the template remote: main has 0.4.0, develop one story more
  template = join(root, "template.git");
  const seed = join(root, "seed");
  mkdirSync(seed);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", template]);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "docs"));
  writeFileSync(join(seed, "package.json"), PKG("0.4.0"));
  writeFileSync(join(seed, "package-lock.json"), LOCK("0.4.0"));
  writeFileSync(join(seed, "docs", "CHANGELOG.md"), LOG(""));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "release 0.4.0");
  git(seed, "checkout", "-q", "-b", "develop");
  writeFileSync(join(seed, "a.txt"), "a\n");
  writeFileSync(join(seed, "docs", "CHANGELOG.md"), LOG("- Added (#1): a thing"));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "Merge #1: a thing");
  git(seed, "remote", "add", "origin", template);
  git(seed, "push", "-q", "origin", "main", "develop");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const stepOf = (flow: Flow, id: string): Step => {
  const s = flow.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};
const runOf = (flow: Flow, id: string): string => {
  const s = stepOf(flow, id);
  return s.type === "shell" ? s.run : "";
};

describe("the version steps in the flow", () => {
  it("the version steps sit between release_gate and verify, and every jump stays inside the flow", () => {
    const ids = release.steps.map((s) => s.id);
    const first = ids.indexOf("version_raise");
    expect(ids[first - 1]).toBe("release_gate");
    expect(ids.slice(first, first + IDS.length)).toEqual(IDS);
    expect(ids[first + IDS.length]).toBe("verify");
    for (const id of IDS) {
      const s = stepOf(release, id);
      expect(s.jump_only === true).toBe(id !== "version_raise");
      for (const target of [s.on_success, s.on_failure, ...(s.routes ?? []).map((r) => r.goto)]) {
        if (target !== undefined) expect(ids).toContain(target);
      }
    }
  });

  it("the raise skips or goes on, the end hands on to verify or holds, and no step pushes a tag", () => {
    expect(stepOf(release, "version_raise").routes).toEqual([{ if: "^VERSION: (?:skip|unchanged)", goto: "verify" }, { if: "^VERSION: (?:not raised|settled|failed)", goto: "version_end" }]);
    const end = stepOf(release, "version_end");
    expect(end.on_success).toBe("verify");
    expect(end.on_failure).toBeUndefined();
    expect(end.routes).toEqual([{ if: "^VERSION: held", goto: "release_held" }]);
    expect(stepOf(release, "version_push").routes?.find((r) => r.if.includes("MOVED"))?.goto).toBe("version_raise");
    for (const id of IDS) expect(runOf(release, id)).not.toMatch(/git push[^\n]*tag|--tags|git tag/);
    expect(runOf(release, "version_raise")).not.toContain("git push");
  });

  it("the test and push steps are the story's, with only the message and one line changed", () => {
    const untested = /echo "(Resume this run at merge_develop[^"]*)"/.exec(runOf(story, "test_develop"))?.[1] ?? "";
    expect(untested).not.toBe("");
    const back = (id: string) => runOf(release, id).replace(/The version is not raised[^"]*/, untested);
    expect(back("version_tests")).toBe(runOf(story, "test_develop"));
    const push = back("version_push");
    expect(push.startsWith("FACTORY_VAR_DELETE_MERGED_BRANCHES=no\n")).toBe(true);
    expect(push.slice("FACTORY_VAR_DELETE_MERGED_BRANCHES=no\n".length)).toBe(runOf(story, "push_develop"));
  });

  it("raise_version is a choice that is auto by default", () => {
    expect(release.vars?.raise_version).toBe("auto");
    expect(release.var_info?.raise_version).toMatchObject({ kind: "choice", choices: ["auto", "yes", "no"] });
  });
});

describe("the version steps run alone on git repositories", () => {
  let remote: string, work: string, runDir: string;
  const OWN = { FACTORY_SELF_REPO: "acme/app" };
  const step = (stepId: string, o: { outputs?: [string, string][]; vars?: Record<string, string>; env?: Record<string, string | undefined> } = {}) =>
    runShellStepAlone({
      flow: release,
      stepId,
      workspace: work,
      runDir,
      runId: "r1",
      outputs: o.outputs ?? [],
      vars: { github_repo: "acme/app", test_cmd: "true", ...o.vars },
      env: { ...OWN, ...o.env },
      timeoutMs: 120_000,
    });
  const remoteSha = (branch: string) => git(remote, "rev-parse", `refs/heads/${branch}`);
  const pkgOf = (ref: string) => (JSON.parse(git(work, "show", `${ref}:package.json`)) as { version: string }).version;

  beforeEach(() => {
    const dir = mkdtempSync(join(root, "case-"));
    remote = join(dir, "remote.git");
    work = join(dir, "work");
    runDir = join(dir, "run");
    mkdirSync(runDir);
    execFileSync("git", ["clone", "-q", "--bare", template, remote]);
    execFileSync("git", ["clone", "-q", remote, work]);
    git(work, "checkout", "-q", "-B", "develop", "origin/develop");
  });

  it("a minor bump: one new commit with the three files, not pushed, no tag", async () => {
    const before = git(work, "rev-parse", "HEAD");
    const r = await step("version_raise");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    expect(git(work, "rev-parse", "HEAD~1")).toBe(before);
    expect(git(work, "show", "--name-only", "--format=%s", "HEAD").split("\n").filter(Boolean).sort((a, b) => (a < b ? -1 : 1))).toEqual(["Release 0.5.0: raise the version", "docs/CHANGELOG.md", "package-lock.json", "package.json"]);
    expect(pkgOf("HEAD")).toBe("0.5.0");
    expect(JSON.parse(git(work, "show", "HEAD:package-lock.json")).packages[""].version).toBe("0.5.0");
    expect(git(work, "show", "HEAD:docs/CHANGELOG.md")).toContain("## Unreleased\n\n## 0.5.0 — ");
    expect(remoteSha("develop")).toBe(before);
    expect(git(work, "tag")).toBe("");
    expect(git(remote, "tag")).toBe("");
    expect(existsSync(join(runDir, "version", "moved"))).toBe(true);
    expect(existsSync(join(runDir, "version", "active"))).toBe(true);
  });

  it("a patch bump when there is no Added line", async () => {
    git(work, "commit", "-q", "--amend", "-m", "x");
    writeFileSync(join(work, "docs", "CHANGELOG.md"), LOG("- Fixed (#1): a bug"));
    git(work, "commit", "-q", "-am", "fixed only");
    git(work, "push", "-q", "-f", "origin", "develop");
    expect((await step("version_raise")).output).toContain("VERSION: raised 0.4.0 → 0.4.1 (patch)");
  });

  it("a repeated run finds the version raised and changes nothing", async () => {
    writeFileSync(join(work, "package.json"), PKG("0.5.0"));
    git(work, "commit", "-q", "-am", "raise");
    git(work, "push", "-q", "origin", "develop");
    const head = git(work, "rev-parse", "HEAD");
    const r = await step("version_raise");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("VERSION: unchanged — develop has 0.5.0, main has 0.4.0");
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(runDir, "version", "moved"))).toBe(false);
  });

  it("nothing to release: skip, nothing changes", async () => {
    git(work, "checkout", "-q", "-B", "develop", "origin/main");
    git(work, "push", "-q", "-f", "origin", "develop");
    const head = git(work, "rev-parse", "HEAD");
    const r = await step("version_raise");
    expect(r.output).toContain("VERSION: skip — nothing to release");
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(runDir, "version", "active"))).toBe(false);
  });

  it("not the Foundry's own repository: skip with auto, raised with yes, skip with no", async () => {
    const other = { FACTORY_SELF_REPO: "other/repo" };
    expect((await step("version_raise", { env: other })).output).toMatch(/^VERSION: skip — /m);
    expect((await step("version_raise", { env: { ...OWN, FACTORY_NO_PUSH: "1" } })).output).toMatch(/^VERSION: skip — pushing is off/m);
    expect((await step("version_raise", { vars: { raise_version: "no" } })).output).toMatch(/^VERSION: skip — /m);
    expect(git(work, "log", "--format=%s", "-1")).toBe("Merge #1: a thing");
    expect((await step("version_raise", { env: other, vars: { raise_version: "yes" } })).output).toContain("VERSION: raised 0.4.0 → 0.5.0");
  });

  it("a damaged version on develop is not raised, and the checkout stays as it was", async () => {
    writeFileSync(join(work, "package.json"), PKG("next"));
    git(work, "commit", "-q", "-am", "damaged");
    git(work, "push", "-q", "origin", "develop");
    const head = git(work, "rev-parse", "HEAD");
    const r = await step("version_raise");
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/^VERSION: not raised — develop has version "next"/m);
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(runDir, "version", "moved"))).toBe(false);
  });

  it("version_end: an unpushed bump is dropped, and a release whose version is not higher is held", async () => {
    await step("version_raise");
    const remoteHead = remoteSha("develop");
    expect(git(work, "rev-parse", "HEAD")).not.toBe(remoteHead);
    const r = await step("version_end", { outputs: [["version_raise", "VERSION: raised 0.4.0 → 0.5.0 (minor)"]] });
    expect(r.exitCode).toBe(0);
    expect(git(work, "rev-parse", "HEAD")).toBe(remoteHead);
    expect(r.output).toContain("VERSION: held — the version on develop is not higher than on main");
    const gate = readFileSync(join(runDir, "gate.md"), "utf8");
    expect(gate).toContain("The release is held");
    expect(gate).toContain("Stage version_raise: VERSION: raised 0.4.0 → 0.5.0 (minor)");
    expect(gate).toContain("main has 0.4.0, this pull request has 0.4.0");
  });

  it("version_end without the marker of a raise holds the release: a raise that could not start is not a skip", async () => {
    writeFileSync(join(work, "keep.txt"), "kept\n");
    git(work, "add", "keep.txt");
    git(work, "commit", "-q", "-m", "local");
    const head = git(work, "rev-parse", "HEAD");
    const r = await step("version_end");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("VERSION: held");
    expect(readFileSync(join(runDir, "gate.md"), "utf8")).toContain("The version raise did not start");
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
  });

  it("a version tool that cannot run is not a skip: the raise reports it, and version_end holds the release", async () => {
    const noTools = mkdtempSync(join(root, "no-tools-"));
    const raised = await step("version_raise", { env: { FACTORY_TOOLS: noTools } });
    expect(raised.exitCode).toBe(0);
    expect(raised.output).toContain("VERSION: not raised — the version tool could not run");
    expect(raised.output).not.toMatch(/^VERSION: (skip|unchanged)/m);
    expect(stepOf(release, "version_raise").routes?.some((r) => new RegExp(r.if).test(raised.output.trim()) && r.goto === "verify")).toBe(false);
    const end = await step("version_end", { outputs: [["version_raise", raised.output]] });
    expect(end.output).toContain("VERSION: held");
    expect(readFileSync(join(runDir, "gate.md"), "utf8")).toContain("the version tool could not run");
  });

  it("a run folder that cannot be set up fails the raise, and version_end holds the release", async () => {
    writeFileSync(join(runDir, "version"), "a file where the folder should be\n");
    const raised = await step("version_raise");
    expect(raised.exitCode).not.toBe(0);
    const end = await step("version_end", { outputs: [["version_raise", raised.output]] });
    expect(end.output).toContain("VERSION: held");
  });

  // another commit reaches the remote develop; returns its sha
  const moveRemote = (): string => {
    const other = mkdtempSync(join(root, "other-"));
    execFileSync("git", ["clone", "-q", remote, other], { timeout: 60_000 });
    git(other, "checkout", "-q", "develop");
    writeFileSync(join(other, "b.txt"), "b\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "someone else");
    git(other, "push", "-q", "origin", "develop");
    return git(other, "rev-parse", "HEAD");
  };
  const routeOf = (flow: Flow, id: string, output: string) => stepOf(flow, id).routes?.find((r) => new RegExp(r.if, "m").test(output))?.goto;

  it("a push that develop moved before it is refused by the remote: MOVED goes back to the raise, which retries through the tests to delivery", async () => {
    const outputs: [string, string][] = [];
    const raised = await step("version_raise");
    expect(raised.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    const bumped = git(work, "rev-parse", "HEAD");
    outputs.push(["version_raise", raised.output]);
    const risky = await step("version_risky", { outputs });
    expect(risky.exitCode, `${risky.output}\n${risky.stderr}`).toBe(0);
    outputs.push(["version_risky", risky.output]);
    const tests = await step("version_tests", { outputs });
    expect(tests.exitCode).toBe(0);
    expect(readFileSync(join(runDir, "develop-tested"), "utf8").trim()).toBe(bumped);
    outputs.push(["version_tests", tests.output]);
    const moved = moveRemote();
    const pushed = await step("version_push", { outputs });
    expect(pushed.exitCode, `${pushed.output}\n${pushed.stderr}`).toBe(0);
    expect(pushed.output).toMatch(/^MOVED$/m);
    expect(routeOf(release, "version_push", pushed.output)).toBe("version_raise");
    expect(remoteSha("develop")).not.toBe(bumped);
    expect(remoteSha("develop")).toBe(moved);
    // the retry: the raise starts from the newest develop
    const again = await step("version_raise", { outputs });
    expect(again.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    expect(git(work, "rev-parse", "HEAD~1")).toBe(moved);
    const commit = git(work, "rev-parse", "HEAD");
    const retry: [string, string][] = [["version_raise", again.output]];
    const risky2 = await step("version_risky", { outputs: retry });
    expect(risky2.exitCode, `${risky2.output}\n${risky2.stderr}`).toBe(0);
    retry.push(["version_risky", risky2.output]);
    const tests2 = await step("version_tests", { outputs: retry });
    expect(tests2.exitCode).toBe(0);
    expect(readFileSync(join(runDir, "develop-tested"), "utf8").trim()).toBe(commit);
    retry.push(["version_tests", tests2.output]);
    const pushed2 = await step("version_push", { outputs: retry });
    expect(pushed2.exitCode).toBe(0);
    expect(pushed2.output).toContain(`COMMIT: ${commit}`);
    expect(remoteSha("develop")).toBe(commit);
    expect(git(work, "show", `${commit}:b.txt`)).toBe("b");
    retry.push(["version_push", pushed2.output]);
    const end = await step("version_end", { outputs: retry });
    expect(end.output).toContain("VERSION: ok");
    expect(git(work, "tag")).toBe("");
    expect(git(remote, "tag")).toBe("");
  });

  it("a push without a tested commit is refused by the local guard before it reaches the remote, and the next raise starts from the remote develop", async () => {
    await step("version_raise");
    const bumped = git(work, "rev-parse", "HEAD");
    moveRemote();
    const pushed = await step("version_push", { outputs: [["version_raise", "x"]] });
    // no tested commit: the story's push refuses, and nothing arrives on the remote
    expect(pushed.exitCode).not.toBe(0);
    expect(remoteSha("develop")).not.toBe(bumped);
    // the second visit of version_raise raises again on the newest develop (3 merges at most), taking the turn once more
    const again = await step("version_raise");
    expect(again.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    expect(git(work, "rev-parse", "HEAD~1")).toBe(remoteSha("develop"));
    expect(git(work, "tag")).toBe("");
  });

  it("the whole chain: raise → risky gate → tests → push → end; the remote gets exactly the tested commit and the release is not held", async () => {
    const raised = await step("version_raise");
    expect(raised.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    const commit = git(work, "rev-parse", "HEAD");
    const outputs: [string, string][] = [["version_raise", raised.output]];
    const risky = await step("version_risky", { outputs });
    expect(risky.exitCode, `${risky.output}\n${risky.stderr}`).toBe(0);
    expect(risky.output).not.toContain("RISKY_RECHECK");
    outputs.push(["version_risky", risky.output]);
    // the story's test step records the tested commit
    const tests = await step("version_tests", { outputs });
    expect(tests.exitCode).toBe(0);
    expect(tests.output).not.toContain("NOT_ON_DEVELOP");
    expect(readFileSync(join(runDir, "develop-tested"), "utf8").trim()).toBe(commit);
    outputs.push(["version_tests", tests.output]);
    const pushed = await step("version_push", { outputs });
    expect(pushed.exitCode).toBe(0);
    expect(pushed.output).toContain(`COMMIT: ${commit}`);
    expect(remoteSha("develop")).toBe(commit);
    expect(git(remote, "tag")).toBe("");
    outputs.push(["version_push", pushed.output]);
    const end = await step("version_end", { outputs });
    expect(end.exitCode).toBe(0);
    expect(end.output).toContain("VERSION: ok — develop is higher than main");
    expect(git(work, "rev-parse", "HEAD")).toBe(commit);
    // a second visit of the raise, as after a lost answer, finds the pushed version and settles without a new commit
    const again = await step("version_raise", { outputs });
    expect(again.output).toContain("VERSION: settled — develop has 0.5.0, main has 0.4.0");
    expect(git(work, "rev-parse", "HEAD")).toBe(commit);
  });

  // The repository has scripts/make-bundle-fixture.ts (pushed to the remote develop); fake npm and npx come first on the PATH.
  const FIXTURE_MADE = 'mkdir -p tests/fixtures/bundles; v=$(node -p "require(\'./package.json\').version"); echo bundle > "tests/fixtures/bundles/$v-current.tar.enc"';
  const withFixtureScript = (npxBody: string): Record<string, string> => {
    mkdirSync(join(work, "scripts"), { recursive: true });
    writeFileSync(join(work, "scripts", "make-bundle-fixture.ts"), "// made by the fake npx\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "Merge #2: the fixture script");
    git(work, "push", "-q", "origin", "develop");
    const bin = mkdtempSync(join(root, "bin-"));
    for (const [name, body] of [["npm", "exit 0"], ["npx", npxBody]] as const) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    return { PATH: `${bin}:${process.env.PATH ?? ""}` };
  };
  const FIXTURE_HOLD = "The data fixture of the new version could not be made";

  it("the raise, then the fixture: the version commit holds the fixture of the new version", async () => {
    // the flow follows these jumps; runShellStepAlone() does not, so they are checked here
    expect(stepOf(release, "version_raise").on_success).toBe("version_fixture");
    expect(stepOf(release, "version_fixture").on_success).toBe("version_commit");
    expect(stepOf(release, "version_commit").on_failure).toBe("version_end");
    const env = withFixtureScript(FIXTURE_MADE);
    const before = remoteSha("develop");
    const raised = await step("version_raise", { env });
    expect(raised.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    const outputs: [string, string][] = [["version_raise", raised.output]];
    const made = await step("version_fixture", { env, outputs });
    expect(made.exitCode, `${made.output}\n${made.stderr}`).toBe(0);
    expect(made.output).toContain("VERSION FIXTURE: made for 0.5.0");
    outputs.push(["version_fixture", made.output]);
    expect((await step("version_commit", { env, outputs })).output).toContain("VERSION FIXTURE: committed");
    expect(git(work, "rev-parse", "HEAD~1")).toBe(before);
    expect(git(work, "log", "-1", "--format=%s")).toBe("Release 0.5.0: raise the version");
    expect(pkgOf("HEAD")).toBe("0.5.0");
    const inCommit = git(work, "ls-tree", "--name-only", "HEAD", "tests/fixtures/bundles/").split("\n").map((p) => p.replace(/^.*\//, ""));
    expect(fixturesOfVersion(inCommit, pkgOf("HEAD"))).toEqual(["0.5.0-current.tar.enc"]);
    expect(git(work, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort((a, b) => (a < b ? -1 : 1))).toEqual([
      "docs/CHANGELOG.md",
      "package-lock.json",
      "package.json",
      "tests/fixtures/bundles/0.5.0-current.tar.enc",
    ]);
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(remoteSha("develop")).toBe(before);
  });

  it("a fixture that cannot be made holds the release, and the unpushed raise is dropped", async () => {
    expect(stepOf(release, "version_fixture").on_failure).toBe("version_end");
    const env = withFixtureScript("exit 1");
    const raised = await step("version_raise", { env });
    expect(raised.output).toContain("VERSION: raised 0.4.0 → 0.5.0 (minor)");
    const failed = await step("version_fixture", { env, outputs: [["version_raise", raised.output]] });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.output).toContain("VERSION FIXTURE: failed — the fixture of 0.5.0 could not be made");
    const end = await step("version_end", { env, outputs: [["version_raise", raised.output], ["version_fixture", failed.output]] });
    expect(end.output).toContain("VERSION: held");
    expect(routeOf(release, "version_end", end.output)).toBe("release_held");
    expect(readFileSync(join(runDir, "gate.md"), "utf8")).toContain(FIXTURE_HOLD);
    expect(git(work, "rev-parse", "HEAD")).toBe(remoteSha("develop"));
    expect(existsSync(join(work, "tests/fixtures/bundles/0.5.0-current.tar.enc"))).toBe(false);
  });

  it("a fixture that cannot be committed holds the release the same way", async () => {
    expect(stepOf(release, "version_commit").on_failure).toBe("version_end");
    const env = withFixtureScript(FIXTURE_MADE);
    const raised = await step("version_raise", { env });
    const outputs: [string, string][] = [["version_raise", raised.output]];
    const made = await step("version_fixture", { env, outputs });
    expect(made.output).toContain("VERSION FIXTURE: made for 0.5.0");
    outputs.push(["version_fixture", made.output]);
    git(work, "commit", "-q", "--amend", "-m", "something else");
    const failed = await step("version_commit", { env, outputs });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.output).toContain("VERSION FIXTURE: failed — the last commit is not the version commit");
    outputs.push(["version_commit", failed.output]);
    const end = await step("version_end", { env, outputs });
    expect(end.output).toContain("VERSION: held");
    expect(routeOf(release, "version_end", end.output)).toBe("release_held");
    expect(readFileSync(join(runDir, "gate.md"), "utf8")).toContain(FIXTURE_HOLD);
    expect(git(work, "rev-parse", "HEAD")).toBe(remoteSha("develop"));
  });
});

describe("the data fixture of the new version", () => {
  let dir: string, work: string, runDir: string, bin: string;
  const FIXTURE = "tests/fixtures/bundles/0.5.0-current.tar.enc";
  const step = (stepId: string) =>
    runShellStepAlone({ flow: release, stepId, workspace: work, runDir, runId: "r1", outputs: [], vars: { github_repo: "acme/app" }, env: { PATH: `${bin}:${process.env.PATH}` }, timeoutMs: 60_000 });
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(root, "fixture-"));
    work = join(dir, "work");
    runDir = join(dir, "run");
    bin = join(dir, "bin");
    for (const d of [join(work, "scripts"), join(work, "tests/fixtures/bundles"), join(runDir, "version"), bin]) mkdirSync(d, { recursive: true });
    git(work, "init", "-q", "-b", "develop");
    git(work, "config", "user.name", "t");
    git(work, "config", "user.email", "t@example.invalid");
    writeFileSync(join(work, "package.json"), PKG("0.5.0"));
    writeFileSync(join(work, "scripts/make-bundle-fixture.ts"), "// made by the fake npx\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "Release 0.5.0: raise the version");
    fake("npm", "echo installed > package.json.lock-noise; exit 0");
    fake("npx", `echo changed >> scripts/make-bundle-fixture.ts; echo bundle > ${FIXTURE}`);
  });

  it("is made and put into the version commit, and nothing else is", async () => {
    expect((await step("version_fixture")).output).toContain("VERSION FIXTURE: made for 0.5.0");
    expect((await step("version_commit")).output).toContain("VERSION FIXTURE: committed");
    expect(git(work, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(work, "show", "--name-only", "--format=", "HEAD").split("\n")).toContain(FIXTURE);
    expect(git(work, "show", "HEAD:scripts/make-bundle-fixture.ts")).toBe("// made by the fake npx");
  });

  it("is not needed without the script", async () => {
    git(work, "rm", "-q", "scripts/make-bundle-fixture.ts");
    fake("npm", "exit 1");
    expect((await step("version_fixture")).output).toContain("VERSION FIXTURE: none needed");
    expect((await step("version_commit")).output).toContain("VERSION FIXTURE: nothing to add");
  });

  it("fails the step when the script fails or makes nothing", async () => {
    fake("npx", "exit 1");
    const failed = await step("version_fixture");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.output).toContain("VERSION FIXTURE: failed");
    fake("npx", "exit 0");
    expect((await step("version_fixture")).output).toContain("made no fixture for 0.5.0");
  });

  it("is not put into a commit that is not the version commit", async () => {
    await step("version_fixture");
    git(work, "commit", "-q", "--amend", "-m", "something else");
    const r = await step("version_commit");
    expect(r.exitCode).not.toBe(0);
    expect(git(work, "show", "--name-only", "--format=", "HEAD").split("\n")).not.toContain(FIXTURE);
  });
});
