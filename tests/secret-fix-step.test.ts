import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { recordStep, type Engine } from "../src/engine/execute.js";
import { protectedBranchEnv } from "../src/engine/guards.js";
import { classifyFailure } from "../src/failure.js";
import { parseFlow } from "../src/flow/load.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";

// test-budget: each case runs real git pushes and the real pre-push hook and scan against a bare remote; about 28 s alone, over the 20 s budget.
// The real push_feature script with the real pre-push hook and scan, against a local bare remote. No server, no agent.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const step = flow.steps.find((s) => s.id === "push_feature")!;
const HOOK = ["hooks.slack", ".com/services/T", "0AAAA/B0BBBB/", "abcdEFGH1234"].join("");
const URL_ = `https://${HOOK}`;

let tmp: string, work: string, remote: string, runDir: string, savedHome: string | undefined;
let guard: Record<string, string>;
const env = () => ({
  ...process.env, ...guard, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  FACTORY_VAR_FEATURE_PREFIX: "feature/", FACTORY_VAR_GITHUB_REPO: "acme/app",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
});
const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env: env() }).stdout.trim();
const commit = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  git("add", "-A");
  git("commit", "-qm", "work");
};
const push = () => {
  const r = spawnSync("sh", ["-c", String((step as { run?: string }).run).replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env: env() });
  return { code: r.status, out: r.stdout + r.stderr };
};
const remoteHead = () => git("ls-remote", "origin", "refs/heads/feature/1-x").split("\t")[0]!;
const record = (r: { code: number | null; out: string }) => {
  const engine = {
    summary: { runId: "r1", runDir, flow: flow.name, history: [], totalCostUsd: 0 },
    config: ConfigSchema.parse({}), log: () => {}, save: () => {},
  } as unknown as Engine;
  const scope = { flow, ctx: { steps: {}, vars: { issue: "1", github_repo: "acme/app" } }, visits: {}, prefix: "" };
  recordStep(step, scope as never, engine, { ok: r.code === 0, output: r.out }, new Date(), join(runDir, "x.log"), 1);
  return engine.summary;
};
const digest = () => repairsSince(0).map((e) => `${e.repair} ${e.class} ${e.result}`);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "secret-step-"));
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  resetRepairMemory();
  guard = protectedBranchEnv(["main"], true);
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  runDir = join(tmp, "run");
  mkdirSync(work);
  mkdirSync(runDir);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", remote);
  commit({ "a.txt": "a\n" });
  git("push", "-q", "origin", "HEAD:refs/heads/develop");
  git("fetch", "-q", "origin");
  git("checkout", "-q", "-b", "feature/1-x");
});
afterEach(() => {
  process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

describe("push_feature and a blocked push", () => {
  it("replaces a value in a test file, pushes, and writes one digest line", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    const r = push();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("pushed feature/1-x");
    expect(r.out).toContain(`pushed commit ${remoteHead()}`); // #1684
    expect(r.out).not.toContain(HOOK);
    expect(remoteHead()).toBe(git("rev-parse", "HEAD"));
    expect(git("show", `${remoteHead()}:tests/a.test.ts`)).toBe('"https://example.invalid/slack-webhook"');
    expect(git("log", "-p", remoteHead())).not.toContain(HOOK);
    record(r);
    // pushed but not recorded, then the step runs again
    const again = push();
    expect(again.code, again.out).toBe(0);
    record(again);
    expect(digest()).toEqual(["test-values-faked auto done"]);
  });

  it.each([
    ["a source file", { "src/a.ts": `"${URL_}"\n` }],
    ["a test and a source file", { "src/a.ts": `"${URL_}"\n`, "tests/a.test.ts": `"${URL_}"\n` }],
    ["a .env under tests", { "tests/.env": "A=1\n" }],
  ])("stops on %s and changes nothing", (_name, files) => {
    commit(files);
    const head = git("rev-parse", "HEAD");
    const r = push();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/^PUSH_SCAN_STOP: .*may not fix this alone/m);
    expect(r.out).not.toContain(HOOK);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(remoteHead()).toBe("");
    const summary = record(r);
    expect(classifyFailure({ status: "failed", reason: 'step "push_feature" failed: exit 1', history: summary.history, failureNote: undefined }).scanStop).toBe(true);
    expect(digest()).toEqual([]);
  });

  it("stops at a second block after the one try, with a failed line", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    expect(push().code).toBe(0);
    commit({ "tests/b.test.ts": `"${URL_}"\n` });
    const head = git("rev-parse", "HEAD");
    const r = push();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/^PUSH_SCAN_STOP: .*again/m);
    expect(git("rev-parse", "HEAD")).toBe(head);
    record(r);
    expect(digest()).toEqual(["test-values-faked auto failed"]);
  });

  it("does not repair a push that fails for another reason", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    const head = git("rev-parse", "HEAD");
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const r = push();
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("PUSH_SCAN_STOP");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(() => readFileSync(join(runDir, "push-scan-fix.json"))).toThrow();
  });

  it("a push that fails after the rewrite still logs the repair, once", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    const fixed = spawnSync(resolve("tools/secret-scan"), ["--fix-tests", join(runDir, "push-scan-fix.json")], { cwd: work, env: env() });
    expect(fixed.status).toBe(0);
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const r = push();
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("PUSH_SCAN_STOP");
    record(r);
    git("remote", "set-url", "origin", remote);
    const ok = push();
    expect(ok.code, ok.out).toBe(0);
    record(ok);
    expect(digest()).toEqual(["test-values-faked auto done"]);
  });

  it.each(["before", "after"])("an interruption %s the branch moves ends with one rewrite", (when) => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    const old = git("rev-parse", "HEAD");
    const fixed = spawnSync(resolve("tools/secret-scan"), ["--fix-tests", join(runDir, "push-scan-fix.json")], { cwd: work, env: env() });
    expect(fixed.status).toBe(0);
    const rewritten = git("rev-parse", "HEAD");
    if (when === "before") git("reset", "-q", "--hard", old);
    const r = push();
    expect(r.code, r.out).toBe(0);
    expect(remoteHead()).toBe(rewritten);
    record(r);
    expect(digest()).toEqual(["test-values-faked auto done"]);
  });
});
