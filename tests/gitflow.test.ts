import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { testedDir, testedKey } from "../src/self-update-tests.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { planSkillRequest } from "../src/skills/request.js";
import { steppedAsideFor, Watcher } from "../src/queue/watcher.js";
import { reportFirst } from "../src/next-step.js";
import { claudeBin, closing, fakeGithub, first } from "./helpers/fake-github.js";

// Gitflow: one feature branch per issue, merged into develop by the factory (in parallel when
// the code areas differ); develop goes to main once a day in one pull request.
const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const VARS = { test_cmd: "! grep -q BUG feature.txt 2>/dev/null", docs_required: "docs/CHANGELOG.md", union_merge_files: "docs/CHANGELOG.md" };
const FAKES = ["FAKE_CODEX_VERDICT", "FAKE_CODEX_PLAN_VERDICT", "FAKE_CODEX_CODE_VERDICT", "FAKE_SIZE", "FAKE_AREAS", "FAKE_RISK", "FAKE_GH_COMMENTS", "FAKE_GH_ISSUE_LABELS", "FAKE_ISSUE_PLAN", "FAKE_SKILL_REQUEST", "FAKE_PLAN_REWRITE", "FAKE_RESOLVE_PICK"];

beforeAll(() => {
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  process.env.AREA_LOCK_POLL_MS = "100";
});

// The steps of a plain story: the test tiers add none; the time budget of the test files is measured before the review.
const TODAY_IDS = [
  "pull_ticket", "feature_branch", "baseline_tests", "plan", "plan_review", "size_gate", "risk_gate", "close_parts", "claim_areas",
  "gate_checks", "implement", "guard", "run_tests", "test_budget_1", "review_1", "security_gate", "security_settle", "risky_check", "risky_approve", "findings_list", "docs", "final_guard", "commit", "push_feature",
  "merge_scan_gate", "pretest_merge", "pretest_tests", "merge_develop", "merged_scan_gate", "test_develop", "risky_gate_develop", "merge_approval_facts", "push_develop", "report",
];

// test-budget: this file runs the whole story and release pipeline end to end with the fake gh and claude (about 9 s per run,
// 60 s or more alone). It was over the 20 s budget before the update rehearsal case; the case adds three runs. Splitting it
// would not make the runs shorter, so it keeps its one file.
// Full pipeline runs: about 40 s alone, past the 60 s default on a busy machine.
describe("gitflow pipeline", { timeout: 180_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  // develop is not protected here: the factory merges into it itself.
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 3 });
  const runsDir = () => join(gh.tmp, "runs");

  beforeEach(() => {
    gh = fakeGithub();
    process.env.FACTORY_LOCK_DIR = join(gh.tmp, "locks");
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
  });
  afterEach(() => gh.restore());

  const watcher = (vars: Record<string, string> = {}) => new Watcher(WatcherSchema.parse({
    id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-gitflow", max_per_tick: 2,
    status_labels: LABELS, remove_on_done: ["Factory_go"], dependency_done_labels: ["Factory_done"], vars: { ...VARS, ...vars },
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const issues = (...nums: number[]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(nums.map((number) => ({ number, title: `issue ${number}`, labels: [{ name: "Factory_go" }] })));
  };
  const settle = async () => {
    await scheduler.idle();
    await new Promise((r) => setTimeout(r, 300));
  };
  const runOf = (issue: string) => scheduler.list().find((s) => s.flow === "issue-gitflow" && s.vars.issue === issue);
  const log0 = () => gh.ghLog();

  it("codes an issue on its own feature branch and merges it into develop (created from main)", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.reason).toBeUndefined();
    expect(run.status).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(ids.slice(0, 3)).toEqual(["pull_ticket", "feature_branch", "baseline_tests"]);
    expect(ids).toEqual(expect.arrayContaining(["size_gate", "risk_gate", "claim_areas", "implement", "push_feature", "merge_develop", "test_develop", "push_develop", "report"]));
    // Without tiers there is no extra step, the full command runs, and each tier step says so.
    expect(ids).toEqual(TODAY_IDS);
    const said = (id: string) => run.history.find((h) => h.id === id)!.output;
    expect(said("run_tests")).toContain("static checks: none found for this project");
    // quick_test_cmd is auto by default; this test command has no selection, so all of it runs and the step says so.
    expect(said("run_tests")).toContain("affected tests: the full suite runs — there is no test selection for this test command");
    for (const id of ["baseline_tests", "run_tests", "pretest_tests"]) expect(said(id), id).toContain(`$ ${VARS.test_cmd}`);
    expect(run.history.find((h) => h.id === "feature_branch")!.output).toContain("BRANCH: feature/5-add-a-feature (new, from develop)");
    expect(gh.remoteGit("log", "--format=%s", "develop")).toMatch(/^Merge #5: Add a feature \(feature\/5-add-a-feature\)/);
    expect(gh.remoteGit("show", "develop:feature.txt")).toBe("implemented #5\n");
    expect(gh.remoteGit("log", "--format=%s", "main")).not.toContain("#5"); // main untouched
    // Merged into develop, so the feature branch is deleted on the remote.
    expect(run.history.find((h) => h.id === "push_develop")!.output).toContain("deleted the merged branch feature/5-add-a-feature");
    // the full commit goes on a line of its own (the monitor reads it); the PUSHED line stays as it was
    const pushed = run.history.find((h) => h.id === "push_develop")!.output;
    expect(pushed).toMatch(/^COMMIT: [0-9a-f]{40}$/m);
    expect(pushed).toMatch(/^PUSHED: /m);
    expect(gh.remoteGit("branch", "--list", "feature/*").trim()).toBe("");
    expect(log0()).toMatch(/gh issue close 5 --repo acme\/app --reason completed/); // done = merged into develop
    const log = gh.ghLog();
    expect(log).toContain("merged it into `develop`");
    expect(log).toContain("with the daily release pull request");
    const result = gh.comments().find((c) => c.issue === 5 && c.body.includes("merged it into"))!.body;
    expect(first(result)).toBe(reportFirst("ships"));
    expect(result.split("\n")[2]).toMatch(/^🤖 \*\*Spaghetti Code Foundry\*\* implemented this on `feature\/5-add-a-feature` and merged it into `develop` /);
    expect(closing(result)).toEqual(["_It goes to `main` with the daily release pull request._", `<!-- claude-factory run=${run.runId} -->`]);
    expect(log).toMatch(/gh issue edit 5 .*--add-label Factory_done/);
  });

  it("a security gate blocks a story that adds a finding, and develop is not changed (#1720)", async () => {
    issues(5);
    await watcher({ merge_gate_cmds: `FAKE_SARIF_MARKER="implemented #5" node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}` }).tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status).toBe("failed");
    const ids = run.history.map((h) => h.id);
    expect(ids.at(-1)).toBe("merge_scan_gate");
    expect(ids).not.toContain("merge_develop");
    const said = run.history.find((h) => h.id === "merge_scan_gate")!.output;
    expect(said).toContain("fixture/unsafe-eval");
    expect(said).toContain("feature.txt:1");
    expect(gh.remoteGit("log", "--format=%s", "develop")).not.toContain("Merge #5");
  });

  it("codes two issues in parallel on different areas and merges both into develop, resolving conflicts", async () => {
    issues(6, 7);
    await watcher().tick();
    await settle();
    const [a, b] = [runOf("6")!, runOf("7")!];
    expect([a.status, b.status, a.reason, b.reason]).toEqual(["succeeded", "succeeded", undefined, undefined]);
    const develop = gh.remoteGit("log", "--format=%s", "develop");
    expect(develop).toContain("Merge #6:");
    expect(develop).toContain("Merge #7:");
    // Both wrote feature.txt: the second merge conflicted and the agent kept both sides.
    expect([a, b].some((r) => r.history.some((h) => h.id === "resolve_conflicts"))).toBe(true);
    const feature = gh.remoteGit("show", "develop:feature.txt");
    expect(feature).toContain("implemented #6");
    expect(feature).toContain("implemented #7");
    expect(feature).not.toMatch(/<<<<<<<|>>>>>>>/);
    // The changelog merged by itself (union): both entries, no conflict markers.
    const changelog = gh.remoteGit("show", "develop:docs/CHANGELOG.md");
    expect(changelog).toContain("#6");
    expect(changelog).toContain("#7");
  });

  it("brings develop up to date with main first (e.g. a pull request merged elsewhere)", async () => {
    issues(5);
    const w = watcher();
    await w.tick();
    await settle();
    // Something lands on main that develop doesn't have.
    const work = mkdtempSync(join(tmpdir(), "hotfix-"));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
    git("clone", "-q", process.env.FAKE_GH_REMOTE!, ".");
    writeFileSync(join(work, "hotfix.txt"), "fix\n");
    git("add", "."); git("commit", "-qm", "hotfix on main"); git("push", "-q", "origin", "main");
    issues(6);
    await w.tick();
    await settle();
    expect(runOf("6")!.history.find((h) => h.id === "feature_branch")!.output).toContain("brought develop up to date with main");
    expect(gh.remoteGit("show", "develop:hotfix.txt")).toBe("fix\n");
    expect(gh.remoteGit("log", "--format=%s", "develop")).toMatch(/Merge #6:[\s\S]*Merge main into develop/);
  }, 180_000); // two full pipeline runs: about 40 s alone, over the 60 s default on a busy machine

  it("does not wait for a busy develop to bring it up to date with main: it starts the branch and a later run merges main", async () => {
    issues(5);
    const w = watcher();
    await w.tick();
    await settle();
    const work = mkdtempSync(join(tmpdir(), "hotfix-"));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
    git("clone", "-q", process.env.FAKE_GH_REMOTE!, ".");
    writeFileSync(join(work, "hotfix.txt"), "fix\n");
    git("add", "."); git("commit", "-qm", "hotfix on main"); git("push", "-q", "origin", "main");
    // Another run holds develop (it is testing its merge).
    const other = join(gh.tmp, "other-run");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "run.json"), JSON.stringify({ status: "running" }));
    const lockDir = join(gh.tmp, "locks", "acme_app");
    mkdirSync(lockDir, { recursive: true });
    const lock = join(lockDir, "other__1.json");
    writeFileSync(lock, JSON.stringify({ runId: "other", runDir: other, areas: ["@develop"], at: new Date().toISOString() }));
    process.env.FACTORY_DEVELOP_SYNC_WAIT_SEC = "0";
    onTestFinished(() => { delete process.env.FACTORY_DEVELOP_SYNC_WAIT_SEC; });
    issues(6);
    await w.tick();
    // The other run finishes once this run is past feature_branch; then this run may merge.
    await vi.waitFor(() => {
      const dir = runOf("6")?.runDir;
      expect(dir ? readFileSync(join(dir, "live.log"), "utf8") : "").toMatch(/✔ feature_branch/);
    }, { timeout: 30_000, interval: 100 });
    writeFileSync(join(other, "run.json"), JSON.stringify({ status: "done" }));
    await settle();
    const fb = runOf("6")!.history.find((h) => h.id === "feature_branch")!;
    expect(fb.output).toContain("note: develop is busy (another run is merging into it), so main is merged into develop by a later run");
    expect(fb.output).not.toContain("brought develop up to date");
    expect({ status: runOf("6")!.status, reason: runOf("6")!.reason }).toEqual({ status: "succeeded", reason: undefined });
    expect(gh.remoteGit("log", "--format=%s", "develop")).toMatch(/Merge #6:/);
    expect(gh.remoteGit("log", "--format=%s", "develop")).not.toMatch(/Merge main into develop/);
  });

  // The decision of revise_gate for each risk is tested alone in tests/review-gates.test.ts; this keeps its wiring in a story.
  it("low-risk plan: no revision, Codex's notes go to the coder", async () => {
    process.env.FAKE_CODEX_PLAN_VERDICT = "Use the existing helper.\nRISK_SCORE: 20\nVERDICT: CHANGES";
    issues(5);
    await watcher().tick();
    await settle();
    const low = runOf("5")!;
    expect(low.status).toBe("succeeded");
    const ids = low.history.map((h) => h.id);
    expect(ids).toContain("revise_gate");
    expect(ids).not.toContain("revise_plan");
    expect(low.history.find((h) => h.id === "risk_gate")!.output).toContain("Use the existing helper."); // handed to the coder
    expect(gh.ghLog()).toContain("low risk, so the coder works in Codex's notes below");
  });

  // The check of the plan's lines is tested alone in tests/review-gates.test.ts; this keeps its wiring in a story (#1087).
  it("a plan with a criterion that asks for a refused action goes back to the planner once, and the rewrite is posted", async () => {
    process.env.FAKE_ISSUE_PLAN = "## Acceptance criteria\n- [ ] with 16 busy CPU loops running, the test passes\n## Tests\n- a case\nPLAN_STATUS: READY";
    issues(5);
    await watcher().tick();
    await settle();
    const r = runOf("5")!;
    expect(r.status).toBe("succeeded");
    const ids = r.history.map((h) => h.id);
    expect(ids.filter((id) => id === "plan_rewrite")).toHaveLength(1);
    expect(ids.filter((id) => id === "risk_gate")).toHaveLength(2);
    expect(gh.ghLog()).toContain("`npm test` passes");
    expect(gh.ghLog()).not.toContain("busy CPU loops");
  });

  it("a plan whose rewrite still asks for it is posted with the person mark", async () => {
    process.env.FAKE_ISSUE_PLAN = "## Acceptance criteria\n- [ ] with 16 busy CPU loops running, the test passes\n## Tests\n- a case\nPLAN_STATUS: READY";
    process.env.FAKE_PLAN_REWRITE = process.env.FAKE_ISSUE_PLAN;
    issues(5);
    await watcher().tick();
    await settle();
    const r = runOf("5")!;
    expect(r.status).toBe("succeeded");
    expect(r.history.filter((h) => h.id === "plan_rewrite")).toHaveLength(1);
    expect(gh.ghLog()).toContain("with 16 busy CPU loops running, the test passes — a person checks this");
    expect(r.history.filter((h) => h.id === "risk_gate").at(-1)!.output).toContain("— a person checks this"); // handed to the coder
  });

  // The merge of the findings is tested alone in tests/findings-list.test.ts, the steps in tests/one-pass-steps.test.ts.
  it("a [high] review finding: one fix step, then the confirm review (#1755)", async () => {
    process.env.FAKE_CODEX_CODE_VERDICT = "[high] crashes on empty input\nSEVERITY: high\nVERDICT: CHANGES";
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(ids.filter((id) => id === "fix_findings"), `${ids.join(" ")}\n${run.history.find((h) => h.id === "findings_list")?.output}\n${run.history.find((h) => h.id === "review_1")?.output}`).toHaveLength(1); // the finding is worked in, once
    expect(ids).toContain("review_2"); // the confirm pass
    expect(ids).not.toContain("address_review_1");
    expect(ids).not.toContain("review_gate");
    expect(run.history.find((h) => h.id === "findings_list")!.output).toContain("NEXT: fix");
    // a code-review finding never blocks: the confirm step lists it and the story goes on
    expect(run.history.find((h) => h.id === "findings_confirm")!.ok).toBe(true);
  });

  it("steps aside (frees its slot) while another run holds its code area, and continues when it is free", async () => {
    // Another live run holds src/area5.
    const other = join(gh.tmp, "other-run");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "run.json"), JSON.stringify({ status: "running" }));
    const lockTool = resolve("tools/area-lock");
    const env = { ...process.env, FACTORY_VAR_GITHUB_REPO: REPO };
    expect(spawnSync(lockTool, ["acquire", "other", other, "src/area5"], { env, encoding: "utf8" }).stdout).toContain("LOCKED");
    issues(5);
    const w = watcher();
    await w.tick();
    await settle();
    const waiting = runOf("5")!;
    expect(waiting.status).toBe("stopped");
    expect(waiting.reason).toMatch(/stopped at step "wait_for_area"/);
    expect(scheduler.queue().active).toHaveLength(0); // no slot held while waiting
    expect(steppedAsideFor(waiting)).toBe("other");
    // The other run finishes; the next check resumes it.
    writeFileSync(join(other, "run.json"), JSON.stringify({ status: "succeeded" }));
    await w.tick();
    await settle();
    expect(runOf("5")!.status).toBe("succeeded");
  });

  it("does not restart a run that stepped aside while the run that holds the area still works", async () => {
    // The holder is a run of this Foundry (in the runs folder), still running.
    const other = join(runsDir(), "holder-1");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "run.json"), JSON.stringify({ runId: "holder-1", status: "running", history: [], vars: {} }));
    const env = { ...process.env, FACTORY_VAR_GITHUB_REPO: REPO };
    expect(spawnSync(resolve("tools/area-lock"), ["acquire", "holder-1", other, "src/area5"], { env, encoding: "utf8" }).stdout).toContain("LOCKED");
    issues(5);
    const w = watcher();
    await w.tick();
    await settle();
    const waiting = runOf("5")!;
    expect(waiting.reason).toMatch(/stopped at step "wait_for_area"/);
    expect(steppedAsideFor(waiting)).toBe("holder-1");
    const resumes = waiting.resumes ?? 0;
    // More checks while the holder works: no restart (each restart would only stop again).
    await w.tick();
    await w.tick();
    await settle();
    expect(runOf("5")!.resumes ?? 0).toBe(resumes);
    expect(runOf("5")!.status).toBe("stopped");
    // The holder finishes: the next check continues the run.
    writeFileSync(join(other, "run.json"), JSON.stringify({ runId: "holder-1", status: "succeeded", history: [], vars: {} }));
    await w.tick();
    await settle();
    expect(runOf("5")!.status).toBe("succeeded");
  });

  it("does not run the tests again on code that already passed them: the next story starts on a tested develop", async () => {
    issues(5);
    const w = watcher();
    await w.tick();
    await settle();
    const first = runOf("5")!;
    expect(first.status).toBe("succeeded");
    expect(first.history.find((h) => h.id === "baseline_tests")!.output).not.toContain("not run again");
    // #5's merge result was tested and pushed; #6 starts from exactly that develop.
    issues(6);
    await w.tick();
    await settle();
    const second = runOf("6")!;
    expect(second.status).toBe("succeeded");
    const base = second.history.find((h) => h.id === "baseline_tests")!.output;
    expect(base).toContain("not run again: this exact code already passed these tests");
    expect(base).toContain("result: PASSED (already tested)");
    // Its own change is new code: those tests do run — once, ahead of the merge.
    expect(second.history.find((h) => h.id === "pretest_tests")!.output).not.toContain("not run again");

    // Switched off: every test run happens.
    issues(7);
    await watcher({ reuse_test_results: "no" }).tick();
    await settle();
    expect(runOf("7")!.history.find((h) => h.id === "baseline_tests")!.output).not.toContain("not run again");
  }, 180_000); // three full pipeline runs: about 40 s alone, over the 60 s default on a busy machine

  it("tests the merge ahead of its turn at develop; an unchanged develop is then pushed without a second run", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(ids.indexOf("pretest_merge")).toBeGreaterThan(ids.indexOf("push_feature"));
    expect(ids.indexOf("pretest_merge")).toBeLessThan(ids.indexOf("merge_develop"));
    expect(run.history.find((h) => h.id === "pretest_merge")!.output).toContain("TRIAL: feature/5-add-a-feature merged with develop");
    const ahead = run.history.find((h) => h.id === "pretest_tests")!.output;
    expect(ahead).toContain("tested ahead: feature/5-add-a-feature merged with develop");
    expect(ahead).not.toContain("not run again");
    // develop did not move: the merge gives exactly the tested code.
    expect(run.history.find((h) => h.id === "test_develop")!.output).toContain("not run again: this exact code already passed these tests");
    expect(run.history.find((h) => h.id === "push_develop")!.output).toContain("PUSHED: develop");
  });

  it("a story with quick tests, a reused baseline and one fix loop runs the full suite once", async () => {
    const FULL = "echo FULL-SUITE; ! grep -q BUG feature.txt 2>/dev/null";
    const QUICK = "echo QUICK-ONLY; ! grep -q BUG feature.txt 2>/dev/null";
    // An earlier story's full pass of the code this one starts from.
    const passed = join(gh.tmp, "tested-v2"); // {{run.dir}}/../../tested-v2
    const record = (tree: string) => join(passed, testedKey(tree, FULL));
    mkdirSync(passed, { recursive: true });
    writeFileSync(record(gh.remoteGit("rev-parse", "main^{tree}").trim()), "run earlier, 2026-01-01T00:00Z\n");
    process.env.FAKE_IMPL_BUG = "1";
    onTestFinished(() => { delete process.env.FAKE_IMPL_BUG; });
    issues(5);
    await watcher({ quick_test_cmd: QUICK, test_cmd: FULL }).tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status, run.reason).toBe("succeeded");
    const out = (id: string) => run.history.find((h) => h.id === id)!.output;
    expect(out("baseline_tests")).toContain("not run again");
    expect(run.history.filter((h) => h.id === "fix_findings")).toHaveLength(1);
    expect(run.history.filter((h) => /^FULL-SUITE$/m.test(h.output)).map((h) => h.id)).toEqual(["test_develop"]);
    for (const id of ["run_tests", "pretest_tests"]) expect(out(id), id).toMatch(/^QUICK-ONLY$/m);
    expect(existsSync(record(gh.remoteGit("rev-parse", "develop^{tree}").trim()))).toBe(true);
  });

  it("a retry of a story that an earlier run finished goes straight to the merge, also when it conflicts with develop", async () => {
    // An earlier run committed and pushed the story, then did not get its turn at develop; develop moved on in the same file.
    const wc = join(gh.tmp, "wc");
    const git = (...a: string[]) => spawnSync("git", a, { cwd: wc, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    spawnSync("git", ["clone", "-q", gh.remote, wc]);
    git("checkout", "-q", "-b", "develop"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/5-add-a-feature");
    writeFileSync(join(wc, "feature.txt"), "implemented #5 by the earlier run\n");
    git("add", "."); git("commit", "-q", "-m", "Resolve #5: Add a feature"); git("push", "-q", "origin", "feature/5-add-a-feature");
    git("checkout", "-q", "develop");
    writeFileSync(join(wc, "feature.txt"), "other work that landed on develop\n");
    git("add", "."); git("commit", "-q", "-m", "Merge #9: other work"); git("push", "-q", "origin", "develop");

    // The fake resolver resolves through `conflict-pick`, found by name on the PATH of the agent step.
    process.env.FAKE_RESOLVE_PICK = "1";
    onTestFinished(() => { delete process.env.FAKE_RESOLVE_PICK; });
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status, run.reason).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(run.history.find((h) => h.id === "resolve_conflicts")!.output).toContain("feature.txt: kept both with conflict-pick");
    expect(gh.remoteGit("show", "develop:feature.txt")).toBe("other work that landed on develop\nimplemented #5 by the earlier run\n");
    expect(run.history.find((h) => h.id === "feature_branch")!.output).toContain("its work is finished and committed by an earlier run");
    for (const no of ["baseline_tests", "plan", "implement", "review_1", "push_feature"]) expect(ids, no).not.toContain(no);
    expect(ids).toEqual(expect.arrayContaining(["pretest_merge", "merge_develop", "resolve_conflicts", "finish_merge", "test_develop", "push_develop", "report"]));
    const merged = gh.remoteGit("show", "develop:feature.txt");
    expect(merged).toContain("implemented #5 by the earlier run");
    expect(merged).toContain("other work that landed on develop");
  });

  it("lets the conflict step make the flows again, and tells it how to edit and test", () => {
    const step = loadFlow("issue-gitflow", gh.tmp).flow.steps.find((x) => x.id === "resolve_conflicts");
    if (step?.type !== "claude") throw new Error("resolve_conflicts is not a claude step");
    expect(step.allowed_tools).toContain("Bash(npm run flows)");
    // Only these two commands (making the flows, and installing what the lock file names): no other script, no interpreter, no sed.
    expect(step.allowed_tools!.filter((t) => t.startsWith("Bash(") && !t.startsWith("Bash(git "))).toEqual(["Bash(npm run flows)", "Bash(npm ci)", "Bash(conflict-pick *)"]);
    expect(step.prompt).toContain("conflict-pick");
    expect(step.prompt).toContain("npm run flows");
    expect(step.prompt).toContain("npm test -- <file>");
  });

  it("does not lock docs or whole test folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "lockign-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ status: "running" }));
    const env = { ...process.env, FACTORY_VAR_GITHUB_REPO: "acme/ign", FACTORY_LOCK_DIR: join(dir, "locks") };
    const r = spawnSync(resolve("tools/area-lock"), ["acquire", "r1", dir, "tests,docs/DEVELOPER_CHANGELOG.md,CLAUDE.md,website/tests,src/a.ts,tests/a.test.ts"], { env, encoding: "utf8" });
    expect(r.stdout).toContain("not locked (merge safely): tests, docs/DEVELOPER_CHANGELOG.md, CLAUDE.md, website/tests");
    expect(r.stdout).toContain("LOCKED: src/a.ts, tests/a.test.ts");
  });

  it("splits an issue whose plan is over the size limit", async () => {
    process.env.FAKE_SIZE = "40 files, 3000 lines";
    issues(8);
    await watcher().tick();
    await settle();
    const run = runOf("8")!;
    expect(run.status).toBe("succeeded");
    expect(run.history.map((h) => h.id)).toEqual(expect.arrayContaining(["size_gate", "force_split", "split_gate", "create_split"]));
    expect(run.history.find((h) => h.id === "size_gate")!.output).toContain("40 files, 3000 lines of production code (limit 15 files, 800 lines)");
    expect(gh.ghLog()).toContain("created issue: issue create --repo acme/app --title Small part one");
    expect(run.history.some((h) => h.id === "implement")).toBe(false);
    expect(planSkillRequest(run)).toBeUndefined();
    expect(gh.ghLog()).not.toMatch(/^SKILL_REQUEST:/m);
  });

  it("reads the skill request of a normal plan and posts the section", async () => {
    const request = { version: 1, skills: [{ id: "python-lang", reason: "The change is in src/*.py.", evidence: ["path:src/a.py"] }] };
    process.env.FAKE_SKILL_REQUEST = JSON.stringify(request);
    // "python-lang" is not installed in the test: warn and go on instead of stopping
    config.skills.unresolved.unknown = "warn";
    onTestFinished(() => {
      config.skills.unresolved.unknown = "stop";
    });
    issues(5);
    await watcher().tick();
    await settle();
    const run = runOf("5")!;
    expect(run.status).toBe("succeeded");
    expect(run.skillPlan?.warnings).toHaveLength(1);
    expect(planSkillRequest(run)).toEqual(request);
    const comment = gh.comments().find((c) => c.body.includes("Foundry plan**"))!.body;
    expect(comment).toContain("## Required skills\n\n- `python-lang` — The change is in src/*.py. Evidence: `path:src/a.py`");
    expect(comment).not.toMatch(/^SKILL_REQUEST:/m);
  });

  it("the daily release never runs its tests without a test slot: it is postponed", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    // both slots are held by a live process (this one)
    for (const n of [1, 2]) {
      mkdirSync(join(gh.tmp, "test-slots", `slot-${n}`), { recursive: true });
      writeFileSync(join(gh.tmp, "test-slots", `slot-${n}`, "pid"), String(process.pid));
    }
    const flow = loadFlow("release-daily", gh.tmp).flow;
    // the step waits strictly, 90 minutes at most, and keeps a wait that is set: a short one here
    const script = JSON.stringify(flow.steps.find((s) => s.id === "verify"));
    expect(script).toContain('FACTORY_TEST_SLOT_WAIT_SEC=\\"${FACTORY_TEST_SLOT_WAIT_SEC:-5400}\\"');
    expect(script).toContain("export FACTORY_TEST_SLOT_STRICT=1");
    // the tests take a slot; only the build runs without one
    const verifyStep = flow.steps.find((s) => s.id === "verify")!;
    const lines = (verifyStep.type === "shell" ? verifyStep.run : "").split("\n");
    const testsLine = lines.find((l) => l.includes("test-slot") && l.includes("tests.log"))!;
    expect(testsLine).not.toContain("FACTORY_VAR_TEST_SLOTS=0");
    expect(lines.find((l) => l.includes("build.log") && l.includes("test-slot"))).toContain("FACTORY_VAR_TEST_SLOTS=0");
    process.env.FACTORY_TEST_SLOT_WAIT_SEC = "1";
    process.env.FACTORY_TEST_SLOT_POLL_MS = "100";
    try {
      const r = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "true" } });
      expect(r.status).toBe("succeeded");
      const verify = r.history.find((h) => h.id === "verify")!;
      expect(verify.output).toContain("waited 1 s for a test slot");
      expect(verify.output).toMatch(/^POSTPONED:/m);
      expect(verify.output).not.toContain("CHECKS:");
      expect(r.history.map((h) => h.id)).not.toContain("release_pr");
      const log = readFileSync(join(r.runDir, "tests.log"), "utf8");
      expect(log).toContain("waiting for a free slot");
      expect(log).not.toContain("running anyway");
      expect(verify.durationMs).toBeLessThan(20_000);
    } finally {
      delete process.env.FACTORY_TEST_SLOT_WAIT_SEC;
      delete process.env.FACTORY_TEST_SLOT_POLL_MS;
    }
  });

  it("opens one release pull request develop → main that closes the merged issues", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const flow = loadFlow("release-daily", gh.tmp).flow;
    const r = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "true", reuse_test_results: "no" } });
    expect(r.status).toBe("succeeded");
    expect(r.history.find((h) => h.id === "rehearsal")!.output).toContain("update rehearsal: off");
    expect(r.history.at(-1)!.id).toBe("handoff");
    expect(r.history.at(-1)!.output).toContain("HANDOFF: skipped (");
    expect(r.history.at(-1)!.output).toMatch(/checks passed — PR #99 \(Release \d{4}-\d\d-\d\d: #5\) is ready to merge/);
    expect(r.history.find((h) => h.id === "release_pr")!.output).toMatch(/^PR: 99\nTITLE: Release \d{4}-\d\d-\d\d: #5$/m);
    // the flow: no ready mark in release_pr; the key-guarded draft comes before the check, the ready mark only after it
    const rp = flow.steps.find((s) => s.id === "release_pr") as { run: string };
    const ho = flow.steps.find((s) => s.id === "handoff") as { run: string; repo_access?: boolean; timeout_sec?: number };
    expect(rp.run).not.toContain('story" pr-ready');
    expect(ho.repo_access).toBe(true);
    expect(ho.timeout_sec).toBe(1800);
    const at = (s: string) => ho.run.indexOf(s);
    expect(at('if [ -n "$FACTORY_DELIVERY_PUBLIC_KEY" ]; then draft')).toBeGreaterThan(-1);
    expect(at('if [ -n "$FACTORY_DELIVERY_PUBLIC_KEY" ]; then draft')).toBeLessThan(at("delivery-handoff"));
    expect(at('story" pr-ready "$pr" >')).toBeGreaterThan(at("delivery-handoff"));
    const log = gh.ghLog();
    expect(log).toMatch(/gh pr create --repo acme\/app --base main --head develop --title Release/);
    expect(log).not.toMatch(/gh pr create[^\n]*--draft/);
    expect(log).toContain("Closes #5");
    expect(log).toContain("Spaghetti Code Foundry daily release check");
    // the green run left the checked record that self-update reads
    const records = readdirSync(testedDir()).map((n) => readFileSync(join(testedDir(), n), "utf8"));
    expect(records.some((c) => new RegExp(`^run ${r.runId}, \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ, tree [0-9a-f]{40}\\n$`).test(c))).toBe(true);
    const red = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "false" } });
    expect(red.status).toBe("succeeded");
    expect(red.history.at(-1)!.output).toContain("checks failed — PR #99 is a draft");
    expect(gh.ghLog()).toMatch(/gh pr ready 99 --repo acme\/app --undo/);
    const checks = gh.comments().filter((c) => c.issue === 99 && c.body.includes("daily release check"));
    expect(checks).toHaveLength(2);
    const green = checks[0]!.body.split("\n");
    expect(green.slice(0, 2)).toEqual([reportFirst("merge_release"), ""]);
    expect(green[2]).toMatch(/^🤖 \*\*Spaghetti Code Foundry daily release check\*\* — /);
    expect(green.at(-1)).toBe(`<!-- claude-factory run=${r.runId} daily -->`);
    expect(first(checks[1]!.body)).toBe(reportFirst("draft"));
    expect(checks[1]!.body).toContain("⚠ **Checks failed**");

    // when the switch to a draft fails, the run says so
    process.env.FAKE_GH_FAIL_PR_READY = "1";
    try {
      const stuck = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "false" } });
      expect(stuck.status).toBe("succeeded");
      expect(stuck.history.at(-1)!.output).toContain("checks failed — could not mark PR #99 as a draft");
      expect(stuck.history.at(-1)!.output).not.toContain("PR #99 is a draft");
    } finally {
      delete process.env.FAKE_GH_FAIL_PR_READY;
    }

    // a later run on the same code does not run the tests again: the record of the first run is the hit
    const again = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "true" } });
    expect(again.status).toBe("succeeded");
    const reused = again.history.find((h) => h.id === "verify")!.output;
    expect(reused).toContain("not run again");
    expect(reused).toContain("CHECKS: yes");
  }, 180_000); // a pipeline run and four release runs: about 35 s alone, over the 60 s default on a busy machine

  it("the update rehearsal runs before the release pull request; a failing one stops the release and drafts the open one", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const flow = loadFlow("release-daily", gh.tmp).flow;
    const vars = { github_repo: REPO, test_cmd: "true" };
    const ok = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { ...vars, rehearsal_cmd: "exit 0" } });
    expect(ok.status).toBe("succeeded");
    const ids = ok.history.map((h) => h.id);
    expect(ids.indexOf("verify")).toBeLessThan(ids.indexOf("rehearsal"));
    expect(ids.indexOf("rehearsal")).toBeLessThan(ids.indexOf("release_pr"));
    expect(ok.history.find((h) => h.id === "rehearsal")!.output).toContain("REHEARSAL: passed");
    expect(ok.history.at(-1)!.output).toContain("is ready to merge");
    const bad = await runFlow(flow, {
      task: "",
      repo: gh.tmp,
      runsDir: runsDir(),
      claudeBin,
      config,
      vars: { ...vars, rehearsal_cmd: "echo ' FAIL  tests/large/self-update-rehearsal.test.ts > update rehearsal > files a bug story'; exit 1" },
    });
    expect(bad.status).toBe("failed");
    const badIds = bad.history.map((h) => h.id);
    expect(badIds).not.toContain("release_pr");
    expect(badIds).not.toContain("handoff");
    expect(bad.history.find((h) => h.id === "rehearsal")!.output).toContain("update rehearsal > files a bug story");
    expect(bad.history.find((h) => h.id === "rehearsal_failed")!.output).toContain("#99 is now a draft");
    expect(gh.ghLog()).toMatch(/gh pr ready 99 --repo acme\/app --undo/);
    expect(gh.ghLog().match(/gh pr create/g)).toHaveLength(1);
  }, 120_000);

  it("creates the release pull request as a draft when the checks fail", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const flow = loadFlow("release-daily", gh.tmp).flow;
    const r = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "false" } });
    expect(r.status).toBe("succeeded");
    expect(r.history.at(-1)!.output).toContain("checks failed — PR #99 is a draft");
    const log = gh.ghLog();
    expect(log).toMatch(/gh pr create --repo acme\/app --base main --head develop --title Release[^\n]* --draft/);
    expect(log).not.toMatch(/gh pr ready 99 [^\n]*--undo/);
  });

  it("a release check that runs past its time limit still opens a draft pull request", async () => {
    issues(5);
    await watcher().tick();
    await settle();
    const flow = loadFlow("release-daily", gh.tmp).flow;
    process.env.FACTORY_CHECK_LIMIT_SEC = "1";
    try {
      const r = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "sleep 30" } });
      expect(r.status).toBe("succeeded");
      const verify = r.history.find((h) => h.id === "verify")!;
      expect(verify.output).toContain("CHECKS: no");
      expect(verify.durationMs).toBeLessThan(20_000);
      expect(gh.ghLog()).toMatch(/gh pr create --repo acme\/app --base main --head develop --title Release[^\n]* --draft/);
      const check = gh.comments().find((c) => c.issue === 99 && c.body.includes("daily release check"))!;
      expect(check.body).toContain("did not finish in time");
      expect(check.body).not.toContain("⚠ **Checks failed**");
      const tested = testedDir();
      const records = existsSync(tested) ? readdirSync(tested).map((n) => readFileSync(join(tested, n), "utf8")) : [];
      expect(records.some((c) => c.includes(`run ${r.runId},`))).toBe(false);
    } finally {
      delete process.env.FACTORY_CHECK_LIMIT_SEC;
    }
  });
});

describe("area locks", () => {
  const tool = resolve("tools/area-lock");
  const dir = mkdtempSync(join(tmpdir(), "locks-"));
  const env = { ...process.env, FACTORY_LOCK_DIR: join(dir, "locks"), AREA_LOCK_POLL_MS: "50" };
  const runDir = (id: string, status: string) => {
    mkdirSync(join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "run.json"), JSON.stringify({ status }));
    return join(dir, id);
  };
  const lock = (...a: string[]) => spawnSync(tool, ["acquire", ...a], { env, encoding: "utf8" });

  it("lets different areas through, holds overlapping ones, and ignores runs that stopped", () => {
    const r1 = runDir("r1", "running");
    expect(lock("r1", r1, "platform/update,desktop/Main.kt").stdout).toContain("LOCKED");
    expect(lock("r2", runDir("r2", "running"), "packaging").stdout).toContain("LOCKED");
    const blocked = lock("r3", runDir("r3", "running"), "platform", "--wait-sec", "0.3");
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain("waiting for run r1 (platform/update, desktop/Main.kt)");
    writeFileSync(join(r1, "run.json"), JSON.stringify({ status: "failed" }));
    expect(lock("r3", join(dir, "r3"), "platform", "--wait-sec", "1").stdout).toContain("LOCKED");
    expect(lock("r3", join(dir, "r3"), "@develop").stdout).toContain("LOCKED");
    expect(lock("r2", join(dir, "r2"), "@develop", "--wait-sec", "0.3").status).toBe(1);
    spawnSync(tool, ["release", "r3"], { env });
    expect(lock("r2", join(dir, "r2"), "@develop", "--wait-sec", "1").stdout).toContain("LOCKED");
    expect(readFileSync(join(dir, "r2", "run.json"), "utf8")).toContain("running");
  });
});

describe("coding agents can run the build", () => {
  it("allows the project's build and test commands, never git push", async () => {
    const flow = loadFlow("issue-gitflow", process.cwd()).flow;
    expect(flow.defaults.allowed_tools).toEqual(expect.arrayContaining(["Bash(./gradlew *)", "Bash(npm *)", "Bash(pytest*)"]));
    expect(flow.defaults.allowed_tools!.some((t) => /push/.test(t))).toBe(false);
    // Agents may un-stage files (a review round did), but never reset --hard.
    expect(flow.defaults.allowed_tools).toContain("Bash(git reset -q -- *)");
    expect(flow.defaults.allowed_tools!.some((t) => /hard/.test(t))).toBe(false);
    const resolve = flow.steps.find((s) => s.id === "resolve_conflicts")!;
    // The conflict step runs only `npm run flows` and `npm ci` (see the test below).
    expect(resolve.type === "claude" && resolve.allowed_tools).toContain("Bash(npm ci)");
    const implement = flow.steps.find((s) => s.id === "implement")!;
    expect(implement.type === "claude" && implement.prompt).toContain("You may run the build and the tests yourself");
  });

  it("passes agent_env to the agents, but never PATH, tokens or factory variables", async () => {
    const { agentEnv } = await import("../src/agents/run.js");
    expect(agentEnv("JAVA_HOME=/opt/jdk21; GRADLE_OPTS=-Xmx2g\nPATH=/evil\nGH_TOKEN=x\nFACTORY_VAR_X=1\nSCF_VAR_X=1\nnot a pair")).toEqual({ JAVA_HOME: "/opt/jdk21", GRADLE_OPTS: "-Xmx2g" });
  });
});
