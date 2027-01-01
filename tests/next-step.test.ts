import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { developWait } from "../src/server/next.js";
import { WatcherSchema } from "../src/config.js";
import { STOPPED_CANCEL_REASON, USER_BUDGET_REASON, type RunSummary } from "../src/engine/state.js";
import { statusName } from "../src/words.js";
import { SIGN_IN_REASON } from "../src/errors.js";
import { userWords } from "../src/server/next.js";
import type { RunNextOptions } from "../src/next-step.js";
import { asksQuestions, QUESTION_STEPS, blockerUrl, briefFailure, COMMENT_KINDS, REPORT_KINDS, reportFirst, commentFirst, commentText, firstLine, countQuestions, nextStep, nextStepEnv, releaseAtFor, releaseWatchersFor, runClosedIssue, runNextStep, splitMade, trackingWatcher, type NextKind, type NextStep } from "../src/next-step.js";
import { needsUser } from "../src/your-turn.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { failureComment, finishedLine, labelLies, labelNote, labelWriteError } from "../src/queue/watcher.js";
import { cancelledForGood, labelFor } from "../src/queue/status-labels.js";

const run = (over: Partial<RunSummary> = {}) =>
  ({
    runId: "r1", flow: "github-issue", task: "do it", status: "succeeded", startedAt: "2026-10-01T08:00:00Z", finishedAt: "2026-10-01T08:10:00Z",
    vars: { github_repo: "acme/app", issue: "7" }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} },
    runDir: "/tmp/none", ...over,
  }) as unknown as RunSummary;

const watched = { watched: true, failedLabel: "factory:failed" };
const ISSUE = "https://github.com/acme/app/issues/7";

describe("comment sentences", () => {
  const base = { repo: "acme/app", issue: 7, title: "T", runId: "r1" };
  const data = { watched: true, issueUrl: ISSUE, failedLabel: "factory:failed" };

  it("has exactly the FACTORY_NEXT_ and FACTORY_FIRST_ variables, equal to the record", () => {
    const env = nextStepEnv();
    expect(Object.keys(env).sort()).toEqual([
      "FACTORY_FIRST_APPROVAL", "FACTORY_FIRST_APPROVE_PLAN", "FACTORY_FIRST_APPROVE_SPLIT", "FACTORY_FIRST_DECIDED", "FACTORY_FIRST_DRAFT", "FACTORY_FIRST_FIXED", "FACTORY_FIRST_INFO", "FACTORY_FIRST_LOOK", "FACTORY_FIRST_MERGE_BACK",
      "FACTORY_FIRST_MERGE_PR", "FACTORY_FIRST_MERGE_RELEASE", "FACTORY_FIRST_NOTHING", "FACTORY_FIRST_OPEN_PR", "FACTORY_FIRST_PLANNER_QUESTIONS", "FACTORY_FIRST_PLANNER_QUESTIONS_PERSON", "FACTORY_FIRST_QUESTIONS", "FACTORY_FIRST_QUESTIONS_PERSON",
      "FACTORY_FIRST_SHIPS", "FACTORY_FIRST_START_CODING", "FACTORY_FIRST_START_PARTS",
      "FACTORY_NEXT_APPROVAL", "FACTORY_NEXT_APPROVE_PLAN", "FACTORY_NEXT_APPROVE_SPLIT", "FACTORY_NEXT_PLANNER_QUESTIONS", "FACTORY_NEXT_PLANNER_QUESTIONS_PERSON", "FACTORY_NEXT_QUESTIONS", "FACTORY_NEXT_QUESTIONS_PERSON",
      "FACTORY_PARK_HINT",
    ]);
    expect(env.FACTORY_PARK_HINT).toContain("/park");
    expect(env.FACTORY_FIRST_NOTHING).toBe(firstLine(nextStep("running")));
    for (const k of COMMENT_KINDS) {
      const f = env[`FACTORY_FIRST_${k.toUpperCase()}`]!;
      expect(f).toBe(commentFirst(k));
      expect(f).toBe(firstLine(nextStep(k, base, data)));
    }
    for (const [k, v] of Object.entries(env)) if (k.startsWith("FACTORY_FIRST_")) expect(v).toMatch(/^\*\*[^\n\\`$"]*(?:\.|\*\*)$/);
    for (const k of REPORT_KINDS) expect(env[`FACTORY_FIRST_${k.toUpperCase()}`]).toBe(reportFirst(k));
    for (const k of COMMENT_KINDS) {
      const v = env[`FACTORY_NEXT_${k.toUpperCase()}`]!;
      expect(v).toBe(nextStep(k, base, data).text);
      expect(v).toMatch(/^[^\n]*\.$/);
      expect(v).not.toMatch(/[\\`$"_*]/);
    }
  });

  it("auto_defaults: the question comments say that nothing is needed, and the record is the Foundry's", () => {
    const env = nextStepEnv({ autoDefaults: true });
    expect(env.FACTORY_FIRST_QUESTIONS).toBe("**Nothing needed from you** — it has questions, and the Foundry takes its own recommendations.");
    expect(env.FACTORY_FIRST_PLANNER_QUESTIONS).toBe("**Nothing needed from you** — the planner has questions, and the Foundry takes its own recommendations.");
    expect(env.FACTORY_NEXT_QUESTIONS).toContain("answer on the issue to choose otherwise");
    expect(env.FACTORY_NEXT_PLANNER_QUESTIONS).toBe(commentText("planner_questions", { autoDefaults: true }));
    for (const k of ["FACTORY_NEXT_QUESTIONS", "FACTORY_NEXT_PLANNER_QUESTIONS"]) expect(env[k]).toMatch(/^[^\n]*\.$/);
    for (const [k, v] of Object.entries(env)) if (k.startsWith("FACTORY_FIRST_")) expect(v).toMatch(/^\*\*[^\n\\`$"]*(?:\.|\*\*)$/);
    for (const k of ["FACTORY_NEXT_QUESTIONS", "FACTORY_NEXT_PLANNER_QUESTIONS"]) expect(env[k]).not.toMatch(/[\\`$"_*]/);
    // Approvals and "not a coding task" (the _PERSON lines) still ask the person.
    expect(env.FACTORY_FIRST_APPROVE_PLAN).toBe(nextStepEnv().FACTORY_FIRST_APPROVE_PLAN);
    expect(env.FACTORY_FIRST_PLANNER_QUESTIONS_PERSON).toBe("**What you need to do:** Answer the questions.");
    expect(env.FACTORY_NEXT_PLANNER_QUESTIONS_PERSON).toBe(nextStepEnv().FACTORY_NEXT_PLANNER_QUESTIONS);
    for (const k of ["questions", "planner_questions"] as const) {
      const r = nextStep(k, base, { ...data, autoDefaults: true });
      expect(r.who).toBe("Foundry");
      expect(needsUser(r)).toBe(false);
      expect(nextStep(k, base, data).who).toBe("You");
    }
    // An answer typed on the run page has no watcher to answer it: the person is asked.
    expect(nextStep("planner_questions", base, { ...data, autoDefaults: true, answerHere: true }).who).toBe("You");
  });

  it("words the first line", () => {
    expect(commentFirst("approve_plan")).toBe("**What you need to do:** Reply /approve or /reject.");
    expect(commentFirst("planner_questions")).toBe("**What you need to do:** Answer the questions.");
    expect(nextStepEnv().FACTORY_FIRST_NOTHING).toBe("**Nothing needed from you** — it is being worked on.");
  });

  it.each([
    ["info", "**Nothing needed from you**"],
    ["merge_pr", "**What you need to do:** Review and merge the pull request."],
    ["open_pr", "**What you need to do:** Open a pull request from the branch."],
    ["start_coding", "**What you need to do:** Add the code label to start coding."],
    ["ships", "**Nothing needed from you** — it goes to main with the release pull request."],
    ["look", "**What you need to do:** Look at the changes."],
    ["merge_release", "**What you need to do:** Merge the release pull request when you like."],
    ["draft", "**Nothing needed from you** — it stays a draft until the checks pass."],
    ["start_parts", "**What you need to do:** Start the new issues when you want them built."],
    ["fixed", "**Nothing needed from you** — the fix is on main and in develop."],
    ["decided", "**Nothing needed from you** — the Foundry decided these technical questions itself."],
    ["merge_back", "**What you need to do:** Merge main into develop, because the fix is not there yet."],
  ] as const)("words the report first line %s", (kind, text) => {
    expect(reportFirst(kind)).toBe(text);
  });

  it("names the replies", () => {
    expect(commentText("questions")).toContain("/defaults");
    for (const k of ["approve_plan", "approve_split", "approval"] as const) {
      expect(commentText(k)).toContain("/approve");
      expect(commentText(k)).toContain("/reject");
    }
    expect(commentText("approval")).not.toContain("run page");
  });

  it("matches the real run first line for a waiting plan, a split and questions", () => {
    const waiting = (step: string) => run({ status: "waiting", state: { next: step, steps: {}, visits: {} }, waiting: { stepId: step, message: "m" } } as Partial<RunSummary>);
    expect(firstLine(runNextStep(waiting("approve_plan"), { watched: true }))).toBe(commentFirst("approve_plan"));
    expect(firstLine(runNextStep(waiting("approve_split"), { watched: true }))).toBe(commentFirst("approve_split"));
    expect(firstLine(runNextStep(run({ status: "running" }), watched))).toBe(nextStepEnv().FACTORY_FIRST_NOTHING);
    expect(runNextStep(waiting("approve_plan"), { watched: true }).text).toBe(commentText("approve_plan"));
    expect(runNextStep(waiting("approve_split"), { watched: true }).text).toBe(commentText("approve_split"));
    for (const step of ["send_back", "ask_for_info"]) {
      const r = run({ status: "stopped", reason: `stopped at step "${step}" — needs attention` });
      expect(runNextStep(r, { watched: true }).text).toBe(commentText("planner_questions"));
      expect(firstLine(runNextStep(r, { watched: true }))).toBe(commentFirst("planner_questions"));
    }
  });

  it("differs from the record only by the count and the message", () => {
    for (const k of ["questions", "planner_questions"] as const) {
      expect(nextStep(k, base, { ...data, questions: 3 }).text).toBe(commentText(k).replace("the questions", "3 questions"));
    }
    expect(nextStep("approval", base, { ...data, message: "Push the changes for acme/app#7?" }).text).toBe(
      commentText("approval").replace("It waits for your approval", "It waits for your approval: Push the changes for acme/app#7"),
    );
  });
});

describe("runClosedIssue", () => {
  const step = (id: string, ok = true, output = "") => ({ id, ok, output }) as never;
  const flowDef = (cmd: string) => ({ steps: [{ id: "report", type: "shell", run: cmd }] }) as never;
  it("is true when the run closed the issue itself", () => {
    expect(runClosedIssue(run({ history: [step("report", true, "x\nclosed #12")] }))).toBe(true);
    expect(runClosedIssue(run({ history: [step("build/merge")] }))).toBe(true);
    expect(runClosedIssue(run({ history: [step("create_split")] }))).toBe(true);
    expect(runClosedIssue(run({ history: [step("push_main", true, "PUSHED: main abc")] }))).toBe(true);
    expect(runClosedIssue(run({ state: { next: "create_split", steps: {}, visits: {} } }))).toBe(true);
    expect(runClosedIssue(run({ flowDef: flowDef("gh issue close 12"), state: { next: "report", steps: {}, visits: {} } }))).toBe(true);
    expect(runClosedIssue(run({ flowDef: flowDef('if node "$FACTORY_TOOLS/story" close --reason completed >/dev/null 2>&1; then'), state: { next: "report", steps: {}, visits: {} } }))).toBe(true);
  });
  it("counts the already-fixed close only with its closed line, or as the next step (#1974)", () => {
    expect(runClosedIssue(run({ history: [step("already_fixed_close", true, "FIXED: closed #5")] }))).toBe(true);
    expect(runClosedIssue(run({ history: [step("already_fixed_close", true, "FIXED: changed (the issue changed since the check)")] }))).toBe(false);
    expect(runClosedIssue(run({ history: [step("already_fixed_close", false, "FIXED: closed #5")] }))).toBe(false);
    expect(runClosedIssue(run({ state: { next: "already_fixed_close", steps: {}, visits: {} } }))).toBe(true);
    expect(runClosedIssue(run({ state: { next: "already_fixed_close", steps: {}, visits: {} } }), true)).toBe(false);
  });
  it("is false otherwise", () => {
    expect(runClosedIssue(run({ history: [step("report", true, "commented")] }))).toBe(false);
    expect(runClosedIssue(run({ history: [step("report", false, "closed #12")] }))).toBe(false);
    expect(runClosedIssue(run({ history: [step("push_main", true, "main moved meanwhile\nMOVED")] }))).toBe(false);
    expect(runClosedIssue(run({ flowDef: flowDef("gh issue comment 12"), state: { next: "report", steps: {}, visits: {} } }))).toBe(false);
    expect(runClosedIssue(run({ flowDef: flowDef('node "$FACTORY_TOOLS/story" comment'), state: { next: "report", steps: {}, visits: {} } }))).toBe(false);
    expect(runClosedIssue(run({ history: [step("plan")] }))).toBe(false);
    expect(runClosedIssue(undefined)).toBe(false);
    expect(runClosedIssue(run())).toBe(false);
  });
});

describe("next-step records, one per kind", () => {
  const base = { repo: "acme/app", issue: 7, title: "T", runId: "r1" };
  const data = { watched: true, issueUrl: ISSUE, failedLabel: "factory:failed" };
  const cases: [NextKind, Parameters<typeof nextStep>[2], string, string, string][] = [
    ["questions", { ...data, questions: 3 }, "You", "Answer 3 questions", ISSUE],
    ["planner_questions", data, "You", "Answer the questions", ISSUE],
    ["approve_plan", data, "You", "Reply /approve or /reject", ISSUE],
    ["approve_split", data, "You", "Reply /approve or /reject", ISSUE],
    ["approval", { message: "Deploy now" }, "You", "Approve or reject it on the run page", "#/runs/r1"],
    ["dependency", { ...data, blockers: [{ issue: 3 }] }, "Another story", "Nothing — it continues by itself", ISSUE],
    ["one_at_a_time", { ...data, blockingRun: "r0" }, "Another story", "Nothing — it continues by itself", "#/runs/r0"],
    ["bug_first", data, "Another story", "Nothing — it continues by itself", ISSUE],
    ["budget_first", data, "Another story", "Nothing — it continues by itself", ISSUE],
    ["area_lock", { areaWait: { runId: "r0", areas: "src" } }, "Another story", "Nothing — it continues by itself", "#/runs/r0"],
    ["usage_limit", data, "A time limit", "Nothing — it continues by itself", ISSUE],
    ["daily_budget", data, "A time limit", "Nothing — it continues by itself", ISSUE],
    ["release", { ...data, pr: { number: 99, url: "https://github.com/acme/app/pull/99" } }, "You", "Merge the release pull request #99", "https://github.com/acme/app/pull/99"],
    ["failed", data, "Something is wrong", "Look at the steps and the log on the run page, then remove the `factory:failed` label to start over, or resume the run on its page to continue at the failed step", ISSUE],
    ["epic", data, "Foundry", "Nothing — its stories are built one by one", ISSUE],
    ["restart", {}, "Foundry", "Nothing — it continues by itself", "#/watchers"],
    ["watcher_error", { reason: "gh failed" }, "Something is wrong", "Look at Error details on the Watchers page", "#/watchers"],
    ["closed_elsewhere", {}, "You", "Cancel the run if the work is no longer wanted", "#/runs/r1"],
    ["chore_late", { choreAt: "17:00", choreName: "release", choreWait: "other_chore", blockingRun: "r0" }, "Foundry", "Nothing — it continues by itself", "#/runs/r0"],
    ["monitor_stopped", { reason: "7 new findings within 60 minutes" }, "Something is wrong", "Switch bug stories on again on the Watchers page", "#/watchers"],
    ["monitor_silent", { monitorOff: "setting" }, "Something is wrong", "Turn the monitor on again on the Problems page", "#/problems"],
    ["monitor_silent", { monitorOff: "watcher" }, "Something is wrong", "Enable the monitor on the Watchers page", "#/watchers"],
    ["monitor_silent", {}, "Something is wrong", "Press Check now on the monitor's page under Watchers, or restart the server", "#/watchers"],
    ["monitor_needs_you", { reason: "Runs of flow x are resumed again and again." }, "Something is wrong", "Press Try again or mute the finding on the Watchers page", "#/watchers"],
    ["watcher_stale", { lastCheck: "2026-10-01T11:20:00Z", timeZone: "UTC" }, "Something is wrong", "Press Check now on the Watchers page", "#/watchers"],
    ["import_paused", { importedFrom: "oldmac" }, "You", "Stop the Foundry on the old computer, then start the watchers on the Settings page", "#/settings"],
    ["install_retired", { retiredAs: "retired, moved to newmac on 2026-06-02", keptUntil: "2026-07-02" }, "You", "Use the Foundry on the new computer; keep this data until 2026-07-02 as the way back", "#/settings"],
    ["other_install", {}, "You", "Stop or retire one of the two, then start the watchers on the Settings page", "#/settings"],
    ["home_changed", { homeSummary: "acme/app: tests changed ~/.x, 3 runs in a row", lastRun: "r9" }, "You", "Make the tests use a temporary home folder and a fake Keychain", "#/runs/r9"],
    ["sonar_unscanned", { sonarCause: "token" }, "You", "Store a new token of the scanner user in Settings, with Execute Analysis and Create Projects, then press Check connection", "#/settings"],
    ["running", data, "Foundry", "Nothing — it continues by itself", ISSUE],
    ["queued", {}, "Foundry", "Nothing — it continues by itself", "#/runs/r1"],
    ["checking", data, "Foundry", "Nothing — it continues by itself", ISSUE],
    ["starting", data, "Foundry", "Nothing — it continues by itself", ISSUE],
    ["interrupted", data, "Foundry", "Nothing — it continues by itself", ISSUE],
    ["cancelled", data, "You", "Resume the run on its page if you want it", "#/runs/r1"],
    ["stopped", {}, "You", "Look at the run and resume it", "#/runs/r1"],
    ["superseded", {}, "Foundry", "Nothing — a newer run took over", "#/runs/r1"],
    ["issue_closed", data, "Foundry", "Nothing — the issue is closed", ISSUE],
    ["done", data, "Foundry", "Nothing — it is done", ISSUE],
  ];
  it.each(cases)("%s", (kind, d, who, action, url) => {
    const n = nextStep(kind, base, d);
    expect(n.kind).toBe(kind);
    expect(n.who).toBe(who);
    expect(n.action).toBe(action);
    expect(n.where.url).toBe(url);
    expect(n.user).toBe("");
    expect(n).toMatchObject({ repo: "acme/app", issue: 7, title: "T", runId: "r1" });
  });

  it.each(cases)("first line of %s", (kind, d, who, action) => {
    const line = firstLine(nextStep(kind, base, d));
    expect(line).not.toMatch(/\n|Nothing — /);
    if (who === "You" || who === "Something is wrong") expect(line).toBe(`**What you need to do:** ${action}.`);
    else {
      expect(line.startsWith("**Nothing needed from you** — ")).toBe(true);
      expect(line.endsWith(".")).toBe(true);
    }
  });

  it("words a monitor finding that asks first, with the change outside the text", () => {
    const monitor = { finding: "0123456789abcdef", act: "approve" as const };
    const n = nextStep("monitor_needs_you", base, { reason: "2 stories wait for #4.", change: "Close the issue.", monitor });
    expect(n).toMatchObject({ status: "waiting for you — approve a change", change: "Close the issue.", monitor, action: "Press Approve to make the bug story, or mute the finding on the Watchers page" });
    expect(n.why).toBe("The monitor asks you first: 2 stories wait for #4");
    expect(n.text).not.toContain("Close the issue");
    const without = nextStep("monitor_needs_you", base, { reason: "x", monitor: { ...monitor, noTarget: true } });
    expect(without.action).toBe("Set monitor.report_to on the Watchers page so the Foundry can make the bug story");
    const again = nextStep("monitor_needs_you", base, { reason: "x", monitor: { ...monitor, act: "try_again" } });
    expect(again).toMatchObject({ status: "waiting for you — two fixes did not work", action: "Press Try again or mute the finding on the Watchers page" });
    expect(again.why.startsWith("The monitor gave up after two bug stories")).toBe(true);
  });

  it("passes the line on what each bug story tried through (#1360)", () => {
    const stories = [{ issue: 101, url: "https://github.com/acme/app/issues/101", tried: '"Spread the calls" — changed 1 file (src/a.ts)' }, { issue: 102 }];
    const n = nextStep("monitor_needs_you", base, { reason: "x", stories, monitor: { finding: "0123456789abcdef", act: "try_again" } });
    expect(n.stories).toEqual(stories);
  });

  it("words a finding only a person can fix, with the to-do as the action", () => {
    const n = nextStep("monitor_needs_you", base, { reason: "A sign-in ended.", todo: "Sign in again.", monitor: { finding: "0123456789abcdef", act: "person" } });
    expect(n).toMatchObject({ who: "You", status: "waiting for you — only a person can fix it", action: "Sign in again." });
    expect(n.why).toBe("The monitor found a problem only a person can fix: A sign-in ended");
  });

  it("words a product fault only a person can fix, with a link to the fault page and no monitor button (#1808)", () => {
    const id = "a".repeat(64);
    const n = nextStep("monitor_needs_you", { ...base, repo: "acme/shop" }, { reason: "product fault aaaaaaaaaaaa of acme/shop", fault: { id, person: true } });
    expect(n).toMatchObject({ who: "You", status: "waiting for you — only a person can fix it", where: { label: "Product fault", url: `#/product-faults/${id}` } });
    expect(n.why).toContain("acme/shop");
    expect(n.monitor).toBeUndefined();
    expect(n.help).toContain("Open the fault");
    expect(nextStep("monitor_needs_you", { ...base, repo: "acme/shop" }, { fault: { id } }).status).toBe("waiting for you — approve a hotfix");
  });

  it("words an urgent product fault that waits for a hotfix decision, with a link to the fault page and no monitor button (#1805)", () => {
    const id = "a".repeat(64);
    const n = nextStep("monitor_needs_you", { ...base, repo: "acme/shop" }, { reason: "product fault aaaaaaaaaaaa of acme/shop", fault: { id } });
    expect(n).toMatchObject({ who: "You", status: "waiting for you — approve a hotfix", action: "Approve hotfix, or build it as a normal bug", where: { label: "Product fault", url: `#/product-faults/${id}` } });
    expect(n.why).toContain("acme/shop");
    expect(n.monitor).toBeUndefined();
    expect(n.help).toContain("hotfix");
    // the other monitor items keep their words
    expect(nextStep("monitor_needs_you", base, { reason: "x", monitor: { finding: "0123456789abcdef", act: "gap" } }).status).toBe("waiting for you — a story for a gap");
  });

  it("words the first line for spot checks and odd records", () => {
    expect(firstLine(nextStep("questions", base, { ...data, questions: 3 }))).toMatch(/Answer 3 questions\.$/);
    const failed = firstLine(nextStep("failed", base, data));
    expect(failed.split("`factory:failed`")).toHaveLength(2);
    expect(failed).toMatch(/[^.]\.$/);
    expect(firstLine(nextStep("release", base, { pr: { number: 99 } }))).toBe("**What you need to do:** Merge the release pull request #99.");
    expect(firstLine(nextStep("release", base, { releaseAt: "17:00" }))).toBe("**Nothing needed from you** — it is finished and waits for the 17:00 release.");
    expect(firstLine(nextStep("dependency", base, { blockers: [{ issue: 3 }] }))).toBe("**Nothing needed from you** — #7 waits for #3, which is to be done.");
    expect(firstLine({ who: "You", action: "Do it now.\n", why: "" })).toBe("**What you need to do:** Do it now.");
    expect(firstLine({ who: "Foundry", action: "", why: "" })).toBe("**Nothing needed from you**");
  });

  it("carries status and help from the glossary, kind first", () => {
    for (const [kind, d] of cases) {
      const n = nextStep(kind, base, d);
      expect(n.status, kind).toBe(statusName(kind, { blockers: (d?.blockers ?? []).map((b) => b.issue) }));
      expect(n.help, kind).toMatch(/^[^.!?]+[.!?] [^.!?]+[.!?]$/);
    }
    expect(Object.keys(nextStep("done"))[0]).toBe("kind");
  });

  it("words the release by pull request or schedule", () => {
    expect(runNextStep(run(), { ...watched, releaseAt: "17:00" }).status).toBe("in develop (ships with the 17:00 release)");
    expect(nextStep("release", base, { pr: { number: 99 }, releaseAt: "17:00" }).status).toBe("waiting for you — release pull request");
    const stopped = runNextStep(run({ status: "stopped", reason: 'stopped at step "wait_for_merge"' }));
    expect(stopped.status).toBe("waiting for you — release pull request");
    expect(stopped.action).toBe("Merge the release pull request");
    const r = nextStep("release", base, { pr: { number: 99, url: "u" } });
    for (const t of [r.why, r.action, r.where.label]) {
      expect(t).toContain("elease pull request");
      expect(t).not.toContain("aily pull request");
    }
  });

  it("names the release in a dependency chain", () => {
    const dep = (b: NextStep) => nextStep("dependency", { issue: 89 }, { blockers: [{ issue: 88, next: b }] }).why;
    expect(dep(nextStep("release", { issue: 88 }, { pr: { number: 99 } }))).toBe("#89 waits for #88, which waits for the release pull request");
    expect(dep(nextStep("release", { issue: 88 }, { releaseAt: "17:00" }))).toBe("#89 waits for #88, which waits for the 17:00 release");
  });

  it("names an issue of another repository it waits for", () => {
    const n = nextStep("dependency", { repo: "acme/app", issue: 7 }, { blockers: [{ issue: 3, repo: "acme/lib" }] });
    expect(n.why).toBe("#7 waits for acme/lib#3, which is to be done");
    expect(n.until).toBe("after acme/lib#3");
    expect(n.who).toBe("Another story");
    expect(n.status).toBe("waiting for acme/lib#3");
    expect(needsUser(n)).toBe(false);
    // the same number in this repository and in another one are two issues
    const both = nextStep("dependency", { issue: 7 }, { blockers: [{ issue: 3 }, { issue: 3, repo: "acme/lib" }] });
    expect(both.why).toBe("#7 waits for #3, acme/lib#3 (to be done first)");
    expect(both.status).toBe("waiting for #3, acme/lib#3");
  });

  it("gives a blocker of another repository the url of its issue on GitHub, built from the checked name only", () => {
    const n = nextStep("dependency", { repo: "acme/app", issue: 7 }, { blockers: [{ issue: 3, repo: "acme/lib" }] });
    expect(n.blockers).toEqual([{ issue: 3, repo: "acme/lib", url: "https://github.com/acme/lib/issues/3" }]);
    // the words are the same as without the url
    expect(n.why).toBe("#7 waits for acme/lib#3, which is to be done");
    expect(n.status).toBe("waiting for acme/lib#3");
    // a blocker of this repository keeps its shape
    expect(nextStep("dependency", { issue: 7 }, { blockers: [{ issue: 12 }] }).blockers).toEqual([{ issue: 12 }]);
    // a planted url is replaced, and one for an invalid name is dropped
    expect(nextStep("dependency", { issue: 7 }, { blockers: [{ issue: 3, repo: "acme/lib", url: "https://evil.example/x" }] }).blockers).toEqual([{ issue: 3, repo: "acme/lib", url: "https://github.com/acme/lib/issues/3" }]);
    expect(nextStep("dependency", { issue: 7 }, { blockers: [{ issue: 3, repo: "a/..", url: "https://github.com/a/../issues/3" }] }).blockers).toEqual([{ issue: 3, repo: "a/.." }]);
    // nested: the blocker's own record has the url too
    const up = nextStep("dependency", { issue: 5 }, { blockers: [{ issue: 4, next: n }] });
    expect(up.blockers?.[0].next?.blockers?.[0].url).toBe("https://github.com/acme/lib/issues/3");
  });

  it("blockerUrl is undefined for a name that is not a valid GitHub name or an issue that is not a positive number", () => {
    expect(blockerUrl({ issue: 3, repo: "acme/lib" })).toBe("https://github.com/acme/lib/issues/3");
    for (const b of [{ issue: 3, repo: "owner/repo" }, { issue: 3, repo: "OWNER/Repo" }, { issue: 3, repo: "a/.." }, { issue: 3, repo: "a/." }, { issue: 3, repo: "-x/y" }, { issue: 3, repo: "a/b/c" }, { issue: 3, repo: "a/b?x" }, { issue: 0, repo: "acme/lib" }, { issue: 1.5, repo: "acme/lib" }, { issue: 3 }]) {
      expect(blockerUrl(b)).toBeUndefined();
      expect(nextStep("dependency", { issue: 7 }, { blockers: [b] }).blockers?.[0].url).toBeUndefined();
    }
  });

  it("puts a story whose other-repository dependency was closed as not planned in Your turn", () => {
    const n = nextStep("dependency", { repo: "acme/app", issue: 4 }, { blockers: [{ issue: 3, repo: "acme/lib", notPlanned: true }, { issue: 9 }] });
    expect(n.who).toBe("You");
    expect(n.why).toBe("#4 waits for acme/lib#3 — it was closed as not planned, so it never counts as done");
    expect(n.action).toBe("Reopen it, close it as completed, or change the dependency");
    expect(n.until).toBeUndefined();
    expect(n.status).toBe("waiting for you — acme/lib#3 closed as not planned");
    expect(needsUser(n)).toBe(true);
    // one level down: the story that waits names where to act
    const up = nextStep("dependency", { issue: 5 }, { blockers: [{ issue: 4, next: n }] });
    expect(up.who).toBe("Another story");
    expect(up.why).toBe("#5 waits for #4, which waits for acme/lib#3, which was closed as not planned and #9, which is to be done");
    expect(up.text).toContain("once you've handled acme/lib#3");
  });

  it("puts a story whose dependency in its own repository was closed as not planned in Your turn (#1458)", () => {
    const n = nextStep("dependency", { issue: 5 }, { blockers: [{ issue: 4, notPlanned: true }] });
    expect(n.who).toBe("You");
    expect(n.why).toBe("#5 waits for #4 — it was closed as not planned, so it never counts as done");
    expect(n.action).toBe("Reopen it, close it as completed, or change the dependency");
    expect(needsUser(n)).toBe(true);
    const two = nextStep("dependency", { issue: 5 }, { blockers: [{ issue: 4, notPlanned: true }, { issue: 6, notPlanned: true }] });
    expect(two.why).toBe("#5 waits for #4, #6 — they were closed as not planned, so they never count as done");
    expect(two.action).toBe("Reopen them, close them as completed, or change the dependency");
  });

  it("puts a story whose other-repository dependency cannot be read (no sign-in) in Your turn", () => {
    const n = nextStep("dependency", { repo: "acme/app", issue: 4 }, { blockers: [{ issue: 3, repo: "acme/lib", noSignIn: true }] });
    expect(n.who).toBe("You");
    expect(n.why).toBe("acme/lib#3 could not be read: acme/lib has no sign-in of its own in the Foundry");
    expect(n.action).toBe("Give acme/lib a sign-in under My repositories, or take acme/lib#3 out of Depends on of #4 once it is done");
    expect(n.until).toBeUndefined();
    expect(n.status).toBe("waiting for you — acme/lib#3 could not be read");
    expect(needsUser(n)).toBe(true);
    const up = nextStep("dependency", { issue: 5 }, { blockers: [{ issue: 4, next: n }] });
    expect(up.who).toBe("Another story");
    expect(up.text).toContain("once you've handled acme/lib#3");
    // both kinds together, and two repositories
    const both = nextStep("dependency", { repo: "acme/app", issue: 4 }, { blockers: [{ issue: 2, repo: "acme/x", notPlanned: true }, { issue: 3, repo: "acme/lib", noSignIn: true }] });
    expect(both.why).toContain("closed as not planned, so it never counts as done; acme/lib#3 could not be read");
    expect(both.action).toContain("Reopen it, close it as completed");
    expect(both.action).toContain("give acme/lib a sign-in");
    const two = nextStep("dependency", { repo: "acme/app", issue: 4 }, { blockers: [{ issue: 2, repo: "acme/x", noSignIn: true }, { issue: 3, repo: "acme/lib", noSignIn: true }] });
    expect(two.why).toBe("acme/x#2, acme/lib#3 could not be read: acme/x, acme/lib have no sign-in of its own in the Foundry");
    expect(two.action).toContain("once they are done");
  });

  it("says how to undo a wrong epic match, also as a blocker", () => {
    const n = nextStep("epic", { repo: "acme/app", issue: 7, title: "t" }, { watched: true, issueUrl: ISSUE });
    expect(n.who).toBe("Foundry");
    expect(n.where.label).toBe("Issue #7");
    expect(n.text).toContain("remove the epic label or the list of stories");
    expect(n.status).toBe(statusName("epic"));
    expect(nextStep("dependency", { issue: 8 }, { blockers: [{ issue: 7, next: n }] }).why).toContain("#7, which is an epic");
  });

  it("uses no banned word in any record", () => {
    const variants: [NextKind, Parameters<typeof nextStep>[2]][] = [
      ...cases.map((c) => [c[0], c[1]] as [NextKind, Parameters<typeof nextStep>[2]]),
      ["approve_plan", {}], ["approve_split", {}], ["failed", {}], ["interrupted", {}], ["cancelled", {}], ["planner_questions", {}],
      ["restart", { restartWhy: "data_folder" }], ["restart", { runsLeft: 2 }], ["usage_limit", { limitAgent: "codex" }], ["daily_budget", {}],
      ["watcher_error", { reason: "dial tcp" }], ["release", { releaseAt: "17:00" }],
      ["dependency", { blockers: [{ issue: 1, next: nextStep("dependency", {}, { blockers: [{ issue: 2, next: nextStep("running") }] }) }] }],
      ["area_lock", { areaWait: { runId: "r0", areas: "src, tests" } }],
      ["chore_late", { choreWait: "not_queued" }], ["chore_late", { choreWait: "no_check" }], ["chore_late", { choreWait: "owner_budget" }],
    ];
    for (const [kind, d] of variants) {
      const n = nextStep(kind, base, d);
      for (const t of [n.why, n.action, n.text, n.status, n.help, n.where.label]) {
        for (const w of ["hold", "precheck", "area lock", "jump_only"]) expect(t.toLowerCase(), `${kind}: ${t}`).not.toContain(w);
      }
    }
  });

  it("keeps banned words only inside quoted values", () => {
    const bad = "precheck hold area lock jump_only split risk";
    const scan = (t: string) => ["hold", "precheck", "area lock", "jump_only", "split risk"].filter((w) => t.toLowerCase().includes(w));
    const recs = [
      nextStep("approval", base, { message: bad }), nextStep("failed", base, { reason: bad }), nextStep("failed", base, { ...data, reason: bad, failedLabel: "on-hold" }),
      nextStep("watcher_error", base, { reason: bad }), nextStep("area_lock", base, { areaWait: { runId: "r0", areas: bad } }),
    ];
    for (const n of recs) {
      for (const t of [n.status, n.help, n.where.label]) expect(scan(t)).toEqual([]);
      for (const t of [n.why, n.action, n.text]) expect(scan(t.split(bad).join("").split("on-hold").join(""))).toEqual([]);
    }
    expect(recs[2]!.action).toContain("`on-hold`");
    expect(recs[0]!.why).toContain(bad);
  });

  it("has a kind in the table for every kind", () => {
    expect(new Set(cases.map((c) => c[0])).size).toBe(38);
  });

  it("words an unscanned release by its cause code only, and reads an unknown code as other", () => {
    const n = (sonarCause?: string) => nextStep("sonar_unscanned", { repo: "acme/app" }, sonarCause === undefined ? {} : { sonarCause });
    expect(n("no-answer").why).toBe("The daily release of acme/app was not scanned with SonarQube: the SonarQube server does not answer");
    expect(n("timeout").action).toMatch(/^Find out why the SonarQube server answers slowly/);
    for (const unknown of [undefined, "from-the-future", "the server said https://sonar.example.invalid"]) {
      expect(n(unknown).action).toBe("Press Check connection in the SonarQube settings and fix what it says");
      expect(n(unknown).why).toContain("the scan could not be made");
      expect(n(unknown).text).not.toContain("example.invalid");
    }
  });

  it("words a late schedule run by its reason", () => {
    const late = (choreWait: NonNullable<Parameters<typeof nextStep>[2]>["choreWait"]) => nextStep("chore_late", { repo: "acme/app" }, { choreAt: "17:00", choreName: "release", choreWait });
    expect(late("no_runs").text).toMatch(/^The 17:00 release of acme\/app is waiting: no run may start/);
    expect(late("owner_budget")).toMatchObject({ who: "A time limit", until: "tomorrow" });
    expect(late("not_queued").who).toBe("Something is wrong");
  });

  it("says why a closed issue and a silent watcher need attention", () => {
    expect(nextStep("closed_elsewhere", base, { ...data }).text).toBe("#7 was closed on GitHub but its run is still working — cancel the run if the work is no longer wanted.");
    expect(nextStep("closed_elsewhere", base, { ...data, runWaits: true }).why).toBe("#7 was closed on GitHub but its run still waits for approval");
    expect(nextStep("watcher_stale", base, { lastCheck: "2026-10-01T11:20:00Z", timeZone: "UTC" }).text)
      .toBe("The watcher for acme/app has not checked since 11:20 — press Check now on the Watchers page.");
  });

  it("is one sentence for every kind, even with hard input", () => {
    for (const [kind, d] of cases) {
      const hard = { ...d, message: "Deploy now. Really?\nYes", reason: kind === "watcher_error" ? "a. b" : "step x failed: boom. More text" };
      const n = nextStep(kind, base, hard);
      expect(n.text, kind).toMatch(/^[^\n]+\.$/);
      expect(n.text.slice(0, -1), kind).not.toMatch(/[.!?]\s/);
    }
  });

  it("explains failure reasons in plain words", () => {
    const n = nextStep("failed", base, { reason: 'step "x" failed: exit code 1' });
    expect(n.why).toBe("The step x failed: its command ended with an error");
    expect(n.text.endsWith(", then resume the run on its page.")).toBe(true);
    expect(n.text).not.toContain("exit code");
    const b = runNextStep(run({ status: "failed", reason: "run budget of $2 reached" }));
    expect(b.why).toBe("The run reached its budget: it used the amount the flow allows for one run");
    expect(b.text).not.toContain("$");
    const u = nextStep("failed", base, { reason: "boom. More text" });
    expect(u.why).toBe("The run failed: the error is not one the Foundry can explain");
    expect(u.text).not.toContain("boom");
    expect(nextStep("failed", base, {}).why).toBe("The run failed: no reason was saved");
  });

  it("the advice fits the retry", () => {
    for (const reason of ["run budget of $2 reached", 'step "a" failed: claude result: error_max_budget_usd']) {
      const w = nextStep("failed", base, { ...data, reason });
      expect(w.action.endsWith("then remove the `factory:failed` label to start over")).toBe(true);
      expect(w.text).not.toContain("resume");
      expect(nextStep("failed", base, { reason }).action.endsWith("then start a new run")).toBe(true);
    }
    expect(nextStep("failed", base, { ...data, reason: 'step "a" exceeded max_visits (3)' }).action).toContain("or resume the run on its page");
    for (const d of [data, {}]) {
      const t = nextStep("failed", base, { ...d, reason: 'step "a" failed: timed out' });
      expect(t.why).toBe("The step a took too long: it ran longer than its time limit");
      expect(t.action).toBe("Resume the run on its page; it continues at the step that timed out");
      expect(t.where.url).toBe("#/runs/r1");
    }
    const n = nextStep("failed", base, { ...data, reason: 'step "x" failed: exit code 1' });
    expect(n.text).toBe(`${n.why} — ${n.action.charAt(0).toLowerCase()}${n.action.slice(1)}.`);
  });

  it("a failed run with no step to resume at offers only to start over", () => {
    const r = run({ status: "failed", reason: 'step "x" failed: exit code 1', state: { next: null, steps: {}, visits: {} } } as never);
    expect(runNextStep(r).action.endsWith("then start a new run")).toBe(true);
    expect(runNextStep(r, watched).action.endsWith("to start over")).toBe(true);
    const ok = run({ status: "failed", reason: 'step "x" failed: exit code 1', state: { next: "x", steps: {}, visits: {} } } as never);
    expect(runNextStep(ok).action.endsWith("then resume the run on its page")).toBe(true);
  });

  it("explains watcher errors", () => {
    const n = nextStep("watcher_error", { repo: "o/r" }, { reason: "cannot access o/r with gh: x" });
    expect(n.why).toBe("The watcher for o/r can't reach GitHub: GitHub did not answer or did not let it in");
    expect(n.action).toBe("Check the network and `gh auth status`");
    expect(n.where.url).toBe("#/watchers");
    expect(nextStep("watcher_error", { repo: "o/r" }, { reason: "gh down" }).why).toBe("The watcher for o/r has an error: the error is not one the Foundry can explain");
    expect(nextStep("watcher_error", {}, { reason: "gh down" }).why).toBe("The watcher has an error: the error is not one the Foundry can explain");
    expect(nextStep("watcher_error", {}, { reason: "the check took longer than 600s and was given up" }).why).toContain("did not finish its check");
    expect(nextStep("watcher_error", {}, { reason: 'invalid interval "soon" (use e.g. 30s)' }).why).toContain("not a valid time");
  });

  it("says how many runs a restart waits for", () => {
    const a = nextStep("restart", {}, { restartWhy: "new_version", runsLeft: 2 });
    expect(a.text).toBe("A new version is waiting — it restarts after 2 runs.");
    expect(a.where.url).toBe("#/runs");
    expect(nextStep("restart", {}, { restartWhy: "data_folder", runsLeft: 1 }).text).toBe("The data folder moved — it restarts after 1 run.");
    expect(nextStep("restart", {}, { restartWhy: "settings", runsLeft: 1 }).text).toBe("A changed setting needs a restart — it restarts after 1 run.");
    expect(nextStep("restart", {}, { restartWhy: "settings" }).text).toContain("for a changed setting");
    expect(nextStep("restart", {}, { restartWhy: "health", runsLeft: 1 }).text).toBe("A health check asked for a restart — it restarts once no push, merge or release step runs; the other runs are resumed after it.");
    expect(nextStep("restart", {}, { restartWhy: "health", runsLeft: 0 }).text).toBe("A health check asked for a restart — it restarts in a moment.");
    expect(nextStep("restart", {}, { restartWhy: "health" }).text).toBe("The server waits to restart at a safe moment — nothing to do, it restarts once no push, merge or release step runs.");
    expect(nextStep("restart", {}, { runsLeft: 0 }).text).toMatch(/it restarts in a moment\.$/);
    expect(nextStep("restart", {}, { restartWhy: "new_version" }).text).toBe("The server waits to restart on a new version — nothing to do, it restarts when the active runs are done.");
  });

  it("names the agent of a usage limit and links bare limits to the right page", () => {
    const reason = "usage limit reached — resets 11:52";
    const n = nextStep("usage_limit", {}, { limitAgent: "codex", reason });
    expect(n.why).toBe("The Codex usage limit is reached");
    expect(n.where.url).toBe("#/runs");
    expect(n.until).toBe("11:52");
    expect(nextStep("usage_limit", {}, { reason }).why).toBe("The usage limit is reached");
    expect(nextStep("usage_limit", {}, { reason }).where.url).toBe("#/watchers");
    const b = nextStep("daily_budget");
    expect(b.where.url).toBe("#/settings");
    expect(b.action).toBe("Raise the daily budget in Settings, or wait until tomorrow");
    expect(nextStep("daily_budget", { runId: "r1" }).where.url).toBe("#/runs/r1");
    expect(nextStep("daily_budget", { issue: 3 }, { issueUrl: "https://github.com/o/r/issues/3" }).action).toBe("Nothing — it continues by itself");
  });

  it("briefFailure drops the reason and the title of a Foundry failure only", () => {
    const f = nextStep("failed", { repo: "/work/app", title: "Fix /work/app/x", runId: "r1" }, { cause: "factory", what: "internal error: open '/work/app/x'", fix: "restart or update the Foundry" });
    const b = briefFailure(f);
    expect(b.why).toBe("The Foundry failed, not the code");
    expect(b.title).toBe("");
    expect(b.text).toBe("The Foundry failed, not the code — restart or update the Foundry, then resume the run on its page.");
    expect(b.text).not.toContain("/work");
    expect(b).toMatchObject({ action: f.action, where: f.where, issue: f.issue, runId: "r1" });
    const code = nextStep("failed", base, { cause: "code", reason: 'step "x" failed: exit code 1' });
    expect(briefFailure(code)).toBe(code);
    const done = nextStep("done", base);
    expect(briefFailure(done)).toBe(done);
  });

  it("runs saved before this change show the plain text", () => {
    const r = run({ status: "failed", reason: 'step "x" failed: claude result: error_max_turns' });
    expect(runNextStep(r).why).toBe("The step x failed: the agent used all its turns");
    expect(r.reason).toBe('step "x" failed: claude result: error_max_turns');
  });

  it("gives hints about what each reply does", () => {
    expect(nextStep("questions", base, data).text).toContain("/defaults");
    const plan = nextStep("approve_plan", base, data).text;
    expect(plan).toContain("optionally with notes");
    expect(plan).toContain("plans again");
    expect(nextStep("approve_split", base, data).text).toContain("creates these issues and closes this one");
  });

  it("counts questions", () => {
    expect(nextStep("questions", base, { questions: 1 }).action).toBe("Answer 1 question");
    expect(nextStep("questions", base, {}).action).toBe("Answer the questions");
    expect(countQuestions("Hi\n**Q1. A?**\n- x\n**Q2. B?**\n**Q3. C?**")).toBe(3);
    expect(countQuestions(undefined)).toBe(0);
    const mixed = "**Q1. A?**\n**Q2. B?**\n\n**Decided by the Foundry**\n\n> **Q3. C?**\n**Decision:** x";
    expect(countQuestions(mixed)).toBe(2);
    expect(countQuestions(mixed.replace(/\n/g, "\r\n"))).toBe(2);
  });

  it("failed: unwatched runs resume on the run page", () => {
    const n = nextStep("failed", base, { reason: "x" });
    expect(n.action).toBe("Look at Details on the run page, then resume the run on its page");
    expect(n.where.url).toBe("#/runs/r1");
    expect(nextStep("failed", base, data).text).toContain("to start over, or resume the run");
  });
});

describe("dependency chain", () => {
  const base = { repo: "acme/app", issue: 89 };
  const dep = (blockers: { issue: number; next?: NextStep }[]) => nextStep("dependency", base, { watched: true, blockers });
  it("describes what the blocker does", () => {
    const running = nextStep("running", { issue: 88 });
    expect(dep([{ issue: 88, next: running }]).text).toMatch(/^#89 waits for #88, which is being worked on — /);
    expect(dep([{ issue: 88, next: running }]).until).toBe("after #88");
  });
  it("follows the chain", () => {
    const inner = nextStep("running", { issue: 87 });
    const mid = dep([{ issue: 87, next: inner }]);
    const n = nextStep("dependency", { issue: 89 }, { blockers: [{ issue: 88, next: { ...mid, issue: 88 } }] });
    expect(n.why).toBe("#89 waits for #88, which waits for #87, which is being worked on");
  });
  it("says to be done for a blocker without a record, and skips done ones", () => {
    expect(dep([{ issue: 88 }]).why).toBe("#89 waits for #88, which is to be done");
    expect(dep([{ issue: 88, next: nextStep("done", { issue: 88 }) }]).why).toBe("#89 waits for #88");
  });
  it("uses the bracket form for two blockers", () => {
    expect(dep([{ issue: 87 }, { issue: 88 }]).why).toBe("#89 waits for #87, #88 (to be done first)");
  });
  it("keeps each blocker's own state and lists all of them in until", () => {
    const n = dep([{ issue: 87, next: nextStep("running", { issue: 87 }) }, { issue: 88, next: nextStep("failed", { issue: 88 }, { reason: "x" }) }]);
    expect(n.why).toBe("#89 waits for #87, which is being worked on and #88, which failed");
    expect(n.until).toBe("after #87, #88");
  });
  it("a local run keeps its repository", () => {
    expect(runNextStep(run({ vars: {}, repo: "/work/app" })).repo).toBe("/work/app");
  });
  it("a long, branching chain names every issue once and says who to act on", () => {
    const B = { repo: "acme/app" };
    const approve = (i: number) => runNextStep(run({ status: "waiting", waiting: { stepId: "approve_plan", message: "m", since: "x" }, vars: { github_repo: "acme/app", issue: String(i) } }), { title: "x" });
    const asks = (i: number) => nextStep("questions", { ...B, issue: i }, { watched: true, questions: 2 });
    const waits = (i: number, blockers: { issue: number; next?: NextStep }[]) => nextStep("dependency", { ...B, issue: i }, { watched: true, blockers });
    // Like #21 on 2026-10-02: #16 and #19 lead, through several paths, to #61, #11 (risky plans) and #64 (questions).
    const n61 = { issue: 61, next: approve(61) }, n11 = { issue: 11, next: approve(11) }, n64 = { issue: 64, next: asks(64) };
    const n62 = { issue: 62, next: waits(62, [n61]) };
    const n9 = { issue: 9, next: waits(9, [n61, n62]) };
    const n66 = { issue: 66, next: waits(66, [n64]) };
    const n15 = { issue: 15, next: waits(15, [n11, n64, n66]) };
    const n16 = { issue: 16, next: waits(16, [n9, n15]) };
    const n17 = { issue: 17, next: waits(17, [n64, n66]) };
    const n18 = { issue: 18, next: waits(18, [n17]) };
    const n19 = { issue: 19, next: waits(19, [n11, n18]) };
    const n = nextStep("dependency", { ...B, issue: 21 }, { watched: true, blockers: [n16, n19] });
    expect(n.why).toBe("#21 waits for #16, #19; held up by #61 (waits for your decision on its risky plan), #11 (waits for your decision on its risky plan), #64 (waits for answers)");
    for (const i of [61, 11, 64]) expect(n.why.split(`#${i} `).length - 1).toBe(1); // each once
    expect(n.text).toContain("it starts by itself once you've handled #61, #11, #64");
  });

  it("shows a decision of a blocker", () => {
    const b = runNextStep(run({ status: "waiting", waiting: { stepId: "approve_plan", message: "m", since: "x" } }), { title: "x" });
    expect(dep([{ issue: 4, next: b }]).why).toContain("which waits for your decision on its risky plan");
  });
});

describe("until", () => {
  const limited = (reason: string, now = "2026-10-01T08:20:00Z") =>
    runNextStep(run({ status: "stopped", reason }), { ...watched, now: new Date(now), timeZone: "UTC" });
  it("usage limit: the reset time from the message", () => {
    const n = limited("usage limit reached: You've hit your limit · resets 3:50pm (Europe/Amsterdam) — continues automatically after the limit resets (or resume it)");
    expect(n.kind).toBe("usage_limit");
    expect(n.until).toBe("3:50pm (Europe/Amsterdam)");
  });
  it("usage limit: 30 minutes after it stopped, or the next check when due", () => {
    expect(limited("usage limit reached: busy").until).toBe("08:40");
    expect(limited("usage limit reached: busy", "2026-10-01T09:00:00Z").until).toBe("the next check");
  });
  it("signed out: it is the owner's turn, with the exact command", () => {
    const n = limited('signed out — the Codex login has expired. Sign in again: run "codex login". The run continues by itself after that.');
    expect(n.who).toBe("You");
    expect(n.why).toBe("Codex is signed out (its login has expired)");
    expect(JSON.stringify(n)).toContain("codex login");
    expect(n).not.toHaveProperty("signIn");
  });
  it("no AI sign-in: an admin gets the two steps, also for a stop of an older version", () => {
    for (const reason of [SIGN_IN_REASON, 'signed out — the Claude Code login has expired. Sign in again: run "claude" in a terminal and type /login.']) {
      const n = limited(reason);
      expect(n).toMatchObject({ kind: "usage_limit", signIn: true, who: "You", why: "The Foundry has no AI sign-in", status: "paused — no AI sign-in" });
      expect(n.text).toContain('run "claude setup-token", then "scf auth set-token"');
    }
  });
  it("no AI sign-in: a user waits for an admin, without the steps", () => {
    const stopped = run({ status: "stopped", reason: SIGN_IN_REASON });
    const n = runNextStep(stopped, { ...watched, forUser: true });
    expect(n).toMatchObject({ why: "Waiting for the sign-in; an admin must set it", status: "waiting for the sign-in", who: "Foundry", signIn: true });
    expect(JSON.stringify(n)).not.toMatch(/setup-token|set-token|\/login/);
    // a watcher's hold is worded again for a user: it stays the same record
    expect(userWords(limited(SIGN_IN_REASON))).toMatchObject({ why: n.why, status: n.status, signIn: true });
  });
  it("no AI sign-in: a queued job it holds reads the same, and the notice counts the runs", () => {
    expect(runNextStep(run({ status: "stopped" }), { queued: { limit: "sign_in" } })).toMatchObject({ kind: "usage_limit", signIn: true, why: "The Foundry has no AI sign-in" });
    expect(nextStep("sign_in", {}, {})).toMatchObject({ who: "You", why: "The Foundry has no AI sign-in", where: { url: "#/runs" } });
    expect(nextStep("sign_in", {}, { waitingRuns: 1 }).why).toBe("The Foundry has no AI sign-in; 1 run waits for it");
    expect(nextStep("sign_in", {}, { waitingRuns: 2 }).why).toBe("The Foundry has no AI sign-in; 2 runs wait for it");
  });
  it("daily budget: tomorrow, no amount", () => {
    const n = limited("daily budget of $5 reached — resume tomorrow");
    expect(n.kind).toBe("daily_budget");
    expect(n.until).toBe("tomorrow");
    expect(n.text).not.toContain("$");
  });
  it("finished work waits for the release", () => {
    const n = runNextStep(run(), { ...watched, releaseAt: "17:00" });
    expect(n).toMatchObject({ kind: "release", who: "Foundry", until: "17:00 release", action: "Nothing — it ships with the 17:00 release" });
    expect(n.text).toMatch(/^[^\n]+\.$/);
    expect(runNextStep(run(), watched).kind).toBe("done");
    expect(runNextStep(run(), watched).until).toBeUndefined();
  });
});

describe("the failure of a run", () => {
  const failed = (over: Partial<RunSummary> = {}) =>
    run({ status: "failed", reason: 'step "a" failed: exit code 1', state: { next: "a", steps: {}, visits: {} }, history: [{ id: "a", type: "shell", ok: false, visit: 1, output: "x" }] as never, ...over });

  it("is explained with options that follow watched and the failed label", () => {
    const n = runNextStep(failed(), { watched: true, failedLabel: "Factory_ERROR" });
    expect(n.failure).toMatchObject({ cause: "code", kind: "A problem in the code" });
    expect(n.failure!.options).toHaveLength(4);
    expect(n.failure!.options[0]).toContain("Factory_ERROR");
    expect(runNextStep(failed()).failure!.options[0]).toBe("Retry — resume the run on its page");
  });
  it("is not there for other runs, and is dropped by briefFailure", () => {
    expect(runNextStep(run({ status: "failed", reason: "interrupted — resume it" })).failure).toBeUndefined();
    for (const status of ["running", "succeeded", "cancelled"] as const) expect(runNextStep(run({ status })).failure).toBeUndefined();
    const factory = runNextStep(failed({ reason: "internal error: x" }), watched);
    expect(factory.failure).toBeDefined();
    expect(briefFailure(factory).failure).toBeUndefined();
  });
  it("holds no sentence of a model for a user", () => {
    const r = failed({ failureNote: { kind: "code", why: "the secret sentence", by: "m" } });
    expect(JSON.stringify(runNextStep(r, { forUser: true }))).not.toContain("secret sentence");
    expect(JSON.stringify(runNextStep(r))).toContain("secret sentence");
  });
  it("counts a step budget as a limit and a rejection as a decision", () => {
    expect(runNextStep(failed({ reason: 'step "a" failed: claude result: error_max_budget_usd' })).cause).toBe("limit");
    expect(runNextStep(failed({ reason: 'step "a" failed: rejected' })).cause).toBe("decision");
  });
});

describe("paused runs", () => {
  const paused = (reason: string, history: unknown[] = [], over: Partial<RunNextOptions> = {}) =>
    runNextStep(run({ status: "stopped", reason, history: history as never }), { ...watched, now: new Date("2026-10-01T08:20:00Z"), timeZone: "UTC", ...over });
  it("a true usage limit stays a time limit", () => {
    const n = paused("usage limit reached: busy", [{ limited: true }]);
    expect(n).toMatchObject({ who: "A time limit", status: "paused — usage limit" });
    expect(n.failure).toBeUndefined();
  });
  it("the daily budget is unchanged", () => {
    expect(paused("daily budget of $5 reached — resume tomorrow").status).toBe("paused — daily budget");
  });
  it("signed out reads its own status, for an administrator and for a user", () => {
    const reason = 'signed out — the Codex login has expired. Sign in again: run "codex login".';
    expect(paused(reason).status).toBe("paused — signed out");
    expect(paused(reason, [], { forUser: true }).status).toBe("paused — signed out");
    expect(paused(reason).failure).toBeUndefined();
  });
  it("an unreachable service reads its own status and has a time", () => {
    const n = paused("usage limit reached: connection error", [{ limited: true, unreachable: true }]);
    expect(n).toMatchObject({ why: "The AI service could not be reached", status: "paused — AI service not reachable" });
    expect(n.until).toBeTruthy();
    expect(n.failure).toBeUndefined();
  });
});

describe("runNextStep: a story waiting for another story", () => {
  const entry = (output: string) => ({ id: "wait_for_story", type: "shell" as const, visit: 1, ok: true, output });
  const stoppedAt = (id: string, history: ReturnType<typeof entry>[]) =>
    runNextStep(run({ status: "stopped", reason: `stopped at step "${id}" — needs attention`, history }), watched);

  it("a run that stepped aside for a test slot is queued, and only when a watcher follows it (#2133)", () => {
    const n = stoppedAt("wait_for_test_slot", []);
    expect(n).toMatchObject({ kind: "queued", status: "waiting for a test slot", who: "Foundry" });
    expect(n.why).toContain("test slot");
    expect(runNextStep(run({ status: "stopped", reason: 'stopped at step "wait_for_test_slot" — needs attention', history: [] })).kind).toBe("stopped");
    expect(stoppedAt("wait_for_merge", []).kind).toBe("release");
  });

  it("is a dependency whose blockers come from the step output", () => {
    const n = stoppedAt("wait_for_story", [entry("WAITS_FOR: #12, #13\nRecorded in Depends on of #7.\nPARKED")]);
    expect(n.kind).toBe("dependency");
    expect(n.blockers).toEqual([{ issue: 12 }, { issue: 13 }]);
    expect(n.who).toBe("Another story");
    expect(stoppedAt("build/wait_for_story", [entry("WAITS_FOR: #12\nPARKED")]).kind).toBe("dependency");
  });

  it("lists an issue of another repository as a blocker with its repository", () => {
    const n = stoppedAt("wait_for_story", [entry("WAITS_FOR: #12, acme/lib#3\nRecorded in Depends on of #7.\nPARKED")]);
    expect(n.blockers).toEqual([{ issue: 12 }, { issue: 3, repo: "acme/lib", url: "https://github.com/acme/lib/issues/3" }]);
  });

  it("reads the newest wait_for_story output", () => {
    const n = stoppedAt("wait_for_story", [entry("WAITS_FOR: #3\nPARKED"), entry("WAITS_FOR: #12\nPARKED")]);
    expect(n.blockers).toEqual([{ issue: 12 }]);
  });

  it("has no blockers without output", () => {
    const n = stoppedAt("wait_for_story", []);
    expect(n.blockers).toEqual([]);
    expect(n.why).toContain("waits for another story");
  });

  it("leaves the other wait steps alone", () => {
    expect(stoppedAt("wait_for_merge", []).kind).toBe("release");
    expect(stoppedAt("wait_for_area", []).kind).toBe("area_lock");
  });
});

describe("a run the Foundry stopped for an update or a restart", () => {
  const stopped = run({ status: "cancelled", reason: RESTART_INTERRUPTED, totalCostUsd: 1.5 });
  const labels = { working: "factory:working", done: "factory:done", needsInfo: "factory:needs-info", waiting: "factory:waiting-approval", failed: "factory:failed", queued: "factory:waiting" } as Parameters<typeof labelLies>[3];

  it("says so, and that it goes on after the restart when it is watched", () => {
    const n = runNextStep(stopped, watched);
    expect(n).toMatchObject({ kind: "cancelled", status: "stopped for an update or a restart", who: "Foundry" });
    expect(n.text).toBe("The Foundry stopped the run for an update or a restart — nothing to do, it goes on after the restart.");
    expect(runNextStep(stopped).text).toBe("The Foundry stopped the run for an update or a restart — resume the run on its page if you want it.");
  });

  it("leaves other cancels as they were", () => {
    expect(runNextStep(run({ status: "cancelled" }), watched)).toMatchObject({ who: "You", text: "The run was cancelled — resume the run on its page if you want it." });
    expect(cancelledForGood({ status: "cancelled", reason: "cancelled by user" })).toBe(true);
    expect(cancelledForGood({ status: "cancelled", reason: 'cancelled during step "recover_interrupted"' })).toBe(true);
    expect(cancelledForGood({ status: "cancelled", reason: STOPPED_CANCEL_REASON })).toBe(true);
    expect(cancelledForGood({ status: "cancelled" })).toBe(true);
    expect(cancelledForGood({ status: "cancelled", reason: RESTART_INTERRUPTED })).toBe(false);
    expect(cancelledForGood({ status: "failed", reason: "cancelled by user" })).toBe(false);
    expect(labelFor(run({ status: "cancelled", reason: 'cancelled during step "recover_interrupted"' }), labels)).toBe("factory:failed");
    expect(labelLies(labels.queued, undefined, run({ status: "cancelled", reason: "cancelled by user" }), labels)).toMatchObject({ run: "cancelled" });
    expect(runNextStep(stopped, { ...watched, retired: true })).toMatchObject({ why: "The run was cancelled", status: "cancelled" });
  });

  it("gets the queued label, and the watcher's log line says why it ended", () => {
    expect(labelLies(labels.queued, undefined, stopped, labels)).toBeUndefined();
    expect(labelLies(labels.working, undefined, stopped, labels)).toMatchObject({ run: "cancelled" });
    expect(finishedLine(7, stopped, labels.working, "x: y")).toBe("#7 → stopped for an update or a restart; it goes on after the restart · $1.500 · label → factory:working");
    expect(finishedLine(7, run({ status: "failed", totalCostUsd: 0 }), undefined, "x: y")).toBe("#7 → failed (x: y) · $0.000 · label → none");
    expect(finishedLine(7, run({ status: "succeeded", totalCostUsd: 0 }), "factory:done")).toBe("#7 → succeeded · $0.000 · label → factory:done");
  });

  it("the log line does not claim a label that was not written (#1577)", () => {
    expect(finishedLine(7, run({ status: "succeeded", totalCostUsd: 0 }), "factory:done", undefined, false))
      .toBe("#7 → succeeded · $0.000 · label → factory:done not written (the next check tries again)");
    expect(labelNote(undefined, false)).toBe("label → none not written (the next check tries again)");
    expect(finishedLine(7, stopped, labels.working, "x: y", false))
      .toBe("#7 → stopped for an update or a restart; it goes on after the restart · $1.500 · label → factory:working not written (the next check tries again)");
  });

  it("says why a label write failed, whatever was thrown (#1591)", () => {
    expect(labelWriteError(Object.assign(new Error("Command failed: gh issue edit"), { killed: true }), 1000)).toBe("gh did not answer within 1 s");
    expect(labelWriteError(new Error("HTTP 502\nmore"), 1000)).toBe("HTTP 502");
    expect(labelWriteError("boom", 1000)).toBe("boom");
    expect(labelWriteError(null, 1000)).toBe("null");
    expect(labelWriteError({}, 1000)).toBe("[object Object]");
    expect(labelWriteError({ message: 42 }, 1000)).toBe("[object Object]");
  });
});

describe("runNextStep", () => {
  it("classifies real reason strings", () => {
    const k = (over: Partial<RunSummary>) => runNextStep(run(over), watched).kind;
    expect(k({ status: "stopped", reason: 'stopped at step "wait_for_merge" — needs attention' })).toBe("release");
    expect(k({ status: "stopped", reason: 'stopped at step "build/wait_for_merge" — needs attention' })).toBe("release");
    expect(k({ status: "stopped", reason: 'stopped at step "send_back" — needs attention' })).toBe("planner_questions");
    expect(k({ status: "stopped", reason: 'stopped at step "ask_for_info" — needs attention' })).toBe("planner_questions");
    expect(k({ status: "stopped", reason: 'stopped at step "approve" — needs attention' })).toBe("stopped");
    expect(k({ status: "failed", reason: "interrupted — resume it to continue" })).toBe("interrupted");
    expect(k({ status: "failed", reason: "run budget of $2 reached" })).toBe("failed");
    expect(k({ status: "failed", reason: 'step "x" failed: exit code 1' })).toBe("failed");
    expect(k({ status: "cancelled" })).toBe("cancelled");
    expect(k({ status: "stopped", reason: 'stopped at step "send_back" — needs attention', parkedAt: "2026-10-01T09:00:00Z" })).toBe("parked");
    expect(k({ status: "stopped", reason: 'stopped at step "ask_for_info" — needs attention', parkedAt: "2026-10-01T09:00:00Z" })).toBe("parked");
    expect(k({ status: "stopped", reason: 'stopped at step "wait_for_merge" — needs attention', parkedAt: "2026-10-01T09:00:00Z" })).toBe("release");
    const ended = runNextStep(run({ status: "cancelled", reason: STOPPED_CANCEL_REASON }), watched);
    expect(ended).toMatchObject({ kind: "cancelled", ended: true, who: "Foundry", status: "cancelled — nothing to do" });
    expect(runNextStep(run({ status: "cancelled", reason: STOPPED_CANCEL_REASON }), { ...watched, retired: true }).ended).toBe(true);
    expect(runNextStep(run({ status: "cancelled" }), watched).ended).toBeUndefined();
    expect(k({ status: "running" })).toBe("running");
  });
  it("tells approval steps apart", () => {
    const k = (stepId: string) => runNextStep(run({ status: "waiting", waiting: { stepId, message: "ok", since: "x" } }), watched).kind;
    expect(k("approve_plan")).toBe("approve_plan");
    expect(k("approve_split")).toBe("approve_split");
    expect(k("gate")).toBe("approval");
  });
  describe("Make this version final (release-daily of a local project)", () => {
    const LOCAL = "local:demo-0123abcd";
    const finalRun = (stepId = "make_final", flow = "release-daily") =>
      run({ flow, status: "waiting", vars: { github_repo: LOCAL }, task: "daily", waiting: { stepId, message: "Make this version final?\nThese finished changes go to main:\n- #1 Build me", since: "x" } });
    it("is an approval with its own title, reason and the run page", () => {
      const n = runNextStep(finalRun());
      expect(n).toMatchObject({ kind: "approval", final: true, title: "Make this version final", who: "You", why: "A new version is ready and waits for your OK", action: "Make this version final or reject it on the run page" });
      expect(n.where.url).toBe("#/runs/r1");
    });
    it("is not used by an ordinary approval or another step of release-daily", () => {
      expect("final" in runNextStep(run({ status: "waiting", waiting: { stepId: "gate", message: "ok", since: "x" } }))).toBe(false);
      const other = runNextStep(finalRun("gate"));
      expect(other.kind).toBe("approval");
      expect("final" in other).toBe(false);
      expect(other.title).not.toBe("Make this version final");
      expect("final" in runNextStep(finalRun("make_final", "github-issue"))).toBe(false);
    });
    it("a rejected release of a local project does not count as released", () => {
      const w = { ...WatcherSchema.parse({ id: "rel", github_repo: "acme/app", task: "t", source: "schedule", flow: "release-daily", at: "17:00" }), github_repo: LOCAL };
      const work = run({ vars: { github_repo: LOCAL, issue: "1" }, history: [{ id: "push_develop", ok: true }] as unknown as RunSummary["history"] });
      const daily = (ids: string[]) => run({ runId: "rel1", flow: "release-daily", startedAt: "2026-10-01T17:00:00Z", vars: { github_repo: LOCAL }, history: ids.map((id) => ({ id, ok: true })) as unknown as RunSummary["history"] });
      expect(releaseAtFor([w], work, [daily(["verify", "final_ask", "make_final", "final_rejected"])])).toBe("17:00");
      expect(releaseAtFor([w], work, [daily(["verify", "final_ask", "make_final", "final_merge", "final_close"])])).toBeUndefined();
    });
  });
  it("links the run page for runs that are not watched", () => {
    const n = runNextStep(run({ status: "waiting", waiting: { stepId: "gate", message: "ok", since: "x" } }));
    expect(n.where.url).toBe("#/runs/r1");
    expect(n.text).toContain("approve or reject it on the run page");
  });
  it("uses the issue link for watched runs", () => {
    expect(runNextStep(run({ status: "failed", reason: "x" }), watched).where.url).toBe(ISSUE);
  });
  it("a queued resume names the blocker, or just waits", () => {
    const a = runNextStep(run({ status: "stopped" }), { queued: { waitingFor: "r0" } });
    expect(a.kind).toBe("one_at_a_time");
    expect(a.where.url).toBe("#/runs/r0");
    expect(runNextStep(run({ status: "stopped" }), { queued: {} }).kind).toBe("queued");
  });
  it("a queued run held by a user limit says so; a lock wins, and the limit wins over a bug story", () => {
    const stopped = run({ status: "stopped" });
    expect(runNextStep(stopped, { queued: { limit: "per_day" } }).kind).toBe("user_limit");
    expect(runNextStep(stopped, { queued: { limit: "concurrent", waitingFor: "r0" } }).kind).toBe("one_at_a_time");
    expect(runNextStep(stopped, { queued: { limit: "concurrent", behindPriority: true } }).kind).toBe("user_limit");
  });
  it("user_limit has four wordings, with no number and no money", () => {
    const base = { repo: "acme/app", issue: 7, title: "T", runId: "r1" };
    const cases: [boolean, "per_day" | "concurrent", string, string | undefined][] = [
      [true, "per_day", "waiting — your limit for today is reached", "tomorrow"],
      [true, "concurrent", "waiting — your limit of runs at the same time is reached", undefined],
      [false, "per_day", "waiting — the owner's limit of runs per day", "tomorrow"],
      [false, "concurrent", "waiting — the owner's limit of runs at the same time", undefined],
    ];
    for (const [forUser, userLimit, status, until] of cases) {
      const n = nextStep("user_limit", base, { forUser, userLimit });
      expect(n.status).toBe(status);
      expect(n.until).toBe(until);
      expect(n.who).toBe("A time limit");
      for (const t of [n.status, n.help, n.why, n.text]) expect(t).not.toMatch(/\d|\$/);
    }
    expect(nextStep("user_limit", base, { forUser: true, userLimit: "per_day" }).text).toContain("Your limit for today is reached");
  });
  it("a run stopped by the owner's daily budget is a user_limit, with no amount for a user", () => {
    const stopped = run({ status: "stopped", reason: USER_BUDGET_REASON });
    expect(runNextStep(stopped).kind).toBe("user_limit");
    const user = runNextStep(stopped, { forUser: true, budgetUsd: 5 });
    expect(user.status).toBe("waiting — your limit for today is reached");
    expect(user.until).toBe("tomorrow");
    for (const t of [user.status, user.help, user.why, user.text]) expect(t).not.toMatch(/\$|budget|\d/i);
    const admin = runNextStep(stopped, { budgetUsd: 5 });
    expect(admin.why).toBe("The owner's daily budget of $5 is used up");
    expect(admin.status).toBe("waiting — the owner's daily budget");
    expect(runNextStep(stopped).why).toBe("The owner's daily budget is used up");
    // a queued job with the same limit says the same
    expect(runNextStep(run({ status: "stopped" }), { queued: { limit: "budget" }, forUser: true }).status).toBe("waiting — your limit for today is reached");
  });
  it("a queued resume behind a bug story says so, unless it waits for a lock", () => {
    expect(runNextStep(run({ status: "stopped" }), { queued: { behindPriority: true } }).kind).toBe("bug_first");
    expect(runNextStep(run({ status: "stopped" }), { queued: { behindPriority: true, waitingFor: "r0" } }).kind).toBe("one_at_a_time");
  });
  it("a story that waits for a bug story is named in a dependency record", () => {
    const n = nextStep("dependency", { repo: "acme/app", issue: 9, title: "T" }, { watched: true, blockers: [{ issue: 4, next: nextStep("bug_first", { repo: "acme/app", issue: 4 }) }] });
    expect(n.text).toContain("which waits for a bug story");
  });
  it("a superseded stopped run needs nobody; a succeeded one stays done", () => {
    const a = runNextStep(run({ status: "stopped", reason: "stopped at step \"approve\"" }), { superseded: true });
    expect(a.kind).toBe("superseded");
    expect(a.who).toBe("Foundry");
    expect(a.action.startsWith("Nothing")).toBe(true);
    expect(runNextStep(run(), { superseded: true }).kind).toBe("done");
  });
  describe("issue_closed", () => {
    const closed = { issueClosed: true };
    it("has its text and names the blocker", () => {
      expect(nextStep("issue_closed", { repo: "acme/app", issue: 7 }, {}).text).toBe("#7 is closed on GitHub — nothing to do.");
      const n = nextStep("dependency", { repo: "acme/app", issue: 9, title: "T" }, { watched: true, blockers: [{ issue: 3, next: nextStep("issue_closed", { repo: "acme/app", issue: 3 }) }] });
      expect(n.text).toContain("#3, which is closed");
    });
    it("is the record of a failed, stopped, cancelled or waiting run, linked to the issue", () => {
      for (const over of [{ status: "failed" }, { status: "stopped", reason: "stopped at step \"x\"" }, { status: "cancelled" }, { status: "stopped", reason: "usage limit reached" }, { status: "waiting", waiting: { stepId: "approve_plan", since: "x" } }] as Partial<RunSummary>[]) {
        const n = runNextStep(run(over), closed);
        expect(n.kind, JSON.stringify(over)).toBe("issue_closed");
        expect(n.who).toBe("Foundry");
        expect(n.where.url).toBe(ISSUE);
      }
    });
    it("leaves running, succeeded, queued and superseded runs alone", () => {
      expect(runNextStep(run({ status: "running" }), closed).kind).toBe("running");
      expect(runNextStep(run(), closed).kind).toBe("done");
      expect(runNextStep(run({ status: "failed" }), { ...closed, queued: {} }).kind).toBe("queued");
      expect(runNextStep(run({ status: "failed" }), { ...closed, superseded: true }).kind).toBe("superseded");
    });
    it("needs a numeric issue, and a run that closed its issue itself keeps its record", () => {
      expect(runNextStep(run({ status: "failed", vars: { github_repo: "acme/app" } }), closed).kind).toBe("failed");
      const own = run({ status: "failed", history: [{ id: "push_main", ok: true, output: "PUSHED: main abc" }] as never });
      expect(runNextStep(own, closed).kind).toBe("failed");
    });
    it("a failed step that did not close the issue gives issue_closed (the issue was closed by hand)", () => {
      const failed = run({ status: "failed", state: { next: "create_split", steps: {}, visits: {} } });
      expect(runNextStep(failed, closed).kind).toBe("issue_closed");
      const open = runNextStep(failed, { issueClosed: false });
      expect(open.kind).toBe("failed");
      expect(open.issueClosed).toBeUndefined();
    });
    it("a failed run that closed its issue itself keeps a failed record with the flag", () => {
      const own = run({ status: "failed", history: [{ id: "push_main", ok: true, output: "PUSHED: main abc" }] as never });
      expect(runNextStep(own, closed).issueClosed).toBe(true);
      expect(runNextStep(own).issueClosed).toBeUndefined();
    });
    it("runClosedIssue counts the step about to run unless only finished steps count", () => {
      const r = run({ state: { next: "create_split", steps: {}, visits: {} } });
      expect(runClosedIssue(r)).toBe(true);
      expect(runClosedIssue(r, true)).toBe(false);
    });
    it("changes nothing when the issue is open or unknown", () => {
      expect(runNextStep(run({ status: "failed" }), { issueClosed: false }).kind).toBe("failed");
      expect(runNextStep(run({ status: "failed" })).kind).toBe("failed");
    });
  });
  const resumable = { state: { next: "p", steps: {}, visits: {} } };
  it("says the Foundry failed, not the code, and suggests the fix", () => {
    const n = runNextStep(run({ ...resumable, status: "failed", reason: "internal error: boom" }));
    expect(n).toMatchObject({ cause: "factory", who: "Something is wrong", where: { url: "#/runs/r1" } });
    expect(n.text).toBe("The Foundry failed, not the code: internal error: boom — restart or update the Foundry, then resume the run on its page.");
    expect(n.help).not.toContain("A step failed");

    const marker = runNextStep(run({ ...resumable, status: "failed", reason: 'step "p" failed: exit code 1', history: [{ id: "p", type: "shell", ok: false, output: "planning failed: no PLAN_STATUS line\n" }] as RunSummary["history"] }));
    expect(marker.text).toBe("The Foundry failed, not the code: the plan had no PLAN_STATUS line — resume the run to try the step again, then resume the run on its page.");

    const push = runNextStep(run({ ...resumable, status: "failed", reason: 'step "p" failed: exit code 1', history: [{ id: "p", type: "shell", ok: false, output: "refusing to push main: not a feature branch" }] as RunSummary["history"] }), watched);
    expect(push.text).toMatch(/— change Protected branches in Settings or the flow's branch, then remove the `factory:failed` label to start over, or resume the run on its page\.$/);
    expect(push.action).toMatch(/^C[^.]+[^.]$/);
    expect(push.where.url).toBe(ISSUE);

    // No step to resume at: only starting over is offered.
    const fresh = runNextStep(run({ status: "failed", reason: "internal error: boom" }));
    expect(fresh.text).toBe("The Foundry failed, not the code: internal error: boom — restart or update the Foundry, then start a new run.");
  });

  it("keeps the code failure text, and puts a blocked command in a hint", () => {
    const reason = 'step "x" failed: exit code 1';
    const n = runNextStep(run({ ...resumable, status: "failed", reason }));
    const old = nextStep("failed", { repo: "acme/app", issue: 7, title: "do it", runId: "r1" }, { reason, runId: "r1", issueUrl: undefined, canResume: true });
    expect([n.text, n.help, n.cause]).toEqual([old.text, old.help, "code"]);
    expect(runNextStep(run({ status: "failed", reason: "run budget of $2 reached" })).cause).toBe("limit");

    const h = [{ id: "c", type: "claude", ok: true, output: "", denied: ["Bash: mkdir x"] }, { id: "t", type: "shell", ok: false, output: "FAIL" }] as unknown as RunSummary["history"];
    const hinted = runNextStep(run({ ...resumable, status: "failed", reason: 'step "t" failed: exit code 1', history: h }));
    expect(hinted.why).toBe(`${n.why.replace("The step x", "The step t")} (a command was blocked: Bash: mkdir, allow it in the flow if it was needed)`);
    expect(hinted.action).toBe(n.action);
  });

  it("gives an interrupted run the factory cause but keeps its wording", () => {
    for (const o of [{}, watched]) {
      const n = runNextStep(run({ status: "failed", reason: "interrupted — resume it to continue" }), o);
      expect(n).toMatchObject({ kind: "interrupted", cause: "factory" });
      expect(n.why).toBe("The run was interrupted");
    }
  });

  it("is one sentence for a factory failure", () => {
    for (const d of [{ cause: "factory" as const, what: "a. b", fix: "c. d" }, { cause: "factory" as const }, { what: "a command", fix: "fix it. now" }]) {
      for (const w of [{}, watched]) {
        const n = nextStep("failed", { repo: "acme/app", issue: 7 }, { ...w, ...d, reason: "x. y" });
        expect(n.text).toMatch(/^[^\n]+\.$/);
        expect(n.text.slice(0, -1)).not.toMatch(/[.!?]\s/);
      }
    }
  });

  it("does not throw on a bare run", () => {
    const bare = { runId: "x", status: "stopped", reason: "boom" } as unknown as RunSummary;
    expect(() => runNextStep({ runId: "x", status: "failed", reason: 'step "a" failed' } as unknown as RunSummary)).not.toThrow();
    expect(() => runNextStep(bare)).not.toThrow();
    expect(() => releaseAtFor([], { ...bare, status: "succeeded" } as RunSummary)).not.toThrow();
  });
});

describe("a run of a retired flow", () => {
  it("a failed record says to start over, watched or not, and carries the flag", () => {
    const a = nextStep("failed", {}, { reason: 'step "x" failed', retired: true });
    expect(a.retired).toBe(true);
    expect(a.text).toMatch(/then start a new run\.$/);
    const b = nextStep("failed", {}, { reason: 'step "x" failed', retired: true, watched: true, failedLabel: "factory:failed" });
    expect(b.text).toMatch(/remove the `factory:failed` label to start over\.$/);
    expect(b.text).not.toContain("resume the run");
    expect(nextStep("failed", {}, { reason: 'step "x" failed' }).retired).toBeUndefined();
  });
  it("interrupted, cancelled and stopped records say to start a new run, for the user, also when watched", () => {
    for (const w of [{}, { watched: true }]) {
      const i = nextStep("interrupted", {}, { retired: true, ...w });
      expect([i.who, i.action, i.text]).toEqual(["You", "Start a new run", "The run was interrupted — start a new run."]);
      const c = nextStep("cancelled", {}, { retired: true, ...w });
      expect([c.who, c.action]).toEqual(["You", "Start a new run if you want it"]);
      expect(c.text).toContain("start a new run if you want it");
      const s = nextStep("stopped", {}, { retired: true, ...w });
      expect([s.who, s.action]).toEqual(["You", "Look at the run and start a new run"]);
      expect(s.text).toContain("look at the run and start a new run");
      expect(s.retired).toBe(true);
    }
  });
  it("a retired factory failure drops a fix that says to resume", () => {
    const n = nextStep("failed", {}, { cause: "factory", reason: "no network", fix: "check the network connection, then resume the run", retired: true });
    expect(n.text).not.toContain("resume");
    expect(n.text).toMatch(/start a new run\.$/);
  });
  it("a retired stopped run gets the stopped record for a limit, a question or a release; an interruption keeps its own", () => {
    for (const reason of ["daily budget reached", "usage limit reached", 'stopped at step "send_back" — needs attention', 'stopped at step "wait_for_merge" — needs attention', 'stopped at step "wait_for_area" — needs attention']) {
      const n = runNextStep(run({ status: "stopped", reason }), { retired: true });
      expect([reason, n.kind, n.retired]).toEqual([reason, "stopped", true]);
    }
    expect(runNextStep(run({ status: "stopped", reason: "interrupted — resume it" }), { retired: true }).kind).toBe("interrupted");
    expect(runNextStep(run({ status: "stopped", reason: "daily budget reached" })).kind).toBe("daily_budget");
  });
  it("the failure card of a retired run offers a new run, although a step could be resumed", () => {
    const f = run({ status: "failed", reason: 'step "x" failed: exit code 1', state: { next: "x", steps: {}, visits: {} } });
    const n = runNextStep(f, { retired: true });
    expect(n.retired).toBe(true);
    expect(n.failure?.options[0]).toContain("Retry — start a new run");
    expect(n.text).toMatch(/start a new run\.$/);
    expect(runNextStep(f).failure?.options[0]).not.toContain("start a new run");
  });
  it("the flag stays on waiting, running, succeeded, queued and superseded records", () => {
    const w = run({ status: "waiting", waiting: { stepId: "gate", message: "ok", since: "x" } });
    expect(runNextStep(w, { retired: true })).toMatchObject({ kind: "approval", retired: true });
    expect(runNextStep(run({ status: "running" }), { retired: true })).toMatchObject({ kind: "running", retired: true });
    expect(runNextStep(run({ status: "succeeded" }), { retired: true })).toMatchObject({ kind: "done", retired: true });
    expect(runNextStep(run({ status: "failed" }), { retired: true, queued: {} })).toMatchObject({ kind: "queued", retired: true });
    expect(runNextStep(run({ status: "failed" }), { retired: true, superseded: true })).toMatchObject({ kind: "superseded", retired: true });
    expect(runNextStep(w).retired).toBeUndefined();
  });
  it("a known closed issue wins: the record is issue_closed without the flag", () => {
    const n = runNextStep(run({ status: "failed", reason: "boom" }), { retired: true, issueClosed: true });
    expect(n.kind).toBe("issue_closed");
    expect(n.retired).toBeUndefined();
    // a running run is not closed by the issue
    expect(runNextStep(run({ status: "running" }), { retired: true, issueClosed: true }).retired).toBe(true);
  });
});

describe("releaseWatchersFor", () => {
  const w = (over: Record<string, unknown>) => WatcherSchema.parse({ id: "x", github_repo: "acme/app", task: "t", source: "schedule", flow: "release-daily", at: "17:00", ...over });
  const flowRun = (...ids: string[]) => run({ flowDef: { steps: ids.map((id) => ({ id })) } as unknown as RunSummary["flowDef"] });

  it("finds the schedule watcher of the flow's delivery step", () => {
    const rel = w({ id: "rel" });
    expect(releaseWatchersFor([rel, w({ id: "other", flow: "daily-pr" })], flowRun("code", "push_develop"))).toEqual([rel]);
  });
  it("finds none without the step, for another repo, when disabled or without a time", () => {
    expect(releaseWatchersFor([w({})], flowRun("code"))).toEqual([]);
    expect(releaseWatchersFor([w({ github_repo: "acme/other" })], flowRun("push_develop"))).toEqual([]);
    expect(releaseWatchersFor([w({ enabled: false })], flowRun("push_develop"))).toEqual([]);
    expect(releaseWatchersFor([w({ at: undefined })], flowRun("push_develop"))).toEqual([]);
  });
});

describe("releaseAtFor and trackingWatcher", () => {
  const w = (over: Record<string, unknown>) => WatcherSchema.parse({ id: "x", github_repo: "acme/app", task: "t", ...over });
  const steps = (...ids: string[]) => ids.map((id) => ({ id, ok: true })) as unknown as RunSummary["history"];
  const releaseDaily = w({ id: "rel", source: "schedule", flow: "release-daily", at: "17:00" });
  const dailyPr = w({ id: "pr", source: "schedule", flow: "daily-pr", at: "16:30" });

  it("pairs push_develop with release-daily", () => {
    expect(releaseAtFor([releaseDaily], run({ history: steps("push_develop") }))).toBe("17:00");
  });
  it("pairs daily_branch + push with daily-pr", () => {
    expect(releaseAtFor([dailyPr], run({ history: steps("daily_branch", "push") }))).toBe("16:30");
  });
  it("does not guess from a plain push or the wrong pair", () => {
    expect(releaseAtFor([releaseDaily, dailyPr], run({ history: steps("push") }))).toBeUndefined();
    expect(releaseAtFor([dailyPr], run({ history: steps("push_develop") }))).toBeUndefined();
  });
  it("a later failed release still waits; a succeeded one does not", () => {
    const r = run({ history: steps("push_develop") });
    const rel = (status: string) => run({ runId: "rel1", flow: "release-daily", status: status as RunSummary["status"], startedAt: "2026-10-01T17:00:00Z" });
    expect(releaseAtFor([releaseDaily], r, [rel("failed")])).toBe("17:00");
    const after = releaseAtFor([releaseDaily], r, [rel("succeeded")]);
    expect(after).toBeUndefined();
    expect(runNextStep(r, { ...watched, releaseAt: after }).kind).toBe("done");
  });
  it("ignores disabled watchers and watchers without a time", () => {
    const r = run({ history: steps("push_develop") });
    expect(releaseAtFor([{ ...releaseDaily, enabled: false }], r)).toBeUndefined();
    expect(releaseAtFor([w({ source: "schedule", flow: "release-daily" })], r)).toBeUndefined();
  });
  it("a release that began before the work finished did not cover it", () => {
    const r = run({ history: steps("push_develop"), startedAt: "2026-10-01T16:00:00Z", finishedAt: "2026-10-01T17:30:00Z" });
    const rel = run({ runId: "rel1", flow: "release-daily", startedAt: "2026-10-01T17:00:00Z" });
    expect(releaseAtFor([releaseDaily], r, [rel])).toBe("17:00");
  });
  it("trackingWatcher skips disabled watchers and other trigger labels", () => {
    const a = w({ id: "a", flow: "github-issue", label: "one", enabled: false });
    const b = w({ id: "b", flow: "github-issue", label: "two" });
    const c = w({ id: "c", flow: "github-issue", label: "one" });
    const r = run({ vars: { github_repo: "acme/app", issue: "7", trigger_label: "one" } });
    expect(trackingWatcher([a, b, c], r)?.id).toBe("c");
  });
  it("unwatched plan and split approvals point to the run page, not to comments", () => {
    for (const k of ["approve_plan", "approve_split"] as const) {
      const n = nextStep(k, { runId: "r1" }, {});
      expect(n.action).toBe("Approve or reject it on the run page");
      expect(n.text).not.toContain("/approve");
      expect(n.where.url).toBe("#/runs/r1");
    }
  });
  it("trackingWatcher matches source, repo and flow", () => {
    const issues = w({ id: "i", flow: "github-issue" });
    const r = run();
    expect(trackingWatcher([issues], r)?.id).toBe("i");
    expect(trackingWatcher([w({ id: "o", github_repo: "x/y" })], r)).toBeUndefined();
    expect(trackingWatcher([w({ id: "o", flow: "issue-plan" })], r)).toBeUndefined();
    expect(trackingWatcher([w({ id: "s", source: "schedule" })], r)).toBeUndefined();
    expect(trackingWatcher([issues], run({ vars: { github_repo: "acme/app" } }))).toBeUndefined();
  });
});

describe("answerHere", () => {
  it("sends the user to the run page for the planner's questions", () => {
    const n = nextStep("planner_questions", { runId: "r1" }, { answerHere: true, forUser: true });
    expect(n.text).toBe("The planner has questions — answer the questions on the run page and it continues.");
    expect(n.where).toEqual({ label: "Run page", url: "#/runs/r1" });
    expect(n.who).toBe("You");
    expect(n.action).toBe("Answer the questions");
    expect(nextStep("planner_questions", { runId: "r1" }, { answerHere: true, questions: 2 }).text).toContain("answer 2 questions on the run page and it continues");
    const hand = nextStep("planner_questions", { runId: "r1" }, { answerHere: true, watched: true, issueUrl: "https://github.com/o/r/issues/7" });
    expect(hand.text).toContain("on the run page");
    expect(hand.where.url).toBe("#/runs/r1");
  });
  it("keeps the issue without the option, without a run, and for the questions before a start", () => {
    expect(nextStep("planner_questions", { runId: "r1" }, { watched: true }).text).toContain("on the issue");
    expect(nextStep("planner_questions", { runId: "r1" }, {}).text).toContain("on the issue");
    expect(nextStep("planner_questions", {}, { answerHere: true }).text).toContain("on the issue");
    expect(nextStep("questions", { runId: "r1" }, { answerHere: true }).text).toContain("on the issue");
    expect(commentText("planner_questions")).toBe("The planner has questions — answer the questions on the issue and it continues.");
  });
  it("is read by runNextStep, also for a run that a newer one replaced", () => {
    const r = run({ status: "stopped", reason: 'stopped at step "ask_for_info"' });
    expect(runNextStep(r, { answerHere: true, forUser: true }).text).toContain("on the run page");
    expect(runNextStep(r, { forUser: true }).text).toContain("on the issue");
  });
});

describe("records for a user", () => {
  const BAD = /\$|budget|Settings|in the flow|Codex|claude/i;
  const failed = (reason: string) => run({ status: "failed", reason, state: { next: "a", steps: {}, visits: {} } });
  const asUser = (r: RunSummary, o: Record<string, unknown> = {}) => runNextStep(r, { forUser: true, ...o });

  it("says nothing of money or setup for a limit, a signed-out agent or a failure", () => {
    const cases: [RunSummary, Record<string, unknown>][] = [
      [run({ status: "stopped", reason: "daily budget of $5 reached — resume tomorrow" }), {}],
      [run({ status: "stopped", reason: "usage limit reached: You've hit your limit · resets 3:50pm" }), {}],
      [run({ status: "stopped", reason: "usage limit reached: limit" }), { limitAgent: "codex" }],
      [run({ status: "stopped", reason: "signed out — the Claude Code login has expired" }), {}],
      [run({ status: "stopped", reason: "signed out — the Codex login has expired" }), {}],
      [failed("run budget of $2 reached"), {}],
      [failed('step "a" failed: claude result: error_max_budget_usd'), {}],
      [failed('step "a" failed: exit code 1'), {}],
    ];
    for (const [r, o] of cases) {
      const n = asUser(r, o);
      for (const t of [n.status, n.help, n.why, n.action, n.text, n.until ?? "", n.where.label]) expect(t, `${r.reason}: ${t}`).not.toMatch(BAD);
    }
  });

  it("words a limit as the administrator's and a signed-out agent as something to ask", () => {
    const budget = run({ status: "stopped", reason: "daily budget of $5 reached" });
    expect(asUser(budget).status).toBe("paused — the administrator's limit was reached");
    expect(runNextStep(budget).status).toBe("paused — daily budget");
    const out = asUser(run({ status: "stopped", reason: "signed out — the Codex login has expired" }));
    expect(out.who).not.toBe("You");
    expect(out.text).toContain("administrator");
    expect(asUser(failed("run budget of $2 reached")).status).toBe("stopped — the administrator's limit was reached");
  });

  it("leaves a usage limit without the agent name, and keeps the admin record", () => {
    const r = run({ status: "stopped", reason: "usage limit reached: x" });
    expect(asUser(r, { limitAgent: "codex" }).why).toBe("The usage limit is reached");
    expect(runNextStep(r, { limitAgent: "codex" }).why).toBe("The Codex usage limit is reached");
  });
});

describe("something to do (owner_action)", () => {
  it("is yours, names the action and, with files, when it goes on by itself", () => {
    const n = nextStep("owner_action", { issue: 4 }, { watched: true, issueUrl: "https://github.com/o/r/issues/4", ownerAction: "Commit config/app.yaml.", ownerFiles: { paths: ["config/app.yaml"], where: "`develop`" } });
    expect(n.who).toBe("You");
    expect(n.status).toBe("waiting for you — something to do");
    expect(n.action).toBe("Commit config/app.yaml.");
    expect(n.text).toContain("commit config/app.yaml, then answer on the issue — or it goes on by itself once `config/app.yaml` is on `develop`");
    expect(n.until).toBe("once `config/app.yaml` is on `develop`");
    expect(firstLine(n)).toBe("**What you need to do:** Commit config/app.yaml.");
  });

  it("says plainly that going with the recommendation cannot do it", () => {
    const n = nextStep("owner_action", { issue: 4 }, { watched: true, ownerAction: "Commit config/app.yaml.", ownerFiles: { paths: ["config/app.yaml"], where: "`develop`" }, ownerIdle: true });
    expect(n.text).toContain("going with the recommendation cannot do this, so it does not go on: commit config/app.yaml; it goes on by itself once `config/app.yaml` is on `develop`");
    expect(n.until).toBe("once `config/app.yaml` is on `develop`");
    expect(nextStep("owner_action", {}, { ownerAction: "Commit a", ownerIdle: true }).text).toContain("going with the recommendation cannot do this, so it does not go on: commit a, then answer on the issue");
  });

  it("has no waiting hint without files, and a plain action without text", () => {
    const n = nextStep("owner_action", {}, { ownerAction: "Create the account" });
    expect(n.until).toBeUndefined();
    expect(n.text).toBe("A question needs something only you can do — create the account, then answer on the issue.");
    expect(nextStep("owner_action").action).toBe("Do what the question on the issue asks");
  });

  it("is named in a dependency chain as waiting for something only you can do", () => {
    const blocker = { issue: 8, next: nextStep("owner_action", { issue: 8 }, {}) };
    const text = nextStep("dependency", { issue: 9 }, { blockers: [blocker] }).text;
    expect(text).toContain("#8, which waits for something only you can do");
    expect(text).toContain("handled #8");
  });
});

describe("a failed repair story that stopped at the baseline", () => {
  const failed = (output: string) => ({
    runId: "r1", flow: "issue-gitflow", status: "failed", reason: 'step "baseline_failed" failed: exit code 1', task: "", vars: { issue: "5" }, repo: "o/r", runDir: "/tmp/none",
    history: [{ id: "baseline_failed", type: "shell", visit: 1, ok: false, output, error: "exit code 1", startedAt: "x", durationMs: 1, logFile: "l" }],
  }) as unknown as RunSummary;
  it("names the tests it meets, not the generic step failure", () => {
    const out = "BASELINE: stopped — some failing tests are not named in the issue\nfailing before the change:\n  - a.B.c\n  - a.B.d\nnot named in the issue:\n  - a.B.d\n";
    const next = runNextStep(failed(out), { watched: true, failedLabel: "Factory_ERROR" });
    expect(next.kind).toBe("failed");
    expect(next.why).toContain("these failing tests are not named in the issue as ones to fix: a.B.d");
    expect(next.why).not.toContain("exit code");
  });
});

describe("waiting for develop", () => {
  const since = "2026-10-01T09:30:00Z";
  const wait = { runId: "r2", areas: "@develop", issue: 7, since };
  const at = (next: string, over: Partial<RunSummary> = {}) => run({ status: "running", state: { next, steps: {}, visits: {} }, ...over } as Partial<RunSummary>);

  it("a run in a merge step or its wait that waits for develop is an area_lock with the holder named", () => {
    for (const step of ["merge_develop", "wait_develop", "merge_back", "wait_back"]) {
      const n = runNextStep(at(step), { areaWait: wait, timeZone: "UTC" });
      expect(n.kind).toBe("area_lock");
      expect(n.status).toBe("waiting for develop");
      expect(n.why).toBe("It waits for develop (held by run r2, issue #7, since 09:30)");
      expect(n.afterRun).toBe("r2");
      expect(n.where.url).toBe("#/runs/r2");
    }
  });

  it("leaves out what is not known (old lock files have no issue and no time)", () => {
    expect(nextStep("area_lock", { repo: "a/b" }, { areaWait: { runId: "r2", areas: "@develop" } }).why).toBe("It waits for develop (held by run r2)");
  });

  it("any other step is simply running, and a code area wait keeps its words", () => {
    expect(runNextStep(at("test_develop"), { areaWait: wait }).kind).toBe("running");
    expect(runNextStep(at("merge_develop"), { areaWait: { runId: "r2", areas: "src" } }).kind).toBe("running");
    const area = runNextStep(at("claim_areas"), { areaWait: { runId: "r2", areas: "src" } });
    expect(area.status).toBe("waiting for another run in the same code");
    expect(area.why).toBe("It waits for a code area (src) that another run uses");
  });
});

describe("developWait", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dw-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = { runId: "r1", waitingFor: "r2", areas: ["@develop"], issue: 7, since: "2026-10-01T09:30:00Z", at: "2026-10-01T09:31:00Z" };
  const write = (o: unknown, age = 0) => {
    writeFileSync(join(dir, "area-wait.json"), JSON.stringify(o));
    const t = new Date(Date.now() - age);
    utimesSync(join(dir, "area-wait.json"), t, t);
  };
  const r = (next: string, over: Partial<RunSummary> = {}) => run({ status: "running", runDir: dir, state: { next, steps: {}, visits: {} }, ...over } as Partial<RunSummary>);

  it("reads a fresh wait file of a run at merge_develop", () => {
    write(file);
    expect(developWait(r("merge_develop"))).toEqual({ runId: "r2", areas: "@develop", issue: 7, since: file.since });
    expect(developWait(r("merge_back"))?.runId).toBe("r2");
    expect(developWait(r("wait_develop"))?.runId).toBe("r2");
    expect(developWait(r("wait_back"))?.runId).toBe("r2");
  });

  it("is nothing for a stale file, another step, another status, a bad id, other areas or junk", () => {
    write(file, 5 * 60_000);
    expect(developWait(r("merge_develop"))).toBeUndefined();
    write(file);
    expect(developWait(r("test_develop"))).toBeUndefined();
    expect(developWait(r("merge_develop", { status: "failed" }))).toBeUndefined();
    write({ ...file, waitingFor: "../x y" });
    expect(developWait(r("merge_develop"))).toBeUndefined();
    write({ ...file, areas: ["src"] });
    expect(developWait(r("merge_develop"))).toBeUndefined();
    writeFileSync(join(dir, "area-wait.json"), "{not json");
    expect(developWait(r("merge_develop"))).toBeUndefined();
    rmSync(join(dir, "area-wait.json"));
    expect(developWait(r("merge_develop"))).toBeUndefined();
  });

  it("keeps the issue and the time only when they are valid", () => {
    write({ ...file, issue: "7; rm -rf", since: "yesterday-ish" });
    expect(developWait(r("merge_develop"))).toEqual({ runId: "r2", areas: "@develop" });
    write({ ...file, issue: 0 });
    expect(developWait(r("merge_develop"))?.issue).toBeUndefined();
  });
});

describe("splitMade", () => {
  const failedSplit = (...outs: { ok: boolean; output: string }[]) =>
    run({ status: "failed", state: { next: "create_split", steps: {}, visits: {} }, history: outs.map((o) => ({ id: "create_split", ...o })) as never });
  it("is some when a new issue was made, all after the SPLIT_PARTS line", () => {
    expect(splitMade(failedSplit({ ok: false, output: "#826 Part A\n#827 Part B" }))).toBe("some");
    expect(splitMade(failedSplit({ ok: false, output: "#826 Part A\n#827 Part B\nSPLIT_PARTS: #826 #827" }))).toBe("all");
  });
  it("is nothing when the step did not fail, made nothing, or the run did not fail", () => {
    expect(splitMade(failedSplit({ ok: true, output: "#826 Part A" }))).toBeUndefined();
    expect(splitMade(failedSplit({ ok: false, output: "create-split: expected at least 2 parts, found 1" }))).toBeUndefined();
    expect(splitMade({ ...failedSplit({ ok: false, output: "#826 Part A" }), status: "stopped" } as RunSummary)).toBeUndefined();
  });
  it("keeps what an earlier attempt made when a later one failed before making anything", () => {
    expect(splitMade(failedSplit({ ok: false, output: "#826 Part A" }, { ok: false, output: "create-split: could not load the story store" }))).toBe("some");
    expect(splitMade(failedSplit({ ok: false, output: "SPLIT_PARTS: #826 #827" }, { ok: false, output: "" }))).toBe("all");
  });
  it("reads a run from before the marker: all when every planned part was made, even with the parent open", () => {
    const plan = { id: "plan", ok: true, output: "## Split\n### ISSUE 1: Part A\nDo A.\n### ISSUE 2: Part B\nDo B." };
    const made = { id: "create_split", ok: false, output: "#826 Part A\n#827 Part B" };
    const old = run({ status: "failed", state: { next: "create_split", steps: {}, visits: {} }, history: [plan, made] as never });
    expect(splitMade(old)).toBe("all");
    expect(runNextStep(old, { issueClosed: false })).toMatchObject({ kind: "failed", splitMade: "all" });
  });
  it("reads a run from before the marker: some when only part of the plan was made", () => {
    const plan = { id: "plan", ok: true, output: "### ISSUE 1: Part A\nDo A.\n### ISSUE 2: Part B\nDo B.\n### ISSUE 3: Part C\nDo C." };
    const made = { id: "create_split", ok: false, output: "#826 Part A\n#827 Part B" };
    expect(splitMade(run({ status: "failed", state: { next: "create_split", steps: {}, visits: {} }, history: [plan, made] as never }))).toBe("some");
  });
  it("is on the failed record only", () => {
    expect(runNextStep(failedSplit({ ok: false, output: "#826 Part A" }))).toMatchObject({ kind: "failed", splitMade: "some" });
    expect(runNextStep(run({ status: "failed" })).splitMade).toBeUndefined();
    expect(runNextStep(run({ status: "running", history: failedSplit({ ok: false, output: "#1 x" }).history })).splitMade).toBeUndefined();
  });
});

describe("a run whose step ran out of time", () => {
  const LEFT = "timed out (waited 15 min for a test slot, which did not count)";
  const record = (over: Record<string, unknown>) => ({ id: "resolve_conflicts", type: "claude", visit: 1, ok: false, output: "", startedAt: "x", logFile: "l", ...over });
  const timedRun = (over: Record<string, unknown> = {}, error = LEFT, minutes = 55, waited = 15) =>
    run({
      status: "failed", reason: `step "resolve_conflicts" failed: ${error}`,
      history: [record({ error, durationMs: minutes * 60_000, slotWaitMs: waited * 60_000 })],
      state: { next: "resolve_conflicts", steps: {}, visits: {} },
      failureNote: { kind: "environment", why: "The step timed out waiting 15 minutes for a test slot", by: "m" },
      ...over,
    } as never);
  const RESUME = "Resume the run on its page; it continues at the step that timed out";

  it("says it took too long, and to resume it, watched or not", () => {
    for (const o of [watched, {}]) {
      const n = runNextStep(timedRun(), o);
      expect(n.why).toBe("The step resolve_conflicts took too long: it worked for about 40 min and reached its time limit; it also waited 15 min for a test slot, which was left out");
      expect(n.cause).toBe("code");
      expect(n.action).toBe(RESUME);
      expect(n.where.url).toBe("#/runs/r1");
      expect(n.text).not.toContain("The Foundry failed");
      expect(n.text).not.toContain("factory:failed");
    }
    expect(runNextStep(timedRun(), { forUser: true }).why).toContain("took too long");
  });

  it("starts over when there is no step to resume at", () => {
    const r = timedRun({ state: { next: null, steps: {}, visits: {} } });
    expect(runNextStep(r).action.endsWith("then start a new run")).toBe(true);
    expect(runNextStep(r, watched).action.endsWith("then remove the `factory:failed` label to start over")).toBe(true);
  });

  it("names the child of a parallel step", () => {
    const history = [record({ id: "a", parent: "p", type: "shell", error: "timed out", durationMs: 5000 }), record({ id: "p", type: "parallel", error: "failed: a", durationMs: 5000 })];
    const r = timedRun({ reason: 'step "p" failed: failed: a', history });
    expect(runNextStep(r).why).toBe("The step a took too long: it worked for about 5 s and reached its time limit");
    expect(failureComment(r, runNextStep(r, watched))).toContain("**What happened:** The step a took too long.");
  });

  it("still says so when a capped wait counted in part", () => {
    const capped = "timed out (waited 95 min for a test slot, more than the 90 min that can be left out)";
    expect(runNextStep(timedRun({}, capped, 125, 95)).why).toContain("more than the 90 min that can be left out, so part of that wait counted");
  });

  it("puts the advice on the first line of the issue comment", () => {
    const r = timedRun();
    const body = failureComment(r, runNextStep(r, watched));
    expect(body.split("\n")[0]).toBe(`**What you need to do:** ${RESUME}.`);
    expect(body).toContain("took too long");
    expect(body).not.toContain("itself failed");
    expect(body).not.toContain("The Foundry failed");
    expect(body).not.toContain("A model read");
  });
});

describe("the steps that ask the owner a question", () => {
  it("asksQuestions is true only for a stopped run at one of QUESTION_STEPS, also in a sub-flow", () => {
    for (const step of ["send_back", "ask_for_info", "reliability_question"]) {
      expect(QUESTION_STEPS).toContain(step);
      expect(asksQuestions({ status: "stopped", reason: `stopped at step "${step}"` })).toBe(true);
      expect(asksQuestions({ status: "stopped", reason: `stopped at step "sub/${step}"` })).toBe(true);
      expect(asksQuestions({ status: "failed", reason: `stopped at step "${step}"` })).toBe(false);
    }
    expect(asksQuestions({ status: "stopped", reason: 'stopped at step "wait_for_area"' })).toBe(false);
    expect(asksQuestions({ status: "stopped", reason: undefined })).toBe(false);
  });
});

describe("the campaign record (#1763)", () => {
  it("asks the owner to approve, or to raise the cap, with no amount, and points at the campaign", () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const wait = nextStep("campaign", { title: "Bump Node" }, { campaign: { id } });
    const cap = nextStep("campaign", { title: "Bump Node" }, { campaign: { id, cap: true } });
    for (const n of [wait, cap]) {
      expect(n).toMatchObject({ kind: "campaign", who: "You", status: "waiting for you — a campaign" });
      expect(n.where).toEqual({ label: "Campaign (API)", url: `/api/campaigns/${id}` });
      expect(n.text).toContain(`/api/campaigns/${id}/approve`);
      expect(needsUser(n)).toBe(true);
      expect(`${n.text}${n.why}${n.action}`).not.toContain("$");
    }
    expect(wait.why).toContain("dry run");
    expect(cap.why).toContain("spending cap");
    expect(cap.action).toContain("higher cap");
  });
});
