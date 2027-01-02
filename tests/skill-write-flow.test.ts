import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, reposPath, setRepoSettings } from "../src/auth/repos.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// test-budget: 18 end-to-end runs of the whole flow (real git, real step processes, about 4 s each); the decisions of single steps are tested in tests/skill-write-turns.test.ts
// The skill-write flow end to end: fake claude, fake scf, fake gh and a bare repository as the remote.
const REPO = "acme/app";
const DEMO = resolve("tests/fixtures/skill-write/demo-skill");
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const FAKES = ["FAKE_SKILL_PLAN", "FAKE_SKILL_SRC", "FAKE_SKILL_NAME", "FAKE_SKILL_REVIEW", "FAKE_SKILL_BAD_ONCE", "FAKE_SCF_EFFECT", "FAKE_SCF_WITH", "FAKE_SCF_WITH_OLD", "FAKE_SCF_EFFECT_OLD", "FAKE_SCF_LIFECYCLE_FAIL", "FAKE_SCF_HISTORY", "FAKE_GH_ISSUE_BODIES", "FAKE_SCF_LOG", "FAKE_GH_COMMENTS", "FAKE_SCF_SCREEN_EASY", "FACTORY_CLI_BIN"];
const flowOf = () => parseFlow(readFileSync("flows/skill-write.yaml", "utf8"), "flows/skill-write.yaml");

describe("skill-write flow", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let rec: { id: string };
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 1 });
  const runsDir = () => join(gh.tmp, "runs");
  const scfLog = () => join(gh.tmp, "scf.log");

  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    const bin = join(gh.tmp, "fake-scf.sh");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve("tests/fixtures/fake-scf.mjs")}" "$@"\n`);
    chmodSync(bin, 0o755);
    Object.assign(process.env, { FACTORY_CLI_BIN: bin, FAKE_SCF_LOG: scfLog(), FAKE_SKILL_SRC: DEMO });
    rmSync(reposPath(), { force: true });
    rec = addRepo("11111111-1111-4111-8111-111111111111", `https://github.com/${REPO}`, { ownerOk: () => true });
    setRepoSettings(rec.id, { kind: "skill-library" });
  });
  afterEach(() => gh.restore());

  const watcher = () => new Watcher(WatcherSchema.parse({
    id: "sw", github_repo: REPO, label: "Skill_write", flow: "skill-write", one_at_a_time: true,
    status_labels: LABELS, remove_on_done: ["Skill_write"], vars: {},
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const issues = (n: number, labels: string[] = ["Skill_write"], body = "") => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: n, title: `Skill ${n}`, body, labels: labels.map((name) => ({ name })) }]);
    if (body) process.env.FAKE_GH_ISSUE_BODIES = JSON.stringify({ [String(n)]: body });
  };
  const CHANGE_PLAN = "SKILL_NAME: demo-skill\nSKILL_CHANGE: change\n## What it must teach\n- x\n## Sample tasks\n- y\nPLAN_STATUS: READY";
  const IMPROVE_BODY = "### What to do\n\n- Installed: `demo-id@1.0.0`\n\n<!-- scf skill-improve=demo-skill -->";
  const foundryComment = (body: string) => ({ author: { login: "foundry-owner" }, createdAt: "2026-01-01T00:00:00Z", viewerDidAuthor: true, body });
  const scfCalls = () => readFileSync(scfLog(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  /** The deprecate calls (the history reads of a second failure are not counted). */
  const lifecycleCalls = () => scfCalls().filter((c) => c[1] === "lifecycle" && c[3] === "deprecated");
  const settle = async () => {
    await scheduler.idle();
    await new Promise((r) => setTimeout(r, 300));
  };
  const runOf = (issue: string) => scheduler.list().find((s) => s.flow === "skill-write" && s.vars.issue === issue);
  const ids = (issue: string) => runOf(issue)!.history.map((h) => h.id);
  const mainLog = () => gh.remoteGit("log", "--format=%s", "main").trim().split("\n");
  const wc = () => {
    const dir = mkdtempSync(join(gh.tmp, "wc-"));
    execFileSync("git", ["clone", "-q", gh.remote, dir]);
    return dir;
  };
  /** A commit on the remote main made by someone else. */
  const pushToMain = (files: Record<string, string>, message: string) => {
    const dir = wc();
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", message], { cwd: dir });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: dir });
    rmSync(dir, { recursive: true, force: true });
  };
  /** The skill is on main at a lower version than the one the writer produces. */
  const seedOld = () => pushToMain({ "skills/demo-skill/SKILL.md": readFileSync(join(DEMO, "SKILL.md"), "utf8").replace("Keeps", "Old: keeps").replace("version: 1.0.0", "version: 0.9.0") }, "Add skill demo-skill");
  const rejectMainOnce = () => {
    const flag = join(gh.tmp, "rejected-once");
    writeFileSync(join(gh.remote, "hooks", "pre-receive"), [
      "#!/bin/sh",
      "while read old new ref; do",
      `  if [ "$ref" = refs/heads/main ] && [ ! -f "${flag}" ]; then touch "${flag}"; echo "push refused by the test hook" >&2; exit 1; fi`,
      "done",
    ].join("\n"), { mode: 0o755 });
  };

  it("is shaped as planned: no issue text in shell commands, a bounded writer, a read-only reviewer, one stop step", () => {
    const flow = flowOf();
    // runs of one library go on at the same time: only skill_turn (same skill) and publish_turn (the push) take turns, with area locks
    expect(flow.one_per_repo).toBeUndefined();
    expect(flow.steps.map((s) => s.id)).toEqual(["clone", "read_issue", "plan", "pick", "skill_turn", "skill_base", "write", "check", "screen", "measure", "review", "after_review", "publish_turn", "publish", "report", "ask_for_info"]);
    // a wait of hours sits in a step without repository access: the token of the step after it is made when the wait is over
    for (const [id, access] of [["skill_turn", undefined], ["skill_base", true], ["publish_turn", undefined], ["publish", true]] as const) {
      expect((flow.steps.find((s) => s.id === id) as { repo_access?: boolean }).repo_access, id).toBe(access);
    }
    for (const s of flow.steps) if (s.type === "shell") expect(s.run, s.id).not.toMatch(/\{\{\s*(task|steps\.)/);
    const write = flow.steps.find((s) => s.id === "write") as { max_visits: number; allowed_tools: string[] };
    expect(write.max_visits).toBe(10);
    expect((flow.steps.find((s) => s.id === "check") as { max_visits: number }).max_visits).toBe(11);
    // every write that passes the check is screened: screen may run as often as check (the default of 5 failed a run)
    expect((flow.steps.find((s) => s.id === "screen") as { max_visits: number }).max_visits).toBe(11);
    // a rewrite after the review keeps the sample tasks that told the two runs apart
    expect((flow.steps.find((s) => s.id === "write") as { prompt: string }).prompt).toContain("Never make a task easier to pass without the skill.");
    // the writer runs one fixed command (the check pick wrote) and ls; never node, git or a shell of its own choice
    expect(write.allowed_tools).toEqual(["Read", "Edit", "Write", "Glob", "Grep", "Bash(ls*)", "Bash(sh .git/scf-check)"]);
    expect(flow.limits?.max_cost_usd).toBe(40);
    for (const id of ["plan", "review"]) expect((flow.steps.find((s) => s.id === id) as { allowed_tools: string[] }).allowed_tools).toEqual(["Read", "Glob", "Grep"]);
    expect(flow.steps.filter((s) => s.on_success === "stop").map((s) => s.id)).toEqual(["ask_for_info"]);
    expect(flow.steps.find((s) => s.id === "ask_for_info")).toMatchObject({ jump_only: true, resume_from: "clone" });
  });

  it("writes a new skill, publishes exactly that folder to main, comments the scores and closes the issue", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.reason).toBeUndefined();
    expect(run.status).toBe("succeeded");
    expect(ids("5")).toEqual(["clone", "read_issue", "plan", "pick", "skill_turn", "skill_base", "write", "check", "screen", "measure", "review", "publish_turn", "publish", "report"]);
    expect(mainLog()[0]).toBe("Add skill demo-skill (#5)");
    const files = gh.remoteGit("show", "--name-only", "--format=", "main").trim().split("\n");
    expect(files.length).toBeGreaterThan(3);
    expect(files.every((f) => f.startsWith("skills/demo-skill/"))).toBe(true);
    expect(files).toContain("skills/demo-skill/evals/suite.yaml");
    expect(readFileSync(scfLog(), "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([["skills", "effect", "skills/demo-skill", "--screen"], ["skills", "effect", "skills/demo-skill"]]);
    // the agent runs of screen and measure count toward the run
    expect(run.history.find((h) => h.id === "screen")!.costUsd).toBeCloseTo(0.25);
    expect(run.history.find((h) => h.id === "measure")!.costUsd).toBeCloseTo(1.5);
    expect(run.totalCostUsd).toBeGreaterThanOrEqual(1.75);
    // the writer's own check command, written by pick
    expect(readFileSync(join(run.workdir!, ".git", "scf-check"), "utf8")).toMatch(/^#!\/bin\/sh\nexec node '.+\/tools\/skill-check' demo-skill [0-9a-f]{40}\n$/);
    const comment = gh.comments().find((c) => c.body.includes("wrote the skill"))!;
    expect(comment.body).toMatch(/\nEFFECT demo@1\.0\.0 helps /);
    expect(comment.body).toContain(`<!-- claude-factory run=${run.runId} -->`);
    expect(gh.ghLog()).toMatch(/gh issue close 5 --repo acme\/app --reason completed/);
  }, 120_000);

  it("changes an existing skill", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    issues(6);
    await watcher().tick();
    await settle();
    expect(runOf("6")!.status).toBe("succeeded");
    expect(mainLog()[0]).toBe("Change skill demo-skill (#6)");
    expect(gh.remoteGit("show", "main:skills/demo-skill/SKILL.md")).not.toContain("Old:");
    // a change is measured twice: the new folder and the old one, on the new suite
    const calls = scfCalls().filter((c) => !c.includes("--screen"));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(["skills", "effect", "skills/demo-skill"]);
    expect(calls[1]![2]).toMatch(/^\/.*\/skills\/demo-skill$/);
    expect(calls[1]![3]).toBe("skills/demo-skill/evals/suite.yaml");
    expect(gh.comments().find((c) => c.body.includes("wrote the skill"))!.body).toContain("COMPARE: better");
    // both measurements count toward the run: the new version and the old one
    expect(runOf("6")!.history.find((h) => h.id === "measure")!.costUsd).toBeCloseTo(3);
  }, 120_000);

  it("does not publish a change that scores lower than the old version, and stops with both scores", async () => {
    seedOld();
    const before = mainLog();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    process.env.FAKE_SCF_WITH = "10/12";
    process.env.FAKE_SCF_WITH_OLD = "11/12";
    issues(14);
    await watcher().tick();
    await settle();
    expect(runOf("14")!.status).toBe("stopped");
    expect(ids("14").at(-1)).toBe("ask_for_info");
    expect(ids("14")).not.toContain("publish");
    expect(mainLog()).toEqual(before);
    const c = gh.comments().find((x) => x.body.includes("does not score as well"))!;
    expect(c.body).toContain("COMPARE: not-better (not-better-than-old)");
    expect(c.body).toMatch(/\nOLD EFFECT demo@1\.0\.0 helps /);
    expect(lifecycleCalls()).toEqual([]);
  }, 120_000);

  it("does not publish a change whose runs cannot be compared with the old version", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    process.env.FAKE_SCF_WITH_OLD = "5/6";
    issues(15);
    await watcher().tick();
    await settle();
    expect(runOf("15")!.status).toBe("stopped");
    expect(gh.comments().find((x) => x.body.includes("does not score as well"))!.body).toContain("(not-comparable)");
  }, 120_000);

  it("on an improve issue the first failure only counts, the second deprecates the skill and labels the issue", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    process.env.FAKE_SCF_WITH = "10/12";
    process.env.FAKE_SCF_WITH_OLD = "11/12";
    issues(16, ["Skill_write"], IMPROVE_BODY);
    await watcher().tick();
    await settle();
    expect(runOf("16")!.status).toBe("stopped");
    expect(lifecycleCalls()).toEqual([]);
    const first = gh.comments().find((x) => x.body.includes("does not score as well"))!;
    expect(first.body).toContain("first try");
    // a reply resumes the same run, so the marker names the run and the time of the try
    expect(first.body).toContain(`<!-- scf skill-improve-failed run=${runOf("16")!.runId}-`);

    // a person replies; the second try fails too, and the first failure is read from the comments
    issues(16, ["Skill_write", "Factory_needs_info"], IMPROVE_BODY);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({
      comments: [foundryComment(first.body), { author: { login: "marcel" }, createdAt: "2026-01-01T01:00:00Z", body: "Try again." }],
      labels: [],
    });
    await watcher().tick();
    await settle();
    const calls = lifecycleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 5)).toEqual(["skills", "lifecycle", "demo-id@1.0.0", "deprecated", "--reason"]);
    expect(calls[0]![5]).toBe("did not improve in 2 tries (issue #16)");
    const second = gh.comments().filter((x) => x.body.includes("does not score as well")).at(-1)!;
    expect(second.body).toContain("**deprecated**");
    expect(gh.ghLog()).toMatch(/--add-label Factory_needs_info/);
  }, 240_000);

  it("says so when the skill could not be set to deprecated, and still labels the issue", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    process.env.FAKE_SCF_WITH = "10/12";
    process.env.FAKE_SCF_WITH_OLD = "11/12";
    process.env.FAKE_SCF_LIFECYCLE_FAIL = "1";
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [foundryComment("earlier\n<!-- scf skill-improve-failed run=20260101-000000-abcd -->\n<!-- claude-factory run=20260101-000000-abcd -->")], labels: [] });
    issues(17, ["Skill_write"], IMPROVE_BODY);
    await watcher().tick();
    await settle();
    expect(lifecycleCalls()).toHaveLength(1);
    const c = gh.comments().find((x) => x.body.includes("does not score as well"))!;
    expect(c.body).toContain("could **not** be set to deprecated");
    expect(c.body).not.toContain("is now **deprecated**");
    expect(gh.ghLog()).toMatch(/--add-label Factory_needs_info/);
  }, 120_000);

  it("does not deprecate a quarantined version after two failed tries: the quarantine stays and the issue is labelled", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    process.env.FAKE_SCF_WITH = "10/12";
    process.env.FAKE_SCF_WITH_OLD = "11/12";
    process.env.FAKE_SCF_HISTORY = "#1 2026-01-01T00:00:00.000Z cli active → quarantined: unsafe";
    issues(19, ["Skill_write"], IMPROVE_BODY);
    await watcher().tick();
    await settle();
    const first = gh.comments().find((x) => x.body.includes("does not score as well"))!;
    issues(19, ["Skill_write", "Factory_needs_info"], IMPROVE_BODY);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({
      comments: [foundryComment(first.body), { author: { login: "marcel" }, createdAt: "2026-01-01T01:00:00Z", body: "Try again." }],
      labels: [],
    });
    await watcher().tick();
    await settle();
    expect(lifecycleCalls()).toEqual([]);
    expect(scfCalls().filter((c) => c[1] === "lifecycle").map((c) => c.length)).toEqual([3]);
    const second = gh.comments().filter((x) => x.body.includes("does not score as well")).at(-1)!;
    expect(second.body).toContain("its state is quarantined");
    expect(second.body).not.toContain("is now **deprecated**");
    expect(gh.ghLog()).toMatch(/--add-label Factory_needs_info/);
  }, 240_000);

  it("fails the run when an improve issue names another skill than the plan", async () => {
    seedOld();
    process.env.FAKE_SKILL_PLAN = CHANGE_PLAN;
    issues(18, ["Skill_write"], IMPROVE_BODY.replace("skill-improve=demo-skill", "skill-improve=other-skill"));
    await watcher().tick();
    await settle();
    expect(runOf("18")!.status).toBe("failed");
    expect(runOf("18")!.history.at(-1)!.output).toContain("a different skill");
  }, 120_000);

  it("sends a failed check back to the writer and publishes the second try without the stray file", async () => {
    process.env.FAKE_SKILL_BAD_ONCE = join(gh.tmp, "bad-once");
    issues(7);
    await watcher().tick();
    await settle();
    expect(runOf("7")!.status).toBe("succeeded");
    expect(ids("7").filter((i) => i === "write")).toHaveLength(2);
    const checks = runOf("7")!.history.filter((h) => h.id === "check").map((h) => h.output);
    expect(checks).toHaveLength(2);
    expect(checks[0]).toContain("PROBLEM changed outside skills/demo-skill/: notes.txt");
    expect(checks[0]).toMatch(/^CHECK: failed$/m);
    expect(checks[1]).toMatch(/^CHECK: ok$/m);
    expect(gh.remoteGit("ls-tree", "--name-only", "main").split("\n")).not.toContain("notes.txt");
  }, 120_000);

  it("stops with the scores when the skill does not help, publishes nothing, and a reply starts again at clone", async () => {
    process.env.FAKE_SCF_EFFECT = "no-measurable-effect";
    issues(8);
    const before = mainLog();
    await watcher().tick();
    await settle();
    const run = runOf("8")!;
    expect(run.status).toBe("stopped");
    expect(run.reason).toContain('stopped at step "ask_for_info"');
    // the first measurement without effect sends the sample tasks back to the writer once; the second one asks
    expect(ids("8")).toEqual(["clone", "read_issue", "plan", "pick", "skill_turn", "skill_base", "write", "check", "screen", "measure", "write", "check", "screen", "measure", "ask_for_info"]);
    const measures = run.history.filter((h) => h.id === "measure").map((h) => h.output);
    expect(measures[0]).toMatch(/^MEASURE: retask$/m);
    expect(measures[1]).toMatch(/^MEASURE: no-help$/m);
    expect(mainLog()).toEqual(before);
    const asked = gh.comments().find((c) => c.body.includes("does not measurably help"))!;
    expect(asked.body).toMatch(/\nEFFECT demo@1\.0\.0 no-measurable-effect /);
    // a decision for the owner, never answered with the recommendations
    expect(asked.body).toContain("**Kind:** owner_action");
    expect(asked.body).not.toContain("Nothing needed from you");
    expect(gh.ghLog()).not.toContain("gh issue close");
    expect(gh.ghLog()).toMatch(/--add-label Factory_needs_info/);

    // a person replies; the scores are better now
    process.env.FAKE_SCF_EFFECT = "helps";
    issues(8, ["Skill_write", "Factory_needs_info"]);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({
      comments: [
        { author: { login: "foundry-owner" }, createdAt: "2026-01-01T00:00:00Z", body: asked.body },
        { author: { login: "marcel" }, createdAt: "2026-01-01T01:00:00Z", body: "Please try again, the tasks were too easy." },
      ],
      labels: [],
    });
    await watcher().tick();
    await settle();
    const again = runOf("8")!;
    expect(again.status).toBe("succeeded");
    const clones = again.history.filter((h) => h.id === "clone");
    expect(clones.length).toBe(2);
    // the resumed run keeps the draft it wrote, and pick still sees a new skill (main does not have it)
    expect(clones[0]!.output).not.toContain("DRAFT:");
    expect(clones[1]!.output).toContain("DRAFT: skills/demo-skill holds the draft of the last try");
    expect(clones[1]!.output).toMatch(/Skills in this repository:\n\(none\)/);
    expect(mainLog()[0]).toBe("Add skill demo-skill (#8)");
  }, 180_000);

  it("sends the first review with changes back to the writer, and stops for the review notes of the second", async () => {
    process.env.FAKE_SKILL_REVIEW = "SKILL.md overlaps the java skill.\nVERDICT: CHANGES";
    issues(9);
    const before = mainLog();
    await watcher().tick();
    await settle();
    expect(runOf("9")!.status).toBe("stopped");
    expect(ids("9").slice(6)).toEqual(["write", "check", "screen", "measure", "review", "after_review", "write", "check", "screen", "measure", "review", "after_review", "ask_for_info"]);
    expect(runOf("9")!.history.filter((h) => h.id === "after_review").map((h) => h.output?.trim())).toEqual(["REVIEW: rewrite", "REVIEW: ask"]);
    const asked = gh.comments().find((c) => c.body.includes("the review asks for changes"))!;
    expect(asked.body).toContain("overlaps the java skill");
    expect(asked.body).toContain("**Kind:** owner_action");

    // a watcher that answers questions itself leaves this one to the owner: no /defaults, the run is not resumed
    issues(9, ["Skill_write", "Factory_needs_info"]);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [foundryComment(asked.body)], labels: [] });
    const auto = new Watcher(WatcherSchema.parse({
      id: "sw", github_repo: REPO, label: "Skill_write", flow: "skill-write", one_at_a_time: true, auto_defaults: true,
      status_labels: LABELS, remove_on_done: ["Skill_write"], vars: {},
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
    const posted = gh.comments().length;
    await auto.tick();
    await settle();
    expect(gh.comments().slice(posted).some((c) => c.body.includes("/defaults"))).toBe(false);
    expect(runOf("9")!.status).toBe("stopped");
    expect(auto.status.holds?.find((h) => h.issue === 9)?.next.kind).toBe("owner_action");
    expect(mainLog()).toEqual(before);
  }, 120_000);

  it("sends a task the screen finds too easy back to the writer before measuring", async () => {
    process.env.FAKE_SCF_SCREEN_EASY = join(gh.tmp, "easy-once");
    issues(20);
    await watcher().tick();
    await settle();
    const run = runOf("20")!;
    expect(run.status).toBe("succeeded");
    expect(ids("20").slice(6, 12)).toEqual(["write", "check", "screen", "write", "check", "screen"]);
    const screens = run.history.filter((h) => h.id === "screen").map((h) => h.output);
    expect(screens[0]).toMatch(/^SCREEN first-task: passes without the skill/m);
    expect(screens[0]).toMatch(/^SCREEN_ROUND: 1\nSCREEN: retask$/m);
    expect(screens[1]).toMatch(/^SCREEN_ROUND: 1\nSCREEN: ok$/m);
    expect(scfCalls().filter((c) => !c.includes("--screen"))).toHaveLength(1);
  }, 120_000);

  it("publishes when the review has no blocking point, and puts its other notes in the closing comment", async () => {
    process.env.FAKE_SKILL_REVIEW = "## Blocking\nnone\n## Worth fixing later\n- references/a.md: add the Kafka 4 default.\n## For a person\n- README: add the skill to the index.\nVERDICT: APPROVE";
    issues(21);
    await watcher().tick();
    await settle();
    expect(runOf("21")!.status).toBe("succeeded");
    const c = gh.comments().find((x) => x.body.includes("wrote the skill"))!;
    expect(c.body).toContain("Review notes that did not block publishing");
    expect(c.body).toContain("add the Kafka 4 default");
    expect(c.body).toContain("README: add the skill to the index");
    expect(c.body.match(/VERDICT: APPROVE/g)).toHaveLength(1);
  }, 120_000);

  it("cannot push main when the repository is not marked as a skill library", async () => {
    setRepoSettings(rec.id, { mainBranch: "main" });
    issues(10);
    const before = mainLog();
    await watcher().tick();
    await settle();
    const run = runOf("10")!;
    expect(run.status).not.toBe("succeeded");
    expect(run.history.find((h) => h.id === "publish")!.output).toContain("protected branch 'main' is blocked");
    expect(mainLog()).toEqual(before);
  }, 120_000);

  it("publishes once after a push that failed behind the commit, and the pushed folder is the measured tree", async () => {
    rejectMainOnce();
    issues(11);
    await watcher().tick();
    await settle();
    const failed = runOf("11")!;
    expect(failed.status).toBe("failed");
    expect(failed.history.at(-1)!.id).toBe("publish");
    expect(mainLog().filter((s) => s.includes("demo-skill"))).toEqual([]);
    const tree = /^SKILL_TREE: (\w+)$/m.exec(failed.history.find((h) => h.id === "measure")!.output)![1]!;
    scheduler.submit({ kind: "resume", runId: failed.runId, from: "publish" });
    await settle();
    expect(runOf("11")!.status).toBe("succeeded");
    expect(mainLog().filter((s) => s === "Add skill demo-skill (#11)")).toHaveLength(1);
    expect(gh.remoteGit("rev-parse", "main:skills/demo-skill").trim()).toBe(tree);
  }, 180_000);

  it("refuses to publish when the same skill changed on main during the run", async () => {
    rejectMainOnce();
    issues(12);
    await watcher().tick();
    await settle();
    expect(runOf("12")!.status).toBe("failed");
    pushToMain({ "skills/demo-skill/SKILL.md": "---\nname: demo-skill\n---\nsomeone else\n" }, "Someone else wrote it");
    const tip = gh.remoteGit("rev-parse", "main");
    scheduler.submit({ kind: "resume", runId: runOf("12")!.runId, from: "publish" });
    await settle();
    expect(runOf("12")!.status).toBe("failed");
    expect(runOf("12")!.history.at(-1)!.output).toContain("start a new run");
    expect(gh.remoteGit("rev-parse", "main")).toBe(tip);
  }, 180_000);

  it("rebases onto an unrelated change on main and still pushes the measured tree", async () => {
    rejectMainOnce();
    issues(13);
    await watcher().tick();
    await settle();
    const failed = runOf("13")!;
    expect(failed.status).toBe("failed");
    const tree = /^SKILL_TREE: (\w+)$/m.exec(failed.history.find((h) => h.id === "measure")!.output)![1]!;
    pushToMain({ "docs/other.md": "unrelated\n" }, "Unrelated change");
    scheduler.submit({ kind: "resume", runId: failed.runId, from: "publish" });
    await settle();
    expect(runOf("13")!.status).toBe("succeeded");
    expect(mainLog().slice(0, 2)).toEqual(["Add skill demo-skill (#13)", "Unrelated change"]);
    expect(gh.remoteGit("rev-parse", "main:skills/demo-skill").trim()).toBe(tree);
  }, 180_000);
});
