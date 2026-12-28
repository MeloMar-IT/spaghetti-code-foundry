import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBlock } from "../src/flow/blocks.js";
import { parseFlow } from "../src/flow/load.js";

// Unit checks of the built-in flows and blocks (#1380): they parse the files and call one helper. No git, no process.
const flowOf = (name: string) => parseFlow(readFileSync(resolve(`flows/${name}.yaml`), "utf8"));

// Shell steps that stop a run on purpose, with the reason (#1380). No retry may repeat them: they say `on_failure: fail`.
const ISSUE_CHECK = "refuses a missing or wrong issue number";
const REPO_CHECK = "refuses a wrong github_repo or a branch that does not exist";
const NO_VERDICT = "the reliability check gave no verdict";
const PLAN_STOP = "no usable plan status; posts a comment";
const SKILL_INPUT = "refuses a wrong skill name, change, base or issue";
const DELIBERATE_STOPS: Record<string, Record<string, string>> = {
  "issue-gitflow": {
    pull_ticket: ISSUE_CHECK,
    send_back: PLAN_STOP,
    create_split: "creates issues and closes this one",
    risk_gate: "an invalid skill request stops it",
    feature_branch: "may push develop, then stops on a conflict",
    hotfix_branch: "stops on a merge conflict with main",
    commit_back_fix: "the commit guard refuses a nested repository or a login file",
    baseline_failed: "stop step: the tests fail before any change",
    risky_check: NO_VERDICT,
    risky_approve: "creates the follow-up story, then may stop",
    commit: "the reliability approval could not be checked",
    push_feature: "the secret scan or a wrong branch stops the push",
    merge_develop: "stops after an 8-hour lock wait; may push first",
    check_merge: "the merge is not finished",
    red_develop: "pushes the feature branch and gives up develop, then stops",
    commit_develop_fix: "refuses to push from a wrong branch",
    risky_gate_develop: "pushes and gives up develop before the stop",
    push_develop: "refuses an untested commit; a branch rule refused the push",
    wait_quiet_develop: "develop kept moving: gives up develop, then stops",
    wait_develop_move: "no new commit on develop in time: stops",
    merge_main: "may push the hotfix branch, then stops on a conflict",
    red_main: "stop step: the merge with main fails the tests",
    push_main: "main accepts only pull requests; refuses an untested commit",
    merge_back: "refuses a run that is not an allowed hotfix",
    check_merge_back: "the merge is not finished",
    risky_gate_back: "the reliability approval could not be checked",
    push_back: "a branch rule refused the push",
    hotfix_done: "refuses when the fix is not on main",
  },
  "issue-code-daily": {
    pull_ticket: ISSUE_CHECK,
    send_back: PLAN_STOP,
    create_split: "creates issues and closes this one",
    baseline_failed: "stop step: the tests fail before any change",
    risky_check: NO_VERDICT,
    risky_approve: "creates the follow-up story, then may stop",
    commit: "the reliability approval could not be checked",
  },
  "issue-plan": { pull_ticket: ISSUE_CHECK, send_back: PLAN_STOP, post_plan: "an invalid skill request stops it; posts the plan" },
  "release-daily": {
    rehearsal_failed: "sets the pull request to draft, then stops",
    release_pr: "creates or comments on the pull request, then stops on purpose",
    handoff: "sets the pull request to draft, then delivery stops",
    final_ask: "the checks did not pass, nothing is asked",
    final_merge: "merges and tags; stops on a conflict",
    final_close: "closes issues and comments, then stops when one of them failed",
  },
  "base-check": { baseline_failed: "stop step: the tests fail on the base branch", clone: "refuses a commit id that is not hexadecimal" },
  "release-build": { lock: "stops after a 24-hour lock wait" },
  "epic-questions": { read_issues: "refuses a value that is not an issue number" },
  "contracts-nightly": { clone: REPO_CHECK, file_stories: "files stories, then fails the run" },
  "deps-weekly": { clone: REPO_CHECK },
  "refine-brief": { clone: REPO_CHECK, check_brief: "verdict on the brief" },
  "refine-round": { clone: REPO_CHECK, check_round: "verdict on the form of the answer" },
  "repo-review": { clone: REPO_CHECK, checks: "refuses invalid variables", plan_stories: "verdict on the findings of the audit" },
  // Every other step of pr-review fails over to status_error (the commit status), which ends the run as failed.
  "pr-review": { status_error: "ends the run as failed after it sets the error status (refused variable, closed pull request, bad review answer)" },
  "nightly-slow-tests": { clone: REPO_CHECK, slow_tests: "red slow-test verdict after hours" },
  "skill-write": {
    clone: "refuses a main_branch that is not a plain name",
    read_issue: ISSUE_CHECK,
    pick: "the plan has no valid skill name or change",
    check: SKILL_INPUT,
    screen: SKILL_INPUT,
    measure: SKILL_INPUT,
    publish: "the skill changed on main or fails the check; pushes to main",
    report: "refuses wrong input; comments and closes",
    ask_for_info: "nothing to ask; posts a comment",
  },
};
const BLOCK_STOPS: Record<string, { id: string; why: string }> = {
  commit: { id: "commit", why: "nothing to commit" },
  ci: { id: "push_ci_fix", why: "fix_ci changed nothing" },
  plan: { id: "ask_for_info", why: "no questions to ask; posts a comment" },
  triage: { id: "split_ticket", why: "no subtask lines; creates issues" },
  "pull-ticket": { id: "pull_ticket", why: ISSUE_CHECK },
  "jira-pull-ticket": { id: "pull_ticket", why: "refuses a wrong ticket key or a missing setting" },
  "linear-pull-ticket": { id: "pull_ticket", why: "refuses a wrong ticket id or a missing setting" },
  "jira-push-plan": { id: "jira_push_plan", why: "refuses a wrong ticket key" },
  "jira-push-result": { id: "jira_push_result", why: "refuses a wrong ticket key" },
  "linear-push-plan": { id: "linear_push_plan", why: "refuses a wrong ticket id" },
  "linear-push-result": { id: "linear_push_result", why: "refuses a wrong ticket id" },
  "pr-comments": { id: "checkout_pr", why: "refuses a wrong pull request number" },
  "github-repo": { id: "check_repo", why: "the folder of the local project is not known" },
  "secret-scan": { id: "secret_scan", why: "the commits contain a secret" },
  merge: { id: "merge_gate", why: "the security gate blocked the merge" },
};

/** Whether a script's last command is an `exit 1` that always runs (not after `&&`, `||` or `|`, not inside a block). */
function endsInStop(run: string): boolean {
  const script = run
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/(\|\||&&|\||\\)[ \t]*\n/g, "$1 ")
    .trimEnd();
  return /(?:^|[;\n])[ \t]*exit [1-9]\d*$/.test(script);
}

const blockSteps = (file: string) => parseBlock(readFileSync(resolve(`blocks/${file}.yaml`), "utf8")).steps;
const marked = (steps: ReturnType<typeof blockSteps>, id: string) =>
  steps.some((s) => s.id === id && s.type === "shell" && s.on_failure === "fail");

describe("deliberate stops (#1380)", () => {
  it("marks every listed step with on_failure: fail", () => {
    const missing = Object.entries(DELIBERATE_STOPS).flatMap(([name, stops]) => {
      const { steps } = flowOf(name);
      return Object.keys(stops).filter((id) => !marked(steps, id)).map((id) => `${name}/${id}`);
    });
    const blocks = Object.entries(BLOCK_STOPS).filter(([file, s]) => !marked(blockSteps(file), s.id));
    expect([...missing, ...blocks.map(([file, s]) => `blocks/${file}/${s.id}`)]).toEqual([]);
  });

  it("leaves the merge block without a failure path, since an approval can come later", () => {
    const merge = blockSteps("merge").find((s) => s.id === "merge");
    expect(merge?.type).toBe("shell");
    expect(merge).not.toHaveProperty("on_failure");
  });

  it("gives every jump_only shell step that ends in exit 1 a failure path", () => {
    const found: string[] = [];
    const bare: string[] = [];
    for (const file of readdirSync(resolve("flows")).filter((f) => f.endsWith(".yaml"))) {
      const name = file.slice(0, -".yaml".length);
      for (const s of flowOf(name).steps) {
        if (s.type !== "shell" || !s.jump_only || !endsInStop(s.run)) continue;
        found.push(`${name}/${s.id}`);
        if (!s.on_failure) bare.push(`${name}/${s.id}`);
      }
    }
    expect(bare).toEqual([]);
    expect(found).toEqual(expect.arrayContaining([
      ...["baseline_failed", "red_main", "merge_main", "red_develop", "wait_quiet_develop", "wait_develop_move"].map((id) => `issue-gitflow/${id}`),
      "issue-code-daily/baseline_failed",
      "release-daily/rehearsal_failed",
    ]));
  });

  it("endsInStop tells an exit 1 that always runs from a guarded one", () => {
    const stops = ["echo x; exit 1", "a\nexit 1\n", "a\n  exit 1", 'echo "then"; exit 1', "x || true\nexit 2"];
    const guarded = [
      "x || exit 1",
      "x ||\nexit 1",
      "x &&\n  exit 1",
      "echo a \\\nexit 1",
      "x || { echo y; exit 1; }",
      "if a; then exit 1; fi",
      "if a; then\n  exit 1\nfi",
      "# exit 1",
      "exit 0",
    ];
    expect(stops.filter((run) => !endsInStop(run))).toEqual([]);
    expect(guarded.filter(endsInStop)).toEqual([]);
  });
});
