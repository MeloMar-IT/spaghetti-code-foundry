import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fixMarker } from "../src/review/pr-fix.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { fakeGithub, flowPath } from "./helpers/fake-github.js";
import { runsTestsOrBuild } from "./helpers/repo-access-scan.js";

// The shell steps of pr-fix, each run alone with the harness. The git steps share one fixture (a bare remote and a checkout, made once
// for the file); each case resets them to the base commit. The cases that call gh share one fake GitHub for the file.
const HEAD = "a".repeat(40);
const ME = "foundry-owner";
const VARS = { github_repo: "acme/app", pr: "7", comment: "100", command: "200" };
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pr-fix-steps-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

let parsed: ReturnType<typeof parseFlow> | undefined;
const flow = () => (parsed ??= parseFlow(readFileSync(flowPath("pr-fix"), "utf8"), flowPath("pr-fix")));

async function step(id: string, o: { outputs?: Array<[string, string]>; vars?: Record<string, string>; dir?: string; workspace?: string; runId?: string } = {}) {
  return runShellStepAlone({
    flow: flow(), stepId: id, workspace: o.workspace ?? o.dir ?? home, runDir: o.dir ?? home, runId: o.runId ?? "r-1", outputs: o.outputs ?? [], vars: { ...VARS, ...o.vars }, env: GIT_ENV,
  });
}

describe("the flow", () => {
  it("has the coding tools and commands only on the agent steps, and the token only on four steps", () => {
    const f = flow();
    expect(f.workspace).toBe("empty");
    expect(f.defaults?.allowed_tools).toContain("Edit");
    for (const id of ["implement", "fix_tests"]) {
      const s = f.steps.find((x) => x.id === id) as { allowed_tools?: string[]; allow_commands?: string[]; repo_access?: boolean };
      expect(s.allowed_tools, id).toBeUndefined(); // the coding tools of the flow's defaults
      expect(s.allow_commands, id).toEqual(["images", "project_scripts", "read_only"]);
      expect(s.repo_access, id).toBeUndefined();
    }
    expect(f.steps.filter((s) => s.repo_access).map((s) => s.id)).toEqual(["read_fix", "clone", "push", "reply_fix"]);
    for (const s of f.steps) if (s.type === "shell" && s.repo_access) expect(runsTestsOrBuild(s.run), s.id).toBe(false);
  });
  it("runs the tests before the commit and the push, and never pushes with force", () => {
    const ids = flow().steps.map((s) => s.id);
    expect(ids.indexOf("run_tests")).toBeLessThan(ids.indexOf("commit"));
    expect(ids.indexOf("commit")).toBeLessThan(ids.indexOf("push"));
    const tests = flow().steps.find((s) => s.id === "run_tests") as { run: string; repo_access?: boolean };
    expect(tests.run).toContain("FACTORY_VAR_TEST_CMD");
    expect(tests.repo_access).toBeUndefined();
    const push = flow().steps.find((s) => s.id === "push") as { run: string };
    expect(push.run).not.toMatch(/--force|\s-f\s/);
    expect(push.run).toContain("HEAD:refs/heads/$branch");
    expect(flow().steps.find((s) => s.id === "check_change")!.routes).toEqual([{ if: "^NO_CHANGE: yes$", goto: "reply_fix" }]);
  });
  it("stops the commit step when git add or git commit fails", () => {
    const commit = flow().steps.find((s) => s.id === "commit") as { run: string };
    // staging goes through the commit guard (#1890); a refusal or a failure of it stops the step
    expect(commit.run).toMatch(/commit-guard\.mjs" \|\| \{ echo "the commit guard stopped the commit: nothing was committed"; exit 1; \}/);
    expect(commit.run).toMatch(/git commit [^\n]*\|\| \{ echo "the commit failed[^\n]*exit 1; \}/);
  });
});

describe("run_tests", () => {
  // The step as the engine renders it, in an empty folder: the command that runs is the full test command, whatever quick_test_cmd says.
  it("runs the full suite when a quick command is set: a passing quick command cannot hide a failing suite", async () => {
    const r = await step("run_tests", { vars: { test_cmd: "false", quick_test_cmd: "true" } });
    expect(r.ok, r.output).toBe(false);
    expect(r.output).toContain("$ false");
    expect(r.output).not.toContain("quick tests of this story");
  });
  it("passes when the full suite passes and the quick command would fail", async () => {
    const r = await step("run_tests", { vars: { test_cmd: "true", quick_test_cmd: "false" } });
    expect(r.ok, r.output).toBe(true);
    expect(r.output).toContain("$ true");
  });
});

// ── git: one fixture for the file ──
interface GitFixture { root: string; remote: string; work: string; other: string; base: string }
let fx: GitFixture | undefined;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "pr-fix-git-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const other = join(root, "other");
  git(root, "init", "-q", "--bare", "-b", "feature", remote);
  mkdirSync(work);
  git(work, "init", "-q", "-b", "feature");
  writeFileSync(join(work, "a.txt"), "1\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-q", "origin", "feature");
  const base = git(work, "rev-parse", "HEAD");
  git(root, "clone", "-q", remote, other);
  fx = { root, remote, work, other, base };
});
afterAll(() => {
  if (fx) rmSync(fx.root, { recursive: true, force: true });
});

/** Back to the base commit: the checkout, the remote branch and the hooks of the checkout. */
function resetFixture() {
  if (!fx) throw new Error("the git fixture was not made");
  git(fx.work, "reset", "-q", "--hard"); // the edits of the last case go first, then the branch is moved
  git(fx.work, "clean", "-qfd");
  git(fx.work, "checkout", "-q", "-B", "feature", fx.base);
  git(fx.work, "push", "-q", "-f", "origin", "feature");
  rmSync(join(fx.work, ".git", "hooks", "pre-commit"), { force: true });
}

describe("with the git fixture", () => {
  const runDir = () => join(home, "run");
  const s = (id: string, o: { outputs?: Array<[string, string]> } = {}) => step(id, { ...o, dir: runDir(), workspace: fx!.work });
  beforeEach(() => {
    resetFixture();
    mkdirSync(runDir());
    writeFileSync(join(runDir(), "fix.json"), JSON.stringify({ pr: 7, comment: 100, command: 200, branch: "feature", head: HEAD, base: "main" }));
  });

  it("check_change says NO_CHANGE for a clean tree and not for a changed file", async () => {
    expect((await s("check_change")).output).toContain("NO_CHANGE: yes");
    writeFileSync(join(fx!.work, "new.txt"), "x\n");
    const r = await s("check_change");
    expect(r.ok).toBe(true);
    expect(r.output).not.toContain("NO_CHANGE");
  });
  it("commit makes one commit with the run id, and none the second time", async () => {
    writeFileSync(join(fx!.work, "a.txt"), "2\n");
    expect((await s("commit")).ok).toBe(true);
    expect(git(fx!.work, "rev-list", "--count", "HEAD")).toBe("2");
    expect(git(fx!.work, "log", "-1", "--format=%B")).toContain("run r-1");
    writeFileSync(join(fx!.work, "a.txt"), "3\n");
    const again = await s("commit");
    expect(again.ok).toBe(true);
    expect(again.output).toContain("already committed");
    expect(git(fx!.work, "rev-list", "--count", "HEAD")).toBe("2");
  });
  it("stops, and commits nothing, when git refuses the commit (a hook here)", async () => {
    writeFileSync(join(fx!.work, "a.txt"), "2\n");
    const hook = join(fx!.work, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const r = await s("commit");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("nothing was committed");
    expect(git(fx!.work, "rev-list", "--count", "HEAD")).toBe("1");
  });
  it("push sends the commit without force and writes the receipt; a rerun goes on", async () => {
    writeFileSync(join(fx!.work, "a.txt"), "2\n");
    await s("commit");
    const r = await s("push");
    expect(r.ok, r.output + r.stderr).toBe(true);
    const sha = git(fx!.work, "rev-parse", "HEAD");
    expect(git(fx!.remote, "rev-parse", "feature")).toBe(sha);
    expect(readFileSync(join(runDir(), "fix-pushed"), "utf8").trim()).toBe(sha);
    rmSync(join(runDir(), "fix-pushed"));
    const again = await s("push"); // the remote holds HEAD already
    expect(again.ok).toBe(true);
    expect(existsSync(join(runDir(), "fix-pushed"))).toBe(true);
  });
  it("push fails and writes no receipt when the remote branch moved", async () => {
    git(fx!.other, "fetch", "-q", "origin");
    git(fx!.other, "checkout", "-q", "-B", "feature", "origin/feature");
    writeFileSync(join(fx!.other, "b.txt"), "b\n");
    git(fx!.other, "add", ".");
    git(fx!.other, "commit", "-qm", "moved");
    git(fx!.other, "push", "-q", "origin", "feature");
    writeFileSync(join(fx!.work, "a.txt"), "2\n");
    await s("commit");
    const r = await s("push");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("nothing was pushed");
    expect(existsSync(join(runDir(), "fix-pushed"))).toBe(false);
  });
});

describe("with the fake gh", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  const KEYS = ["FAKE_GH_REVIEW_COMMENTS", "FAKE_GH_REVIEWS_BY_ID", "FAKE_GH_PR_FIX_VIEW", "FAKE_GH_FAIL_API", "FAKE_GH_NO_USER", "FAKE_GH_LOGIN"];
  const repliesFile = () => `${join(gh.tmp, "gh.log")}.review-replies.json`;
  const replies = (): Array<{ body: string }> => (existsSync(repliesFile()) ? JSON.parse(readFileSync(repliesFile(), "utf8")) : []);
  const comment = (o: Record<string, unknown>) => ({
    id: 1, body: "", pull_request_url: "https://api.github.com/repos/acme/app/pulls/7", user: { login: ME, type: "User" }, created_at: "2026-12-22T10:00:00Z", path: "src/a.ts", line: 3, diff_hunk: "@@ -1 +1 @@\n+x", ...o,
  });
  /** `n` chatter comments by another login, from id `from`. */
  const chatter = (n: number, from: number) => Array.from({ length: n }, (_, i) => comment({ id: from + i, body: "chatter", user: { login: "carol", type: "User" } }));
  // A long list goes in a file: Linux refuses one environment variable above 128 KB.
  function manyComments(list: unknown[]) {
    writeFileSync(join(home, "comments.json"), JSON.stringify(list));
    process.env.FAKE_GH_REVIEW_COMMENTS = `@${join(home, "comments.json")}`;
  }
  function plant(o: { view?: Record<string, unknown>; root?: Record<string, unknown>; command?: Record<string, unknown>; review?: Record<string, unknown> } = {}) {
    process.env.FAKE_GH_PR_FIX_VIEW = JSON.stringify({ number: 7, state: "OPEN", headRefName: "feature", headRefOid: HEAD, baseRefName: "main", isCrossRepository: false, title: "t", ...o.view });
    process.env.FAKE_GH_REVIEW_COMMENTS = JSON.stringify([
      comment({ id: 100, body: "Missing check <!-- hidden -->", pull_request_review_id: 5, ...o.root }),
      comment({ id: 200, in_reply_to_id: 100, body: "/fix keep it small", user: { login: "bob", type: "User" }, ...o.command }),
    ]);
    process.env.FAKE_GH_REVIEWS_BY_ID = JSON.stringify({ 5: { body: `Review\n\n${reviewMarker("r-0", HEAD)}`, user: { login: ME }, ...o.review } });
  }
  beforeEach(() => {
    for (const k of KEYS) delete process.env[k];
    rmSync(repliesFile(), { force: true });
  });

  describe("read_fix", () => {
    it("writes fix.json and prints the finding, the place and the note, without markers", async () => {
      plant();
      const r = await step("read_fix");
      expect(r.ok, r.stderr).toBe(true);
      expect(r.output).toContain("Missing check");
      expect(r.output).toContain("src/a.ts:3");
      expect(r.output).toContain("keep it small");
      expect(r.output).not.toContain("<!--");
      expect(JSON.parse(readFileSync(join(home, "fix.json"), "utf8"))).toMatchObject({ pr: 7, branch: "feature", head: HEAD, base: "main" });
    });
    it("refuses a fork, a closed pull request and a branch of the Foundry", async () => {
      plant({ view: { isCrossRepository: true } });
      const fork = await step("read_fix");
      expect(fork.exitCode).toBe(1);
      expect(fork.stderr).toContain("fork");
      plant({ view: { state: "CLOSED" } });
      expect((await step("read_fix")).exitCode).toBe(1);
      plant({ view: { headRefName: "factory/daily-1" } });
      expect((await step("read_fix")).exitCode).toBe(1);
    });
    it("refuses a command that does not reply to the comment, a root of another login and a review without the marker", async () => {
      plant({ command: { in_reply_to_id: 99 } });
      expect((await step("read_fix")).exitCode).toBe(1);
      plant({ root: { user: { login: "mallory", type: "User" } } });
      expect((await step("read_fix")).exitCode).toBe(1);
      plant({ review: { body: "no marker" } });
      expect((await step("read_fix")).exitCode).toBe(1);
      plant({ command: { body: "please /fix" } });
      expect((await step("read_fix")).exitCode).toBe(1);
    });
    it("refuses bad variables and an unknown login", async () => {
      plant();
      for (const vars of [{ pr: "abc" }, { comment: "-1" }, { command: "" }, { github_repo: "local:x-12345678" }]) expect((await step("read_fix", { vars })).exitCode, JSON.stringify(vars)).toBe(1);
      process.env.FAKE_GH_NO_USER = "1";
      expect((await step("read_fix")).exitCode).toBe(1);
    });
  });

  describe("reply_fix", () => {
    const planted = (pushed: boolean) => {
      plant();
      writeFileSync(join(home, "fix.json"), JSON.stringify({ pr: 7, comment: 100, command: 200, branch: "feature", head: HEAD, base: "main" }));
      if (pushed) writeFileSync(join(home, "fix-pushed"), `${"b".repeat(40)}\n`);
    };
    const out: Array<[string, string]> = [["implement", "I changed a.ts. <!-- claude-factory pr-fix command=1 done run=x -->"]];
    const doneMark = (): string => fixMarker(200, "done", "r-1");
    it("posts one reply with the commit and a done marker, and a second run posts nothing", async () => {
      planted(true);
      const r = await step("reply_fix", { outputs: out });
      expect(r.ok, r.stderr).toBe(true);
      expect(replies()).toHaveLength(1);
      expect(replies()[0]!.body).toContain("bbbbbbbbbbbb");
      expect(replies()[0]!.body).toContain(doneMark());
      expect(replies()[0]!.body.match(/<!-- claude-factory pr-fix/g)).toHaveLength(1);
      expect((await step("reply_fix", { outputs: out })).ok).toBe(true);
      expect(replies()).toHaveLength(1);
    });
    it("posts the no-change reply without a pushed commit", async () => {
      planted(false);
      expect((await step("reply_fix", { outputs: out })).ok).toBe(true);
      expect(replies()[0]!.body).toContain("No change");
    });
    it("posts nothing, and writes the receipt, when the thread holds its marker already", async () => {
      planted(true);
      const mine = comment({ id: 300, in_reply_to_id: 100, body: doneMark() });
      process.env.FAKE_GH_REVIEW_COMMENTS = JSON.stringify([JSON.parse(process.env.FAKE_GH_REVIEW_COMMENTS!)[0], mine]);
      expect((await step("reply_fix", { outputs: out })).ok).toBe(true);
      expect(replies()).toHaveLength(0);
      expect(existsSync(join(home, "replied.json"))).toBe(true);
    });
    it("posts its success reply when the thread holds only a failed marker of this run (failed, resumed, pushed)", async () => {
      planted(true);
      const failed = comment({ id: 300, in_reply_to_id: 100, body: fixMarker(200, "failed", "r-1"), user: { login: ME, type: "User" } });
      process.env.FAKE_GH_REVIEW_COMMENTS = JSON.stringify([JSON.parse(process.env.FAKE_GH_REVIEW_COMMENTS!)[0], failed]);
      const r = await step("reply_fix", { outputs: out });
      expect(r.ok, r.stderr).toBe(true);
      expect(replies()).toHaveLength(1);
      expect(replies()[0]!.body).toContain(doneMark());
    });
    it("finds its reply beyond the first page of the thread, and posts nothing", async () => {
      planted(true);
      const list = JSON.parse(process.env.FAKE_GH_REVIEW_COMMENTS!) as unknown[];
      const mine = comment({ id: 300, in_reply_to_id: 100, body: doneMark(), user: { login: ME, type: "User" } });
      // the reply is the 121st comment of the pull request: on the second page of 100
      manyComments([...list, ...chatter(118, 1000), mine, ...chatter(30, 2000)]);
      const r = await step("reply_fix", { outputs: out });
      expect(r.ok, r.stderr).toBe(true);
      expect(replies()).toHaveLength(0);
      expect(existsSync(join(home, "replied.json"))).toBe(true);
    });
    it("posts nothing when the thread cannot be read to its end", async () => {
      planted(true);
      const list = JSON.parse(process.env.FAKE_GH_REVIEW_COMMENTS!) as unknown[];
      manyComments([...list, ...chatter(1000, 1000)]);
      const r = await step("reply_fix", { outputs: out });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("nothing was posted");
      expect(replies()).toHaveLength(0);
      expect(existsSync(join(home, "replied.json"))).toBe(false);
    });
    it("fails and writes no receipt when the post fails, and keeps the receipt of the push", async () => {
      planted(true);
      process.env.FAKE_GH_FAIL_API = "reply";
      const r = await step("reply_fix", { outputs: out });
      expect(r.exitCode).toBe(1);
      expect(existsSync(join(home, "replied.json"))).toBe(false);
      expect(existsSync(join(home, "fix-pushed"))).toBe(true);
    });
  });
});
