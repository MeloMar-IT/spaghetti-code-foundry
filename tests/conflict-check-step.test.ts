import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testGateEnv } from "../src/agents/run.js";
import { TOOLS_DIR } from "../src/engine/guards.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { FastImport } from "./helpers/fast-import.js";

// check_merge and check_merge_back: the work tree is checked after a conflict agent ended without a result.
// Real git in a temporary folder; no server, no agent. The flow's own script text is used.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);
const MARKED = "<<<<<<< HEAD\ndevelop\n=======\nfeature\n>>>>>>> feature/6-x\n";

describe("check_merge", () => {
  let tmp: string, work: string, runDir: string;
  // FACTORY_TOOLS: the step notes the repair for the reliability check with tools/risky-approval.mjs
  const env = { ...process.env, FACTORY_TOOLS: resolve("tools"), FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_MAIN_BRANCH: "main", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env });
  const out = (...a: string[]) => git(...a).stdout.trim();
  const check = (id = "check_merge") => spawnSync("sh", ["-c", script(id).replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env });
  const write = (f: string, text: string) => writeFileSync(join(work, f), text);
  /** develop and feature/6-x both changed `file`; the merge of the feature into develop is pending (conflicted). */
  const conflict = (file = "a.txt", into = "develop", from = "feature/6-x") => {
    git("checkout", "-q", "-b", from, "develop"); write(file, "feature\n"); git("add", "."); git("commit", "-qm", "feature");
    git("checkout", "-q", into); write(file, "develop\n"); git("add", "."); git("commit", "-qm", "develop work");
    writeFileSync(join(runDir, "develop-before"), out("rev-parse", "HEAD"));
    git("merge", "--no-ff", "--no-edit", from);
    expect(out("diff", "--name-only", "--diff-filter=U")).not.toBe("");
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "check-merge-"));
    work = join(tmp, "work"); runDir = join(tmp, "run");
    mkdirSync(work); mkdirSync(runDir);
    git("init", "-q", "-b", "develop");
    write("a.txt", "start\n"); write("b.txt", "b\n");
    git("add", "."); git("commit", "-qm", "start");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each(["finish_merge", "check_merge"])("passes a real conflict that conflict-pick (on the agent PATH) resolved, staged, through %s", (id) => {
    conflict();
    // The environment an agent step gives its Bash: tools/agent-bin first on the PATH. The tool is run by name, as the agent does.
    const agentEnv = { ...env, ...testGateEnv(process.env.PATH, runDir, join(tmp, "no-jdk")) };
    const sh = (cmd: string, ...a: string[]) => spawnSync("sh", ["-c", cmd, "agent-sh", ...a], { cwd: work, encoding: "utf8", env: agentEnv, timeout: 10_000 });
    const found = sh("command -v conflict-pick");
    expect(found.stdout.trim()).toBe(join(TOOLS_DIR, "agent-bin", "conflict-pick"));
    const list = sh('conflict-pick "$@"', "list", "a.txt");
    expect(list.status, list.stderr).toBe(0);
    const rev = /^revision ([0-9a-f]{16})$/m.exec(list.stdout)?.[1];
    expect(rev, list.stdout).toBeDefined();
    const pick = sh('conflict-pick "$@"', "a.txt", "all", "both", rev ?? "");
    expect(pick.status, pick.stdout + pick.stderr).toBe(0);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("develop\nfeature\n");
    git("add", "a.txt");
    const r = check(id);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(id === "finish_merge" ? /merge committed after resolving conflicts/ : /^MERGE_CHECKED:/m);
    expect(out("rev-parse", "HEAD^2")).toBe(out("rev-parse", "feature/6-x"));
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).not.toBe(0);
  });

  it("commits a resolved and staged merge, and schedules the static checks", () => {
    conflict();
    write("a.txt", "develop\nfeature\n"); git("add", "a.txt");
    const r = check();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^MERGE_CHECKED:/m);
    expect(out("rev-parse", "HEAD^2")).toBe(out("rev-parse", "feature/6-x"));
    expect(existsSync(join(runDir, "static-due"))).toBe(true);
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).not.toBe(0);
  });

  it("refuses a file that is still unmerged, lists it and keeps the merge", () => {
    conflict();
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("still unresolved:\na.txt");
    expect(r.stdout).toMatch(/^MERGE_LEFT:/m);
    expect(r.stdout).not.toMatch(/^MERGE_CHECKED:/m);
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
    expect(existsSync(join(runDir, "static-due"))).toBe(false);
  });

  it("refuses a staged file with conflict markers", () => {
    conflict();
    git("add", "a.txt");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\na.txt");
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
  });

  it("names a file with spaces in its name whole, and sees markers staged there", () => {
    conflict("my notes.txt");
    write("my notes.txt", MARKED); git("add", "--", "my notes.txt");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\nmy notes.txt\n");
  });

  it("finds markers in a text file that git would show as binary (-diff in .gitattributes)", () => {
    write(".gitattributes", "a.txt -diff\n"); git("add", "."); git("commit", "-qm", "attributes");
    conflict();
    write("a.txt", MARKED); git("add", "a.txt");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\na.txt");
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
  });

  it("finds markers that a textconv driver would hide", () => {
    write(".gitattributes", "a.txt diff=hide\n"); git("add", "."); git("commit", "-qm", "attributes");
    git("config", "diff.hide.textconv", "tr -d '<>='");
    conflict();
    write("a.txt", MARKED); git("add", "a.txt");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\na.txt");
  });

  it("refuses markers that were staged and then removed in the working file only (the index is what is committed)", () => {
    conflict();
    write("a.txt", MARKED); git("add", "a.txt");
    write("a.txt", "develop\nfeature\n");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\na.txt");
    expect(r.stdout).toContain("changed but not staged:\na.txt");
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
  });

  it("refuses a resolved file that was not staged", () => {
    conflict();
    write("a.txt", "develop\nfeature\n");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("still unresolved:\na.txt");
  });

  it("passes a merge that is already committed without markers, and makes no new commit", () => {
    conflict();
    write("a.txt", "develop\nfeature\n"); git("add", "a.txt"); git("commit", "-q", "--no-edit");
    const head = out("rev-parse", "HEAD");
    const r = check();
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/^MERGE_CHECKED:/m);
    expect(out("rev-parse", "HEAD")).toBe(head);
    // an interruption after the commit: the static checks are still scheduled
    expect(existsSync(join(runDir, "static-due"))).toBe(true);
  });

  it("refuses a committed merge that holds conflict markers", () => {
    conflict();
    write("a.txt", MARKED); git("add", "a.txt"); git("commit", "-q", "--no-edit");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("conflict markers left in:\na.txt");
  });

  it("refuses when no merge is pending and the feature is not in develop", () => {
    git("branch", "feature/6-x");
    git("checkout", "-q", "feature/6-x"); write("b.txt", "feature\n"); git("add", "."); git("commit", "-qm", "feature"); git("checkout", "-q", "develop");
    writeFileSync(join(runDir, "develop-before"), out("rev-parse", "HEAD"));
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^MERGE_LEFT:/m);
    expect(existsSync(join(runDir, "static-due"))).toBe(false);
  });

  it("refuses when the workspace is not on develop", () => {
    conflict();
    write("a.txt", "x\n"); git("add", "a.txt");
    git("merge", "--abort");
    git("checkout", "-q", "feature/6-x");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("not on develop");
  });

  it("refuses when the feature branch of the run is not known", () => {
    conflict();
    rmSync(join(runDir, "feature-branch"));
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^MERGE_LEFT:/m);
  });

  it("stops, with the merge kept, when the note for the static checks cannot be written", () => {
    conflict();
    write("a.txt", "develop\nfeature\n"); git("add", "a.txt");
    mkdirSync(join(runDir, "static-due")); // a folder where the note goes: the write fails
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^MERGE_LEFT: state not written/m);
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
  });

  it("check_merge_back commits a clean pending merge of origin/main into develop", () => {
    // origin/main is a remote branch of a bare repository
    const remote = join(tmp, "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    git("remote", "add", "origin", remote);
    git("branch", "-m", "main"); git("push", "-q", "origin", "main");
    git("checkout", "-q", "-b", "develop"); write("a.txt", "develop\n"); git("add", "."); git("commit", "-qm", "develop work");
    git("checkout", "-q", "main"); write("a.txt", "hotfix\n"); git("add", "."); git("commit", "-qm", "hotfix"); git("push", "-q", "origin", "main");
    git("checkout", "-q", "develop");
    writeFileSync(join(runDir, "develop-before"), out("rev-parse", "HEAD"));
    git("fetch", "-q", "origin");
    git("merge", "--no-edit", "origin/main");
    write("a.txt", "develop\nhotfix\n"); git("add", "a.txt");
    const r = check("check_merge_back");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^MERGE_CHECKED:/m);
    expect(out("rev-parse", "HEAD^2")).toBe(out("rev-parse", "origin/main"));
  });
});

// The marker count rule (#1923) in check_merge: a marker line that was already in the file may stay, one that git added may not.
// One template repository is built once; each case clones it.
const STEP_VARS = { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0" };
describe("check_merge: the marker count rule", () => {
  const BLOCK = "<<<<<<< HEAD\nexample\n=======\nother\n>>>>>>> branch\n";
  let tpl = "", root = "";
  let count = 0;
  const env = { ...process.env, FACTORY_TOOLS: resolve("tools"), FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_MAIN_BRANCH: "main", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const run = (cwd: string, cmd: string, ...a: string[]) => spawnSync(cmd, a, { cwd, encoding: "utf8", env, timeout: 10_000 });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "check-merge-rule-"));
    tpl = join(root, "tpl.git");
    expect(spawnSync("git", ["init", "-q", "--bare", tpl], { timeout: 10_000 }).status).toBe(0);
    const doc = (above: string, below: string) => `intro\n${above}\n${BLOCK}${below}\ntail\n`;
    new FastImport()
      .commit("base", { "a.txt": "start\n", "doc.md": doc("above", "below") })
      .commit("ours", { "a.txt": "develop\n", "doc.md": doc("ABOVE", "below") }, ["base"])
      .commit("theirs", { "a.txt": "feature\n", "doc.md": doc("above", "BELOW") }, ["base"])
      .run(tpl);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** develop with the feature merged in and conflicted in a.txt (doc.md merged by git, holding its example block). */
  const pending = () => {
    const base = join(root, `case-${++count}`);
    const work = join(base, "work"), runDir = join(base, "run");
    mkdirSync(runDir, { recursive: true });
    expect(spawnSync("git", ["clone", "-q", "--local", "--no-checkout", tpl, work], { timeout: 20_000 }).status).toBe(0);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) run(work, "git", "config", k!, v!);
    run(work, "git", "checkout", "-q", "-B", "develop", "origin/ours");
    run(work, "git", "branch", "feature/6-x", "origin/theirs");
    writeFileSync(join(runDir, "develop-before"), run(work, "git", "rev-parse", "HEAD").stdout);
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    expect(run(work, "git", "merge", "--no-ff", "--no-edit", "feature/6-x").status).toBe(1);
    // the step runs through the repository's step harness, with its own text and environment
    const check = () => runShellStepAlone({ flow, stepId: "check_merge", workspace: work, runDir, runId: "r1", vars: STEP_VARS });
    return { work, check, head: () => run(work, "git", "rev-parse", "HEAD").stdout.trim() };
  };

  it("passes a moved example block, pending", async () => {
    const c = pending();
    writeFileSync(join(c.work, "a.txt"), "develop\nfeature\n");
    writeFileSync(join(c.work, "doc.md"), `intro\nABOVE\nbelow\nBELOW\ntail\n${BLOCK}`);
    run(c.work, "git", "add", "a.txt", "doc.md");
    const r = await c.check();
    expect([r.exitCode, r.output]).toEqual([0, expect.stringMatching(/^MERGE_CHECKED:/m)]);
  });

  it("refuses git's markers in a committed merge", async () => {
    const c = pending();
    run(c.work, "git", "add", "a.txt");
    run(c.work, "git", "commit", "-q", "--no-edit");
    const r = await c.check();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\na.txt");
  });

  it("refuses git's leftover marker with the same text as an example that stays in the same file (one copy too many)", async () => {
    const c = pending();
    writeFileSync(join(c.work, "a.txt"), "develop\nfeature\n");
    writeFileSync(join(c.work, "doc.md"), `intro\nABOVE\nbelow\nBELOW\ntail\n${BLOCK}<<<<<<< HEAD\n`);
    run(c.work, "git", "add", "a.txt", "doc.md");
    const r = await c.check();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\ndoc.md");
    expect(run(c.work, "git", "rev-parse", "-q", "--verify", "MERGE_HEAD").status).toBe(0);
  });

  /** The merge of `pending()` resolved and committed; `doc` is the text of doc.md. */
  const committed = (doc: string) => {
    const c = pending();
    writeFileSync(join(c.work, "a.txt"), "develop\nfeature\n");
    writeFileSync(join(c.work, "doc.md"), doc);
    run(c.work, "git", "add", "a.txt", "doc.md");
    run(c.work, "git", "commit", "-q", "--no-edit");
    return { ...c, runDir: join(c.work, "..", "run") };
  };
  const MOVED = `intro\nABOVE\nbelow\nBELOW\ntail\n${BLOCK}`;

  it("refuses a new marker in a file that already had one, in a committed merge", async () => {
    const c = committed(`${MOVED}<<<<<<< HEAD\n`);
    const head = c.head();
    const r = await c.check();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\ndoc.md");
    expect(c.head()).toBe(head);
  });

  it("passes a moved example block in a committed merge with nothing staged, and makes no new commit", async () => {
    const c = committed(MOVED);
    const head = c.head();
    const r = await c.check();
    expect([r.exitCode, r.output]).toEqual([0, expect.stringMatching(/^MERGE_CHECKED:/m)]);
    expect(c.head()).toBe(head);
  });

  it("refuses a committed merge when more is staged than committed, and commits nothing", async () => {
    const c = committed(MOVED);
    const head = c.head();
    writeFileSync(join(c.work, "b.txt"), "changed\n");
    run(c.work, "git", "add", "b.txt");
    const r = await c.check();
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("staged but not committed:\nb.txt");
    expect(r.output).toMatch(/^MERGE_LEFT:/m);
    expect(r.output).not.toMatch(/^MERGE_CHECKED:/m);
    expect(c.head()).toBe(head);
    expect(existsSync(join(c.runDir, "static-due"))).toBe(false);
  });
});

describe("check_merge_back: the index", () => {
  it("looks at the index of a committed merge, like check_merge", () => {
    expect(script("check_merge_back")).toContain("git diff --cached --quiet");
    expect(script("check_merge")).toContain("git diff --cached --quiet");
  });
});

describe("the conflict prompts", () => {
  const prompt = (id: string): string => {
    const step = flow.steps.find((s) => s.id === id);
    if (!step || step.type !== "claude") throw new Error(`${id} is not a claude step`);
    return step.prompt;
  };
  const ids = ["resolve_conflicts", "resolve_back"];

  it("keep resolve_conflicts and resolve_back on the conflicts", () => {
    for (const id of ids) {
      const p = prompt(id);
      for (const text of ["`git diff --name-only --diff-filter=U`", "^(<<<<<<< |>>>>>>> )", "a closing `>>>>>>> `", "do not build, finish or improve it here", "do not rewrite a whole file with Write", "Do not run the whole test suite", "a fix step repairs what fails", "The merge check reads what is staged", "Remove every conflict marker git added"]) {
        expect(p, `${id}: ${text}`).toContain(text);
      }
    }
  });

  it("keep the bounded-reading rule", () => {
    for (const id of ids) {
      expect(prompt(id)).toContain("Grep");
      expect(prompt(id)).toContain("Read with offset and limit");
    }
  });

  it("keep the build and test hints", () => {
    for (const id of ids) {
      for (const text of ["npm run flows", "npm test -- <file>", "npm run build"]) expect(prompt(id)).toContain(text);
    }
  });

  it("tell both steps to pick a side with conflict-pick, and to fall back to Edit", () => {
    for (const id of ids) {
      const p = prompt(id);
      for (const text of ["conflict-pick list <file>", "ours|theirs|both", "keep one side whole", "If `conflict-pick` is not found, use Edit", "the one exception is `conflict-pick` above"]) {
        expect(p, `${id}: ${text}`).toContain(text);
      }
      const step = flow.steps.find((s) => s.id === id);
      expect(step?.type === "claude" ? step.allowed_tools : [], id).toContain("Bash(conflict-pick *)");
    }
  });

  it("give both steps the same conflict rules", () => {
    const slices = ids.map((id) => {
      const p = prompt(id);
      const start = p.indexOf("Resolve every conflict");
      const end = p.indexOf("Finish with one line per file");
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return p.slice(start, end);
    });
    expect(slices[0]).toBe(slices[1]);
  });
});
