// test-budget: each case starts real git and node processes (a fresh checkout and a shell step per check); ~40 s on a busy machine, split across 40 cases.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { runShellStepAlone, type StepHarnessResult } from "../src/flow/step-harness.js";
import { listRepoWatchers, removeWatchersOfRepos } from "../src/repos/watchers.js";
import { detectRepository } from "../src/setup-agent/detect.js";
import { cleanMessage, interpretStep, proofKey, proveProposal, saveProvenProposal, type ProofResult, type ProofTarget } from "../src/setup-agent/prove.js";
import { outputField, proofFlow, proofLine, type ProofStepId } from "../src/setup-agent/proof-steps.js";
import type { ProposedWatcher } from "../src/setup-agent/propose-rules.js";
import { installCommand } from "../tools/setup-proof.mjs";

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();

const tmps: string[] = [];
const temp = (prefix = "proof-test-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmps.push(d);
  return d;
};
const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
};
const commit = (root: string, files: Record<string, string>, msg = "c") => {
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", msg);
  return git(root, "rev-parse", "HEAD");
};
/** A repository with `main`; `origin/main` is set to its first commit, as a fetch would. */
const repo = (files: Record<string, string>, branch = "main") => {
  const root = temp();
  git(root, "init", "-q", "-b", branch);
  const sha = commit(root, files);
  git(root, "update-ref", `refs/remotes/origin/${branch}`, sha);
  return root;
};
const PASS = { "t.js": "process.exit(0)\n" };

beforeEach(() => {
  vi.stubEnv("HOME", temp("proof-home-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeWatchersOfRepos(["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]);
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

// --- one step alone -------------------------------------------------------------------------------------------------

interface StepGiven {
  src?: string;
  github?: boolean;
  vars?: Record<string, string>;
  testCmd?: string;
  files?: Record<string, string>;
  timeoutMs?: number;
}
const step = async (id: ProofStepId, g: StepGiven = {}): Promise<StepHarnessResult & { work: string; run: string }> => {
  const work = temp("proof-work-");
  const run = temp("proof-run-");
  write(work, g.files ?? {});
  if (g.testCmd !== undefined) writeFileSync(join(run, "test-cmd"), g.testCmd);
  const r = await runShellStepAlone({
    flow: proofFlow(), stepId: id, workspace: work, runDir: run, timeoutMs: g.timeoutMs,
    vars: { proof_source: g.src ?? "", proof_github: g.github ? "yes" : "no", ...g.vars },
    env: { HOME: vars_home(), GIT_CONFIG_GLOBAL: "/dev/null", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
  });
  return { ...r, work, run };
};
const vars_home = () => process.env.HOME ?? tmpdir();

describe("proof_reach", () => {
  it("checks out main of a local project and finds the test command", async () => {
    const root = repo({ ...PASS, "README.md": "x" });
    const sha = git(root, "rev-parse", "HEAD");
    const r = await step("proof_reach", { src: root, vars: { test_cmd: "node t.js" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(outputField(r.output, "BASE")).toBe("main");
    expect(outputField(r.output, "COMMIT")).toBe(sha);
    expect(r.workspaceFiles).toEqual(expect.arrayContaining(["t.js", "README.md"]));
    expect(readFileSync(join(r.run, "test-cmd"), "utf8")).toBe("node t.js");
  });

  it("starts from develop when it exists", async () => {
    const root = repo(PASS);
    git(root, "checkout", "-q", "-b", "develop");
    commit(root, { "d.txt": "d" });
    const r = await step("proof_reach", { src: root, vars: { test_cmd: "node t.js" } });
    expect(outputField(r.output, "BASE")).toBe("develop");
    expect(r.workspaceFiles).toContain("d.txt");
  });

  it("fails and names both branches when neither exists", async () => {
    const root = repo(PASS, "trunk");
    const r = await step("proof_reach", { src: root, vars: { test_cmd: "node t.js" } });
    expect(r.exitCode).toBe(1);
    const line = proofLine(r.output);
    expect(line?.ok).toBe(false);
    expect(line?.text).toContain("develop");
    expect(line?.text).toContain("main");
  });

  it("reads origin for a GitHub repository, so a local-only commit is not there", async () => {
    const root = repo(PASS);
    commit(root, { "tests/a.test.js": "x" });
    const local = await step("proof_reach", { src: root, vars: { test_cmd: "node t.js" } });
    const gh = await step("proof_reach", { src: root, github: true, vars: { test_cmd: "node t.js" } });
    expect(local.workspaceFiles).toContain("tests/a.test.js");
    expect(gh.exitCode, gh.output).toBe(0);
    expect(gh.workspaceFiles).not.toContain("tests/a.test.js");
  });

  it("fails for a GitHub repository whose branches are not on origin", async () => {
    const root = repo(PASS);
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    const r = await step("proof_reach", { src: root, github: true, vars: { test_cmd: "node t.js" } });
    expect(r.exitCode).toBe(1);
    expect(proofLine(r.output)?.text).toContain("on origin");
  });

  it("fails with an advice when auto finds no test command", async () => {
    const root = repo({ "README.md": "x" });
    const r = await step("proof_reach", { src: root, vars: { test_cmd: "auto" } });
    expect(r.exitCode).toBe(1);
    expect(proofLine(r.output)?.text).toContain("Set test_cmd");
  });
});

describe("proof_runner", () => {
  const runner = (cmd: string, vars: Record<string, string>, files: Record<string, string> = {}) => step("proof_runner", { testCmd: cmd, vars, files });

  it("reads a vitest command", async () => {
    const r = await runner("npx vitest run", { quick_test_cmd: "auto", test_lanes: "yes" });
    expect(r.exitCode, r.output).toBe(0);
    expect(proofLine(r.output)?.text).toBe("runner vitest");
  });

  it("reads npm test through the package script", async () => {
    const r = await runner("npm test", { quick_test_cmd: "auto" }, { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
    expect(r.exitCode, r.output).toBe(0);
  });

  it("fails make check when quick tests are auto", async () => {
    const r = await runner("make check", { quick_test_cmd: "auto", test_lanes: "no" });
    expect(r.exitCode).toBe(1);
    expect(proofLine(r.output)?.text).toContain("quick_test_cmd to off");
  });

  it("needs no runner when quick tests are off and lanes are off", async () => {
    const r = await runner("make check", { quick_test_cmd: "off", test_lanes: "no" });
    expect(r.exitCode).toBe(0);
    expect(proofLine(r.output)?.text).toContain("no runner is needed");
  });

  it("accepts pytest with flags it cannot read when quick tests are off", async () => {
    const r = await runner("pytest -k x --weird", { quick_test_cmd: "off", test_lanes: "yes" });
    expect(r.exitCode, r.output).toBe(0);
  });

  it("fails an unreadable command when lanes are on", async () => {
    const r = await runner("make check", { quick_test_cmd: "off", test_lanes: "yes" });
    expect(r.exitCode).toBe(1);
    expect(proofLine(r.output)?.text).toContain("test_lanes to no");
  });
});

describe("proof_tests", () => {
  it("passes when the command exits 0", async () => {
    const r = await step("proof_tests", { testCmd: "node t.js", files: PASS, vars: { test_cmd: "node t.js" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(proofLine(r.output)?.ok).toBe(true);
  });

  it("fails with the exit code", async () => {
    const r = await step("proof_tests", { testCmd: "node t.js", files: { "t.js": "process.exit(1)\n" }, vars: { test_cmd: "node t.js" } });
    expect(r.exitCode).toBe(1);
    expect(proofLine(r.output)?.text).toContain("exited with code 1");
  });

  it("times out and leaves no process behind", async () => {
    const r = await step("proof_tests", {
      testCmd: "node t.js", vars: { test_cmd: "node t.js" }, timeoutMs: 700,
      files: { "t.js": 'require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);\n' },
    });
    expect(r.timedOut).toBe(true);
    const pid = Number.parseInt(readFileSync(join(r.work, "pid"), "utf8"), 10);
    await vi.waitFor(() => {
      expect(() => process.kill(pid, 0)).toThrow();
    });
  });

  it("installs a local dependency in a fresh checkout before the test", async () => {
    const r = await step("proof_tests", {
      testCmd: 'node -e "require(\'dep\')"', vars: { test_cmd: 'node -e "require(\'dep\')"' },
      files: {
        "package.json": JSON.stringify({ name: "app", version: "1.0.0", dependencies: { dep: "file:./dep" } }),
        "dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js" }),
        "dep/index.js": "module.exports = 1;\n",
      },
    });
    expect(r.exitCode, r.output).toBe(0);
    expect(existsSync(join(r.work, "node_modules", "dep"))).toBe(true);
  });

  it("never puts test output in the result", async () => {
    const r = await step("proof_tests", { testCmd: "node t.js", files: { "t.js": 'console.log("SECRET-OUTPUT"); process.exit(1)\n' }, vars: { test_cmd: "node t.js" } });
    expect(r.output).not.toContain("SECRET-OUTPUT");
  });
});

describe("installCommand", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["yarn.lock", "yarn install --frozen-lockfile"],
    ["bun.lock", "bun install"],
    ["package-lock.json", "npm ci"],
    [undefined, "npm install"],
  ])("with lockfile %s runs %s", (lock, expected) => {
    expect(installCommand((f) => f === lock)).toBe(expected);
  });

  it("prefers the pnpm lockfile when several exist", () => {
    expect(installCommand((f) => f === "pnpm-lock.yaml" || f === "package-lock.json")).toBe("pnpm install --frozen-lockfile");
  });
});

// One smoke test of the command-line mode; the decision itself is tested above.
describe("setup-proof.mjs install (command line)", () => {
  it("prints the install command of the folder", () => {
    const dir = temp();
    writeFileSync(join(dir, "package-lock.json"), "");
    const out = execFileSync("node", [join(process.cwd(), "tools", "setup-proof.mjs"), "install"], { cwd: dir, encoding: "utf8" });
    expect(out.trim()).toBe("npm ci");
  });
});

// --- interpretation of a step ----------------------------------------------------------------------------------------

const fake = (o: Partial<StepHarnessResult>): StepHarnessResult => ({
  stepId: "s", command: "", ok: true, exitCode: 0, output: "", stderr: "", timedOut: false, cancelled: false, runFiles: [], workspaceFiles: [], ...o,
});

describe("interpretStep", () => {
  const next = (c: { message?: string }) => expect(c.message).toMatch(/try again|Start it again|Raise the limit/i);

  it("takes the last PROOF line", () => {
    const c = interpretStep("tests", fake({ output: "PROOF: fail x\nnoise\nPROOF: ok done\n" }), 1000);
    expect(c).toEqual({ id: "tests", status: "passed", message: "done" });
  });

  it("gives a fixed message for a time-out, a cancel, a missing line and a launch failure", () => {
    const out = [
      interpretStep("tests", fake({ timedOut: true, ok: false, exitCode: null }), 1_800_000),
      interpretStep("reach", fake({ cancelled: true, ok: false, exitCode: null }), 1000),
      interpretStep("runner", fake({ output: "nothing here" }), 1000),
      interpretStep("runner", fake({ output: "PROOF: ok fine", exitCode: 3 }), 1000),
    ];
    expect(out.map((c) => c.status)).toEqual(["failed", "failed", "failed", "failed"]);
    expect(out[0]?.message).toContain("30 minutes");
    expect(out[1]?.message).toContain("cancelled");
    for (const [i, c] of out.entries()) {
      expect(c.message, String(i)).toContain(c.id);
      next(c);
    }
  });

  it("replaces a message with a private path by a fixed text that names the check", () => {
    const home = "/Users/someone-private/project";
    const text = cleanMessage("tests", `tests: failed in ${home}/a`, [home]);
    expect(text).not.toContain("someone-private");
    expect(text).toContain("tests");
    expect(text).toContain("try again");
    expect(cleanMessage("tests", "tests: plain text", [home])).toBe("tests: plain text");
  });
});

// --- proveProposal ----------------------------------------------------------------------------------------------------

const watcher = (vars: Record<string, string> = {}): ProposedWatcher => ({
  id: "w-proof", enabled: true, source: "issues", flow: "issue-gitflow", label: "factory", every: "5m", max_per_tick: 1,
  vars: { test_cmd: "node t.js", quick_test_cmd: "off", test_lanes: "no", main_branch: "main", develop_branch: "develop", ...vars },
});
const target = (root: string, o: Partial<ProofTarget> = {}): ProofTarget => ({ repoId: "11111111-1111-4111-8111-111111111111", root, github: false, watcher: watcher(), ...o });
const prove = (t: ProofTarget, signal?: AbortSignal) => proveProposal({ ...t, detection: detectRepository(t.root) }, { config: loadConfig(), ...(signal ? { signal } : {}) });
const statuses = (p: ProofResult) => p.checks.map((c) => `${c.id}:${c.status}`);

describe("proveProposal", () => {
  it("passes three checks and gives the key of the tested commit", async () => {
    const root = repo(PASS);
    const t = target(root);
    const p = await prove(t);
    expect(statuses(p)).toEqual(["reach:passed", "runner:passed", "tests:passed"]);
    expect(p.ok).toBe(true);
    expect(p.key).toBe(proofKey(t, git(root, "rev-parse", "HEAD")));
    expect(p.base).toBe("main");
  });

  it("leaves the user's folder unchanged and removes its temporary folders", async () => {
    const root = repo(PASS);
    // a private temporary folder: other test files make scf-step-* folders in the shared one at the same time
    const mine = temp("proof-tmp-");
    vi.stubEnv("TMPDIR", mine);
    const p = await prove(target(root));
    vi.stubEnv("TMPDIR", tmpdir());
    expect(p.ok).toBe(true);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(readdirSync(root).sort((a, b) => a.localeCompare(b))).toEqual([".git", "t.js"]);
    expect(readdirSync(mine)).toEqual([]);
  });

  it("fails reach and does not run the others when a branch is missing", async () => {
    const p = await prove(target(repo(PASS, "trunk")));
    expect(statuses(p)).toEqual(["reach:failed", "runner:not-run", "tests:not-run"]);
    expect(p.failed).toBe("reach");
    expect(p.checks[0]?.message).toContain("develop");
  });

  it("tells to commit and push tests that are missing on origin", async () => {
    const root = repo(PASS);
    commit(root, { "tests/a.test.js": "x" });
    const p = await prove(target(root, { github: true }));
    expect(statuses(p)).toEqual(["reach:failed", "runner:not-run", "tests:not-run"]);
    expect(p.checks[0]?.message).toContain("Commit and push the tests");
  });

  it("fails runner for make check with quick tests auto", async () => {
    const root = repo({ Makefile: "check:\n\ttrue\n" });
    const p = await prove(target(root, { watcher: watcher({ test_cmd: "make check", quick_test_cmd: "auto" }) }));
    expect(statuses(p)).toEqual(["reach:passed", "runner:failed", "tests:not-run"]);
    expect(p.checks[1]?.message).toContain("quick_test_cmd to off");
  });

  it("gives the test command no token and no real home", async () => {
    vi.stubEnv("GH_TOKEN", "fake-placeholder-value");
    const home = process.env.HOME ?? "";
    const root = repo({ "t.js": "if (process.env.GH_TOKEN || process.env.HOME === process.argv[2]) process.exit(1)\n" });
    const p = await prove(target(root, { watcher: watcher({ test_cmd: `node t.js ${home}` }) }));
    expect(p.ok, JSON.stringify(p.checks)).toBe(true);
  });

  it("stops with a fixed message when cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    const p = await prove(target(repo(PASS)), ac.signal);
    expect(p.ok).toBe(false);
    expect(p.checks.find((c) => c.status === "failed")?.message).toMatch(/^\w+: the check was cancelled/);
  });
});

// --- saveProvenProposal -----------------------------------------------------------------------------------------------

describe("saveProvenProposal", () => {
  const refuses = (promise: Promise<unknown>, part: string) =>
    expect(promise).rejects.toMatchObject({ name: "RepoWatcherError", code: "bad-watcher", message: expect.stringContaining(part) });

  it("saves a proved watcher with the actor setup-agent", async () => {
    const t = target(repo(PASS));
    const p = await prove(t);
    const w = await saveProvenProposal(t, p, { local: true });
    expect(w.id).toBe("w-proof");
    expect(listRepoWatchers().map((x) => x.id)).toEqual(["w-proof"]);
  });

  it("refuses a failed proof and names the check", async () => {
    const t = target(repo({ "t.js": "process.exit(1)\n" }));
    const p = await prove(t);
    await refuses(saveProvenProposal(t, p, { local: true }), '"tests"');
    expect(listRepoWatchers()).toEqual([]);
  });

  it("refuses another watcher, github value, repository id and a new commit", async () => {
    const root = repo(PASS);
    const t = target(root);
    const p = await prove(t);
    await refuses(saveProvenProposal({ ...t, watcher: watcher({ every_note: "x" }) }, p, { local: true }), "prove");
    await refuses(saveProvenProposal({ ...t, github: true }, p, { local: true }), "prove");
    await refuses(saveProvenProposal({ ...t, repoId: "22222222-2222-4222-8222-222222222222" }, p, { local: true }), "prove");
    commit(root, { "more.txt": "x" });
    await refuses(saveProvenProposal(t, p, { local: true }), "prove");
    expect(listRepoWatchers()).toEqual([]);
  });

  it("refuses a proof object this process never issued", async () => {
    const root = repo(PASS);
    const t = target(root);
    const sha = git(root, "rev-parse", "HEAD");
    const forged: ProofResult = { ok: true, checks: [], key: proofKey(t, sha), commit: sha, base: "main" };
    await refuses(saveProvenProposal(t, forged, { local: true }), "not proved");
    expect(listRepoWatchers()).toEqual([]);
  });
});
