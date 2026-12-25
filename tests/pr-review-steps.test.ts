import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { countsMarker, reviewMarker } from "../src/review/pull-request.js";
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
    it("read_pr fails when the final status of an already reviewed head cannot be set", async () => {
      view();
      gh.setPrReviews([counted(0, 1)]);
      process.env.FAKE_GH_FAIL_API = "status";
      expect((await step("read_pr", { vars: ON })).exitCode).toBe(1);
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
