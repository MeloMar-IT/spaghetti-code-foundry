import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dataHome } from "../src/auth/store.js";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { explainError } from "../src/errors.js";
import { commentFirst, commentText, firstLine, nextStep, reportFirst } from "../src/next-step.js";
import { planBodyHashOf, readPlanRecords } from "../src/skills/plan-record.js";
import { planSkillRequest } from "../src/skills/request.js";
import { userRun } from "../src/server/user-view.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { minutesNow, Watcher } from "../src/queue/watcher.js";
import { claudeBin, closing, fakeGithub, first } from "./helpers/fake-github.js";

// The label-driven pipeline: issue-plan → issue-code-daily → daily-pr, as configured for a real repo.
const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const today = minutesNow("Europe/Berlin").day;
const VARS = { test_cmd: "! grep -q BUG feature.txt 2>/dev/null", forbidden_paths: "connector-geni/", docs_required: "docs/CHANGELOG.md" };

beforeAll(() => {
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
});

// Full pipeline runs: about 40 s alone, past the 60 s default on a busy machine.
// test-budget: this file runs the issue pipeline end to end with the fake gh and claude (several seconds per run). Splitting it
// would not make the runs shorter, so it keeps its one file.
describe("label-driven issue pipeline", { timeout: 180_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");

  beforeEach(() => {
    rmSync(join(dataHome(), "skill-plans"), { recursive: true, force: true }); // plan records of earlier cases
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of ["FAKE_IMPL_BUG", "FAKE_FIX_NOOP", "FAKE_CODEX_VERDICT", "FAKE_ISSUE_PLAN", "FAKE_REVISE", "FAKE_REVISE_COST", "FAKE_SKILL_REQUEST"]) delete process.env[k];
  });
  afterEach(() => gh.restore());

  const planWatcher = () => new Watcher(WatcherSchema.parse({
    id: "plan", github_repo: REPO, label: "Factory_ready", flow: "issue-plan", exclude_labels: ["geni"],
    status_labels: { ...LABELS, working: "Factory_planning", done: "Factory_planned" }, remove_on_done: ["Factory_ready"], vars: VARS,
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const codeWatcher = () => new Watcher(WatcherSchema.parse({
    id: "code", github_repo: REPO, label: "Factory_code", flow: "issue-code-daily", exclude_labels: ["geni"],
    status_labels: LABELS, remove_on_done: ["Factory_code", "Factory_planned"], pause_while_pr_open: "factory/daily-", one_at_a_time: true, vars: VARS,
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const issues = (...list: [number, string[]][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, labels]) => ({ number, title: `issue ${number}`, labels: labels.map((name) => ({ name })) })));
  };
  const settle = async () => {
    await scheduler.idle();
    await new Promise((r) => setTimeout(r, 300));
  };
  const runOf = (flow: string, issue: string) => scheduler.list().find((s) => s.flow === flow && s.vars.issue === issue);
  const prs = () => JSON.parse(readFileSync(`${join(gh.tmp, "gh.log")}.prs.json`, "utf8")) as { number: number; headRefName: string; state: string }[];
  const mergePr = (branch: string) => {
    writeFileSync(`${join(gh.tmp, "gh.log")}.prs.json`, JSON.stringify(prs().map((p) => (p.headRefName === branch ? { ...p, state: "MERGED" } : p))));
    gh.remoteGit("update-ref", "refs/heads/main", `refs/heads/${branch}`);
  };

  it("plans Factory_ready issues (never geni ones) and swaps the labels", async () => {
    issues([5, ["Factory_ready"]], [8, ["Factory_ready", "geni"]]);
    const w = planWatcher();
    await w.tick();
    await settle();
    expect(w.status.lastError).toBeUndefined();
    expect(runOf("issue-plan", "5")?.status).toBe("succeeded");
    expect(runOf("issue-plan", "8")).toBeUndefined();
    const log = gh.ghLog();
    expect(log).toContain("Spaghetti Code Foundry plan**");
    expect(log).toContain("Add the `Factory_code` label to start coding");
    const plan = gh.comments().find((c) => c.issue === 5 && c.body.includes("Foundry plan**"))!.body.split("\n");
    expect(plan[0]).toBe(reportFirst("start_coding"));
    expect(plan[1]).toBe("");
    expect(plan[2]).toMatch(/^🤖 \*\*Spaghetti Code Foundry plan\*\*/);
    expect(plan.at(-1)).toBe(`<!-- claude-factory run=${runOf("issue-plan", "5")!.runId} plan -->`);
    expect(log).toMatch(/gh issue edit 5 .*--remove-label Factory_ready.*--add-label Factory_planned/);
    expect(log).not.toMatch(/issue edit 8 /);
  });

  it("revises the plan when Codex finds problems, and posts the revised plan", async () => {
    process.env.FAKE_CODEX_VERDICT = "The plan misses an edge case.\nVERDICT: CHANGES";
    issues([5, ["Factory_ready"]]);
    await planWatcher().tick();
    await settle();
    const run = runOf("issue-plan", "5")!;
    expect(run.history.map((h) => h.id)).toEqual(["pull_ticket", "clone", "plan", "plan_review", "revise_plan", "post_plan"]);
    expect(run.history.find((h) => h.id === "plan")!.agent).toBe("claude:anthropic:claude-opus-5-5");
    expect(run.history.find((h) => h.id === "plan_review")!.agent).toBe("codex:openai");
    // The revision is a fresh, targeted session (cheaper than replaying the planning session).
    expect(run.history.find((h) => h.id === "revise_plan")!.sessionId).not.toBe(run.history.find((h) => h.id === "plan")!.sessionId);
    const log = gh.ghLog();
    expect(log).toContain("Spaghetti Code Foundry plan** (checked against the code by Codex)");
    expect(log).toContain("Add feature.txt (revised)");
  });

  it("posts the draft with Codex's notes when the revision uses up the budget", async () => {
    process.env.FAKE_CODEX_VERDICT = "The plan misses an edge case.\nVERDICT: CHANGES";
    process.env.FAKE_REVISE_COST = "50";
    process.env.FAKE_REVISE = "half a plan";
    issues([5, ["Factory_ready"]]);
    await planWatcher().tick();
    await settle();
    const run = runOf("issue-plan", "5")!;
    expect(run.history.map((h) => h.id)).toEqual(["pull_ticket", "clone", "plan", "plan_review", "revise_plan", "post_plan"]);
    expect(run.status).toBe("succeeded");
    const log = gh.ghLog();
    expect(log).toContain("the revision did not finish");
    expect(log).toContain("## Goal\nAdd feature.txt\n");
    expect(log).toContain("## Codex review notes (not yet worked in)\n\nThe plan misses an edge case.");
    expect(log).not.toContain("half a plan");
  });

  describe("the skill request", () => {
    // the requested skills are not installed in these tests: warn and go on instead of stopping
    beforeEach(() => {
      config.skills.unresolved.unknown = "warn";
    });
    afterEach(() => {
      config.skills.unresolved.unknown = "stop";
    });
    const REQ = (id: string) => JSON.stringify({ version: 1, skills: [{ id, reason: "because", evidence: ["issue:asks for it"] }] });
    const DRAFT = (id: string) => `## Goal\nAdd feature.txt\nSKILL_REQUEST: ${REQ(id)}\nPLAN_STATUS: READY`;
    const planned = async () => {
      issues([5, ["Factory_ready"]]);
      await planWatcher().tick();
      await settle();
      const run = runOf("issue-plan", "5")!;
      expect(run.status).toBe("succeeded");
      const comment = gh.comments().find((c) => c.issue === 5 && c.body.includes("Foundry plan**"))!.body;
      return { run, comment, out: run.history.find((h) => h.id === "post_plan")!.output };
    };
    const markers = (text: string) => text.split("\n").filter((l) => l.startsWith("SKILL_REQUEST:"));

    it("carries the plan's request into the coding run, from the Foundry's record", async () => {
      process.env.FAKE_ISSUE_PLAN = DRAFT("a-skill");
      const { comment, out } = await planned();
      const link = out.split("\n").find((l) => /#issuecomment-\d+$/.test(l.trim()))!.trim();
      process.env.FAKE_GH_COMMENTS_BY_ISSUE = JSON.stringify({ "acme/app#5": { comments: [{ body: comment, url: link, viewerDidAuthor: true }] } });
      try {
        issues([5, ["Factory_code", "Factory_planned"]]);
        await codeWatcher().tick();
        await settle();
      } finally {
        delete process.env.FAKE_GH_COMMENTS_BY_ISSUE;
      }
      const run = runOf("issue-code-daily", "5")!;
      expect(run.reason).toBeUndefined();
      expect(run.status).toBe("succeeded");
      expect(run.skillCarry?.request.skills.map((s) => s.id)).toEqual(["a-skill"]);
      expect(run.skillLock?.planHash).toBe(run.skillCarry?.lockHash);
    });

    it("replaces the draft's request with the revision's", async () => {
      process.env.FAKE_CODEX_VERDICT = "Needs work.\nVERDICT: CHANGES";
      process.env.FAKE_ISSUE_PLAN = DRAFT("a-skill");
      process.env.FAKE_REVISE = `## Goal\nAdd feature.txt (revised)\nSKILL_REQUEST: ${REQ("b-skill")}\nPLAN_STATUS: READY`;
      const { run, comment, out } = await planned();
      expect(comment).toContain("- `b-skill` — because Evidence: `issue:asks for it`");
      expect(comment).not.toContain("a-skill");
      expect(comment).not.toMatch(/^SKILL_REQUEST:/m);
      expect(markers(out)).toEqual([`SKILL_REQUEST: ${REQ("b-skill")}`]);
      expect(out).not.toContain("a-skill");
      expect(planSkillRequest(run)?.skills.map((s) => s.id)).toEqual(["b-skill"]);
      expect(out).toMatch(/^PLAN_COMMENT_SHA256: sha256:[0-9a-f]{64}$/m);
      expect(out.trimEnd().split("\n").at(-1)).toMatch(/^SKILL_REQUEST: /);
      const stored = readPlanRecords("acme/app", "5");
      if (stored === "invalid") throw new Error("the plan records are invalid");
      const record = stored.records.find((r) => r.runId === run.runId);
      expect(record?.request.skills[0]?.id).toBe("b-skill");
      expect(record?.commentSha256).toBe(planBodyHashOf(comment));
    });

    it("uses the empty request when a finished revision has no line, not the draft's", async () => {
      process.env.FAKE_CODEX_VERDICT = "Needs work.\nVERDICT: CHANGES";
      process.env.FAKE_ISSUE_PLAN = DRAFT("a-skill");
      process.env.FAKE_REVISE = "## Goal\nAdd feature.txt (revised)\nPLAN_STATUS: READY";
      process.env.FAKE_SKILL_REQUEST = "NONE";
      const { comment, out } = await planned();
      expect(comment).toContain("None — the plan did not name any.");
      expect(markers(out)).toEqual(['SKILL_REQUEST: {"version":1,"skills":[]}']);
      expect(out).not.toContain("a-skill");
    });

    it("uses the draft's request when the revision did not finish, and keeps a line in Codex's notes out", async () => {
      process.env.FAKE_CODEX_VERDICT = `Needs work.\nSKILL_REQUEST: ${REQ("review-skill")}\nVERDICT: CHANGES`;
      process.env.FAKE_ISSUE_PLAN = DRAFT("a-skill");
      process.env.FAKE_REVISE = "half a plan";
      const { comment, out } = await planned();
      expect(comment).toContain("## Codex review notes (not yet worked in)\n\nNeeds work.");
      expect(comment).toContain("- `a-skill` — because");
      expect(comment).not.toContain("review-skill");
      expect(markers(out)).toEqual([`SKILL_REQUEST: ${REQ("a-skill")}`]);
    });
  });

  it("waits to plan an issue until the story it depends on is done", async () => {
    const body = (dep: string) => `Do it.\n\n### Depends on\n${dep}\n\n### Notes\nnone`;
    process.env.FAKE_GH_ISSUES = JSON.stringify([
      { number: 4, title: "Story 4 — Download", state: "OPEN", labels: [{ name: "Factory_code" }], body: "" },
      { number: 5, title: "Story 5 — Verify", state: "OPEN", labels: [{ name: "Factory_ready" }], body: body("Story 4 — Download.") },
      { number: 6, title: "Story 6 — Install", state: "OPEN", labels: [{ name: "Factory_ready" }], body: body("#3") },
    ]);
    const w = new Watcher(WatcherSchema.parse({
      id: "plan", github_repo: REPO, label: "Factory_ready", flow: "issue-plan", max_per_tick: 5,
      status_labels: { ...LABELS, working: "Factory_planning", done: "Factory_planned" }, dependency_done_labels: ["Factory_done"], vars: VARS,
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
    await w.tick();
    await settle();
    expect(runOf("issue-plan", "5")).toBeUndefined();
    expect(w.status.lastActions.join("\n")).toContain("#5 waits for #4");
    expect(w.status.holds).toMatchObject([{ issue: 5, title: "Story 5 — Verify", next: { kind: "dependency", who: "Another story", until: "after #4" } }]);
    expect(w.status.holds![0]!.reason).toContain("waits for #4");
    expect(runOf("issue-plan", "6")?.status).toBe("succeeded"); // #3 is not a known issue: not blocking
    // Story 4 is coded (Factory_done, not merged yet): now Story 5 can be planned.
    process.env.FAKE_GH_ISSUES = process.env.FAKE_GH_ISSUES.replace('"Factory_code"', '"Factory_done"');
    await w.tick();
    await settle();
    expect(runOf("issue-plan", "5")?.status).toBe("succeeded");
  });

  it.each([
    ["NEEDS_INFO", "needs more information before it can plan this issue"],
    ["NOT_CODE", "thinks this issue is not a coding task"],
    ["TOO_BIG", "thinks this issue is too big for one change and proposes splitting it"],
  ])("sends %s issues back with the reason and stops", async (status, heading) => {
    process.env.FAKE_ISSUE_PLAN = `This is the reason.\nPLAN_STATUS: ${status}`;
    issues([1, ["Factory_ready"]]);
    await planWatcher().tick();
    await settle();
    expect(runOf("issue-plan", "1")?.status).toBe("stopped");
    expect(gh.ghLog()).toContain(heading);
    const sent = gh.comments().find((c) => c.body.includes(heading))!;
    expect(sent.body.includes("Reply **/park** to keep this issue open")).toBe(status === "NOT_CODE");
    expect(first(sent.body)).toBe(commentFirst("planner_questions"));
    expect(closing(sent.body)).toEqual([`_${commentText("planner_questions")}_`, expect.stringMatching(/^<!-- claude-factory run=\S+ [\w-]+ -->$|^<!-- claude-factory run=\S+ -->$/)]);
    expect(gh.ghLog()).toMatch(/issue edit 1 .*--add-label Factory_needs_info/);
    const run = runOf("issue-plan", "1")!;
    const out = run.history.find((h) => h.id === "send_back")!.output;
    expect(out.trim()).toBe("This is the reason.");
    expect(out).not.toContain("issuecomment");
    expect(userRun(run).questions).toBe("This is the reason.");
  });

  const direct = (task: string, issue: string) =>
    runFlow(loadFlow("issue-plan", gh.tmp).flow, { task, repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { ...VARS, github_repo: REPO, issue } });

  it("fails instead of stopping when the comment cannot be posted", async () => {
    process.env.FAKE_ISSUE_PLAN = "This is the reason.\nPLAN_STATUS: NEEDS_INFO";
    process.env.FAKE_GH_FAIL = "issue comment";
    const s = await direct("", "1");
    expect(s.status).toBe("failed");
    expect(s.history.at(-1)).toMatchObject({ id: "send_back", ok: false });
  });

  it("gives the planner what was typed at the start", async () => {
    const s = await direct("WRITE task-seen.txt reached", "5");
    expect(s.status).toBe("succeeded");
    expect(readFileSync(join(s.workdir!, "task-seen.txt"), "utf8")).toBe("reached");
  });

  it("codes on today's branch: tests, two Codex reviews, docs, commit, push, report", async () => {
    process.env.FAKE_CODEX_VERDICT = "Rename x.\nVERDICT: CHANGES";
    issues([5, ["Factory_code", "Factory_planned"]]);
    const w = codeWatcher();
    await w.tick();
    await settle();
    const run = runOf("issue-code-daily", "5")!;
    expect(run.reason).toBeUndefined();
    expect(run.status).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(ids).toEqual(["pull_ticket", "daily_branch", "plan_check", "baseline_tests", "implement", "guard", "run_tests", "test_budget_1", "review_1", "address_review_1",
      "run_tests_1", "test_budget_2", "review_2", "address_review_2", "run_tests_2", "security_gate", "security_settle", "risky_check", "risky_approve", "docs", "final_guard", "commit", "push", "report"]);
    // An issue planned before skills existed: no plan record, so no skills, as before.
    expect(run.planCheck).toMatchObject({ outcome: "none", stopped: false });
    expect(run.skillLock).toBeUndefined();
    expect(run.history.find((h) => h.id === "review_1")!.agent).toBe("codex:openai");
    expect(run.history.find((h) => h.id === "implement")!.agent).toBe("claude:anthropic:claude-sonnet-5-5");
    // Review fixes continue the coding session instead of re-reading the code; docs is a fresh, small session.
    const sess = run.history.find((h) => h.id === "implement")!.sessionId;
    expect(["address_review_1", "address_review_2"].map((id) => run.history.find((h) => h.id === id)!.sessionId)).toEqual([sess, sess]);
    expect(run.history.find((h) => h.id === "docs")!.sessionId).not.toBe(sess);

    const branch = `factory/daily-${today}`;
    expect(gh.remoteGit("log", "--format=%s", "-1", branch).trim()).toBe("Resolve #5: Add a feature");
    expect(gh.remoteGit("show", `${branch}:docs/CHANGELOG.md`)).toContain("feature.txt");
    const log = gh.ghLog();
    expect(log).toContain(`implemented this on branch \`${branch}\``);
    const result = gh.comments().find((c) => c.body.includes("implemented this on branch"))!.body;
    expect(first(result)).toBe(reportFirst("ships"));
    expect(result.split("\n")[2]).toMatch(/^🤖 \*\*Spaghetti Code Foundry\*\* implemented this on branch/);
    expect(closing(result)).toEqual(["_This goes to main with the release pull request._", `<!-- claude-factory run=${run.runId} -->`]);
    expect(log).toContain("- round 2: CHANGES");
    expect(log).toContain("result: PASSED");
    expect(log).toMatch(/gh issue edit 5 .*--remove-label Factory_code --remove-label Factory_planned --add-label Factory_done/);
  });

  it("gives up after 3 fix rounds: Factory_ERROR plus the failing output on the issue", async () => {
    process.env.FAKE_IMPL_BUG = "1";
    process.env.FAKE_FIX_NOOP = "1";
    issues([6, ["Factory_code"]]);
    await codeWatcher().tick();
    await settle();
    const run = runOf("issue-code-daily", "6")!;
    expect(run.status).toBe("failed");
    expect(run.history.filter((h) => h.id === "fix_tests")).toHaveLength(3);
    const log = gh.ghLog();
    expect(log).toMatch(/issue edit 6 .*--add-label Factory_ERROR/);
    expect(log).toContain("🤖 **Spaghetti Code Foundry** could not finish this issue");
    expect(log).not.toContain("**claude-factory** could not finish");
    expect(log).toMatch(new RegExp(`could not finish this issue[\\s\\S]*<!-- claude-factory run=${run.runId} -->`));
    expect(log).toContain("to start over, or resume the run");
    const e = explainError(run.reason);
    const rec = nextStep("failed", {}, { watched: true, failedLabel: "Factory_ERROR", reason: run.reason });
    expect(e.what).toContain("fix_tests");
    expect(log).toContain("- **What happened:** The step run_tests kept failing");
    expect(log).toContain("- **Why:** ");
    expect(log).toContain("- **Already tried:** 3 fix attempts");
    expect(log).toContain("**Your options**");
    const body = gh.comments().find((c) => c.body.includes("could not finish this issue"))!.body;
    expect(first(body)).toBe(firstLine(rec));
    expect(body).not.toContain("**What you can do:**");
    expect(body.indexOf(firstLine(rec))).toBeLessThan(body.indexOf("could not finish this issue"));
    expect(body.indexOf("**What happened:**")).toBeLessThan(body.indexOf("Last failing step:"));
    expect(log.indexOf("**What happened:**")).toBeLessThan(log.indexOf("Last failing step:"));
    const at = log.indexOf("<summary>Details</summary>");
    expect(at).toBeGreaterThan(0);
    expect(log.indexOf(run.reason!)).toBeGreaterThan(at);
    expect(log).toContain("Last failing step: `run_tests` (attempt 4)");
    expect(log).toContain("result: FAILED");
    expect(gh.remoteGit("branch", "--list", "factory/*").trim()).toBe(""); // nothing was pushed
  });

  it("refuses changes in forbidden paths", async () => {
    const flow = loadFlow("issue-code-daily", gh.tmp).flow;
    const guard = flow.steps.find((s) => s.id === "guard")!;
    // the rules live in tools/change-guard.sh, which every guard step runs (#1754)
    expect(guard.type === "shell" && guard.run).toContain("change-guard.sh");
    expect(readFileSync("tools/change-guard.sh", "utf8")).toContain("FACTORY_VAR_FORBIDDEN_PATHS");
    const d = join(gh.tmp, "g");
    execFileSync("git", ["clone", "-q", gh.remote, d]);
    mkdirSync(join(d, "connector-geni"), { recursive: true });
    writeFileSync(join(d, "connector-geni", "X.kt"), "class X\n");
    const out = await runShellStepAlone({ flow, stepId: "guard", workspace: d, runDir: gh.tmp, vars: { forbidden_paths: "connector-geni/" } });
    expect(out.exitCode).toBe(1);
    expect(out.output).toContain("changes in forbidden path connector-geni/");
  });

  it("opens the daily PR as a draft when the checks fail", async () => {
    issues([5, ["Factory_code"]]);
    await codeWatcher().tick();
    await settle();
    const pr = await runFlow(loadFlow("daily-pr", gh.tmp).flow, { task: "daily PR", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "false" } });
    expect(pr.status).toBe("succeeded");
    expect(gh.ghLog()).toMatch(/gh pr create [^\n]*--head factory\/daily-[^\n]* --draft/);
    expect(pr.history.at(-1)!.output).toContain("checks failed — https://github.com/owner/repo/pull/99 is a draft");
    expect(prs()).toHaveLength(1);
  });

  it("opens the daily PR as a draft when the checks run past their time limit", async () => {
    issues([5, ["Factory_code"]]);
    await codeWatcher().tick();
    await settle();
    process.env.FACTORY_CHECK_LIMIT_SEC = "1";
    try {
      const pr = await runFlow(loadFlow("daily-pr", gh.tmp).flow, { task: "daily PR", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "sleep 30" } });
      expect(pr.status).toBe("succeeded");
      expect(gh.ghLog()).toMatch(/gh pr create [^\n]*--head factory\/daily-[^\n]* --draft/);
      expect(gh.ghLog()).toContain("did not finish in time");
      expect(pr.history.at(-1)!.output).toContain("checks failed — https://github.com/owner/repo/pull/99 is a draft");
    } finally {
      delete process.env.FACTORY_CHECK_LIMIT_SEC;
    }
  });

  it("opens the daily PR, pauses coding until it is merged, then starts a new branch", async () => {
    issues([5, ["Factory_code"]]);
    await codeWatcher().tick();
    await settle();

    // 17:00: the daily PR lists the issue and the checks.
    const pr = await runFlow(loadFlow("daily-pr", gh.tmp).flow, { task: "daily PR", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: VARS.test_cmd } });
    expect(pr.status).toBe("succeeded");
    const body = gh.ghLog().split("--- pr body:").pop()!;
    expect(body).toContain("- #5 Add a feature");
    expect(body).toContain("Closes #5");
    expect(body).toContain("### Checks on this branch");
    expect(gh.ghLog()).not.toMatch(/gh pr create[^\n]*--draft/);
    expect(prs()).toMatchObject([{ headRefName: `factory/daily-${today}`, state: "OPEN" }]);

    // Nothing new starts while it is open …
    issues([7, ["Factory_code"]]);
    const w = codeWatcher();
    await w.tick();
    await settle();
    expect(runOf("issue-code-daily", "7")).toBeUndefined();
    expect(w.status.lastActions[0]).toContain("not starting new work while PR #99");
    expect(w.status.holds).toMatchObject([{ issue: 7, next: { kind: "release", action: "Merge the release pull request #99" } }]);
    expect(w.status.holds).toHaveLength(1);

    // … and after the merge, work continues on a fresh branch for today.
    mergePr(`factory/daily-${today}`);
    await w.tick();
    await settle();
    expect(runOf("issue-code-daily", "7")?.status).toBe("succeeded");
    expect(gh.remoteGit("log", "--format=%s", "-1", `factory/daily-${today}-2`).trim()).toBe("Resolve #7: Add a feature");

    // With nothing new to send, the daily PR flow ends quietly.
    mergePr(`factory/daily-${today}-2`);
    const none = await runFlow(loadFlow("daily-pr", gh.tmp).flow, { task: "daily PR", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO } });
    expect(none.history.map((h) => h.id)).toEqual(["clone", "find_branch"]);
  });

  it("a run that finds an open daily PR waits, and resumes by itself after the merge", async () => {
    issues([5, ["Factory_code"]]);
    await codeWatcher().tick();
    await settle();
    await runFlow(loadFlow("daily-pr", gh.tmp).flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { github_repo: REPO, test_cmd: "true" } });

    // Started directly (as if it slipped past the watcher's check).
    const flow = loadFlow("issue-code-daily", gh.tmp).flow;
    const waiting = await runFlow(flow, { task: "", repo: gh.tmp, runsDir: runsDir(), claudeBin, config, vars: { ...VARS, github_repo: REPO, issue: "9" } });
    expect(waiting.status).toBe("stopped");
    expect(waiting.reason).toContain('"wait_for_merge"');

    mergePr(`factory/daily-${today}`);
    issues([9, ["Factory_code", "Factory_working"]]);
    const w = codeWatcher();
    await w.tick();
    await settle();
    const resumed = runOf("issue-code-daily", "9")!;
    expect(resumed.runId).toBe(waiting.runId);
    expect(resumed.status).toBe("succeeded");
    expect(w.status.lastActions.join("\n")).toContain("can continue now");
  });

  it("runs a daily schedule once, after its time of day", async () => {
    const w = new Watcher(WatcherSchema.parse({
      id: "pr17", github_repo: REPO, source: "schedule", flow: "daily-pr", at: "00:00", timezone: "Europe/Berlin", task: "open the daily PR", vars: { test_cmd: "true" },
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
    await w.tick();
    await settle();
    await w.tick();
    await settle();
    expect(scheduler.list().filter((s) => s.flow === "daily-pr")).toHaveLength(1);
    expect(() => WatcherSchema.parse({ id: "x", github_repo: REPO, source: "schedule", task: "t", timezone: "Mars/Olympus" })).toThrow(/time zone/);
  });
});
