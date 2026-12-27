/**
 * The tier of every setting of a repository watcher (#1314, epic #1297): who may change it.
 *
 * - Tier 1: runs at once, retries, timeouts. The controller changes it by itself, but only inside a safe range.
 * - Tier 2: changes how work runs. Only after an admin approved exactly the preview they saw.
 * - Tier 3: permissions, secrets, commands that run on the machine, merging to or releasing `main`. Never changed.
 *
 * Keys are `<option>` or `vars.<name>`. A setting with no entry is tier 3. tests/setting-tiers.test.ts fails when an option of the
 * watcher or a variable of a shipped flow has no entry, so a new setting gets a conscious decision.
 */

export type SettingTier = 1 | 2 | 3;

export interface TierRule {
  tier: SettingTier;
  why: string;
  /** Tier 1 only: true when the new value is inside the range the controller may set by itself. */
  safe?: (value: unknown) => boolean;
}

/** A whole number from `min` to `max`, as a number or as plain digits (a variable is text). Linear: one bounded digit run. */
const wholeIn = (min: number, max: number) => (value: unknown): boolean => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,6}$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isInteger(n) && n >= min && n <= max;
};

const flag = (value: unknown): boolean => typeof value === "boolean";

/** 1 to 5 whole numbers from 1 to 3600, separated by single spaces. */
const waits = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const parts = value.split(" ");
  return parts.length >= 1 && parts.length <= 5 && parts.every((p) => wholeIn(1, 3600)(p));
};

const t1 = (why: string, safe: (value: unknown) => boolean): TierRule => ({ tier: 1, why, safe });
const t2 = (why: string): TierRule => ({ tier: 2, why });
const t3 = (why: string): TierRule => ({ tier: 3, why });

const MERGE = "decides where stories are merged or released";
const RUNS = "changes what is run, picked or merged for a story";
const COMMAND = "a command that runs on the machine";
const GATE = "an approval gate: it decides what needs a person";

const rules: Record<string, TierRule> = {
  // top-level options
  max_per_tick: t1("how many runs start at once", wholeIn(1, 5)),
  restart_on_environment_failure: t1("a retry after an environment failure", flag),
  id: t3("the identity of the watcher"),
  source: t3("what the watcher reads; changes what runs"),
  flow: t3("the flow that runs; it decides every step"),
  vars: t3("the whole object of variables; change one variable at a time"),
  precheck_flow: t3("a flow that runs before the watcher's flow"),
  auto_defaults: t3(GATE),
  release_build: t3("builds release files"),
  reference_repos: t3("gives the agent access to other repositories"),
  reference_private_ok: t3("gives the agent access to private repositories"),
  connectors: t3("gives the agent access to company systems"),
  enabled: t2("turns the watcher on or off"),
  label: t2("which issues the watcher picks"),
  every: t2("how often the watcher checks"),
  priority_labels: t2("the order of the work"),
  task: t2("the task text of a schedule watcher"),
  branch: t2("the branch of a schedule watcher"),
  exclude_labels: t2("which issues or pull requests are skipped"),
  max_reviews_per_day: t2("how many pull requests a pr-review watcher reviews a day (a spending limit)"),
  status_labels: t2("the labels the watcher sets"),
  wait_for_dependencies: t2("whether a story waits for its dependencies"),
  dependency_done_labels: t2("when a dependency counts as done"),
  remove_on_done: t2("removes the label when done"),
  comment_on_failure: t2("comments on the issue"),
  status_comment: t2("comments on the issue"),
  pause_while_pr_open: t2("pauses work while a pull request is open"),
  one_at_a_time: t2("how work is serialised"),
  at: t2("when a schedule watcher runs"),
  timezone: t2("the time zone of a schedule"),
};

const tier1Vars: Record<string, [string, (v: unknown) => boolean]> = {
  test_slots: ["how many tests run at once", wholeIn(1, 8)],
  large_test_slots: ["how many large tests run at once", wholeIn(1, 8)],
  test_silence_minutes: ["a timeout for a silent test", wholeIn(1, 720)],
  test_limit_small_sec: ["a timeout for small tests", wholeIn(1, 86400)],
  test_limit_medium_sec: ["a timeout for medium tests", wholeIn(1, 86400)],
  test_limit_large_sec: ["a timeout for large tests", wholeIn(1, 86400)],
  test_file_budget_sec: ["a time budget for one test file", wholeIn(1, 3600)],
  verify_timeout_min: ["a timeout for a verification", wholeIn(1, 720)],
  release_pr_waits: ["how long a release waits for a pull request, in seconds", waits],
};
for (const [name, [why, safe]] of Object.entries(tier1Vars)) rules[`vars.${name}`] = t1(why, safe);

for (const name of [
  "test_cmd", "quick_test_cmd", "static_check_cmd", "scan_cmds", "merge_gate_cmds", "build_cmd", "slow_test_cmd", "rehearsal_cmd",
]) rules[`vars.${name}`] = t3(COMMAND);
rules["vars.agent_env"] = t3("environment of the agent; may hold secrets");
for (const name of ["risk_threshold", "review_plan_label", "auto_split_max_risk", "split_family_gate", "merge_gate_level", "merge_approval_gate"]) rules[`vars.${name}`] = t3(GATE);
for (const name of ["develop_branch", "main_branch", "ref", "hotfix_labels", "hotfix_prefix"]) rules[`vars.${name}`] = t3(MERGE);
rules["vars.review_status"] = t3("a check that can block the merge of pull requests");
rules["vars.release_pr_sign_in"] = t3("names a stored token that opens the release pull request");
rules["vars.forbidden_paths"] = t3("a protection: which paths the agent may not change");
for (const name of ["deps_check", "deps_licences_allowed", "deps_licences_refused"]) rules[`vars.${name}`] = t3("a protection: which dependencies a story may add");
rules["vars.quarantine_protected"] =t3("a protection: which tests may not be quarantined");

for (const name of [
  "feature_prefix", "docs_required", "union_merge_files", "trigger_label", "max_files", "max_code_lines", "delete_merged_branches",
  "close_when_merged", "revise_above_risk", "review_twice_above_risk", "reuse_test_results", "github_tests", "flow_check", "agent_quick_tests",
  "merge_batch_size", "test_sizes", "test_activity", "test_size_rules", "test_lanes", "quarantine_max", "test_rules",
  "propose_testing_doc", "branch_prefix", "timezone", "deps_labels", "deps_majors_go", "deps_ignore", "code_label", "ready_label",
  "raise_version", "sonar_fix", "sonar_fix_size", "sonar_learn_size", "security_learn_stories", "review_learn_stories", "review_learn_size", "focus", "max_stories", "labels", "summary_issue", "base_check",
]) rules[`vars.${name}`] = t2(RUNS);

export const SETTING_TIERS: Readonly<Record<string, TierRule>> = Object.freeze(rules);

const ruleOf = (path: string): TierRule | undefined => (Object.hasOwn(SETTING_TIERS, path) ? SETTING_TIERS[path] : undefined);

/** The tier of a setting by its path. Unknown: 3. */
export const settingTier = (path: string): SettingTier => ruleOf(path)?.tier ?? 3;

/** The tier of one change: a tier-1 setting that is removed (`null`) or set outside its safe range counts as tier 2. */
export function changeTier(path: string, value: unknown): SettingTier {
  const r = ruleOf(path);
  if (!r) return 3;
  if (r.tier !== 1) return r.tier;
  return value !== null && r.safe !== undefined && r.safe(value) ? 1 : 2;
}

/** Why a setting has its tier, in plain words. */
export const tierWhy = (path: string): string => ruleOf(path)?.why ?? "unknown setting";
