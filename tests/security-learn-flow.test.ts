import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { parseFindings, parseSecuritySection, readStoreFile } from "../src/security-learn.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { copyStories, scanStories, type ScannedStories } from "./helpers/security-stories.js";

// The learned security rules (#1719) through the real release-daily flow (#1988, part 3 of #1863): story run folders written by the real
// fast scan (tools/fast-scan.mjs with a fake SARIF scanner), the real routing of the runner, the fake Claude and Codex answering the two
// agent steps, a real bare remote and the fake gh. Each run ends before `changes`, so the release part stays out. The steps alone are in
// tests/security-learn-steps.test.ts; a team's run in the OS sandbox is in tests/security-learn-sandbox-run.test.ts.
// test-budget: the fast scan of three stories runs once for the file (three node processes); each case drives the release prefix of the real flow with real git.
const REPO = "acme/app";
const LINE = "Validate the path before you open any file.";
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const ORDER = ["clone", "sonar_skill_pending", "review_learn", "security_learn_reconcile", "security_learn", "security_learn_write", "security_learn", "security_learn_check", "security_learn_pr"];

let root: string, scanned: ScannedStories;
let gh: ReturnType<typeof fakeGithub>;
let runsDir: string;
// the real git, found before a run: during a run the PATH may hold a wrapper that refuses folders outside the workspace
let realGit = "git";
const git = (cwd: string, ...a: string[]) => execFileSync(realGit, a, { cwd, encoding: "utf8", stdio: "pipe", timeout: 30_000 }).trim();

beforeAll(() => {
  realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", timeout: 10_000 }).stdout.trim() || "git";
  root = mkdtempSync(join(tmpdir(), "scf-security-flow-"));
  scanned = scanStories(root);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  gh = fakeGithub();
  // develop on the remote, with an instruction file the section can go into
  const scratch = join(gh.tmp, "scratch");
  execFileSync("git", ["clone", "-q", gh.remote, scratch], { stdio: "pipe", timeout: 30_000 });
  git(scratch, "checkout", "-q", "-b", "develop");
  writeFileSync(join(scratch, "CLAUDE.md"), "# Project\n");
  git(scratch, "add", "CLAUDE.md");
  git(scratch, "commit", "-qm", "Merge #5: x");
  git(scratch, "push", "-q", "origin", "develop");
  // the store is <data>/security-rules.json, two folders above the run folder
  runsDir = join(gh.tmp, "runs");
  copyStories(scanned, runsDir);
  vi.stubEnv("FAKE_SECURITY_LEARN", `RULE 1: ${LINE}`);
  vi.stubEnv("FAKE_CODEX_SECURITY_CHECK", "LINE 1: OK");
});
afterEach(() => {
  vi.unstubAllEnvs();
  gh.restore();
});

const store = () => {
  const s = readStoreFile(join(gh.tmp, "security-rules.json"));
  if (s === "broken") throw new Error("the store is broken");
  return s;
};
const rule = () => store().repos[`github.com/${REPO}`]?.rules[scanned.key];
const creates = () => gh.ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const remoteBranches = () => git(gh.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter((b) => b.startsWith("security-rules/"));
const options = (stop: (id: string) => string | undefined) => ({
  runsDir, claudeBin, codexBin, stopBefore: stop,
  config: ConfigSchema.parse({ protected_branches: ["main"], concurrency: 3 }),
});
const drive = (stop: (id: string) => string | undefined) =>
  runFlow(loadFlow("release-daily", gh.tmp).flow, { task: "", repo: gh.tmp, ...options(stop), vars: { github_repo: REPO, test_cmd: "true" } });
const beforeChanges = (id: string) => (id === "changes" ? "end of the test" : undefined);

describe("the learned security rules through release-daily", () => {
  it("the fast scan of three stories leaves one rule each", () => {
    for (const [i, id] of scanned.ids.entries()) {
      const f = parseFindings(readFileSync(join(scanned.dir, id, "security-learn", "findings.json"), "utf8"));
      expect(f).toMatchObject({ run: id, repo: `github.com/${REPO}`, story: `issue:${i + 1}` });
      expect(f?.rules.map((r) => r.key)).toEqual([scanned.key]);
    }
  });

  it("proposes the rule once: one branch, one pull request, the store done", async () => {
    const r = await drive(beforeChanges);
    expect(r.status, r.reason).toBe("stopped");
    expect(r.history.map((h) => h.id)).toEqual(ORDER);
    expect(r.state?.next).toBe("changes");
    const out = (n: number) => r.history[n]?.output ?? "";
    expect(out(4)).toMatch(/^SECURITY LEARN: write — 1 rules/);
    expect(out(6)).toMatch(/^SECURITY LEARN: check — 1 lines/);
    expect(out(8)).toContain("SECURITY LEARN: pull request — https:");

    const branch = `security-rules/${r.runId}`;
    expect(remoteBranches()).toEqual([branch]);
    expect(git(gh.remote, "log", "--format=", "--name-only", `develop..${branch}`)).toBe("CLAUDE.md");
    expect(git(gh.remote, "rev-parse", `${branch}^`)).toBe(git(gh.remote, "rev-parse", "develop"));
    const section = parseSecuritySection(git(gh.remote, "show", `${branch}:CLAUDE.md`));
    expect(section).toMatchObject({ state: "ok", rules: [{ key: scanned.key, text: LINE, stories: 3 }] });

    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain("--base develop");
    expect(creates()[0]).toContain(`--head ${branch}`);
    const log = join(gh.tmp, "gh.log");
    const bodies = Object.values(JSON.parse(readFileSync(`${log}.bodies.json`, "utf8")) as Record<string, { title: string; body: string }>);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.title).toBe("Security: learned rules from the fast scanners");
    expect(bodies[0]?.body).toContain(`\`${scanned.key}\``);
    expect(bodies[0]?.body).toContain(`run=${r.runId}`);
    expect(rule()).toMatchObject({ state: "done", branch, pr: expect.stringMatching(/^https:/) });
  });

  it("a run stopped after security_learn_write and resumed finishes the proposal once", async () => {
    let visits = 0;
    const first = await drive((id) => (id === "security_learn" && ++visits === 2 ? "stopped for the test" : beforeChanges(id)));
    expect(first.status, first.reason).toBe("stopped");
    expect(first.history.map((h) => h.id)).toEqual(ORDER.slice(0, 6));
    expect(first.state?.next).toBe("security_learn");
    expect(rule()).toMatchObject({ state: "claimed", run: first.runId });
    expect(remoteBranches()).toEqual([]);
    expect(creates()).toEqual([]);

    const done = await resumeRun({ runId: first.runId, ...options(beforeChanges) });
    expect(done.status, done.reason).toBe("stopped");
    expect(done.history.map((h) => h.id)).toEqual(ORDER);
    expect(done.history.filter((h) => h.id === "security_learn_write")).toHaveLength(1);
    expect(done.history[6]?.output ?? "").toMatch(/^SECURITY LEARN: check — 1 lines/);
    expect(done.state?.next).toBe("changes");
    expect(remoteBranches()).toEqual([`security-rules/${first.runId}`]);
    expect(creates()).toHaveLength(1);
    expect(rule()).toMatchObject({ state: "done", branch: `security-rules/${first.runId}`, pr: expect.stringMatching(/^https:/) });
    expect(existsSync(join(runsDir, first.runId, "run.json"))).toBe(true);
  });
});
