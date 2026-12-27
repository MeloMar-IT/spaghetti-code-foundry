import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

// A small smoke test of the tool with real git, plus the one step that uses it run alone. The rules are tested with fakes in
// tests/commit-guard.test.ts.
const TOOL = resolve("tools/commit-guard.mjs");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const put = (cwd: string, rel: string, text = "x\n") => {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), text);
};
const repo = (): string => {
  const d = mkdtempSync(join(tmpdir(), "commit-guard-git-"));
  dirs.push(d);
  git(d, "init", "-q", "-b", "main");
  put(d, "src/a.ts", "a\n");
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "one");
  return d;
};
const nested = (cwd: string, rel: string, commit: boolean) => {
  mkdirSync(join(cwd, rel), { recursive: true });
  git(join(cwd, rel), "init", "-q");
  if (commit) {
    put(cwd, `${rel}/f.txt`);
    git(join(cwd, rel), "add", "-A");
    git(join(cwd, rel), "commit", "-q", "-m", "n");
  }
};
const guard = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};
const staged = (cwd: string) => git(cwd, "diff", "--cached", "--name-only").split("\n").filter(Boolean).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe("the commit guard tool with real git", () => {
  it("stages the story files, leaves a root temporary folder out, and keeps it out of git status", () => {
    const d = repo();
    put(d, "src/a.ts", "changed\n");
    put(d, "src/new.ts");
    nested(d, ".scf-tmp/x", true);
    put(d, ".scf-tmp/codex-home-1/auth.json");
    const r = guard(d);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("left out .scf-tmp/");
    expect(staged(d)).toEqual(["src/a.ts", "src/new.ts"]);
    expect(git(d, "status", "--porcelain")).not.toContain("??");
    expect(existsSync(join(d, ".gitignore"))).toBe(false);
    expect(guard(d).code).toBe(0);
    const exclude = readFileSync(join(d, ".git/info/exclude"), "utf8").split("\n");
    expect(exclude.filter((l) => l === "/.scf-tmp/")).toHaveLength(1);
  });

  it("leaves out temporary folders that were staged before with git add -N or git add", () => {
    const d = repo();
    put(d, ".scf-tmp/a.txt");
    git(d, "add", "-N", ".scf-tmp/a.txt");
    put(d, "packages/new/.tmp/b.txt");
    git(d, "add", "packages/new/.tmp/b.txt");
    put(d, "packages/new/main.ts");
    put(d, "src/new.ts");
    const r = guard(d);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("left out .scf-tmp/");
    expect(r.out).toContain("left out packages/new/.tmp/");
    expect(git(d, "ls-files").split("\n").filter((p) => p.includes(".scf-tmp/") || p.includes("/.tmp/"))).toEqual([]);
    expect(staged(d)).toEqual(["packages/new/main.ts", "src/new.ts"]);
    const exclude = readFileSync(join(d, ".git/info/exclude"), "utf8").split("\n");
    expect(exclude.filter((l) => l === "/.scf-tmp/")).toHaveLength(1);
    expect(exclude.filter((l) => l === "/packages/new/.tmp/")).toHaveLength(1);
    expect(existsSync(join(d, ".git/info/exclude.lock"))).toBe(false);
  });

  it("still refuses a temporary folder a .gitignore negation keeps visible", () => {
    const d = repo();
    put(d, ".gitignore", "!/.scf-tmp/\n");
    git(d, "add", ".gitignore");
    git(d, "commit", "-q", "-m", "ignore");
    put(d, ".scf-tmp/a.txt");
    const r = guard(d);
    expect(r.code).toBe(1);
    expect(r.out).toContain("keeps visible");
    expect(r.out).toContain(".gitignore");
    expect(staged(d)).toEqual([]);
  });

  it("refuses a nested repository without a commit, and stages nothing", () => {
    const d = repo();
    put(d, "src/new.ts");
    nested(d, "vendor/lib", false);
    const r = guard(d);
    expect(r.code).toBe(1);
    expect(r.out).toContain("vendor/lib is a nested git repository");
    expect(r.out).toContain("nothing was committed or pushed");
    expect(staged(d)).toEqual([]);
  });

  const ignoring = (rules: string): string => {
    const d = repo();
    put(d, ".gitignore", rules);
    git(d, "add", ".gitignore");
    git(d, "commit", "-q", "-m", "ignore");
    return d;
  };

  it("does not stop on nested repositories inside a folder .gitignore ignores (dir/* form)", () => {
    const d = ignoring("/.test-reports/*\n");
    nested(d, ".test-reports/run-1/a/seed", true);
    nested(d, ".test-reports/run-2/seed", false);
    put(d, "src/new.ts");
    const r = guard(d);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("nested git repository");
    expect(staged(d)).toEqual(["src/new.ts"]);
  });

  it("still refuses a nested repository that is not ignored", () => {
    const d = ignoring("/.test-reports/*\n");
    nested(d, ".test-reports/run-1/seed", true);
    nested(d, "vendor/lib", true);
    const r = guard(d);
    expect(r.code).toBe(1);
    expect(r.out).toContain("vendor/lib is a nested git repository");
    expect(r.out).not.toContain(".test-reports");
    expect(staged(d)).toEqual([]);
  });

  it("stages a visible file next to an ignored nested repository in the same folder", () => {
    const d = ignoring("out/cache/*\n");
    put(d, "out/a.txt");
    nested(d, "out/cache/seed", true);
    const r = guard(d);
    expect(r.code, r.out).toBe(0);
    expect(staged(d)).toEqual(["out/a.txt"]);
  });

  it("keeps what was staged before when it refuses a login file", () => {
    const d = repo();
    put(d, "docs/x.md");
    git(d, "add", "docs/x.md");
    put(d, "scratch/auth.json");
    const r = guard(d);
    expect(r.code).toBe(1);
    expect(staged(d)).toEqual(["docs/x.md"]);
    expect(readdirSync(join(d, ".git")).filter((n) => n.startsWith("index.guard"))).toEqual([]);
  });

  it("fails and leaves the index and its lock alone while another git command holds the index lock", () => {
    const d = repo();
    put(d, "docs/x.md");
    git(d, "add", "docs/x.md");
    put(d, "src/new.ts");
    writeFileSync(join(d, ".git/index.lock"), "");
    const r = guard(d);
    expect(r.code).toBe(2);
    expect(r.out).toContain("index.lock");
    expect(existsSync(join(d, ".git/index.lock"))).toBe(true);
    rmSync(join(d, ".git/index.lock"));
    expect(staged(d)).toEqual(["docs/x.md"]);
  });

  it("releases the index lock after it staged", () => {
    const d = repo();
    put(d, "src/new.ts");
    expect(guard(d).code).toBe(0);
    expect(existsSync(join(d, ".git/index.lock"))).toBe(false);
    expect(staged(d)).toEqual(["src/new.ts"]);
  });

  it("takes only the given path as the scope", () => {
    const d = repo();
    put(d, "skills/s/SKILL.md");
    put(d, "skills/s/.scf-tmp/x.txt");
    put(d, "other.txt");
    const r = guard(d, "skills/s");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("left out skills/s/.scf-tmp/");
    expect(staged(d)).toEqual(["skills/s/SKILL.md"]);
  });
});

describe("commit_develop_fix alone", () => {
  it("commits the story's change and leaves a temporary folder out", async () => {
    const d = mkdtempSync(join(tmpdir(), "commit-guard-step-"));
    dirs.push(d);
    const run = join(d, "run");
    const ws = join(d, "ws");
    mkdirSync(run);
    mkdirSync(ws);
    const g = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: ws, encoding: "utf8" });
    g("init", "-q", "-b", "feature/1-x");
    writeFileSync(join(ws, "a.ts"), "a\n");
    g("add", "-A");
    g("commit", "-q", "-m", "one");
    writeFileSync(join(ws, "a.ts"), "b\n");
    mkdirSync(join(ws, ".scf-tmp/n"), { recursive: true });
    g("init", "-q", join(ws, ".scf-tmp/n"));
    writeFileSync(join(run, "feature-branch"), "feature/1-x\n");
    const flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
    const r = await runShellStepAlone({
      flow, stepId: "commit_develop_fix", workspace: ws, runDir: run, runId: "r-1", vars: { github_repo: "local:demo" },
    });
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("left out .scf-tmp/");
    expect(g("ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean)).toEqual(["a.ts"]);
    expect(g("log", "--oneline").split("\n").filter(Boolean)).toHaveLength(2);
  });
});
