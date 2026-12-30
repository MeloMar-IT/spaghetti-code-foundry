import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { countsMarker, reviewMarker } from "../src/review/pull-request.js";
import { pluginPlatformRefusal } from "../src/review/platform-guard.js";
import { fakeGithub, fakeThread, flowPath } from "./helpers/fake-github.js";
import { runsTestsOrBuild } from "./helpers/repo-access-scan.js";

// test-budget: about 27 s alone: most cases build a real git repository (two commits, a 1000-file case) and run the diff step on it; each git
// case is the only way to check the git-based decision. Kept in one file so the repository set-up is written once per helper.
// The decisions of the shell steps of pr-review, each run alone with the harness (no pipeline, no fake claude).
// Only the cases that call gh start a fake GitHub, and they share one for the file. tests/pr-review-flow.test.ts keeps the end-to-end cases.
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const VARS = { github_repo: "acme/app", pr: "7" };

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pr-review-steps-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

let parsed: ReturnType<typeof parseFlow> | undefined;
const flow = () => (parsed ??= parseFlow(readFileSync(flowPath("pr-review"), "utf8"), flowPath("pr-review")));

async function step(id: string, o: { outputs?: Array<[string, string]>; vars?: Record<string, string>; dir?: string; runId?: string; env?: Record<string, string>; lockDir?: string; signal?: AbortSignal; flowDef?: ReturnType<typeof flow> } = {}) {
  const dir = o.dir ?? home;
  return runShellStepAlone({
    flow: o.flowDef ?? flow(), ...(o.signal ? { signal: o.signal } : {}), stepId: id, workspace: dir, runDir: dir, runId: o.runId ?? "r-1", outputs: o.outputs ?? [], vars: { ...VARS, ...o.vars },
    ...(o.env ? { env: o.env } : {}), ...(o.lockDir ? { lockDir: o.lockDir } : {}),
  });
}
const put = (name: string, v: unknown, dir = home) => writeFileSync(join(dir, name), JSON.stringify(v));
const finding = (id: string, o: Record<string, unknown> = {}) => ({ id, category: "correctness", severity: "high", title: `Finding ${id}`, detail: "d", refs: ["src/a.ts:3"], ...o });

describe("the flow", () => {
  it("gives the agents only Read, Glob and Grep and no repository access, and runs no tests or builds", () => {
    const f = flow();
    for (const id of ["review", "verify", "fix_verify"]) {
      const s = f.steps.find((x) => x.id === id)!;
      expect(s.type, id).toBe("claude");
      expect((s as { allowed_tools?: string[] }).allowed_tools, id).toEqual(["Read", "Glob", "Grep"]);
      expect(s.repo_access, id).toBeUndefined();
    }
    expect(f.steps.filter((s) => s.repo_access).map((s) => s.id)).toEqual(["read_pr", "clone", "post_review", "status_error"]);
    for (const s of f.steps) if (s.type === "shell") expect(runsTestsOrBuild(s.run), s.id).toBe(false);
    // the only templates in the prompts: the two variables, the review answer, and the problems of the check
    const prompts = f.steps.filter((s) => s.type === "claude").map((s) => (s as { prompt: string }).prompt).join("\n");
    // both agents are told about rules.md, and the clone step makes it
    for (const id of ["review", "verify"]) expect((f.steps.find((x) => x.id === id) as { prompt: string }).prompt, id).toContain("rules.md");
    expect((f.steps.find((x) => x.id === "clone") as { run: string }).run).toContain('pr-review" rules');
    expect(prompts).not.toMatch(/\{\{(?!vars\.(?:pr|github_repo)\}\}|steps\.(?:review|check_verify)\.output\}\})/);
  });
});

describe("the merge check in the flow", () => {
  it("ends in status_error, which every failing step leads to, and gives up a wrong verify answer there", () => {
    const f = flow();
    const last = f.steps.at(-1)!;
    expect(last).toMatchObject({ id: "status_error", type: "shell", jump_only: true, on_success: "fail", on_failure: "fail", repo_access: true });
    for (const s of f.steps) {
      if (s.id === "status_error" || s.id === "check_verify") continue;
      expect(s.on_failure, s.id).toBe("status_error");
    }
    const cv = f.steps.find((s) => s.id === "check_verify")!;
    expect(cv.on_failure).toBe("fix_verify");
    expect(cv.routes).toEqual([{ if: "^VERIFY_GAVE_UP: yes$", goto: "status_error" }]);
  });
  it("has the variable review_status, off by default, as a choice", () => {
    const f = flow();
    expect(f.vars.review_status).toBe("off");
    expect(f.var_info?.review_status).toMatchObject({ kind: "choice", choices: ["off", "critical", "high", "medium", "low"] });
  });
});

describe("check_verify gives up", () => {
  const bad = (dir: string, ran: { verify: string; fix: string }) => {
    put("review.json", { findings: [finding("F1")] }, dir);
    return step("check_verify", { dir, outputs: [["verify", "{oops"]], env: { FACTORY_RAN_VERIFY: ran.verify, FACTORY_RAN_FIX_VERIFY: ran.fix } });
  };
  it("fails twice, then exits 0 with VERIFY_GAVE_UP on the third bad answer; the same answer is counted once", async () => {
    expect((await bad(home, { verify: "1", fix: "0" })).exitCode).toBe(1);
    // the same answer checked again (a restart): not counted again
    expect((await bad(home, { verify: "1", fix: "0" })).exitCode).toBe(1);
    expect(JSON.parse(readFileSync(join(home, "verify-checks.json"), "utf8")).bad).toBe(1);
    expect((await bad(home, { verify: "1", fix: "1" })).exitCode).toBe(1);
    const last = await bad(home, { verify: "1", fix: "2" });
    expect(last.exitCode).toBe(0);
    expect(last.output).toContain("VERIFY_GAVE_UP: yes");
  });
  it("does not give up for a good answer", async () => {
    put("review.json", { findings: [finding("F1")] });
    const r = await step("check_verify", { outputs: [["verify", JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }], dropped: [] })]] });
    expect(r.output).not.toContain("VERIFY_GAVE_UP");
  });
});

describe("check_review", () => {
  it("accepts a good answer and writes review.json", async () => {
    const r = await step("check_review", { outputs: [["review", JSON.stringify({ findings: [finding("F1")] })]] });
    expect(r.ok).toBe(true);
    expect(r.runFiles).toContain("review.json");
    expect(JSON.parse(readFileSync(join(home, "review.json"), "utf8")).findings).toHaveLength(1);
  });
  it("accepts a path with spaces and colons", async () => {
    const r = await step("check_review", { outputs: [["review", JSON.stringify({ findings: [finding("F1", { refs: ["src/my file.ts:3"] })] })]] });
    expect(r.ok, r.output).toBe(true);
  });
  it("fails the run on a malformed finding, so it never reads as no finding", async () => {
    const r = await step("check_review", { outputs: [["review", JSON.stringify({ findings: [finding("F1"), { id: "F2" }] })]] });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("finding 2: unknown severity");
    expect(r.runFiles).not.toContain("review.json");
  });
  it("fails on text that is not JSON", async () => {
    expect((await step("check_review", { outputs: [["review", "I found nothing."]] })).exitCode).toBe(1);
  });
});

describe("check_verify", () => {
  const verify = (answer: string) => {
    put("review.json", { findings: [finding("F1"), finding("F2")] });
    return step("check_verify", { outputs: [["verify", answer]] });
  };
  it("accepts every finding once, in confirmed or dropped", async () => {
    const r = await verify(JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }], dropped: [{ finding: "F2", reason: "r" }] }));
    expect(r.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "verified.json"), "utf8")).confirmed).toEqual([{ finding: "F1", reason: "r" }]);
  });
  it("names an unknown id, a missing id and a duplicate id", async () => {
    expect((await verify(JSON.stringify({ confirmed: [{ finding: "F9", reason: "r" }], dropped: [{ finding: "F2", reason: "r" }, { finding: "F1", reason: "r" }] }))).output).toContain('"F9" is not a finding id');
    expect((await verify(JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }], dropped: [] }))).output).toContain("finding F2 is in neither");
    expect((await verify(JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }, { finding: "F1", reason: "r" }], dropped: [{ finding: "F2", reason: "r" }] }))).output).toContain("more than once");
  });
  it("fails on bad JSON, and leaves no verified.json", async () => {
    const r = await verify("{oops");
    expect(r.exitCode).toBe(1);
    expect(r.runFiles).not.toContain("verified.json");
  });
});

// A small real repository: base on main, the pull request's head on top of it. Its folder is removed after each case.
const dirs: string[] = [];
afterAll(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
type Write = (n: string, t: string) => void;
function repoWith(change: (git: (...a: string[]) => void, write: Write, repo: string) => void, onBase?: (write: Write, repo: string) => void) {
  const ws = mkdtempSync(join(tmpdir(), "pr-review-diff-"));
  dirs.push(ws);
  const repo = join(ws, "repo");
  mkdirSync(repo);
  const git = (...a: string[]) => void execFileSync("git", a, { cwd: repo, stdio: "pipe" });
  const write: Write = (n, t) => {
    mkdirSync(dirname(join(repo, n)), { recursive: true });
    writeFileSync(join(repo, n), t);
  };
  git("init", "-q", "-b", "main");
  write("keep.txt", "1\n2\n3\n");
  write("old name.txt", "a\nb\nc\nd\ne\nf\ng\n");
  onBase?.(write, repo);
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/pr-review/base", "HEAD");
  change(git, write, repo);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "head");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  git("update-ref", "refs/pr-review/head", head);
  put("pr.json", { number: 7, head, base: "main" }, ws);
  return ws;
}
const toolEnv = (ws: string, cmd: string, env: Record<string, string> = {}) =>
  execFileSync("node", [resolve("tools/pr-review"), cmd, ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1", ...env }, encoding: "utf8", stdio: "pipe" });

// The `rules` step on one real repository, built once for the block: the base has CLAUDE.md and a link named AGENTS.md; the head
// changes CLAUDE.md and adds instruction files and .claude folders at several depths. The tool runs four times on it, in this order:
// refused (a rule could not be read), no pr.json, normal, and with the team and repository rules. Each case asserts on what those runs
// left behind. The formatting and the choice of files are unit tests in pr-review.test.ts.
// What the clone step does with a repo/ that an earlier try left behind (#1894). A fake git notes whether repo is still there when
// the clone starts, then fails, so the step ends there. The whole step with a real clone: the resume case in pr-review-flow.test.ts.
describe("clone, when an earlier try left repo/ behind", () => {
  let ws = "";
  let tools = "";
  const fake = (name: string, body: string) => {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools, name), 0o755);
  };
  const clone = () =>
    runShellStepAlone({
      flow: flow(), stepId: "clone", workspace: ws, runDir: ws, fakeTools: tools,
      vars: { ...VARS, github_repo: "local:app-0123abcd" }, env: { FACTORY_LOCAL_REPO_DIR: join(home, "source") },
    });
  const gitLog = () => (existsSync(join(home, "git.log")) ? readFileSync(join(home, "git.log"), "utf8").trim() : "git was not called");
  beforeEach(() => {
    ws = join(home, "ws");
    tools = join(home, "tools");
    mkdirSync(ws);
    mkdirSync(tools);
    fake("git", `if [ -e repo ] || [ -L repo ]; then s=there; else s=gone; fi; echo "$1: repo $s" >> "${join(home, "git.log")}"; exit 1`);
  });

  it("removes the folder before it clones", async () => {
    mkdirSync(join(ws, "repo", ".git"), { recursive: true });
    writeFileSync(join(ws, "repo", "leftover.txt"), "stray");
    const r = await clone();
    expect(gitLog()).toBe("clone: repo gone");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not clone");
  });

  it("removes a link named repo and leaves what it points to alone", async () => {
    const outside = join(home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep me");
    symlinkSync(outside, join(ws, "repo"));
    await clone();
    expect(gitLog()).toBe("clone: repo gone");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep me");
  });

  it("stops before it clones when the folder cannot be removed", async () => {
    fake("rm", "exit 1");
    mkdirSync(join(ws, "repo"));
    const r = await clone();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not remove repo/ left by an earlier try of this step");
    expect(gitLog()).toBe("git was not called");
  });
});

describe("rules", () => {
  type Run = { status: number | null; stdout: string; stderr: string; wroteRules: boolean; text?: string; present?: Record<string, boolean>; kept?: string; tmpLeft?: boolean };
  const PATHS = ["CLAUDE.md", "CLAUDE.local.md", "sub/AGENTS.md", "src/.claude", "src/.claude/rules/review.md", ".claude", "docs/CLAUDE.md", "vendor/AGENTS.md", "keep.txt"];
  const SUBMODULE_COMMIT = "1234567890abcdef1234567890abcdef12345678";
  const seen: Record<string, Run> = {};
  let ws = "";
  const presence = (): Record<string, boolean> => Object.fromEntries(PATHS.map((p) => [p, existsSync(join(ws, "repo", p))]));
  const runTool = (name: string, env: Record<string, string> = {}): Run => {
    const r = spawnSync("node", [resolve("tools/pr-review"), "rules", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1", ...env }, encoding: "utf8" });
    const out: Run = { status: r.status, stdout: r.stdout, stderr: r.stderr, wroteRules: existsSync(join(ws, "rules.md")) };
    seen[name] = out;
    return out;
  };
  const readRules = (run: Run) => {
    run.text = readFileSync(join(ws, "rules.md"), "utf8");
    run.present = presence();
    // the readable copy of what was taken out: the index and every file's text
    const kept = join(ws, "head-instructions");
    run.kept = existsSync(kept) ? readdirSync(kept).sort().map((f) => `${f}: ${readFileSync(join(kept, f), "utf8")}`).join("\n") : undefined;
  };

  beforeAll(() => {
    ws = repoWith((git, write, repo) => {
      // a link and a submodule with instruction-file names: what they point to must stay readable
      write("docs/readme.txt", "x\n");
      symlinkSync("../keep.txt", join(repo, "docs", "CLAUDE.md"));
      mkdirSync(join(repo, "vendor", "AGENTS.md"), { recursive: true });
      git("update-index", "--add", "--cacheinfo", `160000,${SUBMODULE_COMMIT},vendor/AGENTS.md`);
      write("CLAUDE.md", "HEAD RULE\n");
      write("CLAUDE.local.md", "HEAD LOCAL\n");
      write("sub/AGENTS.md", "HEAD SUB RULE\n");
      write("src/.claude/rules/review.md", "HEAD NESTED RULE\n");
      write(".claude/settings.json", "{}\n");
    }, (write, repo) => {
      write("CLAUDE.md", "BASE RULE\n");
      write("target.txt", "LINK TARGET TEXT");
      symlinkSync("target.txt", join(repo, "AGENTS.md"));
    });
    runTool("refused", { FACTORY_REVIEW_RULES_ERROR: "1" }).present = presence();
    const pr = join(ws, "pr.json");
    renameSync(pr, `${pr}.away`);
    runTool("noPr");
    renameSync(`${pr}.away`, pr);
    readRules(runTool("normal"));
    // a run that stopped after the removal: the files are gone from repo/, the copy is lost and a half-made one is left behind
    rmSync(join(ws, "head-instructions"), { recursive: true });
    mkdirSync(join(ws, "head-instructions.tmp"));
    readRules(runTool("rebuilt"));
    seen.rebuilt!.tmpLeft = existsSync(join(ws, "head-instructions.tmp"));
    readRules(runTool("ordered", { FACTORY_REVIEW_RULES_TEAM: "TEAM TEXT", FACTORY_REVIEW_RULES_REPO: "REPO TEXT", FACTORY_WORKSPACE: "team-a" }));
  }, 60_000);

  it("stops before anything is written or removed when a rule could not be read, or without pr.json", () => {
    expect(seen.refused!.status).toBe(1);
    expect(seen.refused!.stderr).toContain("could not be read");
    expect(seen.refused!.present).toEqual(Object.fromEntries(PATHS.map((p) => [p, true])));
    expect(seen.refused!.wroteRules).toBe(false);
    expect(seen.noPr!.status).toBe(1);
    expect(seen.noPr!.wroteRules).toBe(false);
  });
  it("reads CLAUDE.md of the base branch, not the head's", () => {
    expect(seen.normal!.status).toBe(0);
    expect(seen.normal!.text).toContain("BASE RULE");
    expect(seen.normal!.text).not.toContain("HEAD RULE");
  });
  it("takes the head's instruction files and .claude folders out of repo/ at every depth, and keeps the rest", () => {
    expect(seen.normal!.present).toEqual(Object.fromEntries(PATHS.map((p) => [p, p === "keep.txt"])));
  });
  it("keeps a readable copy of every file it removes, under names nothing loads, and lists them in INDEX.txt", () => {
    const kept = seen.normal!.kept!;
    for (const text of ["HEAD RULE", "HEAD LOCAL", "HEAD SUB RULE", "HEAD NESTED RULE"]) expect(kept).toContain(text);
    for (const path of ["CLAUDE.md", "CLAUDE.local.md", "sub/AGENTS.md", "src/.claude/rules/review.md", ".claude/settings.json"]) expect(kept).toContain(JSON.stringify(path));
    expect(kept).toContain("INDEX.txt");
    // a link keeps the path it points to and a submodule its commit id, as plain text: neither can vanish from what the agents read
    expect(kept).toContain("../keep.txt");
    expect(kept).toContain(`submodule commit ${SUBMODULE_COMMIT}`);
    for (const path of ["docs/CLAUDE.md", "vendor/AGENTS.md"]) expect(kept).toContain(JSON.stringify(path));
    expect(kept).toContain("a link");
    expect(kept).toContain("a submodule");
    expect(seen.normal!.stdout).toContain("instruction files of the pull request kept");
    // the copy is outside repo/ and the folder holds no CLAUDE.md, AGENTS.md or .claude that a tool would load
    expect(kept).not.toMatch(/^(?:CLAUDE|AGENTS)\.md:/m);
  });
  it("makes the same copy again when a run is repeated after an interruption, from the head commit and not from what is left in repo/", () => {
    expect(seen.rebuilt!.status).toBe(0);
    expect(seen.rebuilt!.kept).toBe(seen.normal!.kept);
    expect(seen.rebuilt!.tmpLeft).toBe(false);
    expect(seen.ordered!.kept).toBe(seen.normal!.kept);
  });
  it("leaves out a base AGENTS.md that is a link, and never reads its target", () => {
    expect(seen.normal!.text).toContain("not a regular file");
    expect(seen.normal!.text).not.toContain("LINK TARGET TEXT");
    expect(seen.normal!.stdout).toContain("AGENTS.md (not-a-file)");
  });
  it("puts the team's rules first and the repository's last, with the base files in between", () => {
    const t = seen.ordered!.text!;
    const at = ["TEAM TEXT", "BASE RULE", "REPO TEXT"].map((x) => t.indexOf(x));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(t).toContain("workspace team-a");
  });
});

// A change the copy cannot hold in full fails the step before anything is removed: it never drops out of every source the agents read.
describe("rules, when an instruction file is too large to keep", () => {
  let ws = "";
  let run: ReturnType<typeof spawnSync>;
  beforeAll(() => {
    ws = repoWith((_g, write) => write(".claude/big.md", "x".repeat(1_000_001)));
    run = spawnSync("node", [resolve("tools/pr-review"), "rules", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1" }, encoding: "utf8" });
  }, 60_000);
  it("fails, and removes and writes nothing", () => {
    expect(run.status).toBe(1);
    expect(String(run.stderr)).toContain("too many or too large");
    expect(existsSync(join(ws, "repo", ".claude", "big.md"))).toBe(true);
    expect(existsSync(join(ws, "rules.md"))).toBe(false);
    expect(existsSync(join(ws, "head-instructions"))).toBe(false);
  });
});

describe("diff", () => {
  const tool = (ws: string) => toolEnv(ws, "diff");

  it("finds the added lines of files with spaces, colons and wildcards, and selects no other file", () => {
    const ws = repoWith((_g, write) => {
      write("keep.txt", "1\n2\nnew\n3\n");
      write("a b.txt", "x\ny\n");
      write("c:d.txt", "x\n");
      write("*.txt", "star\n");
    });
    tool(ws);
    const changed = JSON.parse(readFileSync(join(ws, "changed-lines.json"), "utf8"));
    expect(changed).toEqual({ "keep.txt": [3], "a b.txt": [1, 2], "c:d.txt": [1], "*.txt": [1] });
    expect(readFileSync(join(ws, "pr.diff"), "utf8")).toContain("+star");
  });
  it("gives a renamed file (pure, or with edits) no line anchors", () => {
    const ws = repoWith((git, write) => {
      git("mv", "old name.txt", "new name.txt");
      write("new name.txt", "a\nb\nc\nd\ne\nf\ng\nh\n");
      write("keep.txt", "1\n2\n3\n4\n");
    });
    tool(ws);
    expect(JSON.parse(readFileSync(join(ws, "changed-lines.json"), "utf8"))).toEqual({ "keep.txt": [4] });
  });
  it("keeps a file named __proto__ and does not invent lines for constructor", () => {
    const ws = repoWith((_g, write) => {
      write("__proto__", "x\n");
      write("constructor", "y\n");
    });
    tool(ws);
    const changed = JSON.parse(readFileSync(join(ws, "changed-lines.json"), "utf8"));
    expect(Object.keys(changed).sort()).toEqual(["__proto__", "constructor"]);
    expect(changed["__proto__"]).toEqual([1]);
    expect(changed["constructor"]).toEqual([1]);
  });
  it("fails when the head moved since it was read", () => {
    const ws = repoWith((_g, write) => write("n.txt", "x\n"));
    put("pr.json", { number: 7, head: OTHER, base: "main" }, ws);
    expect(() => tool(ws)).toThrow();
  });
  it("reviews the whole pull request when no earlier review is known, and says so", () => {
    const ws = repoWith((_g, write) => write("n.txt", "x\n"));
    const out = tool(ws);
    expect(out).toContain("SCOPE: full");
    expect(readFileSync(join(ws, "pr.diff"), "utf8")).toBe(readFileSync(join(ws, "pr-full.diff"), "utf8"));
    expect(readFileSync(join(ws, "scope.md"), "utf8")).toContain("full review");
    expect(JSON.parse(readFileSync(join(ws, "scope.json"), "utf8")).since).toBeUndefined();
  });

  describe("since an earlier reviewed commit", () => {
    const ident = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    type Git = (...a: string[]) => void;
    type Write = (n: string, t: string) => void;
    /** base on main, then commit A, then commit B (the head). `reviewed` makes the list of pr.json from the id of A. */
    function twoCommits(a: (g: Git, w: Write) => void, b: (g: Git, w: Write) => void, reviewed: (shaA: string, repo: string) => string[] = (x) => [x]) {
      const ws = mkdtempSync(join(tmpdir(), "pr-review-since-"));
      dirs.push(ws);
      const repo = join(ws, "repo");
      mkdirSync(repo);
      const git: Git = (...x) => void execFileSync("git", x, { cwd: repo, stdio: "pipe", env: ident });
      const out = (...x: string[]) => execFileSync("git", x, { cwd: repo, encoding: "utf8", env: ident }).trim();
      const write: Write = (n, t) => writeFileSync(join(repo, n), t);
      git("init", "-q", "-b", "main");
      write("keep.txt", "1\n2\n3\n");
      write("other.txt", "o1\no2\n");
      git("add", ".");
      git("commit", "-qm", "base");
      git("update-ref", "refs/pr-review/base", "HEAD");
      a(git, write);
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", "a");
      const shaA = out("rev-parse", "HEAD");
      b(git, write);
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", "b");
      const head = out("rev-parse", "HEAD");
      git("update-ref", "refs/pr-review/head", head);
      put("pr.json", { number: 7, head, base: "main", reviewed: reviewed(shaA, repo) }, ws);
      return { ws, shaA, head };
    }
    const tool = (ws: string) => execFileSync("node", [resolve("tools/pr-review"), "diff", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1" }, encoding: "utf8" });
    const text = (ws: string, name: string) => readFileSync(join(ws, name), "utf8");

    it("shows only the change since that commit, and anchors only on lines both the push and the pull request add", () => {
      const { ws, shaA } = twoCommits(
        (_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"),
        (_g, w) => {
          w("keep.txt", "1\n2\n3\nfrom-a\nfrom-b\n");
          w("n.txt", "x\n");
        },
      );
      const out = tool(ws);
      expect(out).toContain(`SCOPE: since ${shaA}`);
      expect(text(ws, "pr.diff")).toContain("+from-b");
      expect(text(ws, "pr.diff")).not.toContain("+from-a");
      expect(text(ws, "pr-full.diff")).toContain("+from-a");
      expect(JSON.parse(text(ws, "changed-lines.json"))).toEqual({ "keep.txt": [5], "n.txt": [1] });
      expect(JSON.parse(text(ws, "scope.json"))).toEqual({ since: shaA });
      expect(text(ws, "scope.md")).toContain(`since the commit ${shaA.slice(0, 12)}`);
    });

    it("reviews the whole pull request with the merge check on, also what an open comment names", () => {
      const { ws } = twoCommits((_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"), (_g, w) => w("n.txt", "x\n"));
      const out = execFileSync("node", [resolve("tools/pr-review"), "diff", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1", FACTORY_VAR_REVIEW_STATUS: "high" }, encoding: "utf8" });
      expect(out).toContain("SCOPE: full");
      expect(text(ws, "pr.diff")).toContain("+from-a");
      expect(JSON.parse(text(ws, "scope.json")).since).toBeUndefined();
      expect(text(ws, "scope.md")).toContain("also one that an open comment already names");
    });
    it("still reviews a file that the earlier commit changed and the new one put back to its base content", () => {
      const { ws } = twoCommits(
        (_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"),
        (_g, w) => {
          w("keep.txt", "1\n2\n3\n");
          w("n.txt", "x\n");
        },
      );
      tool(ws);
      expect(text(ws, "pr.diff")).toContain("keep.txt");
      expect(text(ws, "pr.diff")).toContain("-from-a");
      expect(JSON.parse(text(ws, "changed-lines.json"))).toEqual({ "n.txt": [1] });
    });
    it("handles a file that the earlier commit added and the new one deleted", () => {
      const { ws } = twoCommits((_g, w) => w("d.txt", "gone\n"), (g) => g("rm", "-q", "d.txt"));
      expect(tool(ws)).toContain("SCOPE: since");
      expect(text(ws, "pr.diff")).toContain("d.txt");
    });
    it("leaves out a file that only the base brought in, when the base was merged into the branch", () => {
      const { ws } = twoCommits(
        (_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"),
        (g, w) => {
          g("checkout", "-q", "-b", "up", "refs/pr-review/base");
          w("other.txt", "o1\no2\nfrom-base\n");
          g("add", "-A");
          g("commit", "-qm", "x");
          g("update-ref", "refs/pr-review/base", "HEAD");
          g("checkout", "-q", "main");
          g("merge", "-q", "--no-edit", "up");
          w("n.txt", "x\n");
        },
      );
      expect(tool(ws)).toContain("SCOPE: since");
      expect(text(ws, "pr.diff")).toContain("n.txt");
      expect(text(ws, "pr.diff")).not.toContain("from-base");
      expect(Object.keys(JSON.parse(text(ws, "changed-lines.json")))).toEqual(["keep.txt", "n.txt"]);
    });
    it("reviews the whole pull request when the reviewed commit is not in the repository, and says why", () => {
      const { ws } = twoCommits((_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"), (_g, w) => w("n.txt", "x\n"), () => [OTHER]);
      expect(tool(ws)).toContain("SCOPE: full");
      expect(text(ws, "pr.diff")).toBe(text(ws, "pr-full.diff"));
      expect(text(ws, "pr.diff")).toContain("+from-a");
      expect(text(ws, "scope.md")).toContain("No earlier reviewed commit could be used");
    });
    it("reviews the whole pull request when the reviewed commit is not an ancestor of the head", () => {
      const { ws } = twoCommits(
        (_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"),
        (_g, w) => w("n.txt", "x\n"),
        (_a, repo) => {
          // a commit of its own that the head does not contain (what a force push leaves behind)
          const tree = execFileSync("git", ["rev-parse", "refs/pr-review/base^{tree}"], { cwd: repo, encoding: "utf8" }).trim();
          return [execFileSync("git", ["commit-tree", tree, "-m", "lost"], { cwd: repo, encoding: "utf8", env: ident }).trim()];
        },
      );
      expect(tool(ws)).toContain("SCOPE: full");
      expect(text(ws, "pr.diff")).toContain("+from-a");
    });
    it("uses an older reviewed commit when the newest one is gone", () => {
      const { ws, shaA } = twoCommits((_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"), (_g, w) => w("n.txt", "x\n"), (a) => [OTHER, a]);
      expect(tool(ws)).toContain(`SCOPE: since ${shaA}`);
    });
    it("reviews the whole pull request, and does not drop files, when the change touches more than 1000 files", () => {
      // 1000 files in the earlier commit, and a new file in the head: the head's change would sort last, past the cap
      const { ws } = twoCommits(
        (_g, w) => Array.from({ length: 1000 }, (_, i) => w(`f${String(i).padStart(4, "0")}.txt`, "x\n")),
        (_g, w) => w("zz.txt", "y\n"),
      );
      const out = tool(ws);
      expect(out).toContain("SCOPE: full");
      expect(text(ws, "scope.md")).toContain("more than 1000 files");
      expect(text(ws, "pr.diff")).toBe(text(ws, "pr-full.diff"));
      expect(text(ws, "pr.diff")).toContain("zz.txt");
    });
    it("fails the step, and writes nothing to review, when the reviewed commit has no common ancestor with the base", () => {
      // The reviewed commit A is an unrelated root that the head merged in: it has no common ancestor with the base, so what the pull request changed then cannot be told.
      const ws = mkdtempSync(join(tmpdir(), "pr-review-since-"));
      dirs.push(ws);
      const repo = join(ws, "repo");
      mkdirSync(repo);
      const git: Git = (...x) => void execFileSync("git", x, { cwd: repo, stdio: "pipe", env: ident });
      const out = (...x: string[]) => execFileSync("git", x, { cwd: repo, encoding: "utf8", env: ident }).trim();
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "keep.txt"), "1\n2\n3\n");
      git("add", ".");
      git("commit", "-qm", "base");
      git("update-ref", "refs/pr-review/base", "HEAD");
      git("checkout", "-q", "--orphan", "side");
      git("rm", "-rqf", ".");
      writeFileSync(join(repo, "side.txt"), "s\n");
      git("add", ".");
      git("commit", "-qm", "a");
      const shaA = out("rev-parse", "HEAD");
      git("checkout", "-q", "main");
      git("merge", "-q", "--allow-unrelated-histories", "--no-edit", "side");
      // the head also deletes the file that the reviewed commit added: a diff of base to head would not show it
      git("rm", "-q", "side.txt");
      git("commit", "-qm", "b");
      const head = out("rev-parse", "HEAD");
      git("update-ref", "refs/pr-review/head", head);
      put("pr.json", { number: 7, head, base: "main", reviewed: [shaA] }, ws);
      expect(() => execFileSync("node", [resolve("tools/pr-review"), "diff", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1" }, encoding: "utf8", stdio: "pipe" })).toThrow(/no common ancestor/);
      for (const name of ["pr.diff", "pr-full.diff", "scope.json", "scope.md", "changed-lines.json"]) expect(existsSync(join(ws, name)), name).toBe(false);
    });
    it("fails the step, and writes no diff, when the lookup of the start of the earlier change keeps failing", () => {
      const { ws, shaA } = twoCommits((_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"), (_g, w) => w("n.txt", "x\n"));
      // a git that fails "merge-base <base> <the reviewed commit>" (as a timeout would) and runs every other call as it is
      const shim = mkdtempSync(join(tmpdir(), "pr-review-shim-"));
      dirs.push(shim);
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(join(shim, "git"), `#!/bin/sh\nif [ "$1" = merge-base ] && [ "$3" = "${shaA}" ]; then echo "boom" >&2; exit 128; fi\nexec "${real}" "$@"\n`);
      chmodSync(join(shim, "git"), 0o755);
      expect(() =>
        execFileSync("node", [resolve("tools/pr-review"), "diff", ws], { cwd: ws, env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, FACTORY_RUN_ID: "r-1" }, encoding: "utf8", stdio: "pipe" }),
      ).toThrow(/git merge-base failed/);
      expect(existsSync(join(ws, "pr.diff"))).toBe(false);
      expect(existsSync(join(ws, "scope.json"))).toBe(false);
    });
    it("says nothing of the pull request changed when the push changed none of its files", () => {
      const { ws } = twoCommits((_g, w) => w("keep.txt", "1\n2\n3\nfrom-a\n"), () => undefined);
      tool(ws);
      expect(text(ws, "pr.diff")).toBe("");
      expect(text(ws, "scope.md")).toContain("Nothing of the pull request changed");
    });
  });
});

describe("with the fake gh", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let base = 0;
  let resolvedBase = 0;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    for (const k of ["FAKE_GH_FAIL_API", "FAKE_GH_NO_USER", "FAKE_GH_LOGIN", "FAKE_GH_LOSE_RESPONSE", "FAKE_GH_REPLY_AFTER_READ", "FAKE_GH_HEAD_AFTER_RESOLVE"]) delete process.env[k];
    gh.setPrReviews([]);
    gh.setPrThreads([]);
    base = gh.postedReviews().length;
    resolvedBase = gh.resolvedThreads().length;
  });
  /** The reviews posted since this case began. */
  const posts = () => gh.postedReviews().length - base;
  /** The threads resolved since this case began. */
  const resolves = () => gh.resolvedThreads().slice(resolvedBase);
  const view = (o: Record<string, unknown> = {}) => gh.setPrView({ number: 7, state: "OPEN", title: "Add a", body: "Body", baseRefName: "main", headRefOid: HEAD, ...o });
  /** The files the post step reads. */
  function plant(dir = home, confirmed = ["F1"]) {
    put("pr.json", { number: 7, head: HEAD, base: "main" }, dir);
    put("review.json", { findings: [finding("F1"), finding("F2", { refs: ["src/a.ts:99"] })] }, dir);
    put("verified.json", { confirmed: confirmed.map((f) => ({ finding: f, reason: "r" })), dropped: ["F1", "F2"].filter((f) => !confirmed.includes(f)).map((f) => ({ finding: f, reason: "r" })) }, dir);
    put("changed-lines.json", { "src/a.ts": [3] }, dir);
  }

  describe("read_pr", () => {
    it("writes pr.json and pr.md for an open pull request, and keeps its text out of the output", async () => {
      view({ title: "Secret title", body: "Secret body" });
      const r = await step("read_pr");
      expect(r.ok).toBe(true);
      expect(r.output).toContain(`HEAD: ${HEAD}`);
      expect(r.output).not.toContain("ALREADY_REVIEWED");
      expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8"))).toEqual({ number: 7, head: HEAD, base: "main", reviewed: [] });
      expect(readFileSync(join(home, "open-comments.md"), "utf8")).toContain("There are no open comments of the Foundry.");
      expect(readFileSync(join(home, "pr.md"), "utf8")).toContain("Secret body");
      expect(r.output).not.toContain("Secret");
    });
    it("refuses a local repository, a bad number and a closed pull request", async () => {
      view();
      expect((await step("read_pr", { vars: { github_repo: "local:x-12345678" } })).exitCode).toBe(1);
      expect((await step("read_pr", { vars: { pr: "7; rm" } })).exitCode).toBe(1);
      expect((await step("read_pr", { vars: { pr: "" } })).exitCode).toBe(1);
      view({ state: "MERGED" });
      const r = await step("read_pr");
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("only an open one is reviewed");
    });
    it("says ALREADY_REVIEWED for a trusted marker, and not for a forged one, or when neither the login nor the own reviews can be read", async () => {
      view();
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "someone-else" }]);
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: OTHER, login: "foundry-owner" }]);
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "foundry-owner" }]);
      expect((await step("read_pr")).output).toContain("ALREADY_REVIEWED: yes");
      process.env.FAKE_GH_NO_USER = "1";
      process.env.FAKE_GH_FAIL_API = "own-reviews";
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
    });
    it("refuses a head that moved since the run was queued for it, and reads the queued one", async () => {
      view();
      const moved = await step("read_pr", { vars: { pr_head: OTHER } });
      expect(moved.exitCode).toBe(1);
      expect(moved.stderr).toContain("new head");
      expect((await step("read_pr", { vars: { pr_head: HEAD } })).ok).toBe(true);
    });
    describe("the earlier reviews and comments", () => {
      const ours = (id: number, head = OTHER) => ({ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id });
      const comments = () => (JSON.parse(readFileSync(join(home, "threads.json"), "utf8")) as { comments: { id: string; thread: string }[] }).comments;
      it("writes the reviewed commits, newest first and without the head, and the open comments of the Foundry only", async () => {
        view();
        const older = "c".repeat(40);
        gh.setPrReviews([ours(11, older), { ...ours(12), login: "someone-else" }, ours(13, OTHER)]);
        gh.setPrThreads([
          fakeThread("T1", { reviewId: 13 }),
          fakeThread("T2", { reviewId: 13, author: "alice", body: "A person wrote this" }),
          fakeThread("T3", { reviewId: 13, comments: 2 }),
          fakeThread("T4", { reviewId: 13, isResolved: true }),
          fakeThread("T5", { reviewId: 12 }),
          fakeThread("T6", { reviewId: 11 }),
        ]);
        const r = await step("read_pr", { vars: { pr_head: "" } });
        expect(r.ok, r.stderr).toBe(true);
        expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8")).reviewed).toEqual([OTHER, older]);
        expect(comments().map((c) => [c.id, c.thread])).toEqual([["C1", "T1"], ["C2", "T6"]]);
        const md = readFileSync(join(home, "open-comments.md"), "utf8");
        expect(md).toContain("## C1");
        expect(md).not.toContain("A person wrote this");
      });
      it("still succeeds when the threads cannot be read: no comments are offered", async () => {
        view();
        gh.setPrReviews([ours(13)]);
        gh.setPrThreads([fakeThread("T1", { reviewId: 13 })]);
        process.env.FAKE_GH_FAIL_API = "threads";
        const r = await step("read_pr");
        expect(r.ok, r.stderr).toBe(true);
        expect(r.output).toContain("review threads could not be read");
        expect(comments()).toEqual([]);
        expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8")).reviewed).toEqual([OTHER]);
      });
      it("gives a full review with no comments when neither the login nor the own reviews can be read", async () => {
        view();
        gh.setPrReviews([ours(13)]);
        gh.setPrThreads([fakeThread("T1", { reviewId: 13 })]);
        process.env.FAKE_GH_NO_USER = "1";
        process.env.FAKE_GH_FAIL_API = "own-reviews";
        expect((await step("read_pr")).ok).toBe(true);
        expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8")).reviewed).toEqual([]);
        expect(comments()).toEqual([]);
      });
    });
    it("routes an already reviewed head to the end", () => {
      expect(flow().steps.find((x) => x.id === "read_pr")!.routes).toEqual([{ if: "^ALREADY_REVIEWED: yes$", goto: "end" }]);
    });
  });

  describe("the merge check (review_status)", () => {
    const ON = { review_status: "high" };
    let sbase = 0;
    beforeEach(() => {
      sbase = gh.commitStatuses().length;
    });
    const statuses = () => gh.commitStatuses().slice(sbase);
    const counted = (high: number, low: number, login = "foundry-owner") => ({
      body: `x\n\n${countsMarker({ critical: 0, high, medium: 0, low })}\n${reviewMarker("r-0", HEAD)}`, commitId: HEAD, login,
    });
    const receipt = (dir = home) => JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));

    it("sets nothing and writes no receipt when the option is off", async () => {
      view();
      expect((await step("read_pr")).ok).toBe(true);
      expect((await step("read_pr", { vars: { review_status: "off" } })).ok).toBe(true);
      plant();
      expect((await step("post_review")).ok).toBe(true);
      expect((await step("status_error")).output).toContain("review_status is off");
      expect(statuses()).toEqual([]);
      expect(existsSync(join(home, "status.json"))).toBe(false);
    });
    it("read_pr sets pending on the head, and refuses a value that is not valid", async () => {
      view();
      const r = await step("read_pr", { vars: ON });
      expect(r.ok, r.stderr).toBe(true);
      expect(statuses()).toEqual([{ sha: HEAD, state: "pending", context: "foundry/pr-review", description: "The Foundry review is running" }]);
      expect(receipt()).toMatchObject({ head: HEAD, state: "pending" });
      const bad = await step("read_pr", { vars: { review_status: "urgent" } });
      expect(bad.exitCode).toBe(1);
      expect(statuses()).toHaveLength(1);
    });
    it("read_pr goes on when pending cannot be set", async () => {
      view();
      process.env.FAKE_GH_FAIL_API = "status";
      const r = await step("read_pr", { vars: ON });
      expect(r.ok).toBe(true);
      expect(r.output).toContain("the review goes on");
      expect(statuses()).toEqual([]);
    });
    it("read_pr sets the final status of an already reviewed head from the counts of that review, without pending", async () => {
      view();
      gh.setPrReviews([counted(1, 0)]);
      const r = await step("read_pr", { vars: ON });
      expect(r.output).toContain("ALREADY_REVIEWED: yes");
      expect(statuses().map((s) => s.state)).toEqual(["failure"]);
      expect(receipt().counts).toEqual({ critical: 0, high: 1, medium: 0, low: 0 });
    });
    it("read_pr sets no status for an older review without counts, and says so", async () => {
      view();
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "foundry-owner" }]);
      const r = await step("read_pr", { vars: ON });
      expect(r.output).toContain("ALREADY_REVIEWED: yes");
      expect(r.output).toContain("no finding counts");
      expect(statuses()).toEqual([]);
    });
    it("read_pr sets no status and no receipt when the earlier reviews cannot be read", async () => {
      view();
      process.env.FAKE_GH_NO_USER = "1";
      process.env.FAKE_GH_FAIL_API = "own-reviews";
      const r = await step("read_pr", { vars: ON });
      expect(r.ok, r.stderr).toBe(true);
      expect(r.output).toContain("no commit status is set");
      expect(statuses()).toEqual([]);
      expect(existsSync(join(home, "status.json"))).toBe(false);
    });
    it("a saved run of the older flow (only `info`) still sets pending in info", async () => {
      view();
      const old = structuredClone(flow());
      const s = old.steps.find((x) => x.id === "read_pr")!;
      (s as { run: string }).run = 'node "$FACTORY_TOOLS/pr-review" info "{{run.dir}}"';
      const r = await step("read_pr", { vars: ON, flowDef: old });
      expect(r.ok, r.stderr).toBe(true);
      expect(statuses().map((x) => x.state)).toEqual(["pending"]);
    });
    it("read_pr fails without a status when the lock is held by another run, and takes no lock with the check off", async () => {
      view();
      const lockDir = mkdtempSync(join(tmpdir(), "pr-review-locks-"));
      const other = mkdtempSync(join(tmpdir(), "pr-review-other-"));
      try {
        put("run.json", { status: "running" }, other);
        execFileSync(resolve("tools/area-lock"), ["acquire", "r-other", other, "@pr-review", "--wait-sec", "0"], { env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" } });
        const r = await step("read_pr", { vars: ON, lockDir, env: { FACTORY_PR_REVIEW_LOCK_SEC: "0" } });
        expect(r.exitCode).toBe(1);
        expect(r.output).toContain("could not get the lock");
        expect(statuses()).toEqual([]);
        expect((await step("read_pr", { lockDir, env: { FACTORY_PR_REVIEW_LOCK_SEC: "0" } })).ok).toBe(true);
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      }
    });
    // Another run holds @pr-review; this read_pr waits; that run's review is posted meanwhile; then the lock is released.
    const postWhileWaiting = async (flowDef?: ReturnType<typeof flow>) => {
      view();
      gh.setPrReviews([]);
      const lockDir = mkdtempSync(join(tmpdir(), "pr-review-locks-"));
      const other = mkdtempSync(join(tmpdir(), "pr-review-other-"));
      const stop = new AbortController();
      let running: Promise<unknown> | undefined;
      try {
        put("run.json", { status: "running" }, other);
        put("run.json", { status: "running" });
        const lockEnv = { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" };
        execFileSync(resolve("tools/area-lock"), ["acquire", "r-other", other, "@pr-review", "--wait-sec", "0"], { env: lockEnv });
        const p = step("read_pr", { vars: ON, lockDir, signal: stop.signal, flowDef, env: { FACTORY_PR_REVIEW_LOCK_SEC: "60", AREA_LOCK_POLL_MS: "50" } });
        running = p;
        const end = Date.now() + 10_000;
        while (!existsSync(join(home, "area-wait.json"))) {
          if (Date.now() > end) throw new Error("the step never waited");
          await new Promise((res) => setTimeout(res, 10));
        }
        gh.setPrReviews([counted(1, 0)]);
        execFileSync(resolve("tools/area-lock"), ["release", "r-other", "@pr-review"], { env: lockEnv });
        const r = await p;
        expect(r.ok, r.stderr).toBe(true);
        expect(r.output).toContain("ALREADY_REVIEWED: yes");
        expect(statuses().map((x) => x.state)).toEqual(["failure"]);
      } finally {
        stop.abort();
        await Promise.allSettled([running]);
        rmSync(lockDir, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      }
    };
    it("read_pr waits for the lock, then sees the review another run posted: the final status, never pending", () => postWhileWaiting());
    it("a saved run of the older flow (only `info`) waits for the lock too, and never writes pending over the final status", () => {
      const old = structuredClone(flow());
      (old.steps.find((x) => x.id === "read_pr")! as { run: string }).run = 'node "$FACTORY_TOOLS/pr-review" info "{{run.dir}}"';
      return postWhileWaiting(old);
    });
    it("info alone does not print ALREADY_REVIEWED with the status set later: only the locked step does", async () => {
      view();
      gh.setPrReviews([counted(1, 0)]);
      const old = structuredClone(flow());
      (old.steps.find((x) => x.id === "read_pr")! as { run: string }).run = 'FACTORY_PR_REVIEW_STATUS_START=1 node "$FACTORY_TOOLS/pr-review" info "{{run.dir}}"';
      const r = await step("read_pr", { vars: ON, flowDef: old });
      expect(r.ok, r.stderr).toBe(true);
      expect(r.output).not.toContain("ALREADY_REVIEWED");
      expect(statuses()).toEqual([]);
    });
    it("read_pr fails when the final status of an already reviewed head cannot be set", async () => {
      view();
      gh.setPrReviews([counted(0, 1)]);
      process.env.FAKE_GH_FAIL_API = "status";
      expect((await step("read_pr", { vars: ON })).exitCode).toBe(1);
    });
    it("a saved run of the older flow releases @pr-review when the final status of an already reviewed head cannot be set", async () => {
      view();
      gh.setPrReviews([counted(0, 1)]);
      process.env.FAKE_GH_FAIL_API = "status";
      const lockDir = mkdtempSync(join(tmpdir(), "pr-review-locks-"));
      try {
        // A running run: area-lock drops the locks of runs that are finished, so the test could not fail without this.
        put("run.json", { status: "running" });
        const old = structuredClone(flow());
        (old.steps.find((x) => x.id === "read_pr")! as { run: string }).run = 'node "$FACTORY_TOOLS/pr-review" info "{{run.dir}}"';
        const r = await step("read_pr", { vars: ON, flowDef: old, lockDir });
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("could not set the commit status of the earlier review");
        const listed = execFileSync(resolve("tools/area-lock"), ["list"], { env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" }, encoding: "utf8" });
        expect(listed).not.toContain("r-1");
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
    });
    it("read_pr fails when the lock @pr-review cannot be released, also for an already reviewed head", async () => {
      const tools = mkdtempSync(join(tmpdir(), "pr-review-tools-"));
      try {
        symlinkSync(resolve("tools/pr-review"), join(tools, "pr-review"));
        const fake = join(tools, "area-lock");
        writeFileSync(fake, '#!/bin/sh\ncase "$1" in acquire) echo "LOCKED: @pr-review"; exit 0 ;; *) echo "area-lock: cannot write" >&2; exit 2 ;; esac\n');
        chmodSync(fake, 0o755);
        view();
        gh.setPrReviews([]);
        const first = await step("read_pr", { vars: ON, env: { FACTORY_TOOLS: tools } });
        expect(first.exitCode).toBe(1);
        expect(first.output).toContain("could not release the lock @pr-review");
        expect(statuses().map((s) => s.state)).toEqual(["pending"]);
        gh.setPrReviews([counted(1, 0)]);
        const second = await step("read_pr", { vars: ON, env: { FACTORY_TOOLS: tools } });
        expect(second.exitCode).toBe(1);
        expect(second.output).toContain("could not release the lock @pr-review");
      } finally {
        rmSync(tools, { recursive: true, force: true });
      }
    });

    it("post_review posts, then sets failure with the link of the review", async () => {
      plant();
      const r = await step("post_review", { vars: ON });
      expect(r.ok, r.stderr).toBe(true);
      const [s] = statuses();
      expect(statuses()).toHaveLength(1);
      expect(s).toMatchObject({ sha: HEAD, state: "failure", description: "1 open finding of severity high or worse" });
      expect(s!.target_url).toMatch(/^https:\/\/github\.com\/owner\/repo\/pull\/7#pullrequestreview-/);
      const log = gh.ghLog();
      expect(log.lastIndexOf("--- pr review:")).toBeLessThan(log.lastIndexOf("--- commit status"));
      expect(JSON.parse(readFileSync(join(home, "posted.json"), "utf8")).counts).toEqual({ critical: 0, high: 1, medium: 0, low: 0 });
    });
    it("post_review sets success when only a lower finding is confirmed", async () => {
      put("pr.json", { number: 7, head: HEAD, base: "main" });
      put("review.json", { findings: [finding("F1", { severity: "low" })] });
      put("verified.json", { confirmed: [{ finding: "F1", reason: "r" }], dropped: [] });
      put("changed-lines.json", { "src/a.ts": [3] });
      expect((await step("post_review", { vars: ON })).ok).toBe(true);
      expect(statuses()).toMatchObject([{ state: "success", description: "No open findings of severity high or worse; 1 lower" }]);
    });
    it("post_review fails when the status cannot be set; the rerun sets it from the stored counts and posts no second review", async () => {
      plant();
      process.env.FAKE_GH_FAIL_API = "status";
      const r = await step("post_review", { vars: ON });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("the review is posted, but the commit status could not be set");
      expect(posts()).toBe(1);
      delete process.env.FAKE_GH_FAIL_API;
      // the unpublished findings are not looked at: the receipt has the counts of the review that was posted
      put("verified.json", { confirmed: [], dropped: [{ finding: "F1", reason: "r" }, { finding: "F2", reason: "r" }] });
      expect((await step("post_review", { vars: ON })).ok).toBe(true);
      expect(posts()).toBe(1);
      expect(statuses().map((s) => s.state)).toEqual(["failure"]);
    });
    it("post_review ignores stored counts that are not sound and reads the review on GitHub", async () => {
      plant();
      put("posted.json", { head: HEAD, url: "", counts: { critical: 0, high: "0", medium: 0, low: -1 } });
      gh.setPrReviews([counted(2, 0)]);
      expect((await step("post_review", { vars: ON })).ok).toBe(true);
      expect(statuses().map((s) => s.description)).toEqual(["2 open findings of severity high or worse"]);
      expect(posts()).toBe(0);
    });
    it("post_review sets no success for a receipt whose counts are not sound and cannot be found", async () => {
      plant();
      put("posted.json", { head: HEAD, url: "", counts: { high: 0 } });
      const r = await step("post_review", { vars: ON });
      expect(r.output).toContain("no finding counts");
      expect(statuses()).toEqual([]);
    });
    it("post_review uses the counts of the review already on GitHub, not its own findings", async () => {
      plant();
      gh.setPrReviews([counted(0, 3)]);
      expect((await step("post_review", { vars: ON })).ok).toBe(true);
      expect(posts()).toBe(0);
      expect(statuses().map((s) => s.description)).toEqual(["No open findings of severity high or worse; 3 lower"]);
    });

    describe("status_error", () => {
      it("sets error when the receipt says pending or intent, and records it", async () => {
        put("pr.json", { number: 7, head: HEAD, base: "main" });
        for (const state of ["pending", "intent"]) {
          put("status.json", { head: HEAD, state, target: "pending" });
          const r = await step("status_error", { vars: ON });
          expect(r.ok, r.output).toBe(true);
          expect(receipt().state).toBe("error");
        }
        expect(statuses().map((s) => s.state)).toEqual(["error", "error"]);
      });
      it("changes nothing without a receipt, for a final one, or for another head", async () => {
        put("pr.json", { number: 7, head: HEAD, base: "main" });
        expect((await step("status_error", { vars: ON })).output).toContain("nothing changed");
        put("status.json", { head: HEAD, state: "success" });
        expect((await step("status_error", { vars: ON })).ok).toBe(true);
        put("status.json", { head: OTHER, state: "pending" });
        expect((await step("status_error", { vars: ON })).ok).toBe(true);
        expect(statuses()).toEqual([]);
      });
      it("sets the final status again, not error, when a completed review exists", async () => {
        put("pr.json", { number: 7, head: HEAD, base: "main" });
        put("status.json", { head: HEAD, state: "intent", target: "failure" });
        gh.setPrReviews([counted(1, 0)]);
        const r = await step("status_error", { vars: ON });
        expect(r.ok).toBe(true);
        expect(statuses().map((s) => s.state)).toEqual(["failure"]);
        expect(posts()).toBe(0);
      });
      it("fails when the error status cannot be set", async () => {
        put("pr.json", { number: 7, head: HEAD, base: "main" });
        put("status.json", { head: HEAD, state: "pending" });
        process.env.FAKE_GH_FAIL_API = "status";
        expect((await step("status_error", { vars: ON })).exitCode).toBe(1);
      });
      it("keeps the intent when the receipt write after a status that landed fails, and recovery then sets error", async () => {
        view();
        // The status call succeeds; the next receipt write (status.json.tmp) hits a folder and fails. The intent must survive.
        process.env.FAKE_GH_BREAK_TMP = join(home, "status.json.tmp");
        try {
          const r = await step("read_pr", { vars: ON });
          expect(r.output).toContain("could not set the commit status to pending");
          expect(statuses().map((s) => s.state)).toEqual(["pending"]);
          expect(receipt()).toEqual({ head: HEAD, state: "intent", target: "pending" });
        } finally {
          delete process.env.FAKE_GH_BREAK_TMP;
        }
        // the folder is removed, then recovery reads the intent and sets error
        rmSync(join(home, "status.json.tmp"), { recursive: true, force: true });
        const rec = await step("status_error", { vars: ON });
        expect(rec.ok, rec.output).toBe(true);
        expect(statuses().map((s) => s.state)).toEqual(["pending", "error"]);
        expect(receipt().state).toBe("error");
      });
    });
  });

  describe("post_review", () => {
    it("posts exactly one review, with the marker, and writes the receipt", async () => {
      plant();
      const r = await step("post_review");
      expect(r.ok, r.stderr).toBe(true);
      expect(posts()).toBe(1);
      const posted = gh.postedReviews().at(-1)!;
      expect(posted.commit_id).toBe(HEAD);
      expect(posted.comments.map((c) => `${c.path}:${c.line}`)).toEqual(["src/a.ts:3"]);
      expect(posted.body).toContain(reviewMarker("r-1", HEAD));
      expect(r.runFiles).toEqual(expect.arrayContaining(["posted.json", "posting.json"]));
      // the second run: the receipt stops it
      expect((await step("post_review")).ok).toBe(true);
      expect(posts()).toBe(1);
    });
    it("posts a short review that says so when nothing is confirmed", async () => {
      plant(home, []);
      expect((await step("post_review")).ok).toBe(true);
      expect(gh.postedReviews().at(-1)!.body).toContain("no confirmed findings");
    });
    it("posts nothing when a trusted marker is on GitHub, and posts when the marker is forged", async () => {
      plant();
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "someone-else" }, { body: reviewMarker("r-0", HEAD), commitId: OTHER, login: "foundry-owner" }]);
      expect((await step("post_review")).ok).toBe(true);
      expect(posts()).toBe(1);
      rmSync(join(home, "posted.json"));
      rmSync(join(home, "posting.json"));
      const r = await step("post_review");
      expect(r.ok).toBe(true);
      expect(r.output).toContain("has a review of the Foundry already");
      expect(posts()).toBe(1);
    });
    it("fails and posts nothing when neither the login nor the own reviews can be read", async () => {
      plant();
      process.env.FAKE_GH_NO_USER = "1";
      process.env.FAKE_GH_FAIL_API = "own-reviews";
      const r = await step("post_review");
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("nothing was posted");
      expect(posts()).toBe(0);
    });
    it("fails when the post is rejected, and a rerun does not post until a person looks", async () => {
      plant();
      process.env.FAKE_GH_FAIL_API = "review";
      expect((await step("post_review")).exitCode).toBe(1);
      expect(existsSync(join(home, "posting.json"))).toBe(true);
      expect(existsSync(join(home, "posted.json"))).toBe(false);
      delete process.env.FAKE_GH_FAIL_API;
      const again = await step("post_review");
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toContain("may or may not have arrived");
      expect(posts()).toBe(0);
    });
    it("finds a review whose answer was lost on the rerun, and posts it once", async () => {
      plant();
      process.env.FAKE_GH_FAIL_API = "review-lost";
      expect((await step("post_review")).exitCode).toBe(1);
      expect(posts()).toBe(1);
      delete process.env.FAKE_GH_FAIL_API;
      expect((await step("post_review")).ok).toBe(true);
      expect(posts()).toBe(1);
    });
    it("fails when the receipt cannot be written, and the rerun finds the review on GitHub", async () => {
      plant();
      mkdirSync(join(home, "posted.json"));
      const r = await step("post_review");
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("receipt could not be written");
      expect(posts()).toBe(1);
      expect((await step("post_review")).ok).toBe(true);
      expect(posts()).toBe(1);
    });
    it("fails without posting when the lock is held by another run", async () => {
      plant();
      const lockDir = mkdtempSync(join(tmpdir(), "pr-review-locks-"));
      const other = mkdtempSync(join(tmpdir(), "pr-review-other-"));
      try {
        put("run.json", { status: "running" }, other);
        execFileSync(resolve("tools/area-lock"), ["acquire", "r-other", other, "@pr-review", "--wait-sec", "0"], { env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app" } });
        const r = await step("post_review", { lockDir, env: { FACTORY_PR_REVIEW_LOCK_SEC: "0" } });
        expect(r.exitCode).toBe(1);
        expect(r.output).toContain("could not get the lock");
        expect(posts()).toBe(0);
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      }
    });
    it("posts once when two runs post at the same moment", async () => {
      const lockDir = mkdtempSync(join(tmpdir(), "pr-review-locks-"));
      const second = mkdtempSync(join(tmpdir(), "pr-review-second-"));
      try {
        plant();
        plant(second);
        put("run.json", { status: "running" });
        put("run.json", { status: "running" }, second);
        const env = { FACTORY_PR_REVIEW_LOCK_SEC: "60", AREA_LOCK_POLL_MS: "50" };
        const [a, b] = await Promise.all([
          step("post_review", { lockDir, runId: "r-1", env }),
          step("post_review", { lockDir, runId: "r-2", dir: second, env }),
        ]);
        expect([a.ok, b.ok]).toEqual([true, true]);
        expect(posts()).toBe(1);
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
        rmSync(second, { recursive: true, force: true });
      }
    });

    describe("resolving the fixed comments of the Foundry", () => {
      const reviewed = { body: reviewMarker("r-0", OTHER), commitId: OTHER, login: "foundry-owner", id: 11 };
      const ours = (id: string, o: Record<string, unknown> = {}) => fakeThread(id, { reviewId: 11, ...o });
      /** The comments offered at the start (C1 → T1, C2 → T2), the claims of the review and the confirmations of verify. */
      function plantFixed(o: { claimed?: string[]; confirmed?: string[]; threads?: string[] } = {}) {
        plant();
        const threads = o.threads ?? ["T1", "T2"];
        put("threads.json", { comments: threads.map((t, i) => ({ id: `C${i + 1}`, thread: t, path: "src/a.ts", line: 3, outdated: false, text: "t" })) });
        const claim = (ids: string[]) => ids.map((comment) => ({ comment, reason: "r" }));
        put("review.json", { findings: [finding("F1"), finding("F2", { refs: ["src/a.ts:99"] })], fixed: claim(o.claimed ?? ["C1"]) });
        put("verified.json", { confirmed: [{ finding: "F1", reason: "r" }], dropped: [{ finding: "F2", reason: "r" }], fixed: claim(o.confirmed ?? ["C1"]) });
      }
      beforeEach(() => {
        view();
        gh.setPrReviews([reviewed]);
      });
      const resolvedFile = () => JSON.parse(readFileSync(join(home, "resolved.json"), "utf8")) as { head: string; threads: string[] };

      it("resolves a thread that both agents call fixed, after the review is posted", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1"), ours("T2")]);
        const r = await step("post_review");
        expect(r.ok, r.stderr).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual(["T1"]);
        expect(gh.prThreads().map((t) => t.isResolved)).toEqual([true, false]);
        expect(resolvedFile()).toEqual({ head: HEAD, threads: ["T1"], outcomes: [] }); // the comment has no kind marker: no outcome
        expect(r.output).toContain("Resolved 1 fixed comments");
      });
      it("does not resolve a claim that only the review made", async () => {
        plantFixed({ claimed: ["C1", "C2"], confirmed: ["C1"] });
        gh.setPrThreads([ours("T1"), ours("T2")]);
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual(["T1"]);
      });
      it("never resolves a person's thread or a thread with a reply, even when both agents name it", async () => {
        plantFixed({ claimed: ["C1", "C2"], confirmed: ["C1", "C2"] });
        gh.setPrThreads([ours("T1", { author: "alice" }), ours("T2", { comments: 2 })]);
        const r = await step("post_review");
        expect(r.ok, r.stderr).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual([]);
      });
      it("never resolves a thread of a review that is not ours", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1", { reviewId: 99 }), ours("T2")]);
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual([]);
      });
      it("asks nothing about threads when no comment is called fixed", async () => {
        plantFixed({ claimed: [], confirmed: [] });
        gh.setPrThreads([ours("T1")]);
        const log = gh.ghLog().length;
        expect((await step("post_review")).ok).toBe(true);
        expect(gh.ghLog().slice(log)).not.toContain("reviewThreads");
        expect(resolves()).toEqual([]);
      });
      it("skips the resolving and says so when the pull request has a new head", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        view({ headRefOid: OTHER });
        const r = await step("post_review");
        expect(r.ok, r.stderr).toBe(true);
        expect(posts()).toBe(1);
        expect(r.output).toContain("has a new head");
        expect(resolves()).toEqual([]);
      });
      it("stops between two resolutions when a push comes, and leaves the rest open", async () => {
        plantFixed({ claimed: ["C1", "C2"], confirmed: ["C1", "C2"] });
        gh.setPrThreads([ours("T1"), ours("T2")]);
        process.env.FAKE_GH_HEAD_AFTER_RESOLVE = OTHER;
        const r = await step("post_review");
        expect(r.ok, r.stderr).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual(["T1"]);
        expect(r.output).toContain("Resolving was stopped");
        expect(gh.prThreads().map((t) => t.isResolved)).toEqual([true, false]);
      });
      it("fails after the post when the threads cannot be read, and the rerun resolves without posting again", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        process.env.FAKE_GH_FAIL_API = "threads";
        const r = await step("post_review");
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("the review was posted");
        expect(r.stderr).toContain("review threads could not be read");
        expect(posts()).toBe(1);
        expect(resolves()).toEqual([]);
        delete process.env.FAKE_GH_FAIL_API;
        expect((await step("post_review")).ok).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual(["T1"]);
      });
      it("fails after the post when the head cannot be read, and the rerun resolves", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        const viewFile = join(gh.tmp, "gh.log.pr-view.json");
        const saved = readFileSync(viewFile, "utf8");
        rmSync(viewFile);
        try {
          const r = await step("post_review");
          expect(r.exitCode).toBe(1);
          expect(r.stderr).toContain("the head of pull request #7 could not be read");
          expect(posts()).toBe(1);
          expect(resolves()).toEqual([]);
        } finally {
          writeFileSync(viewFile, saved);
        }
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual(["T1"]);
        expect(posts()).toBe(1);
      });
      it("reads the thread again before the change: a reply that came meanwhile keeps it open", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        process.env.FAKE_GH_REPLY_AFTER_READ = "T1";
        const r = await step("post_review");
        expect(r.ok, r.stderr).toBe(true);
        expect(resolves()).toEqual([]);
        expect(r.output).toContain("Not resolved");
      });
      it("fails after the post when a resolve fails, and the rerun resolves without posting again", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        process.env.FAKE_GH_FAIL_API = "resolve";
        const r = await step("post_review");
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("the review was posted");
        expect(r.stderr).toContain("1 of 1 fixed comments could not be resolved");
        expect(posts()).toBe(1);
        delete process.env.FAKE_GH_FAIL_API;
        const again = await step("post_review");
        expect(again.ok, again.stderr).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual(["T1"]);
      });
      it("resolves the threads one after the other, and the rerun resolves only those that are left", async () => {
        plantFixed({ claimed: ["C1", "C2"], confirmed: ["C1", "C2"] });
        gh.setPrThreads([ours("T1"), ours("T2")]);
        process.env.FAKE_GH_FAIL_API = "resolve-after-one";
        const r = await step("post_review");
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("1 of 2 fixed comments could not be resolved");
        expect(resolves()).toEqual(["T1"]);
        expect(resolvedFile().threads).toEqual(["T1"]);
        delete process.env.FAKE_GH_FAIL_API;
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual(["T1", "T2"]);
        expect(posts()).toBe(1);
      });
      it("does not resolve a thread twice when the answer of GitHub was lost", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        process.env.FAKE_GH_LOSE_RESPONSE = "resolve";
        expect((await step("post_review")).exitCode).toBe(1);
        expect(gh.prThreads()[0]!.isResolved).toBe(true);
        delete process.env.FAKE_GH_LOSE_RESPONSE;
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual(["T1"]);
        expect(posts()).toBe(1);
      });
      it("reports a receipt that cannot be written, and the rerun does not post or resolve again", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        mkdirSync(join(home, "resolved.json"));
        const r = await step("post_review");
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("could not be resolved");
        expect(posts()).toBe(1);
        rmSync(join(home, "resolved.json"), { recursive: true });
        expect((await step("post_review")).ok).toBe(true);
        expect(posts()).toBe(1);
        expect(resolves()).toEqual(["T1"]);
      });
      it("does not resolve a thread that the receipt has already", async () => {
        plantFixed();
        gh.setPrThreads([ours("T1")]);
        put("resolved.json", { head: HEAD, threads: ["T1"] });
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual([]);
      });
      it("refuses a thread id that is not plain before it reaches gh", async () => {
        plantFixed({ threads: ["T1; rm -rf x", "T2"] });
        gh.setPrThreads([ours("T2")]);
        expect((await step("post_review")).ok).toBe(true);
        expect(resolves()).toEqual([]);
      });
    });
  });

  describe("with a GitHub App token (no gh api user, #1835)", () => {
    const APP = "foundry-app[bot]";
    const appReview = (id: number, head = OTHER, login = APP) => ({ body: reviewMarker("r-0", head), commitId: head, login, id });
    const comments = () => (JSON.parse(readFileSync(join(home, "threads.json"), "utf8")) as { comments: { id: string; thread: string }[] }).comments;
    beforeEach(() => {
      process.env.FAKE_GH_NO_USER = "1";
      process.env.FAKE_GH_LOGIN = APP;
      view();
    });

    it("posts once, and finds its own review on GitHub when the receipts are gone", async () => {
      plant();
      const first = await step("post_review");
      expect(first.ok, first.stderr).toBe(true);
      expect(posts()).toBe(1);
      rmSync(join(home, "posted.json"));
      rmSync(join(home, "posting.json"));
      const again = await step("post_review");
      expect(again.ok, again.stderr).toBe(true);
      expect(again.output).toContain("has a review of the Foundry already");
      expect(posts()).toBe(1);
    });
    it("says ALREADY_REVIEWED for a marked review of the App, and not for the same marker by someone else", async () => {
      gh.setPrReviews([appReview(5, HEAD, "someone-else")]);
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
      gh.setPrReviews([appReview(5, HEAD)]);
      expect((await step("read_pr")).output).toContain("ALREADY_REVIEWED: yes");
    });
    it("writes the commits the App reviewed and offers only its own open comment", async () => {
      gh.setPrReviews([appReview(13)]);
      gh.setPrThreads([fakeThread("T1", { reviewId: 13, author: "foundry-app", mine: true }), fakeThread("T2", { reviewId: 13, author: "alice", mine: false })]);
      const r = await step("read_pr");
      expect(r.ok, r.stderr).toBe(true);
      expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8")).reviewed).toEqual([OTHER]);
      expect(comments().map((c) => [c.id, c.thread])).toEqual([["C1", "T1"]]);
    });
    it("resolves its own fixed comment after posting", async () => {
      plant();
      put("threads.json", { comments: [{ id: "C1", thread: "T1", path: "src/a.ts", line: 3, outdated: false, text: "t" }] });
      put("review.json", { findings: [finding("F1")], fixed: [{ comment: "C1", reason: "r" }] });
      put("verified.json", { confirmed: [{ finding: "F1", reason: "r" }], dropped: [], fixed: [{ comment: "C1", reason: "r" }] });
      gh.setPrReviews([appReview(13)]);
      gh.setPrThreads([fakeThread("T1", { reviewId: 13, author: "foundry-app", mine: true })]);
      const r = await step("post_review");
      expect(r.ok, r.stderr).toBe(true);
      expect(posts()).toBe(1);
      expect(resolves()).toEqual(["T1"]);
    });
    it("fails and posts nothing when GitHub cannot say which reviews are its own", async () => {
      plant();
      process.env.FAKE_GH_FAIL_API = "own-reviews";
      const r = await step("post_review");
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("nothing was posted");
      expect(posts()).toBe(0);
    });
    describe("the merge check", () => {
      const ON = { review_status: "high" };
      let sbase = 0;
      beforeEach(() => {
        sbase = gh.commitStatuses().length;
      });
      const statuses = () => gh.commitStatuses().slice(sbase);
      const counted = (high: number) => ({ body: `x\n\n${countsMarker({ critical: 0, high, medium: 0, low: 0 })}\n${reviewMarker("r-0", HEAD)}`, commitId: HEAD, login: APP });

      it("recovers the counts of the App's review for a receipt without counts, and posts no second review", async () => {
        plant();
        put("posted.json", { head: HEAD, url: "" });
        gh.setPrReviews([counted(2)]);
        const r = await step("post_review", { vars: ON });
        expect(r.ok, r.stderr).toBe(true);
        expect(posts()).toBe(0);
        expect(statuses().map((s) => s.state)).toEqual(["failure"]);
      });
      it("sets the final status, not error, for a pending status with a completed App review", async () => {
        put("pr.json", { number: 7, head: HEAD, base: "main" });
        put("status.json", { head: HEAD, state: "intent", target: "failure" });
        gh.setPrReviews([counted(1)]);
        const r = await step("status_error", { vars: ON });
        expect(r.ok, r.output).toBe(true);
        expect(statuses().map((s) => s.state)).toEqual(["failure"]);
        expect(posts()).toBe(0);
      });
    });
  });
});

describe("on a plugin code platform (#1891)", () => {
  it("refuses info, post and both status commands on a platform, and nothing else", () => {
    for (const cmd of ["info", "post", "status"]) expect(pluginPlatformRefusal("fake", cmd), cmd).toBe("pr-review is not available on code platform fake yet");
    expect(pluginPlatformRefusal("fake", "status")).toBe("pr-review is not available on code platform fake yet");
    for (const cmd of ["validate", "ref", "diff", "rules", "check", undefined]) expect(pluginPlatformRefusal("fake", cmd), String(cmd)).toBeUndefined();
  });

  it("allows every command when no platform is set, and refuses a value that is not a platform name", () => {
    for (const cmd of ["info", "post", "status"]) expect(pluginPlatformRefusal("", cmd), cmd).toBeUndefined();
    expect(pluginPlatformRefusal("Bad Name", "info")).toBe("FACTORY_CODE_PLATFORM is not the name of a code platform");
    expect(pluginPlatformRefusal("Bad Name", "diff")).toBeUndefined();
  });

  it("wires the refusal into the tool: a bounded process run exits 1 before any gh call", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pr-review-platform-"));
    try {
      const ghLog = join(tmp, "gh.log");
      const fakeGh = join(tmp, "gh");
      writeFileSync(fakeGh, `#!/bin/sh\necho "$@" >> "${ghLog}"\n`);
      chmodSync(fakeGh, 0o755);
      const r = spawnSync("node", [resolve("tools/pr-review"), "info", join(tmp, "run")], {
        cwd: tmp,
        env: { ...process.env, FACTORY_GH_BIN: fakeGh, FACTORY_CODE_PLATFORM: "fake", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_PR: "7", FACTORY_RUN_ID: "r-1" },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("pr-review: pr-review is not available on code platform fake yet");
      expect(existsSync(ghLog)).toBe(false);
      expect(existsSync(join(tmp, "run"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
