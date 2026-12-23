import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { fakeGithub, flowPath } from "./helpers/fake-github.js";
import { runsTestsOrBuild } from "./helpers/repo-access-scan.js";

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

async function step(id: string, o: { outputs?: Array<[string, string]>; vars?: Record<string, string>; dir?: string; runId?: string; env?: Record<string, string>; lockDir?: string } = {}) {
  const dir = o.dir ?? home;
  return runShellStepAlone({
    flow: flow(), stepId: id, workspace: dir, runDir: dir, runId: o.runId ?? "r-1", outputs: o.outputs ?? [], vars: { ...VARS, ...o.vars },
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
    expect(f.steps.filter((s) => s.repo_access).map((s) => s.id)).toEqual(["read_pr", "clone", "post_review"]);
    for (const s of f.steps) if (s.type === "shell") expect(runsTestsOrBuild(s.run), s.id).toBe(false);
    // the only templates in the prompts: the two variables, the review answer, and the problems of the check
    const prompts = f.steps.filter((s) => s.type === "claude").map((s) => (s as { prompt: string }).prompt).join("\n");
    expect(prompts).not.toMatch(/\{\{(?!vars\.(?:pr|github_repo)\}\}|steps\.(?:review|check_verify)\.output\}\})/);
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

describe("diff", () => {
  // A small real repository: base on main, the pull request's head on top of it. Its folder is removed after each case.
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  function repoWith(change: (git: (...a: string[]) => void, write: (n: string, t: string) => void) => void) {
    const ws = mkdtempSync(join(tmpdir(), "pr-review-diff-"));
    dirs.push(ws);
    const repo = join(ws, "repo");
    mkdirSync(repo);
    const git = (...a: string[]) => void execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    const write = (n: string, t: string) => writeFileSync(join(repo, n), t);
    git("init", "-q", "-b", "main");
    write("keep.txt", "1\n2\n3\n");
    write("old name.txt", "a\nb\nc\nd\ne\nf\ng\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("update-ref", "refs/pr-review/base", "HEAD");
    change(git, write);
    git("add", "-A");
    git("commit", "-qm", "head");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    git("update-ref", "refs/pr-review/head", head);
    put("pr.json", { number: 7, head, base: "main" }, ws);
    return ws;
  }
  const tool = (ws: string) => execFileSync("node", [resolve("tools/pr-review"), "diff", ws], { cwd: ws, env: { ...process.env, FACTORY_RUN_ID: "r-1" }, encoding: "utf8" });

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
});

describe("with the fake gh", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let base = 0;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    for (const k of ["FAKE_GH_FAIL_API", "FAKE_GH_NO_USER", "FAKE_GH_LOGIN"]) delete process.env[k];
    gh.setPrReviews([]);
    base = gh.postedReviews().length;
  });
  /** The reviews posted since this case began. */
  const posts = () => gh.postedReviews().length - base;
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
      expect(JSON.parse(readFileSync(join(home, "pr.json"), "utf8"))).toEqual({ number: 7, head: HEAD, base: "main" });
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
    it("says ALREADY_REVIEWED for a trusted marker, and not for a forged one or an unknown login", async () => {
      view();
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "someone-else" }]);
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: OTHER, login: "foundry-owner" }]);
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
      gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "foundry-owner" }]);
      expect((await step("read_pr")).output).toContain("ALREADY_REVIEWED: yes");
      process.env.FAKE_GH_NO_USER = "1";
      expect((await step("read_pr")).output).not.toContain("ALREADY_REVIEWED");
    });
    it("refuses a head that moved since the run was queued for it, and reads the queued one", async () => {
      view();
      const moved = await step("read_pr", { vars: { pr_head: OTHER } });
      expect(moved.exitCode).toBe(1);
      expect(moved.stderr).toContain("new head");
      expect((await step("read_pr", { vars: { pr_head: HEAD } })).ok).toBe(true);
    });
    it("routes an already reviewed head to the end", () => {
      expect(flow().steps.find((x) => x.id === "read_pr")!.routes).toEqual([{ if: "^ALREADY_REVIEWED: yes$", goto: "end" }]);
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
    it("fails and posts nothing when the login cannot be read", async () => {
      plant();
      process.env.FAKE_GH_NO_USER = "1";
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
  });
});
