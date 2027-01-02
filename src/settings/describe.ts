import { z } from "zod";
import { ConfigSchema } from "../config.js";

export type SettingKind = "number" | "yes-no" | "text" | "list" | "choice";
export type SettingEffect = "now" | "new-runs" | "restart";

export const EFFECT_TEXT: Record<SettingEffect, string> = {
  now: "at once",
  "new-runs": "when a run starts or resumes",
  restart: "after a restart",
};

export interface SettingLeaf {
  key: string;
  kind: SettingKind;
  integer?: boolean;
  min?: number;
  max?: number;
  exclusiveMin?: number;
  maxItems?: number;
  fields?: { key: string; kind: "text" }[];
  choices?: string[];
}

export interface SettingDescription extends SettingLeaf {
  label: string;
  help: string;
  default: unknown;
  optional: boolean;
  effect: SettingEffect;
  effectText: string;
  /** "generated", or a file under ui/ that has its own editor. */
  control: string;
}

export interface StartupSetting {
  key: string;
  label: string;
  value: string | number;
  change: string;
  effectText: string;
}

type Node = {
  type?: string;
  properties?: Record<string, Node>;
  items?: Node;
  required?: string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  maxItems?: number;
  additionalProperties?: Node | boolean;
};

let cache: { leaves: SettingLeaf[]; unsupported: string[] } | undefined;

/** Zod adds the safe-integer limits to `.int()`; they are not a rule of the setting. */
const real = (n: number | undefined): number | undefined => (n === undefined || Math.abs(n) === Number.MAX_SAFE_INTEGER ? undefined : n);

function leafOf(key: string, n: Node): SettingLeaf | undefined {
  if (n.type === "integer" || n.type === "number") {
    const leaf: SettingLeaf = { key, kind: "number", integer: n.type === "integer" };
    const min = real(n.minimum);
    const max = real(n.maximum);
    const ex = real(n.exclusiveMinimum);
    if (min !== undefined) leaf.min = min;
    if (max !== undefined) leaf.max = max;
    if (ex !== undefined) leaf.exclusiveMin = ex;
    return leaf;
  }
  if (n.type === "boolean") return { key, kind: "yes-no" };
  if (n.type === "string") return n.enum ? { key, kind: "choice", choices: n.enum.map(String) } : { key, kind: "text" };
  if (n.type === "array" && n.items) {
    const leaf: SettingLeaf = { key, kind: "list" };
    if (n.maxItems !== undefined) leaf.maxItems = n.maxItems;
    if (n.items.type === "string") return leaf;
    const props = n.items.type === "object" ? Object.entries(n.items.properties ?? {}) : [];
    if (props.length > 0 && props.every(([, p]) => p.type === "string")) {
      leaf.fields = props.map(([k]) => ({ key: k, kind: "text" as const }));
      return leaf;
    }
  }
  return undefined;
}

function load(): { leaves: SettingLeaf[]; unsupported: string[] } {
  if (cache) return cache;
  const root = z.toJSONSchema(ConfigSchema, { io: "input", unrepresentable: "any", reused: "inline" }) as Node;
  const leaves: SettingLeaf[] = [];
  const unsupported: string[] = [];
  const walk = (n: Node, key: string): void => {
    if (n.type === "object" && n.properties) {
      for (const [k, v] of Object.entries(n.properties)) walk(v, key ? `${key}.${k}` : k);
      return;
    }
    const leaf = leafOf(key, n);
    if (leaf) leaves.push(leaf);
    else unsupported.push(key);
  };
  walk(root, "");
  cache = { leaves, unsupported };
  return cache;
}

let keyCache: string[] | undefined;

/**
 * Every key of `ConfigSchema`, down to the leaves. A list of records (`watchers`, `router.rules`) or a record of records
 * (`providers`) counts once, by its item shape, with the segment `*`; a list or record of plain values is one key.
 */
export function settingKeys(): string[] {
  if (keyCache) return keyCache;
  const root = z.toJSONSchema(ConfigSchema, { io: "input", unrepresentable: "any", reused: "inline" }) as Node;
  const keys: string[] = [];
  const walk = (n: Node, key: string): void => {
    if (n.type === "object" && n.properties) {
      for (const [k, v] of Object.entries(n.properties)) walk(v, key ? `${key}.${k}` : k);
      return;
    }
    if (leafOf(key, n)) return void keys.push(key);
    const item = n.type === "array" ? n.items : n.type === "object" && typeof n.additionalProperties === "object" ? n.additionalProperties : undefined;
    if (item?.type === "object" && item.properties) return void walk(item, `${key}.*`);
    keys.push(key);
  };
  walk(root, "");
  keyCache = keys;
  return keys;
}

/** Every setting of `ConfigSchema` that one control can edit, in schema order. */
export function schemaLeaves(): SettingLeaf[] {
  return load().leaves;
}

/** Keys the schema has but no single control can edit (lists of records with numbers, maps). */
export function unsupportedSettings(): string[] {
  return load().unsupported;
}

/** Whether the key is one of the described settings. The prefixes end in a dot: `monitoring` is not covered. */
export function isCovered(key: string): boolean {
  // No generated control can edit these safely: src/settings/exceptions.ts says why.
  if (key === "help.disabled_accounts" || key === "help.pilot_accounts" || key === "help.sensitive_patterns" || key === "governance.owner" || key === "metrics_sharing.endpoint" || key === "metrics_sharing.timeout_ms" || key.startsWith("skills.releases.auto_key.")) return false;
  if (["ui.redesign", "runs_archive_days", "default_model", "router.fallback", "router.fallback_on", "isolate_agents", "cost_limits", "daily_budget_usd", "simple_project_daily_budget_usd", "concurrency", "bug_slots_percent", "protected_branches", "hotfix_to_main", "secret_scan", "delivery.signing_key_path", "delivery.required_checks", "delivery.artifacts", "delivery.provenance", "policy.enforce", "promotion.enforce"].includes(key)) return true;
  return ["limits.", "monitor.", "step_env.", "skills.", "sandbox.", "server.", "audit.", "notify.", "bot.", "github_app.", "self_update.", "failure_summary.", "help.", "governor.", "governance.", "auto_retry.", "restarts.", "contracts.", "simple.", "metrics_sharing.", "watchdog.", "size.", "reliability.", "backup.", "sonar.", "mail.", "controller.", "containers.", "local_models.", "identity.", "approvals."].some((p) => key.startsWith(p));
}

type Text = { label: string; help: string; effect: SettingEffect; control?: string };

const M = (label: string, help: string): Text => ({ label, help, effect: "now", control: "problems.js" });
const N = (label: string, help: string): Text => ({ label, help, effect: "new-runs" });
/** A setting edited by a hand-built control of ui/admin.js (or another file under ui/). */
const A = (label: string, help: string, effect: SettingEffect, control = "admin.js"): Text => ({ label, help, effect, control });

/** A setting drawn by the generated control (no `control` file); it takes effect at once. */
const G = (label: string, help: string): Text => ({ label, help, effect: "now" });

export const SETTING_TEXTS: Record<string, Text> = {
  "identity.group_roles": G("Identity provider groups", "Rows of group, role (admin, user or a custom role) and a workspace id or a repository owner/name (admin takes neither); with rows here, a person whose groups match no row gets no access; an empty list keeps the roles the provider gives; for directory accounts (LDAP/AD) an empty list or no matching row gives no access."),
  "ui.redesign": A("Redesigned pages", "Show the redesigned pages, which are still being built.", "now"),
  default_model: A("Default model", "The model of agent steps that name none in the step, the flow or a routing rule.", "new-runs", "models.js"),
  "router.fallback": A("Fallback models", "Models tried in order when an agent step hits a rate or usage limit, or a budget for free targets.", "new-runs", "models.js"),
  "router.fallback_on": A("Fall back on", "Whether a rate limit, a used-up budget or both make an agent step try the fallback models.", "new-runs", "models.js"),
  runs_archive_days: A("Move old runs to the archive after (days)", "Housekeeping moves runs that ended this many days ago (failed and stopped ones after at least 90) to runs-archive once a night; they still open by their address but are in no list.", "now"),
  "approvals.four_eyes": G("A second person approves", "On, nobody may approve a change they started (a run or a story) and service accounts may not approve at all; off, approvals work as before."),
  "backup.folder": G("Backup folder", "The full path of an existing folder outside the data folder for scheduled backups of what is chosen under Move or back up; empty means no backups."),
  "backup.every_hours": G("Back up every (hours)", "How often a backup is made (24 is daily); a failed backup is tried again after an hour."),
  "local_models.places": N("Steps at once per local model", "How many agent steps run at once on each local provider (Ollama, LM Studio); the others wait their turn, and the wait does not count against their time limit; 0 means no limit."),
  "local_models.wait_minutes": N("Longest wait for a local model (minutes)", "A step that waits longer than this for a local model runs on the else model of its routing rule, when the rule has one; 0 means it always waits."),
  "containers.runs": G("Run every step in a container", "on: every step of a run runs in a container of its own that the container service (scf containers) starts for the run and removes when it ends or waits; off: steps run as before."),
  "containers.image": G("Run container image", "The Docker image of a run container; the default (node:22-slim) means the local run image of this version (build it with scf images build), and any other value is used as it is."),
  "containers.allowed_images": G("Allowed repository run images", "The run images repositories may name as their own, each by its digest (name@sha256:…); a repository's image is used only when it is in this list and Run every step in a container is on."),
  "containers.heavy_steps": N("Heavy steps at once", "The most shell steps (clone, install, build, tests) that run at once in run containers on this computer; the others wait their turn, and the wait does not count against their time limit; 0 means no limit."),
  "containers.test_cpus": G("Processor limit while testing", "The most processors one run container may use while one of its steps runs the tests; the rest of the time the limit above counts, and only that one decides how many runs start at once, so a value that is not above it changes nothing."),
  "containers.memory_mb": G("Memory limit (MB)", "The most memory one run container may use, a limit and never a reservation; with Run every step in a container on, it also lowers the runs at once to what this computer holds."),
  "containers.cpus": G("Processor limit", "The most processors one run container may use, a limit and never a reservation; with Run every step in a container on, it also lowers the runs at once to what this computer holds."),
  "containers.max_minutes": G("Time limit (minutes)", "After this time the container service removes a run container, a limit and never a reservation."),
  "sonar.url": G("SonarQube server", "The address of the SonarQube server, for example https://sonar.example.org; plain http only for this computer (localhost, 127.0.0.1 or [::1]); empty means not set; with an address, the daily release scans develop."),
  "sonar.scanner": G("How the scanner starts", "docker runs the scanner image; local runs sonar-scanner from PATH."),
  "sonar.scanner_image": G("Scanner image", "The Docker image of the scanner when it starts with docker, for example sonarsource/sonar-scanner-cli:11 or an @sha256: reference."),
  "mail.host": G("Mail server", "The host name of the SMTP server that sends e-mail, for example smtp.example.org; empty means e-mail is off."),
  "mail.port": G("Port", "The port of the mail server; not set means 587 for starttls, 465 for tls and 25 for none."),
  "mail.security": G("Security", "starttls upgrades a plain connection, tls is encrypted from the start, and none is not encrypted, so a password is then sent only to this computer (localhost, 127.0.0.1 or [::1])."),
  "mail.user": G("User", "The sign-in name at the mail server; leave empty when the server needs no sign-in."),
  "mail.from": G("Sender address", "The address the e-mails come from, for example foundry@example.org."),
  "backup.keep": G("Backups to keep", "How many of the newest backups stay; older ones that this Foundry made are deleted, and other files in the folder are never touched."),
  "backup.passphrase_file": G("Backup passphrase file", "The full path of a file only you can read with a passphrase on its first line, to encrypt the backups and take the secrets along; empty leaves the secrets out."),
  "reliability.stories_unaided": G("Target: stories done without help", "The share of stories (0 to 1) that should reach done with no failed run and no help by a person (a resume, restart, approval, rejection or answer); a resume the Foundry made by itself is no help; what it leaves is the error budget."),
  "reliability.release_installed": G("Target: release installed in time", "The share of commits of main (0 to 1) the self-update should install within the hours below."),
  "reliability.branches_green": G("Target: develop and main not red", "The share of minutes (0 to 1) in which no watched develop or main branch should be red for more than 1 hour."),
  "reliability.fault_found": G("Target: fault found in time", "The share of faults (0 to 1) the monitor should find within the minutes below of the moment the fault could first be found."),
  "reliability.health_up": G("Target: server answers", "The share of minutes (0 to 1) in which the server should answer its health route."),
  "reliability.release_hours": G("Release install limit (hours)", "How long after the self-update first sees a commit of main its install may take before it counts as late."),
  "reliability.found_minutes": G("Fault found limit (minutes)", "How long after the moment it could first be found a fault may take to be found before it counts as late."),
  "size.small_files": G("Small story: most files", "A plan that changes at most this many files, and at most the lines below, is small in scf size."),
  "size.small_lines": G("Small story: most lines", "A plan with at most this many lines of production code, and at most the files above, is small in scf size."),
  "size.normal_files": G("Normal story: most files", "A plan that changes at most this many files, and at most the lines below, is normal in scf size, and a story above it is large."),
  "size.normal_lines": G("Normal story: most lines", "A plan with at most this many lines of production code, and at most the files above, is normal in scf size, and a story above it is large."),
  "watchdog.pump_minutes": G("Queue stands still (minutes)", "When a job could start but the queue has not moved for this long, the watchdog (scf watchdog install) restarts the server, at most once in 24 hours, and a second time it asks you."),
  "watchdog.watcher_minutes": G("Watchers stand still (minutes)", "When a job could start and no watcher has finished a check for this long (at least three of its intervals), the watchdog restarts the server, at most once in 24 hours."),
  "governor.priority": N("Priority of runs", "How much processor time the agents, builds and tests of a run leave to your other programs; background can slow runs a lot on macOS."),
  "governor.usage_percent": G("Slow down at this share of a weekly limit (%)", "When about this share (1 to 100) of the Claude or Codex weekly limit is used, the limits helper keeps the runs at once at 1, or at Lowest runs at the same time when that is higher, until the reset; needs scf limits auto on and a reading (scf limits set), and not set means it only slows down when a limit would be reached before its reset."),
  "governor.floor": G("Lowest runs at the same time", "The lowest number of runs at once the governor may go down to; 0 stops new runs while the machine is overloaded, not set means half of Runs at the same time (at least 2), and a higher number than that setting counts as that setting."),
  "governor.reserve_cores": G("Cores kept free", "How many cores the governor leaves free for your other programs when it works out how many runs fit; a higher number means fewer runs next to them."),
  "governor.busy_runs": G("Runs while you use the machine", "The most runs at once while busy mode is on (the switch in the top bar, or a listed program runs), and new run processes then start at background priority; 0 stops new runs."),
  "governor.busy_apps": G("Programs that mean you use the machine", "Names of programs that turn busy mode on while they run, as Activity Monitor shows them; needs the load governor (scf governor install)."),
  "governance.auto_demote": G("Automatic demotion", "Whether the monitor lowers a repository or flow by one autonomy level when a new critical finding (or a new major one of policy-service-failure or evidence-finalization) names it; off, only people lower a level."),
  "governance.promotion.min_runs": G("Fewest runs", "How many runs a repository or flow needs in the window before it can earn the next autonomy level; fewer runs fail the evidence and policy checks."),
  "governance.promotion.evidence_completeness": G("Evidence completeness", "The lowest share of runs (0 to 1) in the window that must have complete evidence for the next autonomy level."),
  "governance.promotion.eval_pass_rate": G("Eval pass rate", "The lowest share of eval results (0 to 1) of the newest eval report of a flow that must have passed for the next autonomy level."),
  "governance.promotion.within_days": G("Window in days", "How many days back (1 to 90) the runs and policy decisions count for the next autonomy level."),
  "delivery.signing_key_path": G("Signing key", "An absolute path to an unencrypted Ed25519 key, which must be in delivery-keys in the data folder (sandboxed steps cannot read it); without it, contracts are unsigned; applies from the next step."),
  "delivery.required_checks": G("Required checks", "The CI checks a delivery contract requires; applies from the next step."),
  "delivery.artifacts": G("Required artifacts", "The artifacts a delivery contract requires; applies from the next step."),
  "delivery.provenance": G("Provenance required", "Whether a delivery contract requires provenance; applies from the next step."),
  "policy.enforce": N("Enforced built-in rules", "Rule ids of the built-in policy (foundry.baseline), such as path-forbidden, that decide in block mode and are asked first; a deny stops the step or the run (at a push it is only recorded), and if the built-in policy cannot be used, the steps of those rules are denied."),
  "auto_retry.timeouts": N("Retries after a time limit", "How often a story of a watcher is tried again by itself when a step ran out of time, counted per story over all its runs, where 0 turns it off and a time limit then goes to Needs you as before, and a run you start yourself is never retried."),
  "contracts.enabled": N("Contract suites", "Lets tools/contracts run the contract suites that a repository declares in its .claude-factory/config.yaml; when off it prints one line and runs nothing, and a repository can also turn its own off."),
  "contracts.nightly_tools": N("Tools checked every night", "The tools whose contract suites the flow contracts-nightly runs against the real tool, as far as the repository lists them under contracts.tools; claude and codex are paid and are never run against the real tool here."),
  "contracts.release": N("Contract check at release", "Lets release-daily run the contract suites against the real tools, once for each release run, when the repository lists a tool as release under contracts.tools; a real claude or codex call can cost model tokens, and a difference never holds the release."),
  "contracts.release_tools": N("Tools checked at release", "The tools whose contract suites release-daily runs against the real tool, as far as the repository lists them under contracts.tools; claude and codex also need a sign-in of their own for this check, else they are skipped."),
  "controller.enabled": G("Controller on", "Off means the controller changes, offers and rolls back nothing in any repository; a repository can also turn it off on its own page."),
  "controller.per_day": G("Changes per repository a day", "The most changes the controller makes by itself in one repository in 24 hours; a change an admin approves is not counted."),
  "controller.same_setting_hours": G("Hours before the same setting again", "How long the controller waits before it changes the same watcher setting again, also after it rolled that setting back."),
  "controller.max_factor": G("Largest step", "How far the controller moves a whole-number setting at once: 2 means at most double or half."),
  "restarts.drain_limit_minutes": G("Longest wait for a restart (minutes)", "When a restart for a new version, a self-update, a changed setting or a moved data folder waits longer than this for active runs, the server restarts at a safe moment: push, merge and release steps finish first, the other runs stop before their next step and go on after the restart; 0 waits without a limit."),
  "promotion.enforce": N("Use only promoted versions", "Whether a new run checks that its flow, sub-flows, policy packs, model routes and tool profile are promoted (scf promote): off does not check, warn logs what is not promoted, on refuses the run, and scf run --local-test is always allowed."),
  "simple.help_contact": G("Help contact", "Who people in the Simple view can ask, shown as plain text on their Help page, for example a name and an e-mail address; empty hides the line."),
  "simple.hidden_starters": G("Hidden starters", "Ids of built-in starters that are not offered for a new project, where an own starter of yours is always offered and an empty list offers all."),
  "simple.projects_folder": G("Projects folder", "An absolute path outside the Foundry data folder where new projects from a starter are made; not set means scf-projects in the home folder of the person who runs the Foundry."),
  "metrics_sharing.allowed": G("Ask to share metrics", "Whether each account is asked once to share the numbers-only metrics of its runs and can change it in Account settings; off, nobody is asked, nothing is sent, and the answers given are kept."),
  "help.enabled": G("Ask Foundry", "Switch on the help assistant; off, nobody can ask."),
  "help.paused": G("Pause Ask Foundry", "Emergency stop: nobody can ask, try again or check a page; an answer that is looking things up is stopped, other running answers finish and history stays readable."),
  "help.audience": G("Who may ask", "Every account, administrators only, or administrators and the pilot accounts; not set means every account."),
  "help.actions": G("Ask Foundry may propose actions", "Lets Ask Foundry propose to resume or cancel a person's own run, and later carry it out after they confirm; off, it only explains."),
  "help.act_alone": G("Ask Foundry may act alone", "With actions on, Ask Foundry resumes a failed run, restarts a failed story or watches a run without asking first, when the person asks for it in the question, and says so; off, every action needs a press."),
  "help.keep_days": G("Keep conversations (days)", "A conversation nobody changed for this many days is deleted; not set means 90."),
  "help.model": G("Ask Foundry model", "The model that answers, a Claude Code target; not set means the default model."),
  "help.timeout_seconds": G("Time for one answer (seconds)", "One model call of an answer that takes longer is stopped."),
  "help.max_parallel": G("Answers at the same time", "Turns answered at the same time, over all accounts."),
  "help.max_queued": G("Questions that may wait", "Turns that may wait for a free place; one more is refused."),
  "help.turns_per_user_per_day": G("Questions per account per day", "Turns one account may start per day, counted in UTC."),
  "help.max_cost_usd_per_turn": G("Most cost of one answer ($)", "The most one model call of an answer may cost; not applied without cost limits or for a model without a price."),
  "help.daily_budget_usd": G("Daily budget of Ask Foundry ($)", "The most all turns of a day may cost together; not set means no daily limit."),
  "help.investigate.enabled": G("Ask Foundry may look things up", "While it answers, Ask Foundry can read the runs the person may see; it changes nothing, and off means one model call per answer."),
  "help.investigate.max_rounds": G("Most look-ups per question", "After this many look-ups one last model call has to answer."),
  "help.investigate.max_seconds": G("Most time per question (seconds)", "When this time is used up, no more look-ups are made and one last model call has to answer."),
  "help.investigate.max_cost_usd": G("Most cost per question ($)", "When this is used up, one last model call has to answer; the daily budgets apply to every call, and without cost limits or for a model without a price this is not applied."),
  "help.self_heal.enabled": G("Investigate failed runs by itself", "Ask Foundry looks into each failed story run that no rule explains, once, and asks the owner one question; when Ask Foundry may also take actions and act alone, it may carry out one safe repair by itself, and it also looks into a rule-explained failure whose rule's repair already failed the same way (see \"A failure a fixed rule explains is looked into too\")."),
  "help.self_heal.model": G("Self-healing model", "The model that investigates, a Claude Code target; not set means the Ask Foundry model, then the default model."),
  "help.self_heal.max_rounds": G("Most look-ups per failed run", "After this many look-ups one last model call has to answer."),
  "help.self_heal.max_seconds": G("Most time per failed run (seconds)", "The whole investigation of one failed run is stopped after this time."),
  "help.self_heal.per_run_usd": G("Most cost per failed run ($)", "The most the investigation of one failed run may cost; not applied for a model without a price."),
  "help.self_heal.per_day_usd": G("Most cost of self-healing per day ($)", "The cost per failed run is set aside from this before each investigation, counted in UTC."),
  "monitor.wait_hours": M("Long wait (hours)", "A story that waited longer than this without starting is reported, with what it waits for."),
  "monitor.restart_loop.resumes": M("Resumes before a restart loop", "The same run resumed more than this many times within the time below is reported."),
  "monitor.restart_loop.within_minutes": M("Restart loop window (minutes)", "The time in which the resumes of one run are counted."),
  "monitor.watcher_error.checks": M("Failed checks of a watcher", "A watcher whose check failed more than this many checks in a row is reported."),
  "monitor.github_limit.percent": M("GitHub limit used (percent)", "More than this share of GitHub's hourly request limit used is reported."),
  "monitor.watcher_silent.intervals": M("Silent watcher (intervals)", "An enabled watcher that finished no check for this many times its interval is reported."),
  "monitor.unexplained_failure.runs": M("Unexplained failures", "This many failed runs with an error the Foundry cannot explain are reported."),
  "monitor.unexplained_failure.within_hours": M("Unexplained failures window (hours)", "The time in which unexplained failures are counted."),
  "monitor.stuck_run.extra_minutes": M("Stuck run: extra minutes", "A run that wrote nothing to its log for longer than its step's timeout plus this many minutes is reported."),
  "monitor.stuck_run.no_timeout_minutes": M("Stuck run: minutes without a timeout", "The time a step without a timeout may stay silent before its run is reported."),
  "monitor.same_step_failing.issues": M("Same step failing: issues", "The same step of the same flow ending a run as failed for this many different issues is reported."),
  "monitor.same_step_failing.within_hours": M("Same step failing window (hours)", "The time in which the failures of the same step are counted."),
  "monitor.label_mismatch.checks": M("Label mismatch (checks)", "An issue label that did not match its newest run for more than this many checks is reported."),
  "monitor.disk_low.percent": M("Disk nearly full (percent free)", "A problem is reported when less than this share of the disk of the data folder is free; 0 turns it off."),
  "monitor.orphan_lock.minutes": M("Orphan lock (minutes)", "A lock held by a run that is not running for longer than this is reported."),
  "monitor.queue_stalled.minutes": M("Queue stalled (minutes)", "Queued jobs with free slots and nothing started for this long are reported."),
  "monitor.monitor_blind.minutes": M("Blind monitor (minutes)", "A measure that should move (runs started, watcher checks, log lines) that stands still this long, with no detector reporting it, is reported."),
  "monitor.restart_overdue.hours": M("Restart overdue (hours)", "A new version is installed and the server waited longer than this to restart."),
  "monitor.develop_red.failures": M("Develop red: failures", "The tests after a merge into develop failed for this many different stories in a row, with the same failing tests (or tests that could not be named); a failure that the story's own first fix is still working on does not count, nor does a run the test environment stopped or a red of a batch; failed static checks count only with other failed static checks or with unnamed tests."),
  "monitor.develop_red.within_hours": M("Develop red window (hours)", "How far back the failed tests after merges are looked at."),
  "monitor.slow_step.factor": M("Slow step: factor", "A step that took more than this many times its usual time counts as slow."),
  "monitor.slow_step.times": M("Slow step: times", "A report is made when a step was slow at least this many times more than its usual times show, and more than twice as often, within the window below."),
  "monitor.slow_step.within_hours": M("Slow step window (hours)", "The time in which slow steps are counted."),
  "monitor.policy_service_failure.decisions": M("Policy service failure: decisions", "A report is made when this many policy decisions say the policy was unavailable or invalid."),
  "monitor.policy_service_failure.within_hours": M("Policy service failure window (hours)", "The time in which policy decisions that failed are counted."),
  "monitor.evidence_finalization.runs": M("Evidence not finalized: runs", "A report is made when this many ended runs have no evidence manifest or an incomplete evidence stream."),
  "monitor.evidence_finalization.within_hours": M("Evidence not finalized window (hours)", "How far back ended runs are checked for a missing evidence manifest."),
  "monitor.step_latency_p95.minutes": M("Step latency p95 (minutes)", "A report is made when the p95 of a step's working time, counted per full test run, is above this many minutes and at least 2 visits (1 when least visits is 1) are above it (waits for a test slot, the wait for the tests on GitHub and overload pauses do not count, and neither does a visit stopped at its step's own time limit when that limit is not above this one, unless it ran more than 5 minutes past the limit)."),
  "monitor.step_latency_p95.min_visits": M("Step latency: least visits", "The fewest visits of a step needed before its p95 is judged."),
  "monitor.step_latency_p95.within_hours": M("Step latency window (hours)", "The time in which step visits are counted."),
  "monitor.repeated_tool_denial.times": M("Repeated tool denial: times", "A report is made when the same tool was refused this many times in one repository, in at least 2 runs (with 1, a single refusal is reported); a refused shell command counts only in a step that failed or whose outcome is unknown, in a read-only step (such as a reviewer) with no Bash rule a command that only reads or searches does not count either, and git push and Keychain reads and deletes never count."),
  "monitor.repeated_tool_denial.within_hours": M("Repeated tool denial window (hours)", "The time in which refused tool calls are counted."),
  "monitor.abnormal_output.factor": M("Abnormal output: factor", "A step whose output is more than this many times the median of its flow and step on the same model and effort counts as abnormal; a report is made when at least 2 visits in one repository are abnormal."),
  "monitor.abnormal_output.min_tokens": M("Abnormal output: least tokens", "Output below this many tokens is never reported as abnormal."),
  "monitor.abnormal_output.min_samples": M("Abnormal output: least visits", "The fewest visits of a step needed to make a median."),
  "monitor.abnormal_output.within_hours": M("Abnormal output window (hours)", "The time in which step visits are counted."),
  "monitor.enabled": M("Monitor on", "Whether the monitor checks the Foundry; off is risky: self-repair, SLO checks and CI watching stop, Your turn tells you at once and Health turns red after 2 hours."),
  "monitor.report_to_own": M("Bug stories to the own repository", "Without a repository for bug stories, write them to the Foundry's own connected repository; set when the built-in monitor is edited."),
  "monitor.gap_epic": M("Epic for gap stories", "The issue number of the epic that stories for the gaps of a postmortem are part of; without it they have no epic line."),
  "monitor.report_to": M("Repository for bug stories", "The repository where the monitor writes bug stories; without it findings are only shown."),
  "monitor.report_limits.per_day": M("Bug stories per day", "The most new bug stories the monitor writes in one day."),
  "monitor.report_limits.per_check": M("Bug stories per check", "The most new bug stories the monitor writes in one check."),
  "monitor.investigate.enabled": M("Investigate before a bug story", "Before a bug story is filed, an agent that can only read looks at the finding: it files no story for a one-off, and asks you when only a person can fix it."),
  "monitor.investigate.per_finding_usd": M("Investigation: limit per finding (USD)", "The most one investigation may cost; it is also under the daily limit for investigations and the daily budget."),
  "monitor.investigate.per_day_usd": M("Investigation: limit per day (USD)", "The most all investigations of one day may cost, under the daily budget; when it is used up, the story is made from the fixed template."),
  "monitor.investigate.timeout_seconds": M("Investigation: time limit (seconds)", "An investigation that takes longer is stopped, and the story is made from the fixed template."),
  "monitor.cooldown_minutes": M("Quiet time after start (minutes)", "For this long after the server started no bug story is made; 0 means no quiet time."),
  "monitor.fix_wait_days": M("Days to wait for a fix", "A closed bug story whose fix is not running yet is watched anyway after this many days."),
  "monitor.breaker.new_findings": M("Breaker: new findings", "Bug stories stop when more than this many different findings first appear within the window below."),
  "monitor.breaker.within_minutes": M("Breaker window (minutes)", "The time in which new findings are counted."),
  "monitor.breaker.failed_fixes": M("Breaker: failed fixes", "Bug stories stop when the newest runs of bug stories, this many, all failed."),
  "step_env.pass": A("Variables for all steps", "Variables of the server that every step of a user's run may also see; a name, or a prefix ending in _*.", "new-runs", "admin-sections.js"),
  "step_env.agent_pass": A("Variables for agent steps", "Variables of the server that only agent steps of a user's run may also see; a name, or a prefix ending in _*.", "new-runs", "admin-sections.js"),
  "sandbox.claude": A("Sandbox Claude Code", "The default for flows that do not set their own: run Claude Code inside the sandbox.", "new-runs"),
  "sandbox.docker_image": A("Docker image", "The default Docker image for flows that do not set their own sandbox.", "new-runs"),
  "sandbox.user_read": A("Extra readable paths", "Absolute paths a sandboxed shell step of a user's run may read, besides its own folder.", "new-runs", "admin-sections.js"),
  "skills.builtin": N("Built-in skills", "Scan the skills shipped with the Foundry."),
  "skills.roots": N("Skill folders", "Extra folders, managed by an administrator, where skill packages are read from."),
  "skills.repository": N("Repository skills", "Also read the skills in the repository's own skills folder; off means repository skills are never loaded."),
  "skills.releases.allow_unreleased": N("Allow unreleased skills", "For development only: folders that are not an approved release are loaded too."),
  "skills.releases.keys": N("Trusted release keys", "Ed25519 public keys of the publishers you trust; once set, every approved release must be signed by one of them."),
  "skills.releases.deployment.repository": N("Deployment repository", "The GitHub repository (owner/name or host/owner/name) that holds your deployed config, where `scf skills release propose` opens its pull request."),
  "skills.releases.deployment.file": N("Deployment config file", "The YAML config file in the deployment repository, relative to its top, whose skills.releases.approved list the pull request extends."),
  "skills.releases.approved": N("Approved releases", "The catalogue releases this installation accepts, each with its catalogue id, version and digest, and optionally the local folder (artifact) that `scf skills release adopt` copies it from."),
  "skills.catalogue.max_candidates": N("Catalogue: most skills", "The most skills a planner's catalogue lists."),
  "skills.catalogue.max_tokens": N("Catalogue: size limit", "The size limit of the catalogue a planner gets, in tokens."),
  "skills.catalogue.include": N("Catalogue: always include", "Skill ids that are always in the catalogue."),
  "skills.catalogue.exclude": N("Catalogue: never include", "Skill ids that are never in the catalogue; this wins over the list of ids to include."),
  "skills.selection.max_skills": N("Selection: most skills", "The most skills the resolver may select for one plan."),
  "skills.selection.max_skill_tokens": N("Selection: size of one skill", "The size limit of one selected skill, in tokens."),
  "skills.selection.max_tokens": N("Selection: size limit", "The size limit of all selected skills together, in tokens."),
  "skills.selection.include": N("Selection: always select", "Skill ids that are always selected; this is not an approval, they still need a pin."),
  "skills.selection.exclude": N("Selection: never select", "Skill ids that are never selected."),
  "skills.selection.exclusive": N("Selection: one skill per capability", "Capabilities only one skill may provide in a run; a run offers, locks and loads only the canonical provider, and stops on a tie it cannot settle."),
  "skills.review.max_tokens": N("Review checks: size limit", "The size limit of the review checks a reviewer session gets, in tokens."),
  "skills.review.max_skill_tokens": N("Review checks: size of one skill", "The size limit of the review checks of one skill, in tokens."),
  "skills.unresolved.unknown": N("Unknown skill", "What to do with a requested skill that does not exist."),
  "skills.unresolved.missing": N("Missing skill", "What to do with a requested skill that is not installed."),
  "skills.unresolved.untrusted": N("Untrusted skill", "What to do with a requested skill that is not from an approved release."),
  "skills.unresolved.conflict": N("Conflicting skill", "What to do with a requested skill that conflicts with another one."),
  "skills.unresolved.oversized": N("Oversized skill", "What to do with a requested skill that does not fit the size limits."),
  "skills.unresolved.high_risk": N("High-risk terms", "Ids, categories and capabilities that count as high risk; a high-risk skill always stops the run."),
  "skills.tools.shell": N("Skills may ask for a shell", "Whether a skill may ask for the shell tool."),
  "skills.tools.network": N("Skills may ask for the network", "Whether a skill may ask for network access."),
  "skills.tools.filesystem": N("Skills file access", "The most file access a skill may ask for."),
  "skills.tools.missing": N("Skill tool not available", "What to do when a tool a skill asks for is not available."),
  "skills.update_check.folder": G("Catalogue clone for source checks", "Absolute path of a clone of the catalogue repository; the server checks its due skill sources there and opens pull requests with its own git and gh sign-in; not set means off."),
  "skills.update_check.every": G("Look for due source checks every", "How often the server looks for due sources, like 30m or 6h, from 5m to 24h; each source keeps its own update cadence."),
  "skills.authoring.repository": G("Skill gaps: repository", "The skill-library repository (owner/name) where the Foundry opens an issue by itself when a skill is missing; it must be marked as a skill library, and not set means off."),
  "skills.authoring.label": G("Skill gaps: label", "The label of a new skill-gap issue; it starts the skill-write watcher of that repository."),
  "skills.authoring.max_open": G("Skill gaps: most open issues", "The Foundry opens no new skill-gap issue while this many are open."),
  "skills.authoring.max_per_day": G("Skill gaps: most new issues a day", "The most new skill-gap issues in 24 hours; 0 opens none."),
  isolate_agents: A("Isolate agents", "Run agent steps without your personal setup: no MCP servers, plugins, skills, hooks or user settings.", "new-runs", "admin-sections.js"),
  cost_limits: A("Enforce cost limits", "Stop runs at the run, step and daily budgets; off still records costs but never stops a run because of money.", "new-runs"),
  daily_budget_usd: A("Daily budget ($)", "When today's spending reaches this, runs pause and resume the next day.", "new-runs"),
  "limits.issue_cost_usd": N("Spending limit per issue ($)", "The most one issue may cost, with its split parts and retries, after which the run stops and waits for a person; empty means no limit."),
  "limits.workspace_keep_days": G("Keep a run's workspace (days)", "A run that ended keeps its workspace folder this many days, then the folder is removed to free disk space, and so are the caches and downloads in the run's home folder (the agents' sessions, the Codex login and credential files stay) (while the disk is nearly full, under monitor.disk_low.percent, at most 1 day); the record, logs and evidence stay, and a resume clones again; 0 never removes it."),
  "limits.min_free_gb": G("Least free disk space (GB)", "No new run starts while less than this much disk space is free on the disk of the data folder; runs that work go on; 0 turns the check off."),
  "limits.monthly_budget_usd": G("Monthly budget ($)", "When this month's spending (UTC) of all runs reaches this, new runs wait until next month; empty means no limit."),
  simple_project_daily_budget_usd: A("Daily cap per Simple project ($)", "A project whose owner uses the Simple view pauses for the day when its runs of today reach this; empty means no default cap.", "now"),
  concurrency: A("Runs at the same time", "The most runs that work at the same time, over all repositories.", "now"),
  bug_slots_percent: A("Slots for bug fixes", "The most of the runs at the same time, in percent, that bug stories take while other stories wait (at least one bug story; 100 is no limit).", "now"),
  "server.listen": A("Listen on", "The address the server answers on: 127.0.0.1 or ::1 for this computer only, 0.0.0.0 or :: for all networks.", "restart"),
  "server.allowed_hosts": A("Allowed host names", "Host names, besides localhost, that people may type to reach this page.", "now"),
  "server.public_url": A("Public address", "The https address of this server for links in notifications and in the Foundry's issue comments; empty uses this computer's local address.", "now"),
  "server.allow_insecure_http": A("Allow plain HTTP", "Accept other computers over plain HTTP, which sends passwords and cookies unencrypted.", "now"),
  "server.memory_limit_mb": A("Memory limit (MB)", "When the server's memory stays above this, it restarts at the next safe moment and the monitor files one bug story with the samples; 0 turns this off.", "now"),
  "audit.retention_days": A("Keep the audit log (days)", "Audit lines older than this are removed when the server starts and once a day.", "now"),
  "retired.keep_days": A("Keep a retired install (days)", "How long a retired install says it keeps its data as the way back; nothing is deleted by itself.", "now"),
  protected_branches: A("Protected branches", "Pushes to these branches are refused during runs; glob patterns are allowed.", "new-runs"),
  hotfix_to_main: A("Hotfixes", "Build bug stories of the built-in issue-gitflow on a hotfix branch and merge them into main without a person.", "new-runs"),
  secret_scan: A("Secret scan", "Refuse pushes whose new commits add secrets such as API keys, private keys or .env files.", "new-runs"),
  "self_update.enabled": A("Self-update", "Build, test and restart on new commits of main of the Foundry's own repository without a person.", "now"),
  "self_update.repo": A("Self-update repository", "The repository, as owner/name, that updates may come from.", "now"),
  "self_update.tests": A("Tests of an update", "With no record of the release check for a new commit: github accepts the checks GitHub ran on that code and otherwise runs a short check, smoke always runs the short check, and full runs the whole test suite here.", "now"),
  "self_update.channel": A("Update channel", "early follows main, stable takes only commits that ran well on an early install, and automatic is early only when the GitHub login can push to the repository.", "now"),
  "sandbox.user_runs": A("OS sandbox for user runs", "required: a shell step of a user's run runs in the OS sandbox or the run is refused; off: it may run without it.", "new-runs"),
  "notify.macos": A("Desktop notifications", "Show a desktop notification on this computer (macOS, or Linux with notify-send) when something waits for you.", "now"),
  "notify.slack_webhook": A("Slack webhook", "The Slack address that gets the same notifications; it is never shown.", "now"),
  "notify.command": A("Command", "A shell command run when a run ends, with $FACTORY_STATUS, $FACTORY_RUN_ID and $FACTORY_MESSAGE set.", "new-runs"),
  "notify.on": A("Run the command when a run is", "The run outcomes that run the command.", "new-runs"),
  "notify.successes": A("Notify on success", "Also notify when a run succeeds.", "now"),
  "notify.throttle_minutes": A("Minutes between notifications", "At most one notification in this many minutes.", "now"),
  "notify.quiet_hours.from": A("Quiet hours from", "No notifications from this time, on this computer's clock.", "now"),
  "notify.quiet_hours.to": A("Quiet hours to", "No notifications until this time.", "now"),
  "notify.daily_summary_at": A("Daily summary at", "The time, as HH:MM, a short summary is sent once a day.", "now"),
  "bot.name": A("Commit author name", "The name on commits of runs; without it your git name is used.", "new-runs"),
  "bot.email": A("Commit author email", "The e-mail on commits of runs; without it your git e-mail is used.", "new-runs"),
  "bot.gh_token_env": A("Bot token variable", "The name of a server variable that holds the bot's GitHub token, used as GH_TOKEN.", "new-runs"),
  "github_app.app_id": A("App ID", "The ID of the GitHub App.", "now"),
  "github_app.slug": A("App name (slug)", "The last part of https://github.com/apps/<name>.", "now"),
  "github_app.private_key_path": A("Private key file", "The .pem file of the app, readable only by the server's account.", "now"),
  "github_app.installation_id": A("Installation ID", "Only for the bot identity: runs then commit and comment as the app.", "new-runs"),
  "failure_summary.enabled": A("Failure summary", "Ask a small model for one sentence on why a run failed; off uses the rules text only.", "new-runs", "admin-sections.js"),
  "failure_summary.model": A("Failure summary model", "The model that writes the sentence, such as haiku, or ollama:<model> for a local one.", "new-runs", "admin-sections.js"),
};

export interface ItemSettingText {
  label: string;
  help: string;
  effect: SettingEffect;
  /** Every item field (the part of the key after `*.`) with the file under ui/ that edits it. */
  fields: Record<string, string>;
}

const on = (file: string, names: string[]): Record<string, string> => Object.fromEntries(names.map((n) => [n, file]));

/**
 * Lists of records (`watchers`, `providers`, `router.rules`): they count once, by their item shape. A new item field fails
 * tests/settings-inventory.test.ts until it is listed here with the module that edits it, or is an exception.
 */
export const ITEM_SETTINGS: Record<string, ItemSettingText> = {
  watchers: {
    label: "Watchers",
    help: "What each watcher follows and how it starts runs, with the variables of its flow.",
    effect: "now",
    fields: {
      ...on("watcher-form.js", ["id", "enabled", "source", "flow", "github_repo", "label", "every", "max_per_tick", "vars", "task", "branch", "exclude_labels", "max_reviews_per_day", "at", "timezone", "owner", "release_build"]),
      ...on("watcher-options.js", [
        "priority_labels", "status_labels.working", "status_labels.done", "status_labels.needs_info", "status_labels.waiting", "status_labels.failed", "status_labels.queued",
        "wait_for_dependencies", "dependency_done_labels", "precheck_flow", "auto_defaults", "remove_on_done", "comment_on_failure", "restart_on_environment_failure", "status_comment",
        "pause_while_pr_open", "one_at_a_time", "reference_repos", "reference_private_ok",
      ]),
    },
  },
  providers: {
    label: "Providers",
    help: "Where a model runs: its kind, address, key variable and default model.",
    effect: "new-runs",
    fields: on("models.js", ["kind", "base_url", "api_key_env", "default_model"]),
  },
  "router.rules": {
    label: "Routing rules",
    help: "The first rule that matches a step picks its model.",
    effect: "new-runs",
    fields: on("models.js", ["step", "flow", "min_visit", "agent", "max_risk", "model", "else"]),
  },
};

/** Walks `value` down the dotted key. */
export function settingValue(obj: unknown, key: string): unknown {
  let cur: any = obj;
  for (const part of key.split(".")) cur = cur?.[part];
  return cur;
}

/** The covered settings: the schema leaves joined with their texts. Throws when a covered leaf has no text. */
export function describeSettings(): SettingDescription[] {
  const defaults = ConfigSchema.parse({});
  return schemaLeaves()
    .filter((l) => isCovered(l.key))
    .map((l) => {
      const t = SETTING_TEXTS[l.key];
      if (!t) throw new Error(`no text for the setting ${l.key}`);
      const def = settingValue(defaults, l.key);
      return { ...l, label: t.label, help: t.help, default: def, optional: def === undefined, effect: t.effect, effectText: EFFECT_TEXT[t.effect], control: t.control ?? "generated" };
    });
}

/** The settings that are not in config.yaml: they come from the start of the server and change with a restart. */
export function startupSettings(v: { home: string; port: number; repo: string; claudeBin: string; codexBin: string; ghBin: string }): StartupSetting[] {
  const e = EFFECT_TEXT.restart;
  return [
    { key: "FACTORY_HOME", label: "Data folder", value: v.home, change: "Set FACTORY_HOME before the start.", effectText: e },
    { key: "port", label: "Port", value: v.port, change: "Start with --port.", effectText: e },
    { key: "repo", label: "Repository", value: v.repo, change: "Start with --repo, or in the folder.", effectText: e },
    { key: "FACTORY_CLAUDE_BIN", label: "Claude Code program", value: v.claudeBin, change: "Set FACTORY_CLAUDE_BIN before the start.", effectText: e },
    { key: "FACTORY_CODEX_BIN", label: "Codex program", value: v.codexBin, change: "Set FACTORY_CODEX_BIN before the start.", effectText: e },
    { key: "FACTORY_GH_BIN", label: "GitHub program", value: v.ghBin, change: "Set FACTORY_GH_BIN before the start.", effectText: e },
  ];
}
