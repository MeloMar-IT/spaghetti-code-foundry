import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fillSuiteDefaults } from "../src/skill-eval/write-check.js";

// The turns of the skill-write flow, one shell step at a time (no pipeline, no fake claude): the turn of a skill (skill_turn, skill_base),
// the publish turn (publish_turn) and the publish merge. Locks are real area-lock files in a folder of the test; other runs are lock files
// whose run folder says "running" or "stopped". The remote is a bare repository. tests/skill-write-parallel.test.ts drives the whole flow.
const DEMO = resolve("tests/fixtures/skill-write/demo-skill");
const flow = parseFlow(readFileSync("flows/skill-write.yaml", "utf8"), "flows/skill-write.yaml");
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const SEED_INDEX = "# Skills\n\n- old\n";
const SEED_CHANGES = "# Changes\n\n- old\n";

interface Run { id: string; ws: string; dir: string; base: string }

let root: string;
let template: string;
let remote: string;
let lockDir: string;
let n = 0;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...IDENTITY } }).trim();
const main = () => (ensureRemote(), git(remote, "rev-parse", "main"));
const onMain = (path: string) => (ensureRemote(), git(remote, "show", `main:${path}`));

let seedRemote: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "skill-turns-"));
  // a finished skill folder (the suite defaults are filled in, as the check before the measurement does), copied for every skill of a test
  template = join(root, "template");
  cpSync(DEMO, template, { recursive: true });
  fillSuiteDefaults(join(template, "evals", "suite.yaml"));
  // one bare remote with the index and the changelog, built once; each test with a repository gets a copy of it
  seedRemote = join(root, "seed.git");
  const seed = join(root, "seed");
  git(root, "init", "-q", "--bare", "-b", "main", seedRemote);
  git(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), SEED_INDEX);
  writeFileSync(join(seed, "CHANGELOG.md"), SEED_CHANGES);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", seedRemote, "main");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  const dir = mkdtempSync(join(root, "t-"));
  remote = join(dir, "remote.git");
  lockDir = join(dir, "locks");
});
afterEach(() => rmSync(join(remote, ".."), { recursive: true, force: true }));
// the bare remote of a test: a copy of the seed, made once by the first step that needs a repository (lock-only tests never make it)
const ensureRemote = () => {
  if (!existsSync(remote)) cpSync(seedRemote, remote, { recursive: true });
};

/** The skill folder of the template under another name and version. */
function putSkill(ws: string, name: string, version = "1.0.0"): void {
  const dir = join(ws, "skills", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(ws, "skills"), { recursive: true });
  cpSync(template, dir, { recursive: true });
  const md = readFileSync(join(dir, "SKILL.md"), "utf8").replace(/^name: .*$/m, `name: ${name}`).replace(/^version: .*$/m, `version: ${version}`);
  writeFileSync(join(dir, "SKILL.md"), md);
}

/**
 * A run that just finished its clone step (it records its base, as that step does). With `repo` false the run has an empty
 * folder and a made-up base: the lock steps do not read the repository, so those tests need no clone.
 */
function newRun(id: string, repo = true): Run {
  const dir = join(root, `run-${++n}`);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  let base = "0".repeat(40);
  if (repo) {
    ensureRemote();
    git(dir, "clone", "-q", remote, ws);
    base = git(ws, "rev-parse", "HEAD");
  }
  writeFileSync(join(dir, "run.json"), JSON.stringify({ status: "running" }));
  writeFileSync(join(dir, "skill-base"), `${base}\n`);
  return { id, ws, dir, base };
}

/** The skill is written, its index lines are added (at the end, the way the writer does), and its tree is what the measurement recorded. */
function finished(run: Run, name: string, o: { version?: string; index?: boolean } = {}): string {
  putSkill(run.ws, name, o.version);
  if (o.index !== false) for (const f of ["README.md", "CHANGELOG.md"]) appendFileSync(join(run.ws, f), `- ${name}\n`);
  git(run.ws, "add", "--", `skills/${name}`);
  return git(run.ws, "write-tree", `--prefix=skills/${name}/`);
}

/** A commit of someone else on the remote main. */
function pushToMain(edit: (dir: string) => void, message: string): void {
  ensureRemote();
  const dir = mkdtempSync(join(root, "other-"));
  git(dir, "clone", "-q", remote, join(dir, "c"));
  edit(join(dir, "c"));
  git(join(dir, "c"), "add", "-A");
  git(join(dir, "c"), "commit", "-qm", message);
  git(join(dir, "c"), "push", "-q", "origin", "main");
}
const publishedSkill = (name: string, version: string) => pushToMain((d) => putSkill(d, name, version), `Add skill ${name}`);

/** A lock of another run: a lock file and a run folder that says whether the run is running. */
function holder(runId: string, area: string, status = "running"): string {
  const runDir = mkdtempSync(join(root, "holder-"));
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ status }));
  const dir = join(lockDir, "acme_app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}__1.json`), JSON.stringify({ runId, runDir, areas: [area], at: new Date().toISOString() }));
  return runDir;
}
/** The areas the locks of a run hold right now. */
function held(runId: string): string[] {
  const dir = join(lockDir, "acme_app");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(`${runId}__`)).flatMap((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { areas: string[] }).areas);
}

interface StepOptions { name?: string; change?: string; tree?: string; issue?: string; env?: Record<string, string> }
/** One shell step of the flow, with the outputs the steps before it made. */
function step(run: Run, stepId: string, o: StepOptions = {}) {
  const outputs: Array<[string, string]> = [["clone", `BASE: ${run.base}\n`], ["pick", `SKILL_NAME: ${o.name ?? "alpha-skill"}\nSKILL_CHANGE: ${o.change ?? "new"}\n`]];
  if (o.tree) outputs.push(["measure", `MEASURE: helps\nSKILL_TREE: ${o.tree}\n`]);
  return runShellStepAlone({
    flow, stepId, workspace: run.ws, runDir: run.dir, runId: run.id, outputs, lockDir,
    vars: { github_repo: "acme/app", issue: o.issue ?? "5" },
    env: { AREA_LOCK_POLL_MS: "50", ...IDENTITY, ...o.env },
  });
}

describe("skill_turn", () => {
  it("takes the turn of a free skill at once and gives up every earlier lock of the run", async () => {
    const run = newRun("run-x", false);
    holder("run-x", "@develop");
    const r = await step(run, "skill_turn");
    expect(r.ok).toBe(true);
    expect(r.output).toContain("SKILL_TURN: ok");
    expect(held("run-x")).toEqual(["@skill:alpha-skill"]);
  });

  it("does not wait for a different skill", async () => {
    holder("run-a", "@skill:beta-skill");
    const r = await step(newRun("run-b", false), "skill_turn", { env: { FACTORY_SKILL_TURN_WAIT_SEC: "0" } });
    expect(r.ok).toBe(true);
    expect(held("run-b")).toEqual(["@skill:alpha-skill"]);
  });

  it("times out for a skill another running run holds, and holds nothing then", async () => {
    holder("run-a", "@skill:alpha-skill");
    const r = await step(newRun("run-b", false), "skill_turn", { env: { FACTORY_SKILL_TURN_WAIT_SEC: "0" } });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("skills/alpha-skill");
    expect(r.output).not.toContain("SKILL_TURN: ok");
    expect(held("run-b")).toEqual([]);
  });

  it("ignores the lock of a run that stopped", async () => {
    holder("run-a", "@skill:alpha-skill", "stopped");
    const r = await step(newRun("run-b", false), "skill_turn", { env: { FACTORY_SKILL_TURN_WAIT_SEC: "0" } });
    expect(r.ok).toBe(true);
    expect(held("run-b")).toEqual(["@skill:alpha-skill"]);
  });

  it("waits while the other run works and takes the turn when it is done", async () => {
    const otherDir = holder("run-a", "@skill:alpha-skill");
    const run = newRun("run-b", false);
    const waiting = step(run, "skill_turn", { env: { FACTORY_SKILL_TURN_WAIT_SEC: "60" } });
    // area-lock says it waits by a file in the run folder; then the other run ends
    const wait = join(run.dir, "area-wait.json");
    for (let i = 0; i < 400 && !existsSync(wait); i++) await new Promise((r) => setTimeout(r, 25));
    expect(existsSync(wait)).toBe(true);
    writeFileSync(join(otherDir, "run.json"), JSON.stringify({ status: "succeeded" }));
    const r = await waiting;
    expect(r.ok).toBe(true);
    expect(held("run-b")).toEqual(["@skill:alpha-skill"]);
  });

  it("uses the area name of the skill, not its path: a skill named like a docs folder is locked", async () => {
    holder("run-a", "@skill:docs");
    const r = await step(newRun("run-b", false), "skill_turn", { name: "docs", env: { FACTORY_SKILL_TURN_WAIT_SEC: "0" } });
    expect(r.exitCode).toBe(1);
  });
});

describe("skill_base", () => {
  it("goes on when the skill is the same on the newest main", async () => {
    const run = newRun("run-x");
    putSkill(run.ws, "alpha-skill");
    pushToMain((d) => writeFileSync(join(d, "other.txt"), "x\n"), "Another change");
    const r = await step(run, "skill_base");
    expect(r.output).toContain("SKILL_TURN: ok");
    expect(existsSync(join(run.ws, "skills", "alpha-skill", "SKILL.md"))).toBe(true);
  });

  it("starts again, with no working copy and no turn, when another run published the skill since the base", async () => {
    const run = newRun("run-x");
    await step(run, "skill_turn");
    expect(held("run-x")).toEqual(["@skill:alpha-skill"]);
    holder("run-x", "@develop"); // another lock of the run stays
    publishedSkill("alpha-skill", "1.0.0");
    putSkill(run.ws, "alpha-skill", "1.0.1");
    const r = await step(run, "skill_base");
    expect(r.ok).toBe(true);
    expect(r.output).toMatch(/^SKILL_TURN: again$/m);
    const route = flow.steps.find((s) => s.id === "skill_base")!.routes![0]!;
    expect(new RegExp(route.if, "m").test(r.output)).toBe(true);
    expect(route.goto).toBe("clone");
    expect(existsSync(join(run.ws, "skills", "alpha-skill"))).toBe(false);
    expect(held("run-x")).not.toContain("@skill:alpha-skill");
  });

  it("does not accept a draft that was restored over a newer main (a run stopped and resumed)", async () => {
    const stale = staleDraft();
    const r = await step(stale.run, "skill_base", { change: "change" });
    expect(r.output).toMatch(/^SKILL_TURN: again$/m);
    expect(existsSync(join(stale.run.ws, "skills", "alpha-skill"))).toBe(false);
  });

  it("is also for a new skill that another run published first", async () => {
    const run = newRun("run-x");
    publishedSkill("alpha-skill", "1.0.0");
    const r = await step(run, "skill_base");
    expect(r.output).toMatch(/^SKILL_TURN: again$/m);
  });
});

/**
 * A run that was stopped and resumed: it wrote its draft (version 1.0.1) on a main that had the skill at 0.9.0; another run published 1.0.0
 * meanwhile; the resumed clone checked out that newer main and put the draft back over it, and kept the base it recorded first.
 */
function staleDraft() {
  publishedSkill("alpha-skill", "0.9.0");
  const run = newRun("run-x");
  const first = run.base;
  const tree = finished(run, "alpha-skill", { version: "1.0.1" });
  const kept = join(run.dir, "kept");
  cpSync(join(run.ws, "skills", "alpha-skill"), kept, { recursive: true });
  publishedSkill("alpha-skill", "1.0.0");
  git(run.ws, "fetch", "-q", "origin", "main");
  git(run.ws, "reset", "-q", "--hard");
  git(run.ws, "checkout", "-q", "-f", "--detach", "origin/main");
  git(run.ws, "clean", "-fdxq");
  rmSync(join(run.ws, "skills", "alpha-skill"), { recursive: true, force: true });
  cpSync(kept, join(run.ws, "skills", "alpha-skill"), { recursive: true });
  const resumed: Run = { ...run, base: git(run.ws, "rev-parse", "HEAD") };
  expect(readFileSync(join(run.dir, "skill-base"), "utf8").trim()).toBe(first);
  expect(resumed.base).not.toBe(first);
  return { run: resumed, tree };
}

describe("publish_turn and publish", () => {
  it("takes the publish turn, and gives it back after a publish that worked", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill");
    const turn = await step(run, "publish_turn", { name: "alpha-skill", tree });
    expect(turn.output).toContain("PUBLISH_TURN: ok");
    expect(held("run-a")).toEqual(["@skill-publish"]);
    const pub = await step(run, "publish", { name: "alpha-skill", tree });
    expect(pub.output).toMatch(/^PUBLISHED: [0-9a-f]{40}$/m);
    expect(pub.ok).toBe(true);
    // the publish turn is given back; the turn of the skill stays until the run ends (it is the run's own lock now)
    expect(held("run-a")).not.toContain("@skill-publish");
    expect(held("run-a")).toContain("@skill:alpha-skill");
    expect(git(remote, "log", "-1", "--format=%s", "main")).toBe("Add skill alpha-skill (#5)");
  });

  it("does not get the turn while another running run publishes, and main stays as it was", async () => {
    holder("run-a", "@skill-publish");
    const run = newRun("run-b");
    const before = main();
    const r = await step(run, "publish_turn", { env: { FACTORY_SKILL_PUBLISH_WAIT_SEC: "0" } });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("publish turn");
    expect(held("run-b")).toEqual([]);
    expect(main()).toBe(before);
  });

  it("gives the publish turn back when the publish fails", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill");
    await step(run, "publish_turn", { tree });
    expect(held("run-a")).toEqual(["@skill-publish"]);
    const before = main();
    const pub = await step(run, "publish", { tree: "0".repeat(40) });
    expect(pub.ok).toBe(false);
    expect(held("run-a")).not.toContain("@skill-publish");
    expect(main()).toBe(before);
  });

  it("takes both locks itself when it resumes without publish_turn, and stops when another run holds them", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill");
    // a resumed publish: no publish_turn before it, nothing held
    const pub = await step(run, "publish", { tree });
    expect(pub.ok).toBe(true);
    expect(held("run-a")).toEqual(["@skill:alpha-skill"]); // the publish turn was taken and given back by this publish itself
    // another run holds the publish turn: this publish waits for the resume wait only, then stops and leaves main alone
    const other = newRun("run-b");
    const tree2 = finished(other, "beta-skill");
    holder("run-c", "@skill-publish");
    const before = main();
    const stuck = await step(other, "publish", { name: "beta-skill", tree: tree2, env: { FACTORY_SKILL_PUBLISH_RESUME_WAIT_SEC: "0" } });
    expect(stuck.ok).toBe(false);
    expect(stuck.output).toContain("held by another run");
    expect(main()).toBe(before);
  });

  it("keeps both index and changelog lines of two runs that publish from the same base", async () => {
    const a = newRun("run-a");
    const b = newRun("run-b");
    expect(b.base).toBe(a.base);
    const treeA = finished(a, "alpha-skill");
    const treeB = finished(b, "beta-skill");
    const wait = { FACTORY_SKILL_PUBLISH_WAIT_SEC: "20" };
    for (const [run, name, tree, issue] of [[a, "alpha-skill", treeA, "5"], [b, "beta-skill", treeB, "6"]] as const) {
      expect((await step(run, "publish_turn", { name, tree, issue, env: wait })).ok).toBe(true);
      const pub = await step(run, "publish", { name, tree, issue });
      expect(pub.output, name).toMatch(/^PUBLISHED: /m);
      expect(held(run.id)).not.toContain("@skill-publish");
    }
    expect(git(remote, "log", "--format=%s", "main").split("\n")).toEqual(["Add skill beta-skill (#6)", "Add skill alpha-skill (#5)", "init"]);
    for (const file of ["README.md", "CHANGELOG.md"]) {
      const text = onMain(file);
      expect(text, file).not.toContain("<<<<<<<");
      expect(text.trim().split("\n").filter((l) => l.startsWith("- ")).sort((x, y) => (x < y ? -1 : 1)), file).toEqual(["- alpha-skill", "- beta-skill", "- old"]);
    }
    expect(git(remote, "rev-parse", "main:skills/alpha-skill")).toBe(treeA);
    expect(git(remote, "rev-parse", "main:skills/beta-skill")).toBe(treeB);
    // one commit each, and the second one only adds to the files of the first
    expect(git(remote, "rev-list", "--count", "main")).toBe("3");
  });

  it("refuses a README change that removes a line, and main stays as it was", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill", { index: false });
    writeFileSync(join(run.ws, "README.md"), "# Skills\n\n- renamed\n");
    await step(run, "publish_turn", { tree });
    const before = main();
    const pub = await step(run, "publish", { tree });
    expect(pub.ok).toBe(false);
    expect(pub.output).toMatch(/README\.md: only add lines/);
    expect(main()).toBe(before);
    expect(held("run-a")).not.toContain("@skill-publish");
  });

  it("checks the commit that is already made: a removed line of the index is caught after the merge too", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill", { index: false });
    writeFileSync(join(run.ws, "README.md"), "# Skills\n\n- renamed\n");
    git(run.ws, "add", "--", "README.md");
    git(run.ws, "commit", "-qm", "Add skill alpha-skill (#5)");
    await step(run, "publish_turn", { tree });
    const before = main();
    const pub = await step(run, "publish", { tree });
    expect(pub.ok).toBe(false);
    expect(pub.output).toContain("only add lines");
    expect(main()).toBe(before);
  });

  it("does not accept a draft restored over a newer main: publish says to start a new run and keeps the other change", async () => {
    const { run, tree } = staleDraft();
    const before = main();
    await step(run, "publish_turn", { change: "change", tree });
    const pub = await step(run, "publish", { change: "change", tree });
    expect(pub.ok).toBe(false);
    expect(pub.output).toContain("start a new run");
    expect(main()).toBe(before);
    expect(onMain("skills/alpha-skill/SKILL.md")).toContain("version: 1.0.0");
    expect(held(run.id)).not.toContain("@skill-publish");
  });

  it("is safe to run again after the push", async () => {
    const run = newRun("run-a");
    const tree = finished(run, "alpha-skill");
    await step(run, "publish_turn", { tree });
    expect((await step(run, "publish", { tree })).ok).toBe(true);
    const sha = main();
    await step(run, "publish_turn", { tree });
    const again = await step(run, "publish", { tree });
    expect(again.output).toContain("already on main");
    expect(main()).toBe(sha);
    expect(held("run-a")).not.toContain("@skill-publish");
  });
});
