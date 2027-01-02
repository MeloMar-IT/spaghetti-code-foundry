import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname,isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { editYamlText, removeYamlKey, setYamlKey } from "./config-edit.js";
import { validGithubName } from "./auth/repo-url.js";
import { type Connector, ConnectorListSchema, connectorLabel } from "./connectors/schema.js";
import { HealthCheckListSchema } from "./product-faults/health.js";
import { DEFAULT_NIGHTLY_TOOLS, DEFAULT_RELEASE_TOOLS, TOOL_NAME } from "./contracts/config.js";
import { factoryHome } from "./flow/load.js";
import { isPublicUrl, PUBLIC_URL_MESSAGE } from "./public-url.js";
import { BASELINE_POLICY_ID, BASELINE_RULE_IDS } from "./policy/baseline.js";
import { PATTERN_LIMIT, PATTERN_MAX, usablePattern } from "./help/patterns.js";
import { ContextSettingsSchema } from "./context/settings.js";
import { CODE_PLATFORM_NAME_RE, GITHUB_PLATFORM_NAME } from "./code-platforms/contract.js";
import { GITHUB_SOURCE_NAME, WORK_SOURCE_NAME_RE } from "./work-sources/contract.js";
import { FAULT_SOURCE_NAME_RE } from "./fault-sources/contract.js";
import { MAX_PLUGINS, pluginModuleProblem } from "./plugins/rules.js";
import { ConnectorIdListSchema, WorkspaceListSchema } from "./workspaces/list.js";
import { GroupRoleListSchema } from "./auth/group-roles.js";
import { STATUS_LABEL_NAMES } from "./words.js";
import { CATALOGUE_COST, CATALOGUE_DEFAULTS, CATALOGUE_RANGE } from "./skills/catalogue-rules.js";
import { CANONICAL_LIMITS } from "./skills/canonical-rules.js";
import { RESOLVE_DEFAULTS, RESOLVE_RANGE } from "./skills/resolve-rules.js";
import { decodeBase64Exact, MAX_RELEASE_KEYS } from "./skills/release-signature.js";
import { artifactPathProblem, relativePathProblem, REVIEW_DEFAULTS, REVIEW_RANGE, SKILL_DIGEST_RE, SkillIdSchema, SkillVersionSchema, ToolPolicySchema, UnresolvedPolicySchema } from "./skills/schema.js";

/** The name of one of the stored token credentials (never its value). */
const StoredTokenName = z
  .string()
  .min(1)
  .max(100)
  .refine(
    (s) => s === s.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(s) && !s.toLowerCase().startsWith("repo:"),
    "the name of one of your stored token credentials (1 to 100 characters, not repo:…)",
  );

const JiraStatusName = z.string().min(1).max(100).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/, "no control characters");

const watcherShape = {
    id: z.string().regex(/^[\w-]+$/),
    enabled: z.boolean().default(true),
    /**
     * issues: labelled issues → flow. pr-feedback: new review comments on factory PRs → flow.
     * ci-failures: CI red on the default branch → ci-fix. schedule: run a chore every `every`.
     * pr-review: every open pull request a person opened → pr-review (one run per head commit).
     */
    source: z.enum(["issues", "pr-feedback", "ci-failures", "schedule", "monitor", "pr-review", "jira", "linear", "work-source"]).default("issues"),
    /** "default": the flow for the source (issues → issue-gitflow, schedule → release-daily). */
    flow: z.string().default("default"),
    /** Empty for a monitor (source "monitor": checks the Foundry itself, only one allowed). */
    github_repo: z.string().default(""),
    label: z.string().default("claude-factory"),
    every: z.string().default("5m"),
    max_per_tick: z.number().int().positive().default(1),
    /** issues: stories with one of these labels (not case sensitive) go before all other stories. */
    priority_labels: z.array(z.string()).default(["bug"]),
    vars: z.record(z.string(), z.string()).default({}),
    /** schedule: what the chore should do (the run's task). */
    task: z.string().max(5000).optional(),
    /** ci-failures: branch to watch (default: the repo's default branch). */
    branch: z.string().regex(/^[\w./-]+$/).optional(),
    /** issues, pr-review: skip issues or pull requests that carry any of these labels. */
    exclude_labels: z.array(z.string()).default([]),
    /** pr-review: at most this many reviews a day (this watcher). */
    max_reviews_per_day: z.number().int().min(1).max(1000).optional(),
    /** issues: your own names for the status labels (default factory:working, factory:done, …). */
    status_labels: z
      .object({ working: z.string(), done: z.string(), needs_info: z.string(), waiting: z.string(), failed: z.string(), queued: z.string() })
      .partial()
      .strict()
      .superRefine((o, ctx) => {
        if (o.queued === undefined) return;
        const norm = (s: string) => s.trim().toLowerCase(); // GitHub label names ignore case
        const d = STATUS_LABEL_NAMES;
        const others = [o.working ?? d.working, o.done ?? d.done, o.needs_info ?? d.needsInfo, o.waiting ?? d.waiting, o.failed ?? d.failed];
        if (others.some((n) => norm(n) === norm(o.queued!))) ctx.addIssue({ code: "custom", path: ["queued"], message: "must differ from the other status labels" });
      })
      .default({}),
    /** issues: don't start an issue while an issue named under "Depends on" / "Blocked by" is not done. */
    wait_for_dependencies: z.boolean().default(true),
    /** issues: a dependency also counts as done (besides closed) when it has one of these labels. */
    dependency_done_labels: z.array(z.string()).default([]),
    /**
     * issues: before starting new issues, run this flow once over all of them (e.g. epic-questions,
     * which asks every owner decision up front). Issues it asks about wait for an answer.
     */
    precheck_flow: z.string().optional(),
    /**
     * issues: answer the Foundry's questions with its own recommendations (a `/defaults` comment on the
     * issue) instead of waiting for a person. At most twice per issue; after that a person answers.
     */
    auto_defaults: z.boolean().default(false),
    /** issues: labels to remove when a run succeeds (e.g. the trigger label). */
    remove_on_done: z.array(z.string()).default([]),
    /** issues: post the failure reason and the failing step's output on the issue. */
    comment_on_failure: z.boolean().default(true),
    /** issues: restart a run by itself (at most 3 times) when it failed because of the network or the machine, not the code (after 5, 15 and 45 minutes), or stopped on a usage limit (after 30 minutes, 2 and 6 hours). */
    restart_on_environment_failure: z.boolean().default(true),
    /** issues: keep one status comment on every issue the watcher follows (edited, never a second one). */
    status_comment: z.boolean().default(true),
    /** Start nothing while an open PR's head branch starts with this (e.g. factory/daily-). */
    pause_while_pr_open: z.string().optional(),
    /** Never run two of this watcher's runs at the same time (they share a branch). */
    one_at_a_time: z.boolean().default(false),
    /** schedule: run once a day at this time ("17:00") instead of every `every`. */
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM").optional(),
    /** schedule: IANA time zone for `at`, e.g. Europe/Berlin (default: this Mac's). */
    timezone: z.string().optional(),
    /** schedule: after each new commit on the main branch, build the release files (release-build) when the repository has a recipe. */
    release_build: z.boolean().default(false),
    /** The e-mail of the account that owns this watcher's runs (default: the first admin). Only an admin can set it. */
    owner: z.string().max(254).optional(),
    /** Other repositories of the same owner, copied read-only next to the checkout of each run (#878). */
    reference_repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name")).max(10).optional(),
    /** Allow a private reference for a run on a repository that is not known to be private. */
    reference_private_ok: z.boolean().optional(),
    /** Approved connector ids (#1739) the runs of this watcher may use when their steps name them. Only an admin can set it. */
    connectors: ConnectorIdListSchema.optional(),
    /** jira: start a story for the tickets assigned to this Jira account id (instead of those with `label`). config.yaml only (#1745). */
    jira_assignee: z.string().regex(/^[A-Za-z0-9:_-]{1,90}$/, "a Jira account id").optional(),
    /** jira: move the ticket to these workflow statuses (the Jira plugin's status_in_progress / status_done) when a run starts and when it succeeds. */
    jira_transitions: z.object({ started: JiraStatusName.optional(), done: JiraStatusName.optional() }).strict().optional(),
    /** linear: start a story for the issues assigned to this Linear user id (instead of those with `label`). config.yaml only (#1747). */
    linear_assignee: z.string().regex(/^[A-Za-z0-9:_-]{1,90}$/, "a Linear user id").optional(),
    /** linear: move the issue to these workflow states (by name) when a run starts and when it succeeds. config.yaml only (#1747). */
    linear_transitions: z.object({ started: JiraStatusName.optional(), done: JiraStatusName.optional() }).strict().optional(),
    /** work-source: the name of the plugin work source (api.workSource) this watcher reads. config.yaml only (#1967). */
    work_source: z.string().regex(WORK_SOURCE_NAME_RE, "1 to 40 lower-case letters, digits or dashes, starting with a letter").optional(),
};

/** The folder of a reference copy under `<run folder>/reference`: "Acme/Lib" → "acme-lib". */
export const referenceFolderName = (repo: string): string => repo.toLowerCase().replace("/", "-");

/** The problem of a list of reference repositories, or undefined: names that are not valid, or two that share a folder. */
export function referenceListProblem(names: readonly string[]): string | undefined {
  const bad = names.find((n) => !validGithubName(n));
  if (bad !== undefined) return `"${bad}" is not a GitHub repository name (owner/name)`;
  const seen = new Set<string>();
  for (const n of names) {
    const folder = referenceFolderName(n);
    if (seen.has(folder)) return `"${n}" is named twice (or shares its folder ${folder} with another one)`;
    seen.add(folder);
  }
  return undefined;
}

const referencesOk = (w: { reference_repos?: string[] }, ctx: z.RefinementCtx) => {
  const problem = w.reference_repos ? referenceListProblem(w.reference_repos) : undefined;
  if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["reference_repos"] });
};

const scheduleNeedsTask = (w: { source: string; task?: string }) => w.source !== "schedule" || !!w.task?.trim();
const releaseNeedsSchedule = (w: { source: string; release_build?: boolean }) => !w.release_build || w.source === "schedule";
const zoneKnown = (w: { timezone?: string }) => !w.timezone || validTimeZone(w.timezone);
const reviewsNeedPrReview = (w: { source: string; max_reviews_per_day?: number }) => w.max_reviews_per_day === undefined || w.source === "pr-review";
const jiraOnly = (key: "jira_assignee" | "jira_transitions") => ({ message: `only a jira watcher has ${key}`, path: [key] });
const linearOnly = (key: "linear_assignee" | "linear_transitions") => ({ message: `only a linear watcher has ${key}`, path: [key] });
const REVIEWS_ISSUE = { message: "only a pr-review watcher has max_reviews_per_day", path: ["max_reviews_per_day"] };

/**
 * The options of a watcher that belongs to a repository (stored in repo-watchers.json): the same as in config.yaml,
 * except `github_repo` and `owner`, which come from the repository record, and without source "monitor".
 */
const { github_repo: _repo, owner: _owner, jira_assignee: _jiraAssignee, jira_transitions: _jiraTransitions, linear_assignee: _linearAssignee, linear_transitions: _linearTransitions, work_source: _workSource, ...repoWatcherShape } = watcherShape;
const RepoWatcherSchema = z
  .object({ ...repoWatcherShape, source: z.enum(["issues", "pr-feedback", "ci-failures", "schedule", "pr-review"]).default("issues") })
  .strict()
  .refine(scheduleNeedsTask, { message: "a schedule watcher needs a task", path: ["task"] })
  .refine(zoneKnown, { message: "unknown time zone (use e.g. Europe/Berlin)", path: ["timezone"] })
  .refine(releaseNeedsSchedule, { message: "only a schedule watcher builds release files", path: ["release_build"] })
  .refine(reviewsNeedPrReview, REVIEWS_ISSUE)
  .superRefine(referencesOk);

const WatcherSchema = z
  .object(watcherShape)
  .strict()
  .refine(scheduleNeedsTask, { message: "a schedule watcher needs a task", path: ["task"] })
  .refine(zoneKnown, { message: "unknown time zone (use e.g. Europe/Berlin)", path: ["timezone"] })
  .refine(releaseNeedsSchedule, { message: "only a schedule watcher builds release files", path: ["release_build"] })
  .refine(reviewsNeedPrReview, REVIEWS_ISSUE)
  .refine((w) => w.jira_assignee === undefined || w.source === "jira", jiraOnly("jira_assignee"))
  .refine((w) => w.jira_transitions === undefined || w.source === "jira", jiraOnly("jira_transitions"))
  .refine((w) => w.linear_assignee === undefined || w.source === "linear", linearOnly("linear_assignee"))
  .refine((w) => w.linear_transitions === undefined || w.source === "linear", linearOnly("linear_transitions"))
  .refine((w) => w.work_source === undefined || w.source === "work-source", { message: "only a work-source watcher has work_source", path: ["work_source"] })
  .superRefine((w, ctx) => {
    if (w.source === "work-source") {
      if (w.work_source === undefined) ctx.addIssue({ code: "custom", message: "a work-source watcher needs work_source (the name of a plugin work source)", path: ["work_source"] });
      else if (w.work_source === GITHUB_SOURCE_NAME) ctx.addIssue({ code: "custom", message: `"${GITHUB_SOURCE_NAME}" is the built-in source: use source "issues"`, path: ["work_source"] });
      // the limits the work source handle puts on a status name
      if (!JiraStatusName.safeParse(w.label).success) ctx.addIssue({ code: "custom", message: "a label has 1 to 100 characters, no control characters", path: ["label"] });
      for (const [k, v] of Object.entries(w.status_labels)) {
        if (!JiraStatusName.safeParse(v).success) ctx.addIssue({ code: "custom", message: "a status label has 1 to 100 characters, no control characters", path: ["status_labels", k] });
      }
    }
    if (w.source === "jira" && w.jira_assignee === undefined && (w.label === "" || /\s/.test(w.label))) {
      ctx.addIssue({ code: "custom", message: "a Jira label has no spaces", path: ["label"] });
    }
    if (w.source === "linear" && w.linear_assignee === undefined && !JiraStatusName.safeParse(w.label).success) {
      ctx.addIssue({ code: "custom", message: "a Linear label has 1 to 100 characters, no control characters", path: ["label"] });
    }
    if (w.source !== "monitor") {
      if (!/^[\w.-]+\/[\w.-]+$/.test(w.github_repo)) ctx.addIssue({ code: "custom", message: "owner/repo", path: ["github_repo"] });
      referencesOk(w, ctx);
      return;
    }
    const no = (path: string, set: boolean) => set && ctx.addIssue({ code: "custom", message: "a monitor does not use this", path: [path] });
    no("github_repo", w.github_repo !== "");
    no("flow", w.flow !== "default");
    no("precheck_flow", w.precheck_flow !== undefined);
    no("owner", w.owner !== undefined);
    no("reference_repos", w.reference_repos !== undefined);
    no("reference_private_ok", w.reference_private_ok !== undefined);
    no("connectors", w.connectors !== undefined);
  });

/** The watcher-settings controller (#1317): a Foundry-wide switch and the limits of the changes it makes by itself (tier 1). */
const ControllerSchema = z
  .object({
    /** Off: the controller changes, offers, approves and rolls back nothing in any repository. */
    enabled: z.boolean().default(true),
    /** At most this many changes per repository in a rolling 24 hours. */
    per_day: z.number().int().min(1).max(50).default(3),
    /** The same watcher setting is changed again only after this many hours. */
    same_setting_hours: z.number().int().min(1).max(168).default(24),
    /** A whole-number setting changes by at most this factor (up or down) per change. */
    max_factor: z.number().min(1.1).max(10).default(2),
  })
  .strict();

/** Thresholds of the monitor watcher. */
const MonitorSchema = z
  .object({
    /** Off: no monitor runs (a risky setting: Your turn tells at once, Health turns red after 2 hours). */
    enabled: z.boolean().default(true),
    /** Without `report_to`: write bug stories to the Foundry's own connected repository (set when the built-in monitor is edited). */
    report_to_own: z.boolean().default(false),
    /** A story that waited longer than this many hours without starting is reported (`long-wait`). */
    wait_hours: z.number().min(1).max(720).default(6),
    /** The same run resumed more than `resumes` times within `within_minutes` (at most 49: run.json keeps the last 50 resumes). */
    restart_loop: z.object({ resumes: z.number().int().min(1).max(49).default(5), within_minutes: z.number().int().min(1).max(1440).default(10) }).strict().prefault({}),
    /** A watcher's check failed for more than `checks` checks in a row. */
    watcher_error: z.object({ checks: z.number().int().min(1).max(1000).default(3) }).strict().prefault({}),
    /** More than `percent` of GitHub's hourly request limit used. */
    github_limit: z.object({ percent: z.number().min(1).max(100).default(80) }).strict().prefault({}),
    /** An enabled watcher finished no check for `intervals` times its interval. */
    watcher_silent: z.object({ intervals: z.number().min(1).max(1000).default(5) }).strict().prefault({}),
    /** At least `runs` failed runs with an error the Foundry cannot explain, within `within_hours`. */
    unexplained_failure: z.object({ runs: z.number().int().min(1).max(1000).default(1), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** A running run wrote nothing to its log for longer than its step's timeout plus `extra_minutes`; a step without a timeout counts `no_timeout_minutes`. */
    stuck_run: z.object({ extra_minutes: z.number().int().min(1).max(1440).default(10), no_timeout_minutes: z.number().int().min(1).max(10080).default(120) }).strict().prefault({}),
    /** The same step of the same flow ended a run as failed for `issues` different issues within `within_hours`. */
    same_step_failing: z.object({ issues: z.number().int().min(2).max(1000).default(3), within_hours: z.number().int().min(1).max(168).default(24) }).strict().prefault({}),
    /** An issue's status label did not match its newest run for more than `checks` checks. */
    label_mismatch: z.object({ checks: z.number().int().min(1).max(1000).default(3) }).strict().prefault({}),
    /** A lock is held by a run that is not running for more than `minutes`. */
    orphan_lock: z.object({ minutes: z.number().int().min(1).max(1440).default(10) }).strict().prefault({}),
    /** Less than `percent` of the disk of the data folder is free (0 turns it off). */
    disk_low: z.object({ percent: z.number().min(0).max(100).default(10) }).strict().prefault({}),
    /** Jobs are queued, slots are free and nothing started for `minutes`. */
    queue_stalled: z.object({ minutes: z.number().int().min(1).max(1440).default(15) }).strict().prefault({}),
    /** A new version is installed and the server waited more than `hours` to restart. */
    restart_overdue: z.object({ hours: z.number().min(0.1).max(168).default(2) }).strict().prefault({}),
    /** A measure that should always move (runs started, watcher checks, log lines) stood still for `minutes` and no detector reported it. */
    monitor_blind: z.object({ minutes: z.number().int().min(5).max(1440).default(60) }).strict().prefault({}),
    /** The tests after a merge into develop failed `failures` times in a row; looks back `within_hours`. */
    develop_red: z.object({ failures: z.number().int().min(1).max(100).default(2), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** A step took more than `factor` times its usual time: at least `times` more often than its usual times show, and more than twice as often, within `within_hours`. */
    slow_step: z.object({ factor: z.number().min(1.5).max(100).default(3), times: z.number().int().min(1).max(1000).default(3), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** Decisions with policy.unavailable or policy.invalid: `decisions` or more within `within_hours`. */
    policy_service_failure: z.object({ decisions: z.number().int().min(1).max(1000).default(1), within_hours: z.number().int().min(1).max(720).default(1) }).strict().prefault({}),
    /** `runs` runs ended over 2 minutes ago without evidence.json (or with an incomplete stream), within `within_hours`. */
    evidence_finalization: z.object({ runs: z.number().int().min(1).max(1000).default(1), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** The p95 of a step's working time (without waits for a test slot and overload pauses) is above `minutes`, from at least `min_visits` visits within `within_hours`. */
    step_latency_p95: z.object({ minutes: z.number().min(1).max(10080).default(60), min_visits: z.number().int().min(1).max(1000).default(5), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** The same tool was refused `times` times in one repository within `within_hours`, in at least 2 runs (1 run when `times` is 1). */
    repeated_tool_denial: z.object({ times: z.number().int().min(1).max(1000).default(3), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** A step wrote more than `factor` times the median output of its flow + step, and more than `min_tokens`; the median needs `min_samples` visits. */
    abnormal_output: z.object({ factor: z.number().min(1.5).max(100).default(5), min_tokens: z.number().int().min(1).max(10_000_000).default(20000), min_samples: z.number().int().min(2).max(1000).default(5), within_hours: z.number().int().min(1).max(720).default(24) }).strict().prefault({}),
    /** The repository (owner/repo) where the monitor writes bug stories. Without it, findings are only shown. */
    report_to: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/repo").optional(),
    /** The epic (an issue number in `report_to`) that the stories for the gaps of a postmortem are part of. Without it they have no epic line. */
    gap_epic: z.number().int().min(1).optional(),
    /** At most `per_day` new bug stories a day and `per_check` in one check (at most 3: it bounds the GitHub calls of a check). */
    report_limits: z.object({ per_day: z.number().int().min(1).max(50).default(3), per_check: z.number().int().min(1).max(3).default(1) }).strict().prefault({}),
    /** For this many minutes after the server started no bug story is made and none becomes owed (0: no quiet time). */
    cooldown_minutes: z.number().int().min(0).max(1440).default(10),
    /** Before a bug story is filed, a read-only agent looks at the finding (#1358). Both amounts are under `daily_budget_usd`. */
    investigate: z.object({ enabled: z.boolean().default(true), per_finding_usd: z.number().min(0.05).max(10).default(0.5), per_day_usd: z.number().min(0).max(100).default(3), timeout_seconds: z.number().int().min(30).max(600).default(120) }).strict().prefault({}),
    /** A closed bug story whose fix is not running yet is watched anyway after this many days (the 24-hour clock starts then). */
    fix_wait_days: z.number().int().min(1).max(365).default(7),
    /** The circuit breaker: bug stories stop when more than `new_findings` different findings first appear within `within_minutes`, or when the newest `failed_fixes` finished runs of bug stories all failed. */
    breaker: z.object({ new_findings: z.number().int().min(1).max(499).default(5), within_minutes: z.number().int().min(1).max(1440).default(60), failed_fixes: z.number().int().min(1).max(100).default(3) }).strict().prefault({}),
  })
  .strict();

export const MAIL_HOST_MESSAGE = "not a host name or IP address (no scheme, no port)";
const HOST_LABEL = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/;
const MAIL_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A host name, an IP address, or an IPv6 address in brackets. */
export function isMailHost(host: string): boolean {
  if (host.length > 253) return false;
  if (host.startsWith("[") && host.endsWith("]")) return isIP(host.slice(1, -1)) === 6;
  return isIP(host) !== 0 || host.split(".").every((label) => HOST_LABEL.test(label));
}

/** One plain address: `name@host`, no spaces, brackets or control characters. */
export function isMailAddress(address: string): boolean {
  return address.length <= 254 && !MAIL_CONTROL.test(address) && /^[^\s@<>]+@[^\s@<>]+$/.test(address);
}

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM");

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const PROVIDER_KINDS = ["anthropic", "openai", "ollama", "lmstudio", "anthropic-compatible", "github"] as const;

/**
 * Where an agent's model runs. anthropic/anthropic-compatible serve Claude Code, openai serves Codex, local ones serve both,
 * github serves GitHub Copilot and needs no key or base_url.
 */
const ProviderSchema = z
  .object({
    kind: z.enum(PROVIDER_KINDS),
    base_url: z.string().url().optional(),
    /** Env var holding the API key (anthropic-compatible). */
    api_key_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    /** Model used when a step names the provider but no model. */
    default_model: z.string().optional(),
    /** USD per million tokens, for providers that report tokens but no cost (Codex with an API key). */
    price: z.object({ input_per_mtok: z.number().nonnegative(), output_per_mtok: z.number().nonnegative() }).strict().optional(),
  })
  .strict();

export const RouterRuleSchema = z
  .object({
    /** Regex on the step id. */
    step: z.string().optional(),
    /** Regex on the flow name. */
    flow: z.string().optional(),
    /** Only from this visit on (2 = retries / fix loops). */
    min_visit: z.number().int().positive().optional(),
    /** Only steps whose own target (without the router) runs on this agent. */
    agent: z.enum(["claude", "codex", "copilot"]).optional(),
    /** Only when the run's plan risk score (risk_gate) is at or below this; a run with no score never matches. */
    max_risk: z.number().int().min(0).max(100).optional(),
    /** Model spec, e.g. sonnet, codex, codex:gpt-5, ollama:qwen3-coder. */
    model: z.string().min(1),
    /** Model spec that takes over when the rule's model cannot be reached, runs out of time or gives no usable result (#1583). */
    else: z.string().min(1).optional(),
  })
  .strict();

const RouterSchema = z
  .object({
    /** First matching rule picks the model for agent steps that don't name one. */
    rules: z.array(RouterRuleSchema).default([]),
    /** Tried in order when an agent step hits a rate/usage limit, or (for free targets) when a budget is used up. */
    fallback: z.array(z.string().min(1)).default([]),
    fallback_on: z.array(z.enum(["rate_limit", "budget"])).default(["rate_limit", "budget"]),
  })
  .strict()
  .prefault({});

/** One allowed host entry: a DNS name, IPv4 address or bracketed IPv6 address, with an optional port. */
export function hostEntryOk(entry: string): boolean {
  let host = entry;
  let port: string | undefined;
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end < 0) return false;
    const rest = entry.slice(end + 1);
    if (rest !== "" && !rest.startsWith(":")) return false;
    if (rest) port = rest.slice(1);
    host = entry.slice(1, end);
    if (isIP(host) !== 6) return false;
  } else {
    const i = entry.lastIndexOf(":");
    if (i >= 0) {
      port = entry.slice(i + 1);
      host = entry.slice(0, i);
    }
    if (host.length === 0 || host.length > 253) return false;
    if (!host.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(l))) return false;
  }
  if (port !== undefined) {
    if (!/^\d{1,5}$/.test(port)) return false;
    const n = Number(port);
    if (n < 1 || n > 65535) return false;
  }
  return true;
}

const ServerSchema = z
  .object({
    /** Address to listen on. Only these four: the Mac itself or all networks. Needs a restart. */
    listen: z.enum(["127.0.0.1", "::1", "0.0.0.0", "::"]).default("127.0.0.1"),
    /** Host names (optionally with port) accepted besides localhost, e.g. "mymac.local". */
    allowed_hosts: z.array(z.string().transform((s) => s.toLowerCase()).refine(hostEntryOk, "not a host name")).default([]),
    /** Accept requests from other computers over plain HTTP. Passwords and cookies are then unencrypted. */
    allow_insecure_http: z.boolean().default(false),
    /** The https address people use to reach this server, for links in notifications and issue comments. Not set: links use this Mac's local address. */
    public_url: z.string().max(2048).refine(isPublicUrl, PUBLIC_URL_MESSAGE).optional(),
    /** When the server's memory stays above this many MB, it restarts at a safe moment and the monitor files one bug story (0: off). */
    memory_limit_mb: z.number().int().min(0).max(1_048_576).default(2048),
  })
  .strict()
  .prefault({});

const AuditSchema = z
  .object({
    /** Audit lines older than this many days are removed (at start and once a day). */
    retention_days: z.number().int().min(1).max(3650).default(180),
  })
  .strict()
  .prefault({});

const RetiredSchema = z
  .object({
    /** How long a retired install is meant to keep its data as the way back (#1044). */
    keep_days: z.number().int().min(1).max(3650).default(30),
  })
  .strict()
  .prefault({});

const SelfUpdateSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** "owner/name": updates come only when the checkout's origin is this GitHub repository. */
    repo: z.string().refine(validGithubName, "not a GitHub repository name (owner/name)").optional(),
    /** "early": follows main. "stable": only commits that ran well on an early install. Not set: early only for a login that can push. */
    channel: z.enum(["early", "stable"]).optional(),
    /**
     * What the update does with the tests of a commit that the Foundry's own release check has no record for: "github" (default) accepts the
     * green checks that GitHub ran on this code and, without them, runs a short check; "smoke" always runs the short check; "full" runs the whole suite here.
     */
    tests: z.enum(["full", "github", "smoke"]).default("github"),
  })
  .strict()
  .refine((u) => !u.enabled || u.repo, { message: "name the repository the Foundry may update from (owner/name)", path: ["repo"] })
  .prefault({});

/** A name, or a prefix ending in `_*`, that an admin may list in `step_env`. */
export const STEP_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*(_\*)?$/;
/** Names that never go on that list: the engine's own, the login and git and ssh settings. */
export const STEP_ENV_REFUSED = /^(FACTORY_|SCF_|GH_|GITHUB_|GIT_|SSH_)/;
const stepEnvName = z.string().refine((n) => STEP_ENV_NAME.test(n) && !STEP_ENV_REFUSED.test(n), "not a variable name the steps of a user's run may get");

/** A GitHub repository as "owner/name" (skills.authoring.repository). */
const AUTHORING_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

/** The interval of `skills.update_check.every` in ms: `<n>m` or `<n>h` from 5m to 24h; undefined for anything else. */
export function updateEveryMs(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const m = /^([1-9]\d{0,3})(m|h)$/.exec(text);
  if (!m) return undefined;
  const ms = Number(m[1]) * (m[2] === "h" ? 3_600_000 : 60_000);
  return ms >= 300_000 && ms <= 86_400_000 ? ms : undefined;
}

/** `owner/name` or `host/owner/name`. */
export const DEPLOYMENT_REPOSITORY_RE = /^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
/** An OTLP/HTTP address: http(s), no user or password, no query or fragment, no whitespace or control characters; plain http only for this machine. */
function isOtlpEndpoint(s: string): boolean {
  if (/[\s\p{Cc}]/u.test(s) || s.includes("?") || s.includes("#")) return false;
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username !== "" || u.password !== "" || u.hostname === "") return false;
  return u.protocol === "https:" || LOOPBACK.test(u.hostname);
}

/** Where the shared metrics report goes (#889). */
export const SHARE_ENDPOINT = "https://spaghetti-code-foundry.com/api/metrics";
/** The address of the metrics receiver: https only (plain http only for localhost or 127.0.0.1), no user, password, ? or #, no whitespace or control characters. */
export function isShareEndpoint(s: string): boolean {
  if (typeof s !== "string" || s.length > 2048 || /[\s\p{Cc}]/u.test(s) || s.includes("?") || s.includes("#")) return false;
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  if (u.username !== "" || u.password !== "" || u.hostname === "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
}

export const SONAR_URL_MESSAGE = "must be an https address without user, password, ? or #; plain http only for this computer (localhost, 127.x.x.x or [::1])";
/** The SonarQube server address: https, or plain http only for this computer; no user, password, ? or #, no whitespace or control characters. */
export function isSonarUrl(s: string): boolean {
  if (typeof s !== "string" || s.length > 2048 || /[\s\p{Cc}]/u.test(s) || s.includes("?") || s.includes("#")) return false;
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  if (u.username !== "" || u.password !== "" || u.hostname === "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.test(u.hostname);
}
/** A Docker image reference: lower case name, optional :tag, optional @sha256: digest. */
export const SCANNER_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]{0,199}(?::\w[\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
/** #1464: an image named by its digest: `name[:tag]@sha256:<64 hex>`. */
export const DIGEST_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]{0,199}(?::\w[\w.-]{0,127})?@sha256:[a-f0-9]{64}$/;

export const OtlpSchema = z
  .object({
    /** Send the telemetry events to an OpenTelemetry collector (OTLP/HTTP, JSON logs). */
    enabled: z.boolean().default(false),
    /** The logs address of the collector, e.g. http://127.0.0.1:4318/v1/logs. */
    endpoint: z
      .string()
      .max(2048)
      .refine(isOtlpEndpoint, "must be an http(s) address without user, password, ? or #; plain http only for 127.0.0.1, ::1 or localhost")
      .optional(),
    /** How long one request may take. */
    timeout_ms: z.number().int().min(100).max(60_000).default(5000),
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.enabled && !o.endpoint) ctx.addIssue({ code: "custom", path: ["endpoint"], message: "is needed when enabled is true" });
  });
export type OtlpConfig = z.infer<typeof OtlpSchema>;

export const TelemetrySchema = z
  .object({
    /** Write the local telemetry files. */
    local: z.boolean().default(true),
    /** Telemetry files older than this many days (UTC) are removed. */
    keep_days: z.number().int().min(1).max(365).default(30),
    /** The optional OTLP exporter. */
    otlp: OtlpSchema.prefault({}),
  })
  .strict();
export type TelemetryConfig = z.infer<typeof TelemetrySchema>;

/** A list of at most 20 policy ids, each once; the built-in baseline is always asked and cannot be listed. */
const policyIds = () =>
  z
    .array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "must be a policy id: lower-case letters, digits, . _ or -"))
    .max(20)
    .refine((l) => new Set(l).size === l.length, "names the same pack twice")
    .refine((l) => !l.includes(BASELINE_POLICY_ID), `${BASELINE_POLICY_ID} is built in and always asked: leave it out`);

/** A list of at most 500 names (checks, artifacts): each trimmed, 1–200 characters, no control character, each once. */
const deliveryNames = () =>
  z
    .array(
      z
        .string()
        .trim()
        .min(1, "must not be empty")
        .max(200, "at most 200 characters")
        .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "has a control character"),
    )
    .max(500)
    .refine((l) => new Set(l).size === l.length, "names the same entry twice");

const PluginEntrySchema = z
  .object({
    /** A package name or an absolute path. */
    module: z.string().trim().min(1).max(1024).superRefine((m, ctx) => {
      const problem = pluginModuleProblem(m);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
    /** Handed to the plugin as `api.options`. Never shown in the API. */
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type PluginConfig = z.infer<typeof PluginEntrySchema>;

/** A service name (also the name of its service account and its log file). */
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Why `p` cannot be the program of a managed service (#867); undefined when it is fine. An absolute file path with no `.`, `..`
 * or empty parts, not a URL, and not inside the runs or workspaces folder of the data folder (the real path is checked again at start).
 */
export function serviceCommandProblem(p: string, home: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return "must be an absolute path, not a web address";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(p)) return "has a control character";
  if (!isAbsolute(p)) return "must be an absolute path";
  if (p.split("/").slice(1).some((x) => x === "" || x === "." || x === "..")) return "must not have . or .. parts or double slashes";
  for (const dir of [join(resolve(home), "runs"), join(resolve(home), "workspaces")]) {
    if (p === dir || p.startsWith(dir + sep)) return "must be outside the run workspaces";
  }
  return undefined;
}

const ServiceStringSchema = z.string().max(4096, "at most 4096 characters").refine((s) => !s.includes("\u0000"), "has a NUL character");

const ServiceSchema = z
  .object({
    name: z.string().regex(SERVICE_NAME_RE, "use a-z, 0-9 and - only (1–40 characters, not starting with -)"),
    /** An absolute path to the program. Never run through a shell. */
    command: z.string().max(1024).superRefine((c, ctx) => {
      const problem = serviceCommandProblem(c, process.env.FACTORY_HOME ?? factoryHome());
      if (problem) ctx.addIssue({ code: "custom", message: `command ${problem}` });
    }),
    args: z.array(ServiceStringSchema).max(50, "at most 50 arguments").default([]),
    /** Extra environment variables. Their values count as secrets in the log. */
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "not a variable name").refine((k) => !/^(SCF_|FACTORY_)/.test(k), "SCF_ and FACTORY_ names are reserved"), ServiceStringSchema)
      .refine((r) => Object.keys(r).length <= 50, "at most 50 variables")
      .default({}),
    /** Base64 of the 32 raw bytes of an Ed25519 public key; with it `<command>.sig` is checked before every start. */
    public_key: z.string().refine((s) => decodeBase64Exact(s, 32) !== undefined, "must be base64 of a 32-byte Ed25519 key").optional(),
    /** The scope of the service account the Foundry keeps for this program, such as `GET health`. */
    scope: z.array(z.string().regex(/^(GET|POST|PUT|DELETE) [A-Za-z0-9:/_-]{1,200}$/, "must be a route such as `GET runs`")).max(200, "at most 200 routes")
      .refine((l) => new Set(l).size === l.length, "names a route twice"),
    /** The name or e-mail of the one person whose work the service account sees and answers (#876). Checked when the service starts. */
    acts_for: z.string().trim().min(1, "must name a person").max(254).optional(),
  })
  .strict();
export type ServiceConfig = z.infer<typeof ServiceSchema>;

/** The host-name rule of a self-hosted code platform (#1729, #1730): lower case, no scheme, port or path. */
export const PLATFORM_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
export const PLATFORM_HOST_MESSAGE = "a host name in lower case, without scheme or port";
/** The problem with a host name, or undefined when it passes the rule. */
export function platformHostProblem(host: string): string | undefined {
  return PLATFORM_HOST_RE.test(host) ? undefined : PLATFORM_HOST_MESSAGE;
}

/** A GitHub Enterprise Server host the admin lists (#1729), with the CA certificate file its TLS certificate is checked against. */
const PlatformHostNameSchema = z.string().regex(PLATFORM_HOST_RE, PLATFORM_HOST_MESSAGE);
const notGithubHost = (h: string): boolean => h !== "github.com" && !h.endsWith(".ghe.com");
const CaFileSchema = z
  .string()
  .max(1024)
  .refine((p) => isAbsolute(p), "must be an absolute path")
  .refine((p) => !/[\u0000-\u001f\u007f-\u009f]/.test(p), "no control characters");

const EnterpriseHostSchema = z
  .object({
    host: PlatformHostNameSchema.refine(notGithubHost, "github.com and *.ghe.com are not GitHub Enterprise Server hosts"),
    ca_file: CaFileSchema.optional(),
  })
  .strict();
export type EnterpriseHost = z.infer<typeof EnterpriseHostSchema>;

/** A host of a self-hosted plugin code platform the admin lists (#2006), with the CA file git checks its certificate against. */
const CodePlatformHostSchema = z
  .object({
    platform: z
      .string()
      .regex(CODE_PLATFORM_NAME_RE, "must be the name of a code platform a plugin supplies (1 to 40 lower-case letters, digits or dashes, starting with a letter)")
      .refine((p) => p !== GITHUB_PLATFORM_NAME, '"github" is the built-in platform: list GitHub Enterprise Server hosts under github_enterprise'),
    host: PlatformHostNameSchema.refine(notGithubHost, "github.com and *.ghe.com are GitHub hosts, not hosts of a plugin platform"),
    ca_file: CaFileSchema.optional(),
  })
  .strict();
export type CodePlatformHost = z.infer<typeof CodePlatformHostSchema>;

/** The id of a starter (the name of its folder). */
export const STARTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const roleSpec = z.string().trim().min(1).max(200).optional();
export const API_CODER_REFUSED = "writing code through the API is not supported: use api: for the reviewer only";
/** The coder writes files, which an `api:` model (a read-only call, #1628) cannot do. */
const coderSpec = roleSpec.refine((s) => s?.split(":")[0] !== "api", API_CODER_REFUSED);

/** Which agent codes and which reviews, as model specs ("sonnet", "codex:gpt-5"); a repository's entry wins, one role at a time. */
const RolesSchema = z
  .object({
    coder: coderSpec,
    reviewer: roleSpec,
    repositories: z
      .record(
        z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name" in lower case'),
        z.object({ coder: coderSpec, reviewer: roleSpec }).strict(),
      )
      .refine((r) => Object.keys(r).length <= 50, "at most 50 repositories")
      .default({}),
  })
  .strict()
  .prefault({});
export type RolesConfig = z.infer<typeof RolesSchema>;

export const ConfigSchema = z
  .object({
    /** Where and for whom the web UI is reachable. */
    server: ServerSchema,
    /** Housekeeping moves finished runs older than this many days to runs-archive (failed and stopped ones after at least 90). */
    runs_archive_days: z.number().int().min(1).max(3650).default(30),
    /** The audit log (`audit.jsonl`): how long lines are kept. */
    audit: AuditSchema,
    retired: RetiredSchema,
    /** Model spec for agent steps with no model anywhere (flow, step or router). */
    default_model: z.string().optional(),
    /** Extra or overridden providers; anthropic, openai, ollama and lmstudio are built in. */
    providers: z.record(z.string().regex(/^[a-z][\w-]*$/), ProviderSchema).default({}),
    router: RouterSchema,
    roles: RolesSchema,
    /**
     * false: costs are still recorded and reported, but nothing stops on money — no run limit
     * (`limits.max_cost_usd`), no step limit (`max_budget_usd`), no daily budget. For fixed-price
     * subscriptions. Usage limits reported by Claude/Codex themselves still pause runs.
     */
    cost_limits: z.boolean().default(true),
    /** Stop starting new work once today's spend reaches this. */
    daily_budget_usd: z.number().positive().optional(),
    /** Default daily cap in USD of a project whose owner uses the Simple view (#792); 0: no default. A project's own cap wins. */
    simple_project_daily_budget_usd: z.number().min(0).default(5),
    /**
     * Spending limits (#786); both are off by default and do not apply with `cost_limits: false`.
     * `issue_cost_usd`: the most one issue may cost, counting the issue, its split parts and all their runs and retries.
     * `monthly_budget_usd`: the most all runs may cost in a UTC month; new runs wait when it is reached.
     */
    limits: z
      .object({
        issue_cost_usd: z.number().positive().finite().optional(),
        monthly_budget_usd: z.number().positive().finite().optional(),
        /** An ended run keeps its `workspace/` folder this many days; then it is removed (the record, logs and evidence stay). 0: never removed. */
        workspace_keep_days: z.number().int().min(0).max(3650).default(3),
        /** No new run starts while less than this many GB are free on the disk of the data folder. 0: no check. */
        min_free_gb: z.number().min(0).max(100_000).finite().default(3),
      })
      .strict()
      .prefault({}),
    /** Max runs executing at the same time (across all repos). */
    concurrency: z.number().int().positive().default(2),
    /** The most of the run slots new bug stories take while other work is ready to start, in percent (at least one slot). 100: no limit. */
    bug_slots_percent: z.number().int().min(1).max(100).default(33),
    /** Pushes to these branches are refused (glob patterns). */
    protected_branches: z.array(z.string()).default(["main", "master", "develop", "release/*"]),
    /**
     * Build bug stories of the built-in issue-gitflow as hotfixes: after the reviews and a green test run
     * they are merged into main (and develop) without a person. Off: bug stories are built as features.
     */
    hotfix_to_main: z.boolean().default(false),
    /**
     * Run agent steps without your personal setup: Claude Code skips MCP servers, plugins, skills,
     * hooks and user settings; Codex skips `~/.codex/config.toml`, or uses a private folder with a key
     * or a local model. Smaller context every turn and no off-task detours.
     */
    isolate_agents: z.boolean().default(true),
    /** Block pushes whose new commits add secrets (API keys, private keys, .env files). */
    secret_scan: z.boolean().default(true),
    /** Approvals (#1703). `four_eyes`: nobody approves a change they started (a run or a story), and service accounts approve nothing. */
    approvals: z.object({ four_eyes: z.boolean().default(false) }).strict().prefault({}),
    /** The redesigned pages (still being built); off by default. */
    ui: z.object({ redesign: z.boolean().default(false) }).strict().prefault({}),
    /** The Simple view. `help_contact`: who a person can ask, shown as plain text on the Help page (`#/help`); not set: the line is hidden. */
    simple: z.object({
      help_contact: z.string().trim().max(300, "at most 300 characters")
        .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "has a control character").optional(),
      /** Ids of built-in starters that are not offered (an admin's own starter is always offered). */
      hidden_starters: z.array(z.string().regex(STARTER_ID_RE, "a starter id uses a-z, 0-9 and - only (1–40 characters, not starting with -)")).max(50, "at most 50 ids").default([]),
      /** Where new projects from a starter go: an absolute path outside the data folder; not set means ~/scf-projects. */
      projects_folder: z.string().trim().min(1).max(1000, "at most 1000 characters")
        .refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s), "has a control character")
        .refine((s) => isAbsolute(s), "must be an absolute path")
        .refine((s) => resolve(s) === s, "must be normalised (no .. or double slashes)")
        .refine((s) => {
          const home = resolve(process.env.FACTORY_HOME ?? factoryHome());
          return s !== home && !s.startsWith(home.endsWith(sep) ? home : home + sep);
        }, "must not be inside the Foundry data folder").optional(),
    }).strict().prefault({}),
    /**
     * Load governor: how much of the machine the processes of a run (steps, broker commands, builds) take. `low` and `background` start them behind nice and taskpolicy.
     * `floor`: the lowest number of runs at once the governor may go down to; 0 stops new runs while the machine is overloaded.
     * `usage_percent`: from about this share of a weekly limit used (see `scf limits`), the limits helper keeps the runs at once at 1, or at `floor` when that is higher; not set: only the forecast slows down.
     * `reserve_cores`: the cores the governor keeps free for other programs when it works out how many runs fit (default 2).
     * Not set: half of `concurrency`, at least 2. Above `concurrency` it counts as `concurrency` (clamped when used, so lowering `concurrency` never makes the config invalid).
     * `busy_runs`: the most runs at once while busy mode is on ("I'm using this machine" in the top bar; default 2); new run processes then start at background priority.
     * `busy_apps`: program names that turn busy mode on while they run (needs the load governor); default none.
     */
    governor: z
      .object({
        priority: z.enum(["normal", "low", "background"]).default("low"),
        floor: z.number().int().min(0).optional(),
        usage_percent: z.number().int().min(1).max(100).optional(),
        reserve_cores: z.number().min(0).default(2),
        busy_runs: z.number().int().min(0).default(2),
        busy_apps: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
      })
      .strict()
      .prefault({}),
    /**
     * Watchdog (`scf watchdog`, #961): how long, while a job could start, the queue (`pump_minutes`) or every watcher
     * (`watcher_minutes`, at least three of the shortest watcher interval) may stand still before the server is restarted.
     */
    watchdog: z.object({ pump_minutes: z.number().int().min(5).max(1440).default(30), watcher_minutes: z.number().int().min(5).max(1440).default(30) }).strict().prefault({}),
    /**
     * Story sizes (`scf size`, #1821): a plan that changes at most `small_files` files and `small_lines` lines is small; at most
     * `normal_files` and `normal_lines` is normal. Above that it is large, up to the build limits of the flow (`max_files`, `max_code_lines`),
     * and over them it is split.
     */
    size: z
      .object({
        small_files: z.number().int().min(1).max(100_000).default(3),
        small_lines: z.number().int().min(1).max(100_000).default(150),
        normal_files: z.number().int().min(1).max(100_000).default(8),
        normal_lines: z.number().int().min(1).max(100_000).default(400),
      })
      .strict()
      .prefault({}),
    /**
     * Reliability targets (#1031): the objective of each target as a share from 0 to 1 (the error budget is what it leaves),
     * how many hours a release may wait for its install, and how many minutes a fault may take to be found.
     */
    reliability: z.object({
      stories_unaided: z.number().min(0).max(1).default(0.9),
      release_installed: z.number().min(0).max(1).default(0.95),
      branches_green: z.number().min(0).max(1).default(0.99),
      fault_found: z.number().min(0).max(1).default(0.9),
      health_up: z.number().min(0).max(1).default(0.995),
      release_hours: z.number().min(1).max(720).default(24),
      found_minutes: z.number().int().min(1).max(1440).default(60),
    }).strict().prefault({}),
    /**
     * Scheduled backups (#1045): the export bundle, written to `folder` every `every_hours` hours, keeping the newest `keep`.
     * No folder: no backups. Without `passphrase_file` secrets are left out of the backup; with it the backup is encrypted
     * with the first line of that file and holds them.
     */
    backup: z.object({
      folder: z.string().max(1000).refine((p) => p.startsWith("/"), "must be an absolute path").optional(),
      every_hours: z.number().int().min(1).max(720).default(24),
      keep: z.number().int().min(1).max(365).default(14),
      passphrase_file: z.string().max(1000).refine((p) => p.startsWith("/"), "must be an absolute path").optional(),
    }).strict().prefault({}),
    /**
     * SonarQube server (#1321): the address (not set: none), how the scanner starts (`docker` or `local`) and the scanner image.
     * Nothing reads these yet.
     */
    sonar: z.object({
      url: z.string().max(2048).refine((s) => s === "" || isSonarUrl(s), SONAR_URL_MESSAGE).optional(),
      scanner: z.enum(["docker", "local"]).default("docker"),
      scanner_image: z.string().max(400).regex(SCANNER_IMAGE_RE, "not a Docker image name (lower case, optional :tag or @sha256:…)").default("sonarsource/sonar-scanner-cli"),
    }).strict().prefault({}),
    /**
     * Local models (#1584): agent steps on an Ollama or LM Studio provider take a place per provider before they start.
     * `places` 0 = no limit. After `wait_minutes` a step whose routing rule has `else` moves to that model; 0 = it keeps waiting.
     */
    local_models: z.object({
      places: z.number().int().min(0).max(16).default(1),
      wait_minutes: z.number().int().min(0).max(1440).default(30),
    }).strict().prefault({}),
    /**
     * Run containers (#1450): the limits of a container of a run. Limits only, never reservations.
     * #1453: with `runs` on, the queue also starts no more runs at once than this computer holds.
     */
    containers: z.object({
      image: z.string().max(400).regex(SCANNER_IMAGE_RE, "not a Docker image name (lower case, optional :tag or @sha256:…)").default("node:22-slim"),
      memory_mb: z.number().int().min(256).max(65_536).default(2048),
      cpus: z.number().min(0.5).max(64).default(2),
      /** The processor limit of a run container while one of its steps runs the tests; `cpus` is the limit the rest of the time and the number the queue counts. Not above `cpus` means no change. */
      test_cpus: z.number().min(0.5).max(64).default(4),
      /** The most shell steps (clone, install, build, tests) that run at once in run containers on this computer; 0 = no limit (#1571). */
      heavy_steps: z.number().int().min(0).max(64).default(2),
      max_minutes: z.number().int().min(5).max(1440).default(120),
      /** #1451: `on` runs every step of a run in that run's own container, started by the container service. */
      runs: z.enum(["on", "off"]).default("off"),
      /** #1464: the run images a repository may name as its own, each by its digest. Only an exact entry is used. */
      allowed_images: z.array(z.string().max(400).regex(DIGEST_IMAGE_RE, "an allowed run image is named by its digest: name@sha256:…")).max(100).default([]),
    }).strict().prefault({}),
    /**
     * Governance (#645): what a component must show before it earns the next autonomy level. `min_runs`: the fewest runs in the
     * window; `evidence_completeness` and `eval_pass_rate`: the lowest shares; `within_days`: the window. Nothing is enforced by these.
     * `owner` (#646): the id of the admin account that approves promotions; not set (or no longer an active admin): the first active admin.
     * `auto_demote` (#647): the monitor lowers a repository or flow by one level for a new critical finding (or a new major one of
     * policy-service-failure or evidence-finalization) that names it; false turns that off.
     */
    governance: z
      .object({
        owner: z.uuid().optional(),
        auto_demote: z.boolean().default(true),
        promotion: z
          .object({
            min_runs: z.number().int().min(1).max(10_000).default(10),
            evidence_completeness: z.number().min(0).max(1).default(0.95),
            eval_pass_rate: z.number().min(0).max(1).default(0.9),
            within_days: z.number().int().min(1).max(90).default(30),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    notify: z
      .object({
        macos: z.boolean().default(true),
        slack_webhook: z.string().url().optional(),
        /** Shell command run with FACTORY_EVENT, FACTORY_RUN_ID, FACTORY_STATUS, FACTORY_MESSAGE in env. */
        command: z.string().optional(),
        /** Which run outcomes run the command (macOS and Slack tell only what waits for you). */
        on: z.array(z.enum(["succeeded", "failed", "stopped", "waiting", "cancelled"])).default(["succeeded", "failed", "stopped", "waiting"]),
        /** Also tell when a run succeeds. */
        successes: z.boolean().default(false),
        /** At most one notification in this many minutes. */
        throttle_minutes: z.number().int().min(1).default(5),
        /** No notifications between these times ("HH:MM", this machine's clock; may cross midnight). */
        quiet_hours: z.object({ from: clock, to: clock }).strict().optional(),
        /** "HH:MM": send a short summary once a day. */
        daily_summary_at: clock.optional(),
      })
      .strict()
      .prefault({}),
    /**
     * The mail server (SMTP, #1373). An empty or missing host: e-mail is off. The password is not here: it is in the
     * Keychain or the secret file (src/mail/settings.ts).
     */
    mail: z
      .object({
        host: z.string().refine((s) => s === "" || isMailHost(s), MAIL_HOST_MESSAGE).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        security: z.enum(["starttls", "tls", "none"]).default("starttls"),
        user: z.string().max(320).refine((s) => !MAIL_CONTROL.test(s), "must not hold control characters").optional(),
        from: z.string().refine((s) => s === "" || isMailAddress(s), "not an e-mail address").optional(),
      })
      .strict()
      .prefault({}),
    /** The one-sentence reason a model writes for a failed run (a small call; the rules text is the fallback). */
    failure_summary: z
      .object({ enabled: z.boolean().default(true), model: z.string().default("haiku") })
      .strict()
      .default({ enabled: true, model: "haiku" }),
    /**
     * Ask Foundry, the help assistant: off until an admin switches it on. A turn is one question; it runs through the
     * provider of `model` and stops at these limits. A model call never has tools of its own; with `investigate` the
     * server does read-only look-ups between the calls of one answer.
     */
    help: z
      .object({
        enabled: z.boolean().default(false),
        /** Lets Ask Foundry propose a resume or cancel of a person's own run (and, after #568, carry it out once they confirm). Off: every proposed action is dropped. */
        actions: z.boolean().default(false),
        /**
         * "Act alone, then say so": with `actions` on, Ask Foundry carries out a resume of a failed run, a restart of a failed
         * story or a watch that the person asked for, without a press (limits: src/server/help-alone.ts). Off by default.
         */
        act_alone: z.boolean().default(false),
        /**
         * Emergency stop: nobody can ask, try again or check a page; an answer that is looking things up is stopped, other
         * running turns finish, and every account keeps reading, exporting and deleting its conversations.
         * `enabled: false` is "never set up" and shows no button.
         */
        paused: z.boolean().default(false),
        /** Who may ask when Ask Foundry is on: every account (also without the setting), administrators only, or administrators and `pilot_accounts`. */
        audience: z.enum(["everyone", "admins", "pilot"]).optional(),
        /** With `audience: "pilot"`: the accounts (by id) that may ask besides the administrators. */
        pilot_accounts: z.array(z.uuid()).max(1000).optional(),
        /** Accounts (by id) that may not ask, whatever their role. They keep reading, exporting and deleting their conversations. */
        disabled_accounts: z.array(z.uuid()).max(1000).optional(),
        /** A conversation that is not changed for this many days is deleted; without it 90. A lower number deletes older ones at once. */
        keep_days: z.number().int().min(1).max(3650).optional(),
        /** Model spec for a help turn; without it `default_model`. Only a Claude Code target can answer: it is the one that runs with no tools at all. */
        model: z.string().optional(),
        /** One model call of an answer that takes longer is stopped. */
        timeout_seconds:z.number().int().min(5).max(600).default(60),
        /** Turns answered at the same time, over all accounts. One account has one turn at a time. */
        max_parallel: z.number().int().min(1).max(8).default(1),
        /** Turns that may wait for a free place; one more is refused. */
        max_queued: z.number().int().min(0).max(100).default(10),
        /** Turns one account may start per day (UTC). */
        turns_per_user_per_day: z.number().int().min(1).max(10_000).default(30),
        /** The most one model call of an answer may cost (not applied with `cost_limits: false` or a model without a price). */
        max_cost_usd_per_turn: z.number().positive().max(100).default(0.1),
        /** The most all help turns of a day may cost together; without it only the limits above apply. */
        daily_budget_usd: z.number().positive().optional(),
        /**
         * Regular expressions (no flags; upper and lower case are the same) for texts this install keeps private, besides the stored
         * credentials and the common shapes of tokens and keys. What matches is taken out of every text before Ask Foundry stores it or sends it to a model.
         */
        sensitive_patterns: z.array(z.string().min(1).max(PATTERN_MAX).refine(usablePattern, { message: "not a regular expression, or one that matches the empty text" })).max(PATTERN_LIMIT).optional(),
        /** While it answers, the server can look the person's runs up for the model: read-only, within these limits of one question. */
        investigate: z
          .object({
            enabled: z.boolean().default(true),
            max_rounds: z.number().int().min(1).max(10).default(3),
            max_seconds: z.number().int().min(10).max(1800).default(180),
            /** Not applied without cost limits or for a model without a price. The one last call that has to answer is not bound by it. */
            max_cost_usd: z.number().positive().max(100).default(0.5),
          })
          .strict()
          .prefault({}),
        /**
         * Looks into failed story runs that no rule explains, by itself and once per failure (src/server/help-self-heal.ts).
         * It only asks the owner a question; nothing is changed. Off by default.
         */
        self_heal: z
          .object({
            enabled: z.boolean().default(false),
            /** Without it `help.model`, then `default_model`. Only a Claude Code target can answer. */
            model: z.string().optional(),
            max_rounds: z.number().int().min(1).max(10).default(3),
            /** A hard limit over the first evidence, every look-up and every model call of one failure. */
            max_seconds: z.number().int().min(30).max(1800).default(300),
            /** Not applied for a model without a price. */
            per_run_usd: z.number().positive().max(20).default(2),
            /** UTC day. `per_run_usd` is reserved against it before each investigation. */
            per_day_usd: z.number().positive().max(200).default(10),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /** Commit/comment as a bot instead of you. */
    bot: z
      .object({
        name: z.string().optional(),
        email: z.string().optional(),
        /** Name of an env var holding a GitHub token for the bot account (used as GH_TOKEN). */
        gh_token_env: z.string().optional(),
      })
      .strict()
      .default({}),
    /** GitHub App identity (takes precedence over bot.gh_token_env). */
    github_app: z
      .object({
        app_id: z.string(),
        /** Only for the bot identity (runs commit and comment as the app). */
        installation_id: z.string().optional(),
        private_key_path: z.string(),
        /** The app's name in https://github.com/apps/<slug>; needed for the repository method "GitHub App". */
        slug: z.string().regex(/^[A-Za-z0-9-]{1,100}$/, "the app name may only have letters, digits and -").optional(),
      })
      .strict()
      .optional(),
    /** Variables of the server that steps of a user's run may also see (a name, or a prefix ending in _*). */
    step_env: z
      .object({
        /** All steps. */
        pass: z.array(stepEnvName).max(100).default([]),
        /** Agent steps only. */
        agent_pass: z.array(stepEnvName).max(100).default([]),
      })
      .strict()
      .prefault({}),
    /** Defaults for flows that don't set their own sandbox. */
    sandbox: z
      .object({
        claude: z.boolean().optional(),
        docker_image: z.string().optional(),
        /** `required`: a shell step of a user's run is held in an OS sandbox, or the run is refused. `off`: allowed without it. */
        user_runs: z.enum(["required", "off"]).default("required"),
        /** Absolute paths a sandboxed shell step of a user's run may read, besides its own folder (for example a node folder under the home). */
        user_read: z.array(z.string().refine((p) => isAbsolute(p), "must be an absolute path")).max(50).default([]),
      })
      .strict()
      .default({ user_runs: "required", user_read: [] }),
    watchers: z.array(WatcherSchema).default([]),
    /** Thresholds of the monitor watcher. */
    monitor: MonitorSchema.prefault({}),
    /** The watcher-settings controller: its switch and limits (#1317). */
    controller: ControllerSchema.prefault({}),
    /** Where approved skill packages are read from. Personal agent folders (.claude, .codex) are never scanned. */
    skills: z
      .object({
        /** Scan the skills shipped with the Foundry. */
        builtin: z.boolean().default(true),
        /** Extra administrator-managed folders (absolute). <data folder>/skills is always scanned. */
        roots: z
          .array(
            z
              .string()
              .refine((p) => isAbsolute(p), "must be an absolute path")
              .refine((p) => !p.split(/[\\/]/).some((s) => s === ".claude" || s === ".codex"), "personal agent folders are never scanned"),
          )
          .max(20)
          .default([]),
        /** Also read <repo>/.claude-factory/skills. Off: repository skills are never loaded. */
        repository: z.boolean().default(false),
        /** Catalogue releases this installation accepts. Administrator folders load only as one of them. */
        releases: z
          .object({
            /** Development only: administrator folders that are not an approved release are loaded too. */
            allow_unreleased: z.boolean().default(false),
            approved: z
              .array(
                z
                  .object({
                    catalogue: SkillIdSchema,
                    version: SkillVersionSchema,
                    digest: z.string().regex(SKILL_DIGEST_RE, "must be sha256: and 64 hex digits"),
                    key: SkillIdSchema.optional(),
                    signature: z.string().refine((s) => !!decodeBase64Exact(s, 64), "must be base64 of 64 bytes").optional(),
                    /** Absolute local folder of this release (schema 2); `scf skills release adopt` copies it into the release store. */
                    artifact: z
                      .string()
                      .superRefine((p, ctx) => {
                        const m = artifactPathProblem(p);
                        if (m) ctx.addIssue({ code: "custom", message: m });
                      })
                      .optional(),
                  })
                  .strict(),
              )
              .max(50)
              .default([]),
            /** Trusted Ed25519 public keys. Once set, every approved release must be signed by one of them. */
            keys: z.array(z.object({ id: SkillIdSchema, ed25519: z.string() }).strict()).max(MAX_RELEASE_KEYS).default([]),
            /** The private key file the server signs automatic approvals with (`update.auto` sources). Its id must be in `keys`. */
            auto_key: z
              .object({ id: SkillIdSchema, file: z.string().max(1024).refine((p) => isAbsolute(p), "must be an absolute path") })
              .strict()
              .optional(),
            /** The deployment repository `scf skills release propose` opens its pull request in, and the config file in it. */
            deployment: z
              .object({
                repository: z.string().regex(DEPLOYMENT_REPOSITORY_RE, "must be owner/name or host/owner/name"),
                file: z
                  .string()
                  .max(300)
                  .superRefine((p, ctx) => {
                    const m = relativePathProblem(p) ?? (/[\u0000-\u001f\u007f]/.test(p) ? "path has a control character" : /\.ya?ml$/.test(p) ? undefined : "must end in .yaml or .yml");
                    if (m) ctx.addIssue({ code: "custom", message: m });
                  }),
              })
              .strict()
              .optional(),
          })
          .strict()
          .superRefine((r, ctx) => {
            const ids = new Set<string>();
            r.keys.forEach((k, i) => {
              if (!decodeBase64Exact(k.ed25519, 32)) ctx.addIssue({ code: "custom", path: ["keys", i, "ed25519"], message: "must be base64 of a 32-byte Ed25519 public key" });
              if (ids.has(k.id)) ctx.addIssue({ code: "custom", path: ["keys", i, "id"], message: `"${k.id}" is listed twice` });
              ids.add(k.id);
            });
            if (r.auto_key && !ids.has(r.auto_key.id)) ctx.addIssue({ code: "custom", path: ["auto_key", "id"], message: `"${r.auto_key.id}" is not in skills.releases.keys` });
            r.approved.forEach((a, i) => {
              if ((a.key === undefined) !== (a.signature === undefined)) ctx.addIssue({ code: "custom", path: ["approved", i], message: "needs both key and signature" });
              else if (a.key !== undefined && !ids.has(a.key)) ctx.addIssue({ code: "custom", path: ["approved", i, "key"], message: `"${a.key}" is not in skills.releases.keys` });
            });
            const seen = new Set<string>();
            r.approved.forEach((a, i) => {
              const k = `${a.catalogue}@${a.version}`;
              if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["approved", i], message: `${k} is listed twice` });
              seen.add(k);
            });
          })
          .prefault({}),
        /** Limits and pin/exclude lists of the skill catalogue a planner gets. Installation-wide. */
        catalogue: z
          .object({
            max_candidates: z.number().int().min(CATALOGUE_RANGE.maxCandidates[0]).max(CATALOGUE_RANGE.maxCandidates[1]).default(CATALOGUE_DEFAULTS.maxCandidates),
            max_tokens: z.number().int().min(CATALOGUE_RANGE.maxTokens[0]).max(CATALOGUE_RANGE.maxTokens[1]).default(CATALOGUE_DEFAULTS.maxTokens),
            /** Skill ids that are always in the catalogue. */
            include: z.array(SkillIdSchema).max(CATALOGUE_RANGE.include).default([]),
            /** Skill ids that are never in the catalogue. Wins over include. */
            exclude: z.array(SkillIdSchema).max(CATALOGUE_RANGE.exclude).default([]),
          })
          .strict()
          .superRefine((c, ctx) => {
            const dup = (key: "include" | "exclude") =>
              c[key].forEach((id, i) => {
                if (c[key].indexOf(id) !== i) ctx.addIssue({ code: "custom", path: [key, i], message: `duplicate "${id}"` });
              });
            dup("include");
            dup("exclude");
            if (c.include.length > c.max_candidates) ctx.addIssue({ code: "custom", path: ["include"], message: "more pinned skills than max_candidates" });
            if (CATALOGUE_COST.header + CATALOGUE_COST.minimalEntry * c.include.length > c.max_tokens)
              ctx.addIssue({ code: "custom", path: ["include"], message: "the pinned skills do not fit max_tokens" });
          })
          .prefault({}),
        /** What the skill resolver may select for a plan: limits, mandatory ids (include) and refused ids (exclude). Installation-wide. */
        selection: z
          .object({
            max_skills: z.number().int().min(RESOLVE_RANGE.maxSkills[0]).max(RESOLVE_RANGE.maxSkills[1]).default(RESOLVE_DEFAULTS.maxSkills),
            max_skill_tokens: z.number().int().min(RESOLVE_RANGE.maxSkillTokens[0]).max(RESOLVE_RANGE.maxSkillTokens[1]).default(RESOLVE_DEFAULTS.maxSkillTokens),
            max_tokens: z.number().int().min(RESOLVE_RANGE.maxTokens[0]).max(RESOLVE_RANGE.maxTokens[1]).default(RESOLVE_DEFAULTS.maxTokens),
            /** Skill ids that are always selected. Not an approval: they still need a pin. */
            include: z.array(SkillIdSchema).max(RESOLVE_RANGE.include).default([]),
            /** Skill ids that are never selected. */
            exclude: z.array(SkillIdSchema).max(RESOLVE_RANGE.exclude).default([]),
            /** Capabilities only one skill may provide in a run. A run offers, locks and loads only the canonical provider. */
            exclusive: z.array(SkillIdSchema).max(CANONICAL_LIMITS.exclusive).default([]),
          })
          .strict()
          .superRefine((c, ctx) => {
            for (const key of ["include", "exclude", "exclusive"] as const)
              c[key].forEach((id, i) => {
                if (c[key].indexOf(id) !== i) ctx.addIssue({ code: "custom", path: [key, i], message: `duplicate "${id}"` });
              });
            if (c.include.length > c.max_skills) ctx.addIssue({ code: "custom", path: ["include"], message: "more mandatory skills than max_skills" });
            c.include.forEach((id, i) => {
              if (c.exclude.includes(id)) ctx.addIssue({ code: "custom", path: ["include", i], message: `"${id}" is also in exclude` });
            });
          })
          .prefault({}),
        /** The review checks (REVIEW.md) a reviewer session gets. Applied below selection.max_tokens and below the coding block of the same run. */
        review: z
          .object({
            max_tokens: z.number().int().min(REVIEW_RANGE.maxTokens[0]).max(REVIEW_RANGE.maxTokens[1]).default(REVIEW_DEFAULTS.maxTokens),
            max_skill_tokens: z.number().int().min(REVIEW_RANGE.maxSkillTokens[0]).max(REVIEW_RANGE.maxSkillTokens[1]).default(REVIEW_DEFAULTS.maxSkillTokens),
          })
          .strict()
          .prefault({}),
        /** What to do with a requested skill that cannot be used. */
        unresolved: UnresolvedPolicySchema,
        /** Which tools a skill may ask for. Decides whether a run may go past the plan gate with a skill; it never limits a session. */
        tools: ToolPolicySchema,
        /** The server runs the due skill-source checks from this catalogue clone, every `every`. No folder: off. */
        update_check: z
          .object({
            folder: z
              .string()
              .refine((p) => isAbsolute(p), "must be an absolute path")
              .refine((p) => !p.split(/[\\/]/).some((s) => /^\.(?:claude|codex)$/i.test(s)), "personal agent folders (.claude, .codex) cannot be used")
              .optional(),
            every: z.string().default("1h").refine((s) => updateEveryMs(s) !== undefined, "an interval like 30m or 6h, from 5m to 24h"),
          })
          .strict()
          .prefault({}),
        /** The Foundry opens skill-gap issues in this skill-library repository (#776). Empty repository: off. */
        authoring: z
          .object({
            repository: z.string().trim().default("").refine((s) => s === "" || AUTHORING_REPO_RE.test(s), 'must be "owner/name", or empty for off'),
            label: z.string().trim().min(1).max(50).regex(/^[^\u0000-\u001f\u007f,]+$/).default("Factory_go"),
            max_open: z.number().int().min(1).max(50).default(5),
            max_per_day: z.number().int().min(0).max(20).default(3),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .superRefine((s, ctx) => {
        s.selection.include.forEach((id, i) => {
          if (s.catalogue.exclude.includes(id))
            ctx.addIssue({ code: "custom", path: ["selection", "include", i], message: `a mandatory skill is excluded from the catalogue ("${id}")` });
        });
      })
      .prefault({}),
    /** The running Foundry updates itself from main of its own repository after a hotfix. Off by default. */
    self_update: SelfUpdateSchema,
    /**
     * Policy packs asked at every boundary of a run, in observe mode (decisions are recorded, nothing is stopped), except the
     * baseline rules listed in `enforce`.
     * The built-in baseline (foundry.baseline) is always asked. Files: <data folder>/policies/<id>.json, in three layers:
     * `mandatory` (overlays), `repositories` (per "owner/name"), `packs` (optional). The most restrictive decision wins.
     */
    policy: z
      .object({
        packs: policyIds().default([]),
        mandatory: policyIds().default([]),
        repositories: z
          .record(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name" in lower case'), policyIds())
          .refine((r) => Object.keys(r).length <= 20, "at most 20 repositories")
          .default({}),
        /** Rule ids of the built-in baseline that decide in enforce mode and are asked first (#727). */
        enforce: z
          .array(z.enum(BASELINE_RULE_IDS, { error: "must be a rule id of the built-in policy (foundry.baseline), without a -<n> suffix" }))
          .refine((l) => new Set(l).size === l.length, "names the same rule twice")
          .default([]),
      })
      .strict()
      .prefault({}),
    /**
     * Run start check (#740): does a run use only promoted versions of its flow, sub-flows, policy packs, model routes and tool
     * profile (the rule of `scf promote`)? `off`: no check. `warn`: log what is not promoted. `on`: refuse the run;
     * `scf run --local-test` is always allowed.
     */
    promotion: z.object({ enforce: z.enum(["off", "warn", "on"]).default("warn") }).strict().prefault({}),
    /**
     * Retries by themselves: how often a story of a watcher is run again when a step ran out of time (per story, over all
     * runs of its issue). 0 turns it off. The retry waits for a free slot, and a step with its own failure path is not retried.
     */
    auto_retry: z.object({ timeouts: z.number().int().min(0).default(2) }).strict().prefault({}),
    /** A restart that waits longer than this for active runs restarts at a safe moment instead (0: it waits for the runs). */
    contracts: z
      .object({
        enabled: z.boolean().default(true),
        /** The tools the flow contracts-nightly checks against the real tool. */
        nightly_tools: z.array(z.string().regex(TOOL_NAME, "a tool name has lower-case letters, digits, - and _")).max(50).default([...DEFAULT_NIGHTLY_TOOLS]),
        /** Whether release-daily runs the contract suites against the real tools (only for a repository with `release` tools). */
        release: z.boolean().default(true),
        release_tools: z.array(z.string().regex(TOOL_NAME, "a tool name has lower-case letters, digits, - and _")).max(50).default([...DEFAULT_RELEASE_TOOLS]),
      })
      .strict()
      .prefault({}),
    restarts: z.object({ drain_limit_minutes: z.number().int().min(0).max(10080).default(60) }).strict().prefault({}),
    /** Delivery contracts written at pull-request creation: the signing key and what a contract requires (installation-wide, then per repository). Read from issue 3 on. */
    delivery: z
      .object({
        signing_key_path: z
          .string()
          .refine((p) => isAbsolute(p), "must be an absolute path")
          .optional(),
        required_checks: deliveryNames().default([]),
        artifacts: deliveryNames().default([]),
        provenance: z.boolean().default(false),
        repositories: z
          .record(
            z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name" in lower case'),
            z.object({ required_checks: deliveryNames().optional(), artifacts: deliveryNames().optional(), provenance: z.boolean().optional() }).strict(),
          )
          .refine((r) => Object.keys(r).length <= 50, "at most 50 repositories")
          .default({}),
      })
      .strict()
      .prefault({}),
    /** Lifecycle telemetry: one value-free event per line in <data folder>/telemetry/events-YYYY-MM-DD.jsonl (the UTC day). */
    telemetry: TelemetrySchema.prefault({}),
    /** Shared metrics (#887): whether each person account is asked once to share the numbers-only metrics of its runs. Off, nobody is asked or counted; the answers stay. */
    metrics_sharing: z
      .object({
        allowed: z.boolean().default(true),
        /** The receiver the daily report is pushed to (#889); set in config.yaml only. */
        endpoint: z
          .string()
          .max(2048)
          .refine(isShareEndpoint, "must be an https address without user, password, ? or #; plain http is allowed only for localhost or 127.0.0.1")
          .default(SHARE_ENDPOINT),
        /** How long one push may take, in ms. */
        timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
      })
      .strict()
      .prefault({}),
    /** What a run is given as context: the limits and the privacy of its sources (read from #696 part 2 on). */
    context: ContextSettingsSchema.prefault({}),
    /** Prices (USD per million tokens) by model name, for the usage events and the cost of Codex steps. They win over the built-in table. */
    usage: z
      .object({
        prices: z
          .record(
            z.string().min(1).max(200),
            z.object({ input_per_mtok: z.number().nonnegative(), cached_input_per_mtok: z.number().nonnegative(), output_per_mtok: z.number().nonnegative() }).strict(),
          )
          .refine((r) => Object.keys(r).length <= 200, "at most 200 prices")
          .default({}),
      })
      .strict()
      .prefault({}),
    /** Workspaces (#816): teams with members and limits. There is always an implicit "default". A plugin may supply the list instead. */
    workspaces: WorkspaceListSchema.default([]),
    /**
     * Identity provider groups (#1705): rows that map a group to a role. With rows and a `groups` list in the provider's answer,
     * the groups decide the role, grants and workspaces; a person with no matching row gets no access. Empty: the answer's `roles` and `workspace` apply.
     */
    identity: z.object({ group_roles: GroupRoleListSchema.default([]) }).strict().prefault({}),
    /**
     * Platform access (#1711): when on, a person who is not an admin gets no more in the Foundry than their linked GitHub login has
     * on GitHub (read to see a repository and its runs, write to start or change things). Off: nothing is checked.
     */
    platform_access: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
    /** Plugins: code loaded once when the server starts, in this order. Set in config.yaml only; applies after a restart. */
    plugins: z
      .array(PluginEntrySchema)
      .max(MAX_PLUGINS)
      .refine((l) => new Set(l.map((p) => p.module)).size === l.length, "names the same plugin twice")
      .default([]),
    /** Managed services (#867): companion programs the server starts, restarts and stops. Set in config.yaml only; a change applies while the server runs (#941). */
    services: z
      .array(ServiceSchema)
      .max(10, "at most 10 services")
      .refine((l) => new Set(l.map((x) => x.name)).size === l.length, "names the same service twice")
      .default([]),
    /** Approved MCP connectors (#1738). Set in config.yaml only; nothing is connected yet. */
    connectors: ConnectorListSchema.default([]),
    /** GitHub Enterprise Server hosts and their CA files (#1729). Set in config.yaml only; the API never shows them. */
    github_enterprise: z
      .array(EnterpriseHostSchema)
      .max(20, "at most 20 hosts")
      .refine((l) => new Set(l.map((h) => h.host)).size === l.length, "names the same host twice")
      .default([]),
    /** Hosts of self-hosted plugin code platforms and their CA files (#2006). Set in config.yaml only; the API never shows them. */
    code_platform_hosts: z
      .array(CodePlatformHostSchema)
      .max(20, "at most 20 hosts")
      .refine((l) => new Set(l.map((h) => h.platform)).size === l.length, "names the same platform twice")
      .refine((l) => new Set(l.map((h) => h.host)).size === l.length, "names the same host twice")
      .default([]),
    /**
     * Product alerts (#1799): per repository ("owner/name", lower case), the signed webhook a product calls. `secret` is the
     * name of a stored token credential (never its value); `owner` is the e-mail of the account that holds it (default: the first admin).
     */
    product_signals: z
      .object({
        repositories: z
          .record(
            z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name" in lower case'),
            z
              .object({
                webhook: z
                  .object({
                    secret: StoredTokenName,
                    owner: z.string().max(254).optional(),
                  })
                  .strict()
                  .optional(),
                /**
                 * A fault source a plugin supplies (#1801), for example `sentry`: its signed webhook posts to the same address
                 * as the alert webhook (without `X-Signature`). `webhook_secret` and `credential` are names of stored token
                 * credentials (never values); `owner` is the e-mail of the account that holds the secret (default: the first admin).
                 * `poll_minutes` (#2038) turns on polling of the source (its `credential` is the token it polls with) every that many minutes.
                 */
                fault_source: z
                  .object({
                    source: z.string().regex(FAULT_SOURCE_NAME_RE, "the name of a fault source a plugin supplies (1 to 40 lower-case letters, digits or dashes, starting with a letter)"),
                    webhook_secret: StoredTokenName,
                    credential: StoredTokenName,
                    owner: z.string().max(254).optional(),
                    poll_minutes: z.number().int().min(1).max(1440).optional(),
                    settings: z
                      .record(
                        z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "a setting name is 1 to 40 lower-case letters, digits or underscores, starting with a letter"),
                        z.string().min(1).max(200).refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s), "has a control character"),
                      )
                      .refine((r) => Object.keys(r).length <= 20, "at most 20 settings")
                      .default({}),
                  })
                  .strict()
                  .optional(),
                /** Health addresses the Foundry calls itself (#1800): two failed checks in a row open a fault of kind `health`. */
                health: HealthCheckListSchema.optional(),
                /** Hours a fixed fault must stay quiet after its release before its story is closed (#1806). */
                verify_hours: z.number().int().min(1).max(720).optional(),
              })
              .strict(),
          )
          .refine((r) => Object.keys(r).length <= 50, "at most 50 repositories")
          .default({}),
      })
      .strict()
      .prefault({}),
    /**
     * The code platform per repository (#1875): "owner/name" (lower case) → "github" or the name of a platform a plugin supplies.
     * A repository that is not listed uses github.
     */
    code_platform: z
      .object({
        repositories: z
          .record(
            z
              .string()
              .regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name" in lower case')
              .refine((k) => !k.endsWith(".git"), 'must be written without a trailing ".git"'),
            z.string().regex(CODE_PLATFORM_NAME_RE, 'must be "github" or the name of a code platform a plugin supplies (1 to 40 lower-case letters, digits or dashes, starting with a letter)'),
          )
          .refine((r) => Object.keys(r).length <= 200, "at most 200 repositories")
          .default({}),
      })
      .strict()
      .prefault({}),
    /**
     * The values of the settings sections plugins add (#787), by the plugin's web address name. Checked loosely here, because
     * config.yaml is read before the plugins load; PUT /api/config checks them against each loaded plugin's own fields.
     */
    plugin_settings: z
      .record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64), z.record(z.string().max(64), z.unknown()))
      .refine((r) => Object.keys(r).length <= 50, "at most 50 plugins")
      .default({}),
  })
  .strict()
  .superRefine((c, ctx) => {
    const enterpriseHosts = new Set(c.github_enterprise.map((e) => e.host));
    c.code_platform_hosts.forEach((p, i) => {
      if (enterpriseHosts.has(p.host)) ctx.addIssue({ code: "custom", message: "this host is also in github_enterprise; a host belongs to one platform", path: ["code_platform_hosts", i, "host"] });
    });
    const monitors = c.watchers.filter((w) => w.source === "monitor");
    if (monitors.length > 1) ctx.addIssue({ code: "custom", message: "only one monitor watcher is allowed", path: ["watchers"] });
    const m = monitors[0];
    if (m && c.watchers.some((w) => w !== m && w.id === m.id)) ctx.addIssue({ code: "custom", message: `the id "${m.id}" of the monitor is used by another watcher`, path: ["watchers"] });
  });

/** A watcher as the server runs it: from config.yaml, or from the repository store (then with `repoId` and the owner's account id). */
export type WatcherConfig = z.infer<typeof WatcherSchema> & {
  repoId?: string;
  ownerId?: string;
  /** The built-in monitor (not in config.yaml). */
  builtin?: true;
  /** The monitor only: the repository record whose sign-in writes the bug stories. */
  reportRepoId?: string;
};
export type Config = Omit<z.infer<typeof ConfigSchema>, "watchers"> & { watchers: WatcherConfig[] };
export type ProductSignalsConfig = Config["product_signals"];
export type FaultSourceConfig = NonNullable<ProductSignalsConfig["repositories"][string]["fault_source"]>;
/** The settings of the run containers (#1450). */
export type ContainersConfig = Config["containers"];

/** The SonarQube server address, or undefined when none is set. */
export function sonarUrl(config: Pick<Config, "sonar">): string | undefined {
  return config.sonar.url || undefined;
}
export type ServerConfig = z.infer<typeof ServerSchema>;
export type SkillsConfig = Config["skills"];
export type SelfUpdateConfig = z.infer<typeof SelfUpdateSchema>;
export type ControllerSettings = z.infer<typeof ControllerSchema>;
export type MonitorConfig = z.infer<typeof MonitorSchema>;
export type ProviderConfig = z.infer<typeof ProviderSchema>;
export type RouterConfig = z.infer<typeof RouterSchema>;
export { WatcherSchema, RepoWatcherSchema };
export type RepoWatcherOptions = z.infer<typeof RepoWatcherSchema>;

export const CONFIG_PATH = () => join(process.env.FACTORY_HOME ?? factoryHome(), "config.yaml");

export const STALE_CONFIG = "the settings changed since you loaded them — reload first";

/** The text of config.yaml; "" when there is no file. */
export function readConfigText(path = CONFIG_PATH()): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Names one state of the file: sha256 of its text, hex. */
export function configVersion(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type ConnectorConfig = Connector;

/** The settings in this text. */
export function parseConfigText(text: string, path = CONFIG_PATH()): Config {
  const doc: unknown = parse(text) ?? {};
  const res = ConfigSchema.safeParse(doc);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `  - ${i.path.join(".")}${connectorLabel(doc, i.path)}: ${i.message}`).join("\n");
    throw new ConfigIssuesError(`${path}: invalid config\n${issues}`);
  }
  return res.data;
}

/** Like parseConfigText, but the text must be a settings mapping: empty, comments-only, `---` and `null` documents throw (#941). */
export function parseConfigTextStrict(text: string, path = CONFIG_PATH()): Config {
  const doc: unknown = parse(text);
  if (doc === null || doc === undefined || typeof doc !== "object" || Array.isArray(doc)) {
    throw new ConfigIssuesError(`${path}: invalid config\n  - the file is not a settings mapping`);
  }
  return parseConfigText(text, path);
}

/** The file is YAML but not valid settings; the message is built from key paths and rules, not from lines of the file. */
export class ConfigIssuesError extends Error {}

export function loadConfig(path = CONFIG_PATH()): Config {
  if (!existsSync(path)) return ConfigSchema.parse({});
  return parseConfigText(readConfigText(path), path);
}

const round = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

/** `text` with `body` applied in place. Throws a ZodError for a bad body, an Error for unreadable text. */
export function editConfigText(text: string, body: unknown, path = CONFIG_PATH()): { text: string; config: Config } {
  const next = ConfigSchema.parse(body);
  const before = parseConfigText(text, path);
  const out = editYamlText(text, before, next, ConfigSchema.parse({}));
  const again = ConfigSchema.safeParse(parse(out) ?? {});
  if (!again.success || !isDeepStrictEqual(round(again.data), round(next))) {
    throw new Error("this change cannot be written to config.yaml without touching other settings; edit the file by hand");
  }
  return { text: out, config: next };
}

/** `text` without the setting `key` (dotted), so it takes its default. Throws for unreadable or invalid text, or when other settings would change. */
export function resetConfigText(text: string, key: string, path = CONFIG_PATH()): { text: string; config: Config } {
  const before = parseConfigText(text, path);
  const want = round(before) as Record<string, unknown>;
  const parts = key.split(".");
  let at: unknown = want;
  for (const p of parts.slice(0, -1)) at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[p] : undefined;
  if (typeof at === "object" && at !== null) delete (at as Record<string, unknown>)[parts[parts.length - 1]!];
  const expected = ConfigSchema.parse(want);
  const out = removeYamlKey(text, parts);
  const again = ConfigSchema.safeParse(parse(out) ?? {});
  if (!again.success || !isDeepStrictEqual(round(again.data), round(expected))) {
    throw new Error("this setting cannot be removed from config.yaml without touching other settings; edit the file by hand");
  }
  return { text: out, config: again.data };
}

/** The mapping of the file as it is written, without defaults; {} when the text is not a YAML mapping. */
export function storedConfigTree(text: string): Record<string, unknown> {
  try {
    const doc: unknown = parse(text);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Keys to put into config.yaml or to drop from it, without a change of any effective setting. */
export interface StoredKeyOps {
  put: { path: string[]; value: unknown }[];
  drop: string[][];
}

/** `text` with `ops` applied. Throws for unreadable or invalid text, or when an effective setting would change. */
export function storedKeysText(text: string, ops: StoredKeyOps, path = CONFIG_PATH()): string {
  const before = parseConfigText(text, path);
  let out = text;
  for (const p of ops.drop) out = removeYamlKey(out, p);
  for (const { path: p, value } of ops.put) out = setYamlKey(out, p, value);
  const again = ConfigSchema.safeParse(parse(out) ?? {});
  if (!again.success || !isDeepStrictEqual(round(again.data), round(before))) {
    throw new Error("this setting cannot be put back into config.yaml without changing other settings; edit the file by hand");
  }
  return out;
}

/** `unconfirmed` runs when the change is in the file but may not survive a power cut (see writeConfigFile). */
export function saveConfig(config: unknown, path = CONFIG_PATH(), unconfirmed?: () => void, io?: ConfigWriteIo): Config {
  const text = readConfigText(path);
  const out = editConfigText(text, config, path);
  if (out.text !== text) {
    if (!writeConfigFile(path, out.text, io)) unconfirmed?.();
  }
  return out.config;
}

/** Test hooks of writeConfigFile. */
export interface ConfigWriteIo {
  rename?: (from: string, to: string) => void;
  /** As fs.writeSync: writes some of the bytes and returns how many. */
  write?: (fd: number, data: Buffer, offset: number, length: number) => number;
  lstat?: (path: string) => { isSymbolicLink(): boolean };
  /** As syncFolder: makes the rename durable. A throw means it is not confirmed. */
  syncDir?: (dir: string) => void;
}

/** What a caller shows when the new config.yaml is in place but its folder could not be flushed. */
export const CONFIG_NOT_DURABLE = "it could not be confirmed on disk: after a power cut the old settings may come back";

/** The file system calls of syncFolder, for its tests. */
export interface SyncFolderIo {
  platform: NodeJS.Platform;
  open: (path: string, flags: "r") => number;
  fsync: (fd: number) => void;
  close: (fd: number) => void;
}

const REAL_FOLDER_IO: SyncFolderIo = { platform: process.platform, open: openSync, fsync: fsyncSync, close: closeSync };

/** Flushes a folder, so that a rename or a new name in it is on disk. Windows cannot open a folder for that. */
export function syncFolder(dir: string, io: SyncFolderIo = REAL_FOLDER_IO): void {
  if (io.platform === "win32") return;
  const fd = io.open(dir, "r");
  try {
    io.fsync(fd);
  } finally {
    io.close(fd);
  }
}

/** `dir`, and when `created` (the first folder mkdir made) is set, each parent up to the one that holds `created`. */
function foldersToSync(dir: string, created: string | undefined): string[] {
  const out = [dir];
  if (created === undefined) return out;
  const last = dirname(resolve(created));
  for (let d = resolve(dir); d !== last && dirname(d) !== d; ) {
    d = dirname(d);
    out.push(d);
  }
  return out;
}

/** False only for a missing path; any other failure to inspect it is thrown, because a link may be there. */
function isLink(path: string, lstat: NonNullable<ConfigWriteIo["lstat"]>): boolean {
  try {
    return lstat(path).isSymbolicLink();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** Writes every byte: one writeSync may write only a part (a nearly full disk). No progress is a failure, so it cannot hang. */
function writeAll(fd: number, data: Buffer, write: NonNullable<ConfigWriteIo["write"]>): void {
  let done = 0;
  while (done < data.length) {
    const n = write(fd, data, done, data.length - done);
    if (!Number.isInteger(n) || n <= 0 || n > data.length - done) throw new Error("config.yaml was not written completely");
    done += n;
  }
}

/**
 * Replaces a config file in one step: a temporary file next to it, flushed, then renamed over it, then its folder is
 * flushed (not on Windows). A throw means the old file stays as it was; the temporary file this call made is removed. An
 * existing file keeps its mode (a new one gets 0600, it can hold secrets); a link stays a link and its target gets the
 * text; a link to a missing file is refused and left as it is.
 *
 * Returns false when the new file is in place but a folder flush failed, so it may not survive a power cut. That is not a
 * throw: callers take a throw to mean that nothing changed.
 */
export function writeConfigFile(path: string, text: string, io?: ConfigWriteIo): boolean {
  let target = path;
  let mode: number | undefined;
  try {
    target = realpathSync(path);
    mode = statSync(target).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (isLink(path, io?.lstat ?? lstatSync)) {
      throw new Error(`${basename(path)} is a link to a file that does not exist; fix the link or remove it`, { cause: e });
    }
    target = path; // a missing file is a new one
  }
  const created = mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600); // fails when the name exists: that file is not ours and stays
  try {
    try {
      writeAll(fd, Buffer.from(text, "utf8"), io?.write ?? writeSync);
      fsyncSync(fd);
      chmodSync(tmp, mode ?? 0o600);
    } finally {
      closeSync(fd);
    }
    (io?.rename ?? renameSync)(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  let durable = true;
  for (const dir of foldersToSync(dirname(target), created)) {
    try {
      (io?.syncDir ?? syncFolder)(dir);
    } catch {
      durable = false; // the file is replaced already; the other folders are still flushed
    }
  }
  return durable;
}

/** Per-repo settings in <repo>/.claude-factory/config.yaml (e.g. test_cmd). */
const RepoConfigSchema = z
  .object({ vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String)).default({}) })
  .passthrough();

export function loadRepoVars(repo: string): Record<string, string> {
  const p = join(repo, ".claude-factory", "config.yaml");
  // Only a file that is not there is "no config". Any other failure (no access, a folder in the way) is thrown, so a caller that must not
  // fall back (the merge block's security gate, #1861) sees it; existsSync would say "missing" for those too.
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${p}: the repo config cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`, { cause: e });
  }
  const res = RepoConfigSchema.safeParse(parse(text) ?? {});
  if (!res.success) throw new Error(`${p}: invalid repo config`);
  return res.data.vars;
}
