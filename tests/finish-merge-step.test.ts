// test-budget: each case runs the real step text (node tools and git) against its own clone of one template repository.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INDEX_CHECK_GITFLOW_DIGEST, MERGE_MARKERS_GITFLOW_DIGEST, upgradeGitflowSteps } from "../src/engine/gitflow-upgrade.js";
import { RISKY_STALE_FILE } from "../src/engine/risky-approval.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { FastImport } from "./helpers/fast-import.js";

// finish_merge and finish_back after a conflict: what they commit and what they send back (#1923). Each case clones a template
// repository (built once), makes the merge the way merge_develop / merge_back do, resolves it, and runs the step's own text.
const flow = loadFlow("issue-gitflow", process.cwd()).flow;
const vars = { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0" };
const CONFIG = "risky_paths:\n  - {name: core, paths: [src/], chain_tests: [tests/core.test.js]}\n";
const L = "<<<<<<< HEAD\n";
const BLOCK = `${L}example\n=======\nother\n>>>>>>> branch\n`;
const MARKED = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature/6-x\n";
const GUIDE = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join("");
const big = (at?: string) => Array.from({ length: 5000 }, (_, i) => (i === 2500 && at !== undefined ? at : `l${i}\n`)).join("");
const bigLeft = () => Array.from({ length: 5000 }, (_, i) => (i === 2500 ? "ours\ntheirs\n" : i === 4000 ? L : `l${i}\n`)).join("");

let root = "";
let tpl = "";
const stubs: Record<string, string> = {};
const sh = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", timeout: 10_000 });

type Files = Record<string, string>;
const common = (a: string): Files => ({ "a.txt": a, "b.txt": "b\n", "src/c.ts": "c\n", ".claude-factory/config.yaml": CONFIG, "tests/core.test.js": "" });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "finish-merge-"));
  tpl = join(root, "tpl.git");
  expect(spawnSync("git", ["init", "-q", "--bare", tpl], { timeout: 10_000 }).status).toBe(0);
  const fi = new FastImport();
  const kase = (name: string, base: Files, ours: Files, theirs: Files) => {
    fi.commit(`${name}/base`, { ...common("start\n"), ...base });
    fi.commit(`${name}/ours`, { ...common("ours\n"), ...ours }, [`${name}/base`]);
    fi.commit(`${name}/theirs`, { ...common("theirs\n"), ...theirs }, [`${name}/base`]);
  };
  const doc = (above: string, below: string) => `intro\n${above}\n${BLOCK}${below}\ntail\n`;
  kase("plain", { "doc.md": doc("above", "below") }, { "doc.md": doc("ABOVE", "below") }, { "doc.md": doc("above", "BELOW") });
  kase("names", { "-n": "x\n", "my notes.txt": "x\n" }, { "-n": "o\n", "my notes.txt": "o\n" }, { "-n": "t\n", "my notes.txt": "t\n" });
  const g = (l3: string, tail = "") => GUIDE.replace("line 3\n", `${l3}\n`) + tail;
  kase("rename", { "doc.md": g("line 3", BLOCK) }, { "doc.md": g("ours3", BLOCK + BLOCK) }, { "guide.md": g("theirs3", BLOCK) });
  kase("big", { "big.txt": big() }, { "big.txt": big("ours\n") }, { "big.txt": big("theirs\n") });
  fi.run(tpl);
  // fake tools: every real tool, but merge-markers.mjs is a stub that fails in one way
  const bodies = { exit2: "process.exit(2);\n", signal: 'process.kill(process.pid, "SIGKILL");\n', crash: 'throw new Error("boom");\n' };
  for (const [kind, body] of Object.entries(bodies)) {
    const dir = join(root, `tools-${kind}`);
    mkdirSync(dir);
    for (const e of readdirSync(resolve("tools"))) if (e !== "merge-markers.mjs") symlinkSync(resolve("tools", e), join(dir, e));
    writeFileSync(join(dir, "merge-markers.mjs"), body);
    stubs[kind] = dir;
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
interface Case { dir: string; runDir: string; git: (...a: string[]) => string; write: (f: string, t: string) => void; head: () => string; pending: () => boolean }

/** A clone with the merge made and pending (conflicted in a.txt, and more where the scenario says). */
function setup(id: string, scenario: string): Case {
  const base = join(root, `case-${++n}`);
  const dir = join(base, "work");
  const runDir = join(base, "run");
  mkdirSync(runDir, { recursive: true });
  expect(spawnSync("git", ["clone", "-q", "--local", "--no-checkout", tpl, dir], { timeout: 20_000 }).status).toBe(0);
  const git = (...a: string[]) => sh(dir, ...a).stdout.trim();
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git("config", k!, v!);
  git("checkout", "-q", "-B", "develop", `origin/${scenario}/ours`);
  const theirs = id === "finish_merge" ? "feature/6-x" : "origin/main";
  if (id === "finish_merge") git("branch", "feature/6-x", `origin/${scenario}/theirs`);
  else git("update-ref", "refs/remotes/origin/main", `origin/${scenario}/theirs`);
  writeFileSync(join(runDir, "develop-before"), `${git("rev-parse", "HEAD")}\n`);
  writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
  // the conflicted code files, as merge_develop notes them: the reliability note is made from this list
  writeFileSync(join(runDir, "merge-conflicts"), "src/c.ts\n");
  const m = sh(dir, "merge", "--no-ff", "--no-edit", theirs);
  expect(m.status, m.stdout).toBe(1);
  return {
    dir, runDir, git,
    write: (f, t) => {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), t);
    },
    head: () => git("rev-parse", "HEAD"),
    pending: () => sh(dir, "rev-parse", "-q", "--verify", "MERGE_HEAD").status === 0,
  };
}

const step = (id: string, c: Case, env?: Record<string, string>) =>
  runShellStepAlone({ flow, stepId: id, workspace: c.dir, runDir: c.runDir, runId: "r1", vars, ...(env ? { env } : {}) });
const resolveA = (c: Case) => {
  c.write("a.txt", "ours\ntheirs\n");
  c.git("add", "a.txt");
};

describe.concurrent.each(["finish_merge", "finish_back"])("%s", (id) => {
  const mk = (scenario = "plain") => setup(id, scenario);

  it("commits a resolved and staged merge, and schedules the static checks", async () => {
    const c = mk();
    const ours = c.head();
    resolveA(c);
    const r = await step(id, c);
    expect([r.exitCode, r.output]).toEqual([0, expect.stringContaining("merge committed after resolving conflicts")]);
    expect(c.pending()).toBe(false);
    expect(c.git("rev-parse", "HEAD^1")).toBe(ours);
    expect(c.git("rev-parse", "HEAD^2")).toBe(c.git("rev-parse", id === "finish_merge" ? "feature/6-x" : "origin/main"));
    expect(existsSync(join(c.runDir, "static-due"))).toBe(true);
  });

  it("refuses the markers git staged, names the file, keeps the merge and HEAD", async () => {
    const c = mk();
    const before = c.head();
    c.git("add", "a.txt");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\na.txt\n");
    expect(c.pending()).toBe(true);
    expect(c.head()).toBe(before);
    expect(existsSync(join(c.runDir, "static-due"))).toBe(false);
  });

  it("names `-n` and `my notes.txt` whole, one per line", async () => {
    const c = mk("names");
    resolveA(c);
    c.git("add", "--", "-n", "my notes.txt");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\n-n\nmy notes.txt\n");
    expect(c.pending()).toBe(true);
  });

  it("markers staged but removed only in the working file: both lists are printed", async () => {
    const c = mk();
    c.git("add", "a.txt");
    c.write("a.txt", "ours\ntheirs\n");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\na.txt\n");
    expect(r.output).toContain("changed but not staged:\na.txt\n");
    expect(c.pending()).toBe(true);
  });

  it("refuses an unstaged change to another tracked file", async () => {
    const c = mk();
    const before = c.head();
    resolveA(c);
    c.write("b.txt", "changed\n");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("changed but not staged:\nb.txt\n");
    expect(c.head()).toBe(before);
    expect(c.pending()).toBe(true);
  });

  it("refuses a file that is still unmerged", async () => {
    const c = mk();
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("still unresolved:");
    expect(c.pending()).toBe(true);
  });

  it("refuses a lone closing marker line", async () => {
    const c = mk();
    c.write("a.txt", "ours\ntheirs\n>>>>>>> feature/6-x\n");
    c.git("add", "a.txt");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("conflict markers left in:\na.txt\n");
    expect(c.pending()).toBe(true);
  });

  it("commits a moved example block", async () => {
    const c = mk();
    resolveA(c);
    c.write("doc.md", `intro\nABOVE\nbelow\nBELOW\ntail\n${BLOCK}`);
    c.git("add", "doc.md");
    const r = await step(id, c);
    expect([r.exitCode, c.pending()]).toEqual([0, false]);
  });

  it("commits an unchanged example block with edits on the lines right above and below it", async () => {
    const c = mk();
    resolveA(c);
    expect(c.git("show", ":doc.md")).toContain(`ABOVE\n${BLOCK}BELOW`);
    const r = await step(id, c);
    expect([r.exitCode, c.pending()]).toEqual([0, false]);
  });

  it("a renamed file is compared under its old path: clean is committed, git's markers are refused", async () => {
    const clean = mk("rename");
    resolveA(clean);
    clean.write("guide.md", GUIDE.replace("line 3\n", "both3\n") + BLOCK + BLOCK);
    clean.git("add", "guide.md");
    const r1 = await step(id, clean);
    expect([r1.exitCode, clean.pending()]).toEqual([0, false]);
    const marked = mk("rename");
    resolveA(marked);
    marked.git("add", "guide.md");
    const r2 = await step(id, marked);
    expect(r2.exitCode).toBe(1);
    expect(r2.output).toContain("conflict markers left in:\nguide.md\n");
    expect(marked.pending()).toBe(true);
  });

  it("a 5000-line file: both lines kept is committed, a leftover at line 4000 is refused", async () => {
    const ok = mk("big");
    resolveA(ok);
    ok.write("big.txt", big("ours\ntheirs\n"));
    ok.git("add", "big.txt");
    const r1 = await step(id, ok);
    expect(r1.exitCode).toBe(0);
    expect(ok.git("show", "HEAD:big.txt").split("\n")).toHaveLength(5001);
    const left = mk("big");
    resolveA(left);
    left.write("big.txt", bigLeft());
    left.git("add", "big.txt");
    const r2 = await step(id, left);
    expect(r2.exitCode).toBe(1);
    expect(r2.output).toContain("conflict markers left in:\nbig.txt\n");
  });

  it("a restart after the commit goes on without a new commit, and writes the note again", async () => {
    const c = mk();
    resolveA(c);
    expect((await step(id, c)).exitCode).toBe(0);
    const done = c.head();
    rmSync(join(c.runDir, "static-due"));
    const r = await step(id, c);
    expect([r.exitCode, r.output]).toEqual([0, expect.stringContaining("merge already committed")]);
    expect(c.head()).toBe(done);
    expect(existsSync(join(c.runDir, "static-due"))).toBe(true);
  });

  it("a restart whose HEAD holds an allowed example block succeeds", async () => {
    const c = mk();
    resolveA(c);
    expect(c.git("show", ":doc.md")).toContain(BLOCK);
    expect((await step(id, c)).exitCode).toBe(0);
    const r = await step(id, c);
    expect([r.exitCode, r.output]).toEqual([0, expect.stringContaining("merge already committed")]);
  });

  it("refuses when no merge is pending and HEAD is not the merge", async () => {
    const c = mk();
    const before = c.head();
    c.git("merge", "--abort");
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("no merge is pending");
    expect(c.head()).toBe(before);
  });

  it("commits nothing when the static-checks note cannot be written", async () => {
    const c = mk();
    const before = c.head();
    resolveA(c);
    mkdirSync(join(c.runDir, "static-due"));
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("cannot note that the static checks are due");
    expect([c.pending(), c.head()]).toEqual([true, before]);
  });

  it("commits nothing when the reliability note cannot be written; a later run commits, and a restart restores both notes", async () => {
    const c = mk();
    const before = c.head();
    resolveA(c);
    mkdirSync(join(c.runDir, RISKY_STALE_FILE));
    const r = await step(id, c);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("cannot note the repair for the reliability check");
    expect([c.pending(), c.head()]).toEqual([true, before]);
    rmSync(join(c.runDir, RISKY_STALE_FILE), { recursive: true });
    expect((await step(id, c)).exitCode).toBe(0);
    rmSync(join(c.runDir, RISKY_STALE_FILE));
    rmSync(join(c.runDir, "static-due"));
    expect((await step(id, c)).exitCode).toBe(0);
    expect([existsSync(join(c.runDir, RISKY_STALE_FILE)), existsSync(join(c.runDir, "static-due"))]).toEqual([true, true]);
  });

  it.each(["exit2", "signal", "crash"])("a failing marker tool (%s) refuses and commits nothing", async (kind) => {
    const c = mk();
    const before = c.head();
    resolveA(c);
    const r = await step(id, c, { FACTORY_TOOLS: stubs[kind]! });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("cannot scan the merge result");
    expect([c.pending(), c.head()]).toEqual([true, before]);
  });
});

describe("finish_back gives up on the second refusal", () => {
  it("the first refusal goes back to the agent; the second aborts the merge and prints DEVELOP_BEHIND", async () => {
    const c = setup("finish_back", "plain");
    c.git("add", "a.txt");
    const first = await step("finish_back", c);
    expect(first.exitCode).toBe(1);
    expect(c.pending()).toBe(true);
    const second = await step("finish_back", c);
    expect(second.exitCode).toBe(0);
    expect(second.output).toMatch(/^DEVELOP_BEHIND:/m);
    expect(c.pending()).toBe(false);
  });

  it("when the merge cannot be aborted (a lock is held), it does not report DEVELOP_BEHIND and the merge stays", async () => {
    const c = setup("finish_back", "plain");
    c.git("add", "a.txt");
    expect((await step("finish_back", c)).exitCode).toBe(1);
    // a lock file of the index: git cannot abort, so the merge is still pending
    writeFileSync(join(c.dir, ".git", "index.lock"), "");
    const r = await step("finish_back", c);
    // #2067: the step prints a marker and exits 0, and the flow routes MERGE_NOT_ABORTED to fail (an exit 1 would go back to the agent)
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/^MERGE_NOT_ABORTED$/m);
    expect(r.output).toContain("--from finish_back");
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(c.pending()).toBe(true);
    rmSync(join(c.dir, ".git", "index.lock"));
  });
});

describe.each([
  { name: "the count rule", file: "gitflow-before-merge-markers.json", digest: MERGE_MARKERS_GITFLOW_DIGEST, hasTool: false },
  { name: "the index check", file: "gitflow-before-index-check.json", digest: INDEX_CHECK_GITFLOW_DIGEST, hasTool: true },
])("a run saved before $name", ({ file, digest, hasTool }) => {
  const ids = ["finish_merge", "finish_back", "check_merge", "check_merge_back"];
  const before: { steps: string[] } = JSON.parse(readFileSync(resolve("tests/fixtures", file), "utf8"));
  const current = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
  const shell = (f: Flow, id: string): ShellStep => {
    const s = f.steps.find((x) => x.id === id);
    if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
    return s;
  };
  const saved = (): Flow => {
    const f = structuredClone(current);
    ids.forEach((id, i) => {
      shell(f, id).run = before.steps[i]!;
    });
    return f;
  };

  it("the fingerprint is the one of the shipped steps before the change", () => {
    expect(createHash("sha256").update(JSON.stringify(before.steps)).digest("hex")).toBe(digest);
    expect(before.steps.some((s) => s.includes("merge-markers.mjs"))).toBe(hasTool);
    expect(before.steps.some((s) => s.includes("git diff --cached --quiet"))).toBe(false);
  });

  it("the exact old steps get the current ones, once", () => {
    const f = saved();
    expect(upgradeGitflowSteps(f)).toBe(true);
    for (const id of ids) expect(shell(f, id).run).toBe(shell(current, id).run);
    expect(upgradeGitflowSteps(f)).toBe(false);
  });

  it("a changed copy keeps its own steps", () => {
    const f = saved();
    shell(f, "check_merge").run += "\n# my change";
    const mine = shell(f, "finish_merge").run;
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(shell(f, "finish_merge").run).toBe(mine);
  });
});
