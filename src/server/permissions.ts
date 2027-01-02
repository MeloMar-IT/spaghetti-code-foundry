import { listFlows, type FlowListing } from "../flow/load.js";
import type { User } from "../auth/users.js";
import { isRefinementFlow } from "../flow/usage.js";
import type { Flow } from "../flow/schema.js";
import { HttpError, NAME_RE } from "./http.js";
import type { ApiContext } from "./server.js";
import { CLASS_KEYS, GRANTABLE_CLASSES, INBOX_FAMILIES, type DataClass, type GrantableClass } from "./data-classes.js";
import { checkPlatformScope, checkScope } from "./workspace-scope.js";
import { PERMISSIONS, BUILT_IN_ROLES, PERMISSION_NOTES, type GrantTarget, type Permission } from "../auth/roles.js";
import { checkGrants, permissionOf } from "./role-check.js";
import { askAccess, asksInHandler, checkAccessVerdict, keptAccess, needsAccessAnswer } from "./access-check.js";

export type { DataClass };

/**
 * Who may make which API call. An admin may make every call in the table; a user only the calls marked `yes`,
 * and the calls marked `own` on runs the user started (any other run answers 404, like an unknown one). A call that is not in the table is answered with 404.
 * A GET call with `?as=<id>` from an admin with a running view is answered with the rules of that user (see view-as.ts); `GET /api/session` ignores it.
 * The routes /api/session, /api/setup and /api/set-password need no session and are not in the table.
 * /api/forgot-password (#1374) needs no session and is in the table.
 * /api/session/second-factor (#1704), the code step of a sign-in, needs no session and is not in the table.
 * /api/product-signals/… (#1799) needs no session and is in the table.
 * /api/identity/start and /api/identity/callback (#1706) and POST /api/identity/finish (#2055) need no session and are in the table; they answer 404 without an identity provider that redirects.
 * /api/scim/v2/… (#1709) needs no session (a SCIM bearer token) and is in the table.
 * /api/webhooks/… (#1751) needs no session and is in the table.
 * /api/live and /api/ready need no session either; /api/live is in the table so that the guide lists it.
 */
export type UserAccess = "yes" | "no" | "own";

export interface Rule {
  method: string;
  /** Segments after /api; `:id` matches exactly one segment. */
  path: string;
  user: UserAccess;
  /** One short line for the table in the guide. */
  note: string;
  /** How the rule is kept to the caller's workspaces (#817). */
  scope: RuleScope;
  /** The named permission the call needs (#1702); a role grants it. Set by `r()` from role-check.ts; a test fails for a rule without one. */
  permission?: Permission;
}

/**
 * How a rule is kept to workspaces (#817): `admin` (admin-only route, install-wide), `run` (names one run; `authorize()` checks the
 * run's workspace), `repo` (names a repository by id), `repo-name` (by `owner/name`), `session` (names a refinement session),
 * `list` (a list, search, count, or a repository or run named in the body or query; the handler filters), `none` (not about
 * runs, repositories or sessions of a workspace).
 */
export type RuleScope = "admin" | "run" | "repo" | "repo-name" | "session" | "list" | "none" | "fault";

/** The scope of every `yes` rule that is not a `repo`, `session` or `none` rule by its path (see scopeOfYes). */
const LIST_PATHS = new Set(["feed", "changes", "queue", "runs", "run-filters", "outcomes", "test-times", "search", "repos", "refinement", "refinement/backlog", "help/context", "help/conversations/:id/actions", "help/conversations/:id/actions/confirm", "help/conversations/:id/handoffs"]);
const NONE_PATHS = new Set(["plugins/ui","flows", "password", "me/view", "account/metrics-sharing", "account/metrics-sharing/preview", "account/mail-notifications", "account/second-factor", "account/second-factor/confirm", "account/second-factor/off", "account/second-factor/recovery-codes", "credentials", "credentials/:id", "identity/start", "identity/callback", "identity/finish", "repos/methods", "onboarding/progress"]);

function scopeOfYes(path: string): RuleScope | undefined {
  if (path === "repos/methods") return "none";
  if (path === "repos/:owner/:name") return "repo-name";
  if (path.startsWith("repos/:id")) return "repo";
  if (path.startsWith("refinement/:id") || path.startsWith("changes/:id")) return "session";
  if (LIST_PATHS.has(path)) return "list";
  if (NONE_PATHS.has(path) || path.startsWith("help/")) return "none";
  return undefined;
}

/** A rule. `scope` defaults to `admin` for `no` and `run` for `own`; a `yes` rule needs one (given, or from scopeOfYes), else it cannot be built. */
const r = (method: string, path: string, user: UserAccess, note: string, scope?: RuleScope): Rule => {
  const s = scope ?? (user === "no" ? "admin" : user === "own" ? "run" : scopeOfYes(path));
  if (s === undefined) throw new Error(`rule ${method} ${path} needs a scope`);
  const permission = permissionOf(method, path);
  return { method, path, user, note, scope: s, ...(permission ? { permission } : {}) };
};

export const RULES: Rule[] = [
  r("GET", "info", "no", "server settings and today's cost"),
  r("GET", "config", "no", "read the settings from `config.yaml`; the `X-Config-Version` header names this version of the file. The Slack webhook is not returned: `notify.slack_webhook_set` says whether one is set. `plugins`, `services` and `connectors` are not returned"),
  r("GET", "connectors", "no", "the approved MCP connectors in `config.yaml` as the file is now (#1738, #1780): id, title, transport (`stdio`: the command and the number of arguments, never their values; `http`: the address without its path; `plugin`: the plugin's label), hosts, the tools with `read` or `write`, and the name of the stored credential, never a secret; `applied` says whether new runs use this list yet (after a restart or a settings save; runs already started keep theirs); a file that is not valid gives 409 and its problems; nothing is connected yet"),
  r("GET", "plugins", "no", "the plugins loaded at server start, in order (label, module, version, kind, the plugin API version it declared and what each registered, and the settings, secret names and hosts it declared), and plugin problems; never their options or a secret value"),
  r("GET", "plugins/ui", "yes", "the pages and menu items that plugins added and your role may see (`pages`: plugin, id, title, module address, roles; `menu`: plugin, page, label); never a folder, a file path or a plugin option. With `?as=` the role of the viewed user"),
  r("PUT", "config", "no", "change the settings (not `plugins`, `services`, `connectors`, `github_enterprise` or `code_platform_hosts`: a body with one of these keys is refused with 400, they are set in `config.yaml` only). With an `X-Config-Version` header from a read, a stale version is refused with 409 (reload first); the answer carries the new version. Without the header nothing is checked. A `notify.slack_webhook` left out keeps the stored webhook; `null` removes it; a string sets it. A broken `config.yaml` answers 400 with the line number. A refused save answers 400 and lists its problems as `issues` (`path`, `message`; at most 50) next to `error`. A save whose folder flush failed answers 200 with `save_warning` (the file is replaced, but may not survive a power cut). A `config.yaml` that is a link to a missing file answers 400 and is left as it is. Optional `?reason=` (at most 200 characters) is kept with the backup of the change"),
  r("GET", "settings", "no", "the description of the settings (label, help, kind, range, default, when a change takes effect) and the start-up settings with their values; no secret"),
  r("POST", "settings/reset", "no", "remove one described setting from `config.yaml` so it takes its default (a parent left empty goes too; comments above it stay). With an `X-Config-Version` header a stale version is refused with 409; the answer carries the new version and `removed`, and a `warning` when the folder flush failed; optional `?reason=`, kept with the backup of the change"),
  r("GET", "settings/backups", "no", "the backups of settings changes, newest first (`limit`): who, when, why, the changed settings (never a secret) and whether each can be undone"),
  r("POST", "settings/backups/:id/undo", "no", "undo one settings change, with the checks of `PUT config` (409 when a setting of it changed since, it was undone already, or its values were left out because of a secret; 404 for an unknown id); optional `?reason=`; audited"),
  r("GET", "restart", "no", "which saved settings need a restart, whether the server can restart itself, and whether a restart waits (why, since when, active runs)"),
  r("POST", "restart", "no", "restart when no story is running: no new runs start until the active runs are done, and the watchers keep running (only a move of the data folder stops them); only when the server runs under the supervisor; writes an audit line"),
  r("DELETE", "restart", "no", "cancel a restart asked for after a settings change: runs and watchers start again; writes an audit line"),
  r("GET", "watchers", "no", "list the watchers"),
  r("POST", "watchers/:id/tick", "no", "run a watcher now"),
  r("POST", "watchers/:id/pause", "no", "pause a watcher of a repository, as Disable on the Watchers page: it checks nothing and starts no new run; runs that are going on go on; answers its id, repository, `enabled` and state; a watcher in `config.yaml` answers 409; optional `?reason=`; writes an audit line"),
  r("POST", "watchers/:id/resume", "no", "resume a paused watcher of a repository, as Enable; answers as pause; writes an audit line"),
  r("GET", "governor", "no", "the load governor for the Overview page: the runs at once now and the caps that hold with their reasons, the free cores, the load of other programs with the top 5 programs by name, the Foundry's own load, and the changes of the cap in the last 24 hours; admins only, as it names programs"),
  r("GET", "busy", "no", "busy mode (\"I'm using this machine\"): whether it holds, the switch set by hand (since, until) and the program of `governor.busy_apps` that is running"),
  r("POST", "busy", "no", "switch busy mode on: at most `governor.busy_runs` runs at once and new run processes start at background priority; `hours` (above 0, at most 24) sets an end, without it busy mode stays on until it is switched off"),
  r("DELETE", "busy", "no", "switch busy mode off; busy mode that comes from a running program of `governor.busy_apps` stays until the program ends"),
  r("GET", "monitor", "no", "whether the monitor makes bug stories (on, off, quiet after a restart, or stopped by the circuit breaker), when it last checked, how many stories it made today, its findings with their states, its detectors and its mutes, and the monitor's settings with their ranges, defaults, values and whether config.yaml states them"),
  r("GET", "monitor/findings/:id", "no", "the evidence, bug stories and runs of one finding of the monitor"),
  r("GET", "monitor/trends", "no", "the trends of the monitor over the last `days` (1 to 30, default 7): per flow and step the failed share and median time against the days before, the outcome of each setting change of the last 30 days, and how many findings are open and wait for you; read-only"),
  r("POST", "monitor/story", "no", "make the bug story of one finding of the monitor now (the waiting rules do not apply; the off switch, mutes and the two tries do)"),
  r("POST", "monitor/off", "no", "stop the monitor from making bug stories"),
  r("POST", "monitor/on", "no", "let the monitor make bug stories again"),
  r("POST", "monitor/mutes", "no", "mute one detector or one finding of the monitor, with a reason, for a time or for good"),
  r("DELETE", "monitor/mutes/:id", "no", "end a mute"),
  r("POST", "monitor/retry", "no", "let the monitor try again for a finding that waits for a person (two bug stories did not fix it)"),
  r("POST", "clean", "no", "clean up old runs"),
  r("GET", "providers", "no", "agent providers"),
  r("GET", "agent-roles", "no", "the coder and the reviewer: the Foundry setting, what is in effect, and the choices with whether each is installed, signed in and reachable; `warning` when both roles use the same agent"),
  r("PUT", "agent-roles", "no", "set `coder` and/or `reviewer` (a model such as `sonnet` or `codex`; `null` puts the default back; a key left out is kept); a choice that is not ready is refused (400 with `issues`), the same agent for both saves with a `warning`; a stale X-Config-Version is refused (409); writes an audit line; optional `?reason=`, kept with the backup of the change"),
  r("GET", "onboarding/progress", "yes", "where this account is in the Get started guide: `{ step, answers, at }`, or `{ step: null, answers: {} }` when nothing is saved; only your own account"),
  r("PUT", "onboarding/progress", "yes", "save where this account is in the Get started guide (`step`: one of the guide's steps; optional `answers`: an object of at most 20 keys, each a lowercase name, at most 16384 bytes as JSON and nested at most 8 deep); the guide's own answers are checked too (`starter`, `about` with `who` and `what`, `name`, `style`, `where`: `local` or `github`; length limits, no control characters); a bad body answers 400 without the value, answers that are too large 413; replaces the saved entry, but `repoId` (the made project) and `making` (a project being made) are only set by the server and stay as stored; only your own account"),
  r("DELETE", "onboarding/progress", "yes", "clear where this account is in the Get started guide; answers 200 also when nothing is saved; only your own account"),
  r("POST", "onboarding/sign-in", "no", "start the sign-in of Claude Code (`claude auth login`) or Codex (`codex login`) on the computer that runs the Foundry (`tool`: `claude` or `codex`); its window opens there; fixed arguments, no shell, closed stdin, a 5-minute limit, one at a time per tool, stopped when the server stops; answers `started`, `done`, `missing` or `failed` in plain words, never the tool's output; admins only, as it runs on the server machine"),
  r("GET", "onboarding/agents", "no", "the answers about Claude Code and Codex (which tools, which plan, how to share, how busy), the settings they give, the current values of those six settings, the ones kept because an admin set them by hand, and a summary in plain words; admins only"),
  r("PUT", "onboarding/agents", "no", "save the answers (`answers`) and write the settings they give to `config.yaml` (`concurrency`, `governor.usage_percent`, `governor.priority`, `default_model`, `router.fallback`, `router.rules`); a setting an admin set by hand is kept and listed in `kept` unless `replace` names it; the same answers again change nothing; bad answers answer 400; with an `X-Config-Version` header a stale version is refused with 409; optional `?reason=`, kept with the backup of the change; admins only"),
  r("GET", "starters", "no", "the starters you can make a project from (`id`, `title`, `description`, `needs`, `source`: `built-in` or `own`) and the broken own ones (`id`, `source`, `problem`); never a folder path; admins only; an invited Simple account asks its admin (#823)"),
  r("POST", "starters/:id/project", "no", "make a new project from a starter (`name`, optional `parent`, an existing absolute folder outside the data folder): a git folder with `main` and `develop`, connected as a local repository with the starter's test command and tested; answers 201 with `repo` and `connection`; with `guide: true` one project is made per account and recorded in the guide answers once it is complete: a repeat answers 200 with `existing: true` and the same id, 409 when the guide was started again meanwhile, a progress file that cannot be used answers a fixed 500; 409 when the folder exists or the starter is broken, 404 for an unknown or hidden starter; any failure removes what it made; writes the audit line `repo-add`; with `guide: true` the project gets the Simple daily cap (`simple_project_daily_budget_usd`, at most 1,000,000) as its own; admins only; an invited Simple account asks its admin (#823)"),  r("POST", "onboarding/test-call", "no", "one tiny call through Claude Code (`haiku`) or Codex (its default model, low effort) (`tool`): no tools, no personal hooks or setup, a fixed prompt; answers `ok`, `missing`, `signed-out` or `failed` with a plain explanation, never the tool's output; admins only"),
  r("GET", "setup-check", "no","the setup check: whether git, Claude Code, Codex and their sign-ins (and with `need=node` Node.js) are ready on this computer, in plain words with a command or link to fix each; runs only fixed version, help and sign-in checks; admins only, as it describes the server machine"),
  r("POST", "providers/test", "no", "test a provider"),
  r("GET", "evals", "no", "eval reports"),
  r("GET", "stats", "no", "statistics"),
  r("GET", "flows", "yes", "list flows (a user sees the published flows only; an admin gets that list with `?published=1`)"),
  r("GET", "flows/:name", "no", "read a flow"),
  r("PUT", "flows/:name", "no", "save a flow"),
  r("DELETE", "flows/:name", "no", "delete a flow"),
  r("GET", "promotions", "no", "whether each component (`?kind=` and `?id=` narrow the list; `id` needs `kind`) is promoted, can be promoted or is blocked: its kind, id, version and hash, the promotion record (report ids and hashes) or the blocking suites with what to do; no report content"),
  r("POST", "promotions", "no", "promote one component (`kind`, `id`, `reportId` of a passing safety report) and write its record; a component that is blocked answers 409 with the `blocking` list and writes nothing; writes an audit line"),
  r("GET", "blocks", "no", "list blocks"),
  r("PUT", "blocks/:id", "no", "save a block"),
  r("DELETE", "blocks/:id", "no", "delete a block"),
  r("POST", "validate", "no", "check a flow; answers `{ ok, flow, warnings }` (`warnings` is `[{ path, message }]`: things that still run but look wrong) or `{ ok: false, error, issues }` (`issues` is `[{ path, message }]`, empty for a YAML syntax error)"),
  r("POST", "generate", "no", "write a flow with AI"),
  r("GET", "queue", "yes", "the queue (a user sees their own queued runs and how many are ahead)"),
  r("GET", "runs", "yes", "list runs that are not archived (a user sees their own); `?archived=1` lists the archived ones; `q`, `repo`, `flow`, `status` and `since` narrow the list before the 200-run cap"),
  r("GET", "run-owners", "no", "the accounts that have runs, for the owner filter"),
  r("GET", "run-filters", "yes", "the repositories and flows of the runs you can see, for the filter menus"),
  r("GET", "outcomes", "yes", "the outcome measures of the runs you can see over the last `days` (1 to 90, default 30), with optional `repo` and `flow`, and for an admin `model` (`agent:provider:model`) and `policy` (`id@version`); a user sees no cost, no returning users and no model or policy values"),
  r("GET", "reliability", "no", "the reliability targets over 7 and 30 days: for each of stories done without help, release installed in time, develop and main not red, fault found in time and the server answering, its objective, its value, the good and bad events (or minutes), the error budget (allowed, used, left) and whether it is met, with the definition and what is left out; read-only"),
  r("GET", "reliability/rounds", "no", "the send-back rounds per story run at the start and over the last 14 days, with Rework after delivery, and the weekly proposals for the top cause with their rounds before and after; read-only"),
  r("GET", "reliability/week","no", "the weekly reliability report of this week (made on Monday and kept): each target over the last 7 days against the 7 days before, the incidents of the week with their postmortems and gap stories, the stories built for reliability, the slowest and most failing tests and the cost of a finished story, with the report as short `lines`; read-only"),
  r("POST", "reliability/override", "no", "an admin sets the error budget override of one repository: `repo` (owner/name) and `hours` (0 to 168; 0 clears it); for that time the normal order of stories holds although a reliability target has used its error budget; one `budget-override` audit line says who, which repository and until when"),
  r("GET", "test-times", "yes", "the slowest test files of the last 7 days per repository of the runs you can see: the median and latest time of each file from the runs' `test-times.json`, and whether it got slower (latest more than 2 × the median, from at least 3 runs); the 10 slowest files and every other file that got slower"),
  r("GET", "autonomy", "no", "the autonomy level of every repository and flow and its promotion gate: whether it has earned the next level, with the checks evidence completeness, eval pass rate, policy conformance, operational SLOs and approval (pending), any waiting promotion request with its token, who asked and who may approve it, the level of the newest run, and the accountable owner; read-only, changes nothing"),
  r("GET", "autonomy/history", "no", "the changes of the autonomy levels, newest first: every audit line whose action starts with `autonomy-` (at most 500, with `more` when older ones exist); `?target=repos:<id>` or `?target=flows:<name>` reads one component; read-only"),
  r("POST", "autonomy/promote", "no", "ask for one autonomy level more for a repository or flow (`kind` `repos` or `flows`, `id`, `to`, `reason` of 1 to 200 characters); `to` must be one level above the current one and the promotion gate must pass (else 409 with `gate`); the answer carries the request `token`; writes an audit line"),
  r("POST", "autonomy/approve", "no", "carry out a waiting promotion request (`kind`, `id`, `to`, `token`); only the accountable owner may approve, and a move to `guarded-write` or `delivery-handoff` needs an approver who did not ask (unless there is one active admin); the level and the gate are checked again, and a request that no longer fits expires (409); writes an audit line"),
  r("POST", "autonomy/demote", "no", "lower an autonomy level at once (`kind`, `id`, `to`, `reason`); any admin, no gate; the component can go up again only through promote and approve; writes an audit line"),
  r("POST", "runs", "yes", "start a run (a user: a published flow and own repositories; an admin with `likeUser: true` follows the same rules; a release-build flow: a user may build only the repository's default branch (its `mainBranch` setting, else `main`), also when the published flow fixes the ref)"),
  r("GET", "runs/:id", "own", "read a run (a user: without costs and setup)"),
  r("GET", "runs/:id/issue-limit", "no", "the spending limit of the run's issue: what the issue, its split parts and retries cost, the default, the override and the limit in effect"),
  r("PUT", "runs/:id/issue-limit", "no", "set (`limitUsd` above 0) or clear (`null`) the spending limit of the run's issue and its split parts; writes an audit line"),
  r("POST", "runs/:id/cancel", "own", "cancel a run that runs, is queued, waits or is stopped"),
  r("POST", "runs/:id/not-now", "own", "put aside a run that failed (\"Not now\" in the Simple view) until it fails again; 409 when it did not fail; kept in the same store as Your turn dismissals"),
  r("POST", "runs/:id/archive", "own", "archive a finished run: it leaves the list of runs (`GET /api/runs?archived=1` lists the archived ones); nothing is deleted"),
  r("POST", "runs/:id/unarchive", "own", "take a run out of the archive again"),
  r("POST", "runs/:id/resume", "own", "resume a run (an architect run: ask again from its refinement session); 409 when its issue is closed on GitHub (see \"A run of a closed issue\" in chapter 3)"),
  r("POST", "runs/:id/answer", "own", "answer the questions a run stopped with; the run continues with the answer"),
  r("POST", "runs/:id/approve", "own", "approve a run, with a note; 409 for a closed issue, as for resume"),
  r("POST", "runs/:id/reject", "own", "reject a run, with a note; 409 for a closed issue, as for resume"),
  r("POST", "runs/:id/checks/add", "own", "add a check of your own to a change that waits for your check (`try`, `expect`, at most 300 characters each, `rev` optional); it is kept for the next round; 400 for an empty part, 409 when the run does not wait, is queued or moved on, the checks changed since `rev`, or it has 4 checks of your own"),
  r("POST", "runs/:id/checks", "own", "mark a check of a change that waits for your check (`check`: the id of a check from the plan, `mark`: `works`, `not-quite`, or `null` to take the mark back, `rev`: the `checksRev` you read, optional); the marks are kept with the run and shown again on its page; 400 for an unknown check or mark, 409 when the run does not wait, is queued or moved on, or the checks changed since `rev`"),
  r("GET", "runs/:id/events", "own", "follow a run live (a user: without costs and setup)"),
  r("GET", "runs/:id/diff", "own", "the changes of a run"),
  r("GET", "runs/:id/evidence", "own", "the evidence of a run: its manifest, whether it still verifies, and the hashes of the files it names (never their content; a user: without models, policy rules, pack hashes and account ids; `policyDecisions` holds the grouped policy decisions of the run); `state` is `not_available` for a run without a manifest"),
  r("GET", "runs/:id/context", "own", "the context sources of a run and the ones left out, each with a status and a next action (never source text; a user: no address, id or owners for any entry, and only kind, classification, selection and freshness for confidential and restricted sources); `state` is `absent` for a run without a bundle"),
  r("GET", "runs/:id/security-gate", "own", "the findings the security gate of the run blocks now (`findings`: fingerprint, tool, rule, file, line, level, message; never code), which of them are accepted (`accepted`: when, the reason, the commit, `byYou`; an admin also `by`), `openCount`, `more` (findings beyond the 5,000 the gate lists), `canAccept` and `state`: `none`, `blocked` or `unreadable`"),
  r("POST", "runs/:id/security-gate/accept", "own", "accept one finding that blocks the security gate (`fingerprint`, `commit`: the head the gate judged, `reason`: 1–500 characters, one line, no secret); the acceptance is kept with the run (who, when, why) and counts only while the finding's fingerprint is unchanged; resume the run to run the gate again; 400 for a bad body, 409 when the run is running, queued, held or archived, the gate judged another commit, the finding is not listed or already accepted, or the run's state is being written; writes an audit line; never for a service account"),
  r("GET", "runs/:id/security-report", "own", "the security report of a release-build run (#1725): `state` is `none`, `ready` or `unreadable`; `report` lists the stories of the release, their security gates, the findings the gates printed and the acceptances (when, the reason, `byYou`; an admin also `by`), and what evidence is missing"),
  r("GET", "runs/:id/test-times", "own", "the slowest test files (at most 10) of the run's last test step, from test-times.json, with the suite total and, when the files were sized, `sizes`: files, tests and time per size (small, medium, large); badly formed entries are left out and counted in `dropped`; `state` is `absent` for a run without the file"),
  r("GET", "runs/:id/environments", "own", "whether the run's change is in each environment of its repository: the run's commit (the newest `COMMIT:` of push_develop or `MAIN:` of hotfix_done) and per environment `deployed` true, false or null with a fixed reason; the deployed commit is read as for `GET /api/repos/:id/environments` with the run owner's record, and the check is made in the local copy of that record's credential; an empty list when the run's owner has no record of the repository"),
  r("GET", "runs/:id/transcript/:n", "no", "the transcript of a step"),
  r("GET", "next", "no", "what happens next, for all runs"),
  r("GET", "health", "no", "server health, with the package version (`package`)"),
  r("GET", "live", "yes", "liveness check of a container (`scf live` calls it): needs no session, answers only `{\"ok\":true}`; a service token is refused", "none"),
  r("GET", "identity/start", "yes", "start an identity provider sign-in (#1706): needs no session; 404 without a provider that redirects; 503 when the provider fails; a service token is refused", "none"),
  r("GET", "identity/callback", "yes", "finish an identity provider sign-in (#1706): the provider sends the browser back here; needs no session; 404 without a provider that redirects; 503 when the provider fails; a service token is refused", "none"),
  r("POST", "identity/finish", "yes", "take the sign-in answer that the identity provider's site posts (#2055): needs no session and is open to a POST from another site; only application/x-www-form-urlencoded, at most 64 KiB and 20 fields (413, 415); 303 to the provider's location; 404 without a provider that takes posted answers; 503 when the provider fails; a service token is refused", "none"),
  r("POST", "forgot-password", "yes", "ask for a one-time set-password link by e-mail (`email`): needs no session, answers the same text for every address, sends only to an active local account with a password; 429 after too many tries; 503 with retry-after when too many reset mails are being sent or the server is stopping; 404 when e-mail or the public address is not set up; a service token is refused", "none"),
  r("POST", "product-signals/:owner/:name", "yes", "a product's signed alert for the repository `owner/name` (#1799): needs no session; JSON with `title` (and optional `text`, `stack`), or a health result `{ \"kind\": \"health\", \"ok\": false }` (#1806; a failed one is noted, `ok: true` stores nothing; 200 `{ ok, health }`), and the header `X-Signature: sha256=<hex>`, the HMAC-SHA256 of the body with the token the repository's `product_signals` setting names; 200 `{ ok, id, count, created }`; 400 for a body that is not an object with a `title`; 401 for a bad or missing signature or a repository without the setting (one text for all); 413 over 64 KB; 415 not JSON; 429 over 60 calls a minute; 503 when the secret or the data folder cannot be used; 507 when the fault record is full (a new fault is refused, known faults still count); a service token is refused. A request without `X-Signature` to a repository with a `fault_source` (#1801) goes to the plugin that supplies the source: it checks its own signature (for Sentry `Sentry-Hook-Signature`), up to 256 KB; 200 `{ ok, id, count, created }`, or `{ ok, ignored }` for an event that is not a fault; `{ ok, id, resolved: true, noted }` for a resolved report (#1802; `noted` is false when it was noted before); 401 as above; 400 for a body that is not a usable report; 503 when the plugin is missing, slow or fails, or the fault record cannot be read for a resolved report", "none"),
  r("GET", "scim/v2/Users", "yes","SCIM 2.0 (#1709): list the accounts the directory manages (`filter=userName eq \"…\"` or `externalId eq`, `startIndex`, `count`); needs no session, a SCIM bearer token (`scf_scim_…`, made by `scf user scim token`) and HTTPS (or this computer); 401 for a missing or wrong token or when SCIM is not set up; a service token is refused", "none"),
  r("POST", "scim/v2/Users", "yes","SCIM: create an identity-provider account (`externalId` is the provider's account id, a UUID; `userName`, `displayName`, `active`); 201; 409 when the id, the user name or the e-mail is taken; needs a SCIM bearer token and HTTPS", "none"),
  r("GET", "scim/v2/Users/:id", "yes","SCIM: one managed account; 404 for any other, also a local account; needs a SCIM bearer token", "none"),
  r("PUT", "scim/v2/Users/:id", "yes","SCIM: replace a managed account (`userName`, name, `active`); `active: false` blocks it at once (sessions end, running work stops); 404 for a local account; needs a SCIM bearer token", "none"),
  r("PATCH", "scim/v2/Users/:id", "yes","SCIM: change a managed account with PatchOp (`active`, `userName`, `displayName`, `name.*`); `active: false` blocks it at once; `active: true` unblocks only an account the directory blocked; needs a SCIM bearer token", "none"),
  r("DELETE", "scim/v2/Users/:id", "yes","SCIM: block a managed account at once (sessions end, running work stops) and remove its directory link; the account record stays; 204; needs a SCIM bearer token", "none"),
  r("GET", "scim/v2/Groups", "yes","SCIM: list the directory's groups (`filter=displayName eq \"…\"` or `externalId eq`, `startIndex`, `count`, `excludedAttributes=members`); their names count for the group mapping of the identity provider; needs a SCIM bearer token", "none"),
  r("POST", "scim/v2/Groups", "yes","SCIM: create a group (`displayName`, `members`: managed accounts); 201; 409 for a name in use; 400 `full` when the members of all groups pass 50,000; needs a SCIM bearer token", "none"),
  r("GET", "scim/v2/Groups/:id", "yes","SCIM: one group with its members; needs a SCIM bearer token", "none"),
  r("PUT", "scim/v2/Groups/:id", "yes","SCIM: replace a group's name and members; needs a SCIM bearer token", "none"),
  r("PATCH", "scim/v2/Groups/:id", "yes","SCIM: change a group with PatchOp (add, remove or replace `members`; replace `displayName`); needs a SCIM bearer token", "none"),
  r("DELETE", "scim/v2/Groups/:id", "yes","SCIM: delete a group; 204; needs a SCIM bearer token", "none"),
  r("POST", "webhooks/:id", "yes", "a signed call that starts the check of a watcher at once (#1751): needs no session; the headers `X-Foundry-Delivery` (1–100 characters of A–Z, a–z, 0–9, `.`, `_`, `-`), `X-Foundry-Timestamp` (Unix seconds) and `X-Foundry-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<delivery>.<body>` with the webhook's secret; the body is empty, `{}` or `{ \"ticket\": \"<issue number>\" }` (an issues watcher only; the check looks at that issue through its normal gates); 202 `{ ok, watcher, check, ticket? }`; 400 for a bad body or a ticket the watcher does not take; 401 for a bad or missing signature, an unknown webhook, or a timestamp more than 300 s old or 60 s ahead (one text for the signature cases); 409 for a delivery received already, a watcher that is gone or not running (the delivery id is not used up); 413 over 16 KiB; 415 not JSON; 429 over 60 calls a minute; 503 when the secret cannot be read or too many deliveries are kept; a service token is refused", "none"),
  r("GET", "board", "no", "the board of all work"),
  r("GET", "search", "yes", "find runs, repositories, refinement sessions and flows by text or id (a user: their own and the flows they can start; an admin: all accounts and the board's issues)"),
  r("GET", "since", "no", "what changed since a time"),
  r("GET", "feed", "yes", "what changed since `since` (the `seq` of your last answer): `{ seq, changes: [{ kind, id, at }] }` with the kinds `turn` (a Your turn item), `run`, `repo` and `change` (a change request), never any detail; `wait` (0 to 30 seconds) holds the call until a change you may read is recorded; `reset: true` when `since` is missing or older than what is kept (changes younger than 24 hours and the newest 10,000 are kept, within a hard cap of 20,000); only what you may read, and a service account only the kinds whose read route is in its scope; read the details through their own routes"),
  r("GET", "notices", "no", "the notices the Mac shows, for programs: `{ seq, notices: [{ seq, kind, at, title, text, key, runId, link }] }` after `since` (the `seq` of your last answer); one notice per Your turn item (`turn`), per run that succeeded (`done`, when success notices are on) per daily summary (`summary`), each time a repository's error budget is spent (`budget`) and when a run an administrator watches in Ask Foundry ends (`watch`), with the text the Mac shows and a link that uses the public address when it is set; `wait` (0 to 30 seconds) holds the call until a notice is recorded; `reset: true` when `since` is missing or older than what is kept (7 days); known secret values are redacted; admin only, or a service account whose scope has `GET notices` or `class:inbox`; refused (403) to a service account while a repository is closed to service accounts"),
  r("GET", "your-turn", "no", "what waits for you"),
  r("POST", "your-turn/dismiss", "no", "dismiss an item"),
  r("POST", "your-turn/restore", "no", "restore dismissed items; with `{ \"key\": \"…\" }` only that item"),
  r("GET", "your-turn/detail", "yes", "the questions, plan or split of an item; a user: only an item of a project they own whose watcher does not use the server's own GitHub login (any other item: 404, as for an unknown one)", "list"),
  r("POST", "your-turn/act", "yes", "answer, approve, reject or retry an item, as a comment on the issue (on a local project: on the story, with no GitHub call); retry of a closed issue is 409, as for resume; a user: only on an item of a project they own, not with the server's own GitHub login (any other item: 404), and the answer is that of `your-turn/mine`", "list"),
  r("POST", "your-turn/change", "yes", "the one-off repository change that a question of an item names (`key`, `stamp`, `digest`): without `shown`, the commands, the branch and the files they change in a fresh clone; with the `shown` of that answer, exactly that is committed, pushed (only the develop branch or a feature branch, never forced) and the question is answered. Only the owner of the repository's watcher may do it (an admin gets no exception; for a watcher of config.yaml, an admin); the repository's autonomy level must allow a push; writes an audit line; any other item: 404", "list"),
  r("GET", "your-turn/mine", "yes", "the items you may answer, approve or retry: `{ items: [{ key, kind, runId?, campaign?, acts }] }` with opaque keys (a user: only items of projects they own, not with the server's own GitHub login, and the campaigns they own that wait for approval, with `campaign` set and no acts; an admin: all); no repository name and no comment text", "list"),
  r("GET", "clarity", "no", "how long items waited for you; `missedNow` (items missing from Your turn now) and `missedRecent` (times something was missing in the last 30 days); `countSince` (the day the count started, only when it is less than 30 days old). The old `missed` total is no longer returned"),
  r("POST", "password", "yes", "change your own password (the other sessions of the account end)"),
  r("GET", "me/view", "yes", "your view (Simple, Advanced or Admin) and the views your role may choose; without a choice an admin gets Admin and a user Advanced; also the contact text of the Help page (`helpContact`, empty when not set)"),
  r("PUT", "me/view", "yes", "choose your view (`view`: `simple`, `advanced` or `admin`); it is kept for your account and used at the next sign-in on any device; a view your role may not use is refused with 403. The view changes only what the display shows, never what the server allows"),
  r("GET", "account/metrics-sharing", "yes", "your own answer to \"may the metrics of your runs be shared?\": `allowed` (whether an admin allows sharing), `answer` (`unasked`, `yes` or `no`) and `changed` (when it last changed, or null); only your own account, also for an admin; a call with `as=` (a preview of another account) is refused with 403"),
  r("PUT", "account/metrics-sharing", "yes", "set your own sharing answer (`answer`: `yes` or `no`) and write an audit line; the same answer again changes nothing; refused with 409 while an admin does not allow sharing, and with 403 for a call with `as=`; there is no way to set the answer of another account"),
  r("GET", "account/mail-notifications", "yes", "your own e-mail switches (#1375): `available` (e-mail is set up and your account has a real address), `needs` (mail when a run of yours needs you) and `done` (mail when a run of yours finishes); only your own account, also for an admin; a call with `as=` is refused with 403"),
  r("PUT", "account/mail-notifications", "yes", "set your own e-mail switches (`needs` and/or `done`, true or false); refused with 409 while e-mail is not set up or your account has no real address, and with 403 for a call with `as=`; there is no way to set the switches of another account"),
  r("GET", "account/second-factor", "yes", "your own second factor (#1704): `available` (false for an account that signs in through the identity provider), `on`, `recoveryLeft` and `required`; never the key; only your own account, also for an admin; a call with `as=` is refused with 403"),
  r("POST", "account/second-factor", "yes", "start turning on the one-time code of an authenticator app: the answer has the new key (`secret`) and its `uri`, shown once; a new start gives a new key; refused with 409 when it is on already, and with 403 for a call with `as=`"),
  r("POST", "account/second-factor/confirm", "yes", "finish the set-up with a code (`code`) from the app: the answer has ten recovery codes, shown once; audited; a wrong code or an old set-up is a 400"),
  r("POST", "account/second-factor/off", "yes", "turn the second factor off with a right code (`code`); audited; a wrong code counts like a wrong password and is a 403; refused with 409 while an admin requires a second factor"),
  r("POST", "account/second-factor/recovery-codes", "yes", "replace all recovery codes: the answer has ten new codes, shown once; audited; refused with 409 when the second factor is off"),
  r("GET", "account/metrics-sharing/preview", "yes", "what the shared metrics would send and what was sent last: `next` (the day and the report of the next push) and `last` (time, day and the receiver's answer, or null before any send); a user gets a report of their own runs only and no body of the last report, an admin the install's report and the last report; the install id is always zeros; a call with `as=` is refused with 403"),
  r("GET", "credentials", "yes", "your stored credentials"),
  r("POST", "credentials", "yes", "store a credential"),
  r("DELETE", "credentials/:id", "yes", "remove a credential"),
  r("GET", "users", "no", "list the accounts"),
  r("GET", "users/limits", "no", "the default limits for all accounts and the overrides per account (all three are enforced)"),
  r("PUT", "users/limits", "no", "set or clear the default limits: runs at the same time, runs per day, daily budget in USD (null clears one)"),
  r("POST", "users", "no", "add an account without a password; the answer has its one-time set-password token; optional `view` (`simple`, `advanced`, `admin`, open to the role): a Simple account opens the Get started guide after its first password"),
  r("PUT", "users/second-factor-required", "no", "require a second factor (`required`: true or false) for every local account that signs in with a password (#1704); audited as a settings change"),
  r("DELETE", "users/:id/second-factor", "no", "take the second factor of a person away (a lost phone); audited; the sessions stay; 409 when there is none"),
  r("PUT", "users/:id", "no", "change the name, e-mail or role of an account"),
  r("PUT", "users/:id/limits", "no", "set or clear the limits of one account; a cleared one follows the default again"),
  r("POST", "users/:id/block", "no", "block an account, end its sessions and cancel its queued jobs"),
  r("POST", "users/:id/unblock", "no", "unblock an account"),
  r("POST", "users/:id/link", "no", "a new set-password token for an account without a password"),
  r("POST", "users/:id/reset", "no", "take the password of an account away, end its sessions and give a one-time set-password token"),
  r("POST", "users/:id/unlock", "no", "remove the lock after too many wrong tries (a short wait for the address can remain)"),
  r("GET", "users/:id/app-repos", "no", "the repositories an account may connect through the GitHub App"),
  r("PUT", "users/:id/app-repos", "no", "set the repositories an account may connect through the GitHub App (`owner/name` or `owner/*`); an empty list allows none"),
  r("PUT", "users/:id/ai-account", "no", "choose the shared AI account of one account for its Claude steps (`claude`) and its Codex steps (`codex`); `null` or an empty text means the owner's setup, a field left out stays; audited"),
  r("DELETE", "users/:id", "no", "delete an account with its sessions, repositories, refinement sessions, Ask Foundry conversations and stored credentials"),
  r("GET", "roles", "no", "the permissions, the built-in roles (`admin`, `user`) and the custom roles with their permissions, and the grants of each account that has any"),
  r("POST", "roles", "no", "make a custom role (`name`: lowercase letters, digits and dashes, at most 40; `permissions`: a list of permission names, may be empty); `admin` and `user` are built in (409); an existing name answers 409; answers 201; writes the audit line `role-create`"),
  r("PUT", "roles/:name", "no", "replace the permissions of a custom role (`permissions`); a built-in role answers 409, an unknown name 404; a change that changes nothing writes nothing; writes the audit line `role-change`"),
  r("DELETE", "roles/:name", "no", "delete a custom role; 409 for a built-in role and for a role that is still granted to an account (take the grants away first); writes the audit line `role-delete`"),
  r("PUT", "users/:id/grants", "no", "set the roles of one person for a workspace or a repository (`grants`: a list of at most 20 like `{\"role\":\"reader\",\"workspace\":\"default\"}` or `{\"role\":\"reader\",\"repo\":\"<repository id>\"}`; `[]` takes them all away); a grant only narrows what the account's role gives; 409 for an admin or a service account; a change that changes nothing writes nothing; writes the audit line `grant-change`"),
  r("GET", "users/platform-logins", "no", "the GitHub login linked to each account that has one (`logins`: id, name, login, and `from`: `admin` or `provider`); used by `platform_access.enabled`; never grantable"),
  r("GET", "users/jira-accounts", "no", "the Jira account id mapped to each person account that has one (`accounts`: id, name, accountId); never grantable"),
  r("PUT", "users/:id/jira-account", "no", "map a Jira account id to a person account (`accountId`: a Jira account id, or `null` to remove it; no other key); 400 for a bad id or body, 404 for an unknown account, 409 for a service account or an id mapped to another account; the same value writes nothing (`changed: false`); writes the audit line `edit`"),
  r("GET", "users/linear-users", "no", "the Linear user id mapped to each person account that has one (`users`: id, name, linearUserId); never grantable"),
  r("PUT", "users/:id/linear-user", "no", "map a Linear user id to a person account (`linearUserId`: a Linear user id, or `null` to remove it; no other key); 400 for a bad id or body, 404 for an unknown account, 409 for a service account or an id mapped to another account; the same value writes nothing (`changed: false`); writes the audit line `edit`"),
  r("PUT", "users/:id/platform-login", "no", "link a GitHub login to an account (`login`: a GitHub login, or `null` to remove the link; no other key); 404 for an unknown account, 409 for a provider account (its login comes from the identity provider) or while an earlier change waits for its audit line, 400 for a bad login; the same value writes nothing; writes the audit line `platform-login-change` with the account id and `set`, `changed` or `removed`, never the login; the login is not in the answer"),
  r("GET", "service-accounts", "no", "list the service accounts (accounts for programs) with their scope, token state and last use, the person each acts for (`actsFor`, `actsForName`, `actsForProblem`), the routes a scope may hold (`grantable`) and the person accounts it may act for (`people`); never a token"),
  r("POST", "service-accounts", "no", "add a service account (`name`, `scope`: rule keys such as `GET runs`, `actsFor`: the id of a person whose work it sees and answers); no password, no browser session; the answer has the token, shown once; a scope with a route that can never be granted (credentials, AI accounts, users, settings, autonomy, self-update, plugins, the audit export) is refused with 400"),
  r("PUT", "service-accounts/:id", "no", "change the name, scope or `actsFor` of a service account (same checks as when it is added; `actsFor: null` clears it)"),
  r("POST", "service-accounts/:id/rotate", "no", "give a service account a new token; the old one stops at once; the answer has the new token, shown once"),
  r("POST", "service-accounts/:id/revoke", "no", "revoke the token of a service account; it stops at once; rotate gives a new one"),
  r("GET", "skills/library", "no", "the skills published or imported that no run can select, each with its next step as text, and problem lines; ids, versions, digests and fixed sentences only"),
  r("GET", "skills/library-versions", "no", "the built-in skill ids that have an approved copy in the owner's skill library or a choice, each with the choice, which one runs use, its version and the fallback reason; ids, versions, digests and fixed sentences only"),
  r("POST", "skills/library-versions", "no", "choose (`use: library`) or undo (`use: built-in`) the library copy of one built-in skill id (`id`, `use`); 404 for an id that is not a built-in skill, 409 for a choices file that cannot be read (it is not changed), 503 at once when the data folder is busy"),
  r("GET", "skills/lifecycle", "no", "the skill versions that are deprecated, quarantined, retired or revoked (a release revocation wins over a local state), and a `problem` when the lifecycle record cannot be read"),
  r("POST", "skills/lifecycle", "no", "set the lifecycle state of one approved or built-in skill version (`key`, `state`, `reason`, optional `replacement`); the answer has the `transition` and the `lockedRuns`; a revoked version never changes again (409)"),
  r("POST", "skills/lifecycle/allow-run", "no", "let one run go on with a quarantined skill version (`runId`, `key`, `reason`); the version is checked against the skills folder of the run's own workspace; 409 for a revoked version or a run that does not lock it; resume the run afterwards"),
  r("GET", "audit", "no", "read the audit log, newest first, with filters"),
  r("GET", "audit/export", "no", "download the audit log as CSV, with the same filters"),
  r("GET", "access-report", "no", "who holds which role where, and where it comes from (local, group, provider; scim is kept for later): every account, also service accounts with their scope; never a secret"),
  r("GET", "access-report/export", "no", "download the access report: ?format=csv (default) or json"),
  r("POST", "audit/service-line", "no", "for a service account only (a person, also an admin, gets 403): write one line of its own into the audit log (`event`, `result` ok, refused or failed, optional `code` and `detail` of at most 300 characters), with its client label and the person it acts for; the text is the program's claim; at most 120 lines a minute (429 with Retry-After); granted only by its own key"),
  r("GET", "repos", "yes", "your repositories, each with its autonomy level"),
  r("GET", "repos/methods", "yes", "the sign-in methods you may choose (`none` and `local` only for an admin), and the link to install the GitHub App"),
  r("POST", "repos", "yes", "add a repository (a URL, and a token or a deploy key for it; an admin may also add `local`: the absolute path of a git repository on this machine, whose stories stay in `.scf/stories/`; or `platform` with `name` and `method` for a host listed under `code_platform_hosts`, see [Connect a repository on a plugin code platform host](#connect-a-repository-on-a-plugin-code-platform-host))"),
  r("PUT", "repos/:id/auth", "yes", "change the method, user name, token or address of your repository, or make a new deploy key"),
  r("POST", "repos/:id/move-to-github", "no", "move your local project to GitHub: create a private repository with your GitHub token sign-in (or use one of your GitHub repositories), push all branches and tags (never forced), move the stories, then move the watchers and settings and remove the local record; `dryRun` changes nothing and answers a single-use `confirm` token (valid for 10 minutes, none when a story cannot go along); a real move needs that token and stops with 409 (\"Nothing was published\") when it is missing, used, expired, for another request, or when the branches, tags or stories changed since the check; safe to repeat"),
  r("POST", "repos/:id/publish-remote", "no", "Yes, publish for the plain push to the folder's remote (only the owner of the local project): `{ dryRun: true, settings? }` shows the remote of the develop and of the main branch (addresses without sign-in), the branches and the tags, and answers a single-use `confirm` token; `{ confirm, settings? }` then saves the settings and turns `pushRemote` on in one step; 409 when the token does not fit, the remotes or the settings changed since the check, or the folder has no remote; writes an audit line"),
  r("POST", "repos/:id/test", "yes", "test the connection of your repository (an admin: any repository); the result is saved as its connection status"),
  r("GET", "repos/:id/ready", "yes", "the Definition of Ready of your repository (an admin: any repository)"),
  r("GET", "repos/:id/review-acceptance", "yes", "how often people act on each kind of pull request review comment on your repository (an admin: any repository): posted, accepted, rejected, rate and whether the kind is no longer posted; security is never dropped"),
  r("PUT", "repos/:id/review-acceptance", "yes", "turn dropping of rarely accepted comment kinds on or off for your repository (an admin: any repository): { drop, minRate? 1-100, minComments? 5-1000 }; writes an audit line"),
  r("GET", "repos/:id/epics", "yes", "the epics of your repository with counts, growth, the expected finish and what holds each up, from what the watchers saved (no call to GitHub); saves the day's forecast (an admin: any repository)"),
  r("GET", "campaigns", "yes", "your campaigns (one change written once, with the repositories it applies to), newest first, without their text; only those in your workspaces (an admin: the campaigns of all accounts, and `damaged`, the number of campaign files that cannot be read)", "list"),
  r("POST", "campaigns", "yes", "make a campaign in state `draft`: `title` (1 to 200 characters), `text` (the change in words, 1 to 20,000 characters) and the repositories as `repos` (at most 200 names, `owner/name` or `local:…`) or `search` (part of a name, any case, over your repositories); optional `workspace` (one of yours); a repository that is not yours or not in your workspaces answers 400 like an unknown one; at most 500 campaigns per account; optional header `Idempotency-Key` (8 to 200 visible ASCII characters): a repeat with the same key and body answers with the same campaign, the same key with another body answers 422", "list"),
  r("GET", "campaigns/:id", "yes", "one campaign with its text; a campaign that is not yours or not in your workspaces answers 404 like an unknown one (an admin: any campaign)", "list"),
  r("PATCH", "campaigns/:id", "yes", "change the `title`, `text` and/or repositories (`repos` or `search`) of a draft campaign; repositories are checked against the owner's repositories and workspaces; 409 when it is no longer a draft; 404 as for reading it", "list"),
  r("DELETE", "campaigns/:id", "yes", "delete a draft campaign; 409 when it is no longer a draft; 404 as for reading it", "list"),
  r("POST", "campaigns/:id/start", "yes", "start a draft campaign as a dry run: it becomes `dry_run` and one story is filed in each of its first `dryRun` repositories (1 to 5, default 2), with the owner's GitHub sign-in; a repository with no enabled issues watcher is `not_watched`, a failure marks only that repository `failed`; 409 when it is not a draft; 404 as for reading it", "list"),
  r("POST", "campaigns/:id/approve", "yes", "approve a campaign whose dry run ended (or raise the cap of one that runs or reached it): `parallel` (a whole number 1 to 20, default 3, or the saved one) stories open at once and `capUsd` (above 0, at most 1,000,000, required); it becomes `running`, with `approvedBy` and `approvedAt`, and a sweep files the rest; any other field or value answers 400; 409 when it is a draft, in its dry run or finished; 404 as for reading it", "list"),
  r("POST", "campaigns/:id/pause", "yes", "pause a campaign that is `running` or reached its cap: it becomes `paused` and files no new story; stories already filed go on; no field is taken (400 otherwise); 409 in any other state; 404 as for reading it; safe to repeat (200, no change); the owner or an admin; written to the audit log as `campaign-pause`", "list"),
  r("POST", "campaigns/:id/resume", "yes", "resume a `paused` campaign: it becomes `running` and the next sweep files again (it moves back to `cap_reached` when the spend is over the cap); no field is taken (400 otherwise); 409 in any other state; 404 as for reading it; safe to repeat (200, no change when it already runs); the owner or an admin; written to the audit log as `campaign-resume`", "list"),
  r("POST", "campaigns/:id/stop", "yes", "stop a started campaign for good: it becomes `stopped` and files nothing more; for each filed story that has not started (no run) its queued jobs and waiting runs are cancelled and its trigger label is taken off, stories that started and running runs are left alone; no field is taken (400 otherwise); 409 for a draft, a finished or a taken-back campaign; 404 as for reading it; 503 while the run information is not complete or the audit line cannot be written (nothing is changed); safe to repeat; the owner or an admin; written to the audit log as `campaign-stop`", "list"),
  r("POST", "campaigns/:id/take-back", "yes", "take back what a campaign filed, in two steps like a safe-point restore: `{ \"dryRun\": true }` lists the stories, their pull requests and the runs, writes nothing, and gives a confirmation token (single use, 10 minutes); `{ \"confirm\": \"<token>\" }` makes the campaign `taken_back`, closes each open story as \"not planned\" and each open pull request of the Foundry with a comment, and cancels waiting runs; merged pull requests are listed, not reverted, and running runs are listed, not stopped; any other body answers 400; 409 for a draft, or when the token is used up, expired, for another campaign, or the campaign filed more since; 404 as for reading it; 503 while the run information is not complete or the audit line cannot be written (nothing is changed); safe to repeat (a closed story or pull request is left alone, the comment is posted once); the owner or an admin; written to the audit log as `campaign-take-back`", "list"),
  r("GET", "product-faults", "yes", "the faults a product reported for one repository (`repo`, `owner/name`): id, title, first frame, count, first and last seen and state, the investigation `verdict` (`bug`, `one-off` or `person`), `forPerson`, the bug `story` made for it and the `problem` that kept one from being made, never the alert text; an admin: any repository; a user: only a repository they own in their workspaces, else 404; 400 without a valid `repo`", "list"),
  r("POST", "product-faults/:id/hotfix", "yes", "act on an urgent product fault (#1805): body `{ action }` with `urgent` (mark it urgent while it has no story), `approve` (its bug story goes the hotfix path) or `decline` (build it as a normal bug); the fault must be a `bug` and waiting for `approve` and `decline`; an admin: any fault; a user: only a fault of a repository they own, else 404 (also for an unknown id); 400 for another field or value; 403 when four-eyes is on and you marked it urgent; 409 when it is not in the right state, or the hotfix path is off", "fault"),
  r("GET", "product-faults/:id", "yes", "one fault a product reported, with its redacted text and the investigation; an admin: any; a user: only a repository they own in their workspaces, else 404 (also for an unknown or malformed id)", "list"),
  r("GET", "repos/:id/epics/:issue", "yes", "one epic of your repository: its stories in build order, chains and critical path, the series per day, the pace, the median story time and the forecast per day (an admin: any repository)"),
  r("POST", "repos/:id/safe-points/restore", "yes", "Restore a safe point of your repository (an admin: any repository): { commit, dryRun: true } answers the titles of the changes that would be taken back, what a restore does not undo and a single-use confirmation valid for 10 minutes, and changes nothing; { commit, confirm } opens one normal change (an issue with the build label, made with the owner's own GitHub sign-in) that takes the code back to that commit with new revert commits, with tests and review; nothing is pushed directly; 409 when the confirmation is used up or does not fit, the shown points changed, the commit is not a safe point or the project has no enabled issues watcher; writes one audit line"),
  r("GET", "repos/:id/ci", "yes", "the GitHub CI of your repository as the Foundry last read it: each watched branch with its red workflows, their bug story and when CI was last read; from the stored state, no call to GitHub (an admin: any repository); `botPrs` gives the bot pull request setting, the number of open ones and the last 10 closed by the Foundry"),
  r("GET", "repos/:id/run-image", "yes", "the own run image of your repository (an admin: any repository): the image by its digest, whether an administrator allowed it in containers.allowed_images, and the base run image version its last run found (verdict older, same or newer than this Foundry)"),
  r("PUT", "repos/:id/run-image", "yes", "name the own run image of your repository (an admin: any repository): { image: \"name@sha256:…\" } or null for the Foundry's image; only a digest is accepted; runs use it only with containers.runs on and after an administrator adds it to containers.allowed_images; writes an audit line"),
  r("GET", "repos/:id/safe-points", "yes","the safe points of your repository: the last 10 commits of its develop branch (gitflow) or main branch that a successful run or a release left green, newest first, with the time, the change titles and who started them; read from the run records, no call to GitHub, changes nothing (an admin: any repository)"),
  r("POST", "repos/:id/preview", "yes", "start the develop version, or the version of a run that waits for your check (`version`, `runId`), of your repository (an admin: any repository) in a folder of its own; replaces a running one; answers 202"),
  r("GET", "repos/:id/environments", "yes", "the environments of your repository (an admin: any repository) with the commit GitHub's deployments say is live in each, when and its address; read with the repository's own sign-in, never the server's login; cached 5 minutes (60 seconds after a failed read); `unknown` with a reason when it cannot be told; with `?issues=1,2` (at most 50 numbers, 400 otherwise) also `stories`: per issue the commit of its newest merged run and whether each environment has it, `unknown` when the checks take longer than 20 seconds"),
  r("POST", "repos/:id/environments/:env/deploy", "yes", "deploy `{ ref }` to one environment of your repository (an admin: any repository), by starting the environment's `workflow` on GitHub with the stored deploy token: `ref` is develop, main (the configured names) or a 40-character commit that is on one of them, any other ref gets 409 with the reason; with `dryRun: true` only the checks run and the commit is answered; 202 with the deploy (`queued`); 409 with a plain sentence and nothing sent when there is no stored deploy token, no `workflow` setting, no such environment, or a deploy of it is still running; 502 when GitHub refuses, or does not clearly answer (the owner then checks the Actions page); another user gets 404; no service account can be given this call; each request writes one `deploy-start` audit line"),
  r("POST", "repos/:id/environments/:env/rollback", "yes", "approve the rollback proposal of one environment of your repository (an admin: any repository) (#1793): `{ deploymentId }` is the id of the earlier deploy the proposal names (from `rollbacks` of `GET repos/:id/deploys`); that deploy's commit is deployed through the environment's `workflow`, like a deploy, and the proposal ends as rolled back; 202 with the deploy; 400 for a bad body; 409 with a plain sentence and nothing sent when there is no such proposal, it is being started, a newer deploy of the environment exists, or the deploy cannot start (see `POST repos/:id/environments/:env/deploy`); 502 when GitHub refuses, or does not clearly answer; 503 when the proposals cannot be read; another user gets 404; no service account can be given this call; the `deploy-start` audit line names the person, the environment, the commit and the commit it rolls back from"),
  r("POST", "repos/:id/environments/:env/rollback/dismiss", "yes", "dismiss the rollback proposal of one environment of your repository (an admin: any repository) (#1793): `{ deploymentId }` as for the rollback; nothing is deployed; 200 with the proposals that are left (`rollbacks`); 400 for a bad body; 409 when there is no such proposal or it is being started; 503 when the proposals cannot be read; another user gets 404; no service account can be given this call"),
  r("GET", "repos/:id/deploys", "yes", "the newest deploy of each environment of your repository (an admin: any repository), as the Foundry stored it, and `rollbacks`: the open rollback proposals (environment, `deploymentId` of the earlier deploy, the two commits, the failing check; `null` when they cannot be read) (#1793): state (`starting`, `queued`, `running`, `succeeded`, `failed` or `unknown`), ref, commit, link to the run on GitHub and a fixed reason; no call to GitHub is made; 503 with a plain sentence when the stored deploys cannot be read (a missing file is an empty list)"),
  r("GET", "repos/:id/preview", "yes","the state, URL, reason, version and redacted output of the preview of your repository (an admin: any repository)"),
  r("DELETE", "repos/:id/preview", "yes", "stop the preview of your repository and remove its folder"),
  r("DELETE", "repos/:id", "yes", "remove your repository and its stored token or key"),
  r("DELETE", "repos/:owner/:name", "yes", "remove a GitHub repository by name (old form)"),
  r("GET", "admin/repos", "no", "the repositories of all accounts, with their settings and autonomy level"),
  r("PUT", "admin/repos/:id/settings", "no", "set the test command, docs, protected branches, branch names, release-build recipe (`releaseRecipe`, YAML text up to 16384 characters, checked like `.factory/release-build.yaml`), the release tag pattern (`release_tag`, e.g. `release-{date}`; `{date}` and `{n}`; no v1.2.3-like names) and the decide-technical-questions switch (`questions: { decide_technical: boolean }`, on unless `false`) of a repository; writes an audit line. It cannot turn `pushRemote` on (409): that is the owner's Yes, publish (`POST repos/:id/publish-remote`); keeping it on and turning it off work"),
  r("PUT", "admin/repos/:id/review-rules", "no", "set (text up to 8000 characters) or clear (`{ reviewRules: null }`) the review rules of a repository, which the pr-review flow gives its agents; writes an audit line without the text"),
  r("PUT", "admin/repos/:id/run-docker", "no", "allow or forbid Docker for tests in the run containers of one repository (`{ on: boolean }`); on, its run containers get a rootless Docker of their own with a loosened sandbox; the host's Docker is never shared; writes an audit line"),
  r("PUT", "admin/repos/:id/environments", "no", "set the environments of a repository (`{ environments: [...] }`, or YAML or JSON text of the list; `null`, `[]` or empty text clears it; optional `preview_environment`: the name of a listed environment with a `workflow`, or `null` to clear it, #1791): at most 10, each with `name` and `github_environment`, optional `production` (one at most), `workflow`, `watch_minutes` and `smoke`; covers every record of the same GitHub repository; a bad list gets 400 starting with the field path; writes an audit line"),
  r("PUT", "admin/repos/:id/controller", "no", "turn the controller on or off for one repository (`{ on: boolean }`); off, it changes, offers, approves and rolls back nothing there; writes an audit line"),
  r("GET", "admin/repos/:id/budget","no", "the daily spending cap of a repository, the Simple default, the cap in effect and today's spend"),
  r("PUT", "admin/repos/:id/budget", "no", "set (a number above 0) or clear (null) the daily spending cap of a repository; writes an audit line"),
  r("GET", "admin/repos/:id/standing-decisions", "no", "the standing decisions of a repository: the style rules whose static-check findings are accepted without a fix, each with its end date, and the fixed catalogue of rules that may be chosen"),
  r("PUT", "admin/repos/:id/standing-decisions", "no", "set the standing decisions of a repository (`{ rules: [{ rule, days? }] }`, days 1 to 30, default 14; `[]` clears them); only rules of the catalogue; security, failing-test and data findings are refused (400); writes an audit line"),
  r("PUT", "admin/repos/:id/workspace", "no", "set the workspace of a repository (`workspace`: an id from `workspaces` in config.yaml or from a plugin; `null` or `default` puts it back in the default workspace); writes an audit line"),
  r("PUT", "admin/repos/:id/ready", "no", "set the Definition of Ready of a repository, or put the default list back"),
  r("GET", "admin/repos/:id/agent-roles", "no", "the coder and the reviewer of a GitHub repository: its own choice, the Foundry setting, what is in effect and the choices with their readiness; `repository: null` and a `note` for a repository that is not on GitHub"),
  r("PUT", "admin/repos/:id/agent-roles", "no", "set the own `coder` and/or `reviewer` of a GitHub repository (`null` puts the Foundry setting back); a choice that is not ready is refused (400), a repository that is not on GitHub gets 409, a stale X-Config-Version 409; writes an audit line; optional `?reason=`, kept with the backup of the change"),
  r("POST", "admin/repos/:id/transfer", "no", "move a repository to another account, by e-mail"),
  r("GET", "admin/repos/:id/watchers", "no", "the watchers of a repository, with status and holds"),
  r("POST", "admin/repos/:id/watchers", "no", "add a watcher to a repository (GitHub, with a sign-in that can call the GitHub API); send the `shown` of its preview as X-Watcher-Preview to have a stale one refused with 409"),
  r("PUT", "admin/repos/:id/watchers/:wid", "no", "change a watcher of a repository, or enable or disable it; send the `shown` of its preview as X-Watcher-Preview to have a stale one refused with 409"),
  r("DELETE", "admin/repos/:id/watchers/:wid", "no", "delete a watcher of a repository; every save may send `?reason=` (at most 200 characters), kept with the backup of the change"),
  r("GET", "admin/webhooks", "no", "the signed webhooks (#1751): `id`, `watcher`, `created`, `by`, `path` and `watcherMissing` when the watcher is gone; never the secret"),
  r("POST", "admin/webhooks", "no", "create a signed webhook for a repository watcher (`watcher`: its id; not the monitor): answers 201 with the `webhook`, its `secret` (shown this once, stored encrypted as the credential `webhook:<id>` of your account) and how to sign; 409 at 100 webhooks; 503 when it cannot be saved (nothing is kept then); writes an audit line"),
  r("DELETE", "admin/webhooks/:id", "no", "remove a webhook and its secret; 404 for an unknown id; 503 `removal not finished; delete again` when the credential store could not finish its cleanup (the record stays); writes an audit line"),
  r("GET", "admin/controller-suggestions", "no", "the changes the controller suggests that wait for an approval (`repo`, `watcher`, `limit`): the setting, why, the expected effect and the change lines; never a secret"),
  r("POST", "admin/controller-suggestions/:id/preview", "no", "a fresh preview of a suggested change, with the `shown` code that an approval needs; saves nothing"),
  r("POST", "admin/controller-suggestions/:id/approve", "no", "approves a suggested change: the body is `{ shown }` of the preview just seen; saves it with a backup in the admin's name (409 when the preview is stale or the change is refused); audited"),
  r("POST", "admin/controller-suggestions/:id/dismiss", "no", "dismisses a suggestion; the same proposal is not offered again unless its value differs; optional `?reason=`; audited"),
  r("GET", "admin/setting-backups", "no", "the backups of watcher changes, newest first (`repo`, `watcher`, `limit`): who, when, why, the changes (never the raw values) and whether each can be undone"),
  r("POST", "admin/setting-backups/:id/undo", "no", "undo one change of a watcher: puts the earlier value back exactly (409 when the watcher changed since, the change was undone already, its values were left out because of a secret, or its id is taken); optional `?reason=`; audited"),
  r("POST", "admin/repos/:id/watchers/preview", "no", "show what adding a watcher would do: the settings, the diff and every problem; saves nothing"),
  r("POST", "admin/repos/:id/watchers/:wid/review", "no", "Check my setup: lists wrong or risky values of a stored watcher of a repository, each fix checked by the preview; one AI call (at most 0.30 USD); saves nothing; 409 while a review of the same watcher runs"),
  r("POST", "admin/repos/:id/watchers/:wid/preview", "no", "show what a change of a watcher would do: before, after, the diff and every problem; saves nothing; send its `shown` as X-Watcher-Preview with the save to have a stale one refused with 409"),
  r("POST", "admin/view-as", "no", "start a read-only view of one user's display for 30 minutes (GET calls with ?as=<id> are then answered as for that user); writes an audit line"),
  r("DELETE", "admin/view-as", "no", "end the view of a user's display"),
  r("GET", "admin/credentials", "no", "the stored credentials of all accounts, without any secret"),
  r("GET", "admin/ai-accounts", "no", "the shared AI accounts with their kind, fingerprint, whether the secret is there (`ready`) and who uses each; never a secret"),
  r("POST", "admin/ai-accounts", "no", "add a shared AI account (`name`, `kind`: `anthropic-api-key`, `claude-oauth-token` or `openai-api-key`, `secret`); the secret is never returned; audited"),
  r("DELETE", "admin/ai-accounts/:id", "no", "remove a shared AI account and its secret; refused with 409 while it is assigned to someone; audited. `:id` is an id, or `name:<name>` for a name that looks like one. If an old key stays in the Keychain the answer is 500 with `id` and `retry` (the retry is by id)"),
  r("GET", "admin/components", "no", "the kind, id, version, owner, risk, lifecycle, approved version, last review, evaluation suite and status of each component, and the read problems as fixed text; no paths"),
  r("GET", "admin/data/inventory", "no", "every item of the data folder from the catalogue with its count, size and dates, and the paths the catalogue does not know or could not read, relative to the data folder; never file contents"),
  r("GET", "admin/data/selection", "no", "the saved choice of what a move or backup takes along (or the defaults), and the count and size of every option; no paths and no file contents"),
  r("PUT", "admin/data/selection", "no", "save the choice of what a move or backup takes along (`{ selection }`; unknown keys are refused with 400); nothing is exported"),
  r("GET", "admin/data/import", "no", "whether an imported bundle waits for the owner: when, from which computer and Foundry version, and what is still to do; or null"),
  r("GET", "admin/install", "no", "this install: its id, whether it is retired or another install was seen, and the hand-over file"),
  r("POST", "admin/install/retire", "no", "retire this install: watchers, schedules, queued runs and helpers stop and the data is read-only; send `to` (the name of the new computer) or the content of its hand-over file; audited"),
  r("POST", "admin/install/activate", "no", "make a retired install active again (the way back); audited"),
  r("POST", "admin/install/resume", "no", "start the watchers again after another install was seen; audited"),
  r("GET", "admin/sonar", "no", "the SonarQube address, scanner and scanner image, and whether a token is stored and when it was set; never the token"),
  r("PUT", "admin/sonar/token", "no", "store or replace the Foundry-wide SonarQube token in the Keychain (`{ token }`); never shown again; audited; when the Keychain may have stored it but did not confirm it, 500 with `stored: \"unknown\"` (a refusal gives 500 without it)"),
  r("DELETE", "admin/sonar/token", "no", "remove the SonarQube token from the Keychain; audited; when the Keychain may have removed it but did not confirm it, 500 with `removed: \"unknown\"` (a refusal gives 500 without it)"),
  r("POST", "admin/sonar/check", "no", "check the saved SonarQube address and the stored token without a scan: `{ state, message, version?, missing? }` (`reachable`, `wrong-token`, `missing-rights` or `unreachable`); 400 when no address is set; never the token"),
  r("GET", "admin/mail", "no", "the mail server (SMTP) settings, whether e-mail is on and whether a password is stored; never the password"),
  r("PUT", "admin/mail/password", "no", "store or replace the SMTP password in the Keychain or the secret file (`{ password }`); never shown again; audited"),
  r("DELETE", "admin/mail/password", "no", "remove the SMTP password; audited"),
  r("GET", "admin/copilot", "no", "whether a GitHub Copilot token is stored (`{ tokenSet }`); never the token"),
  r("PUT", "admin/copilot/token", "no", "store or replace the GitHub Copilot token in the Keychain or the secret file (`{ token }`, 8 to 4096 characters, no spaces or control characters); never shown again; audited"),
  r("DELETE", "admin/copilot/token", "no", "remove the GitHub Copilot token: `{ removed }`; audited"),
  r("GET", "admin/deploy", "no", "whether a deploy token is stored (`{ tokenSet }`); never the token"),
  r("PUT", "admin/deploy/token", "no", "store or replace the deploy token in the Keychain or the secret file (`{ token }`, 8 to 4096 characters, no spaces or control characters); never shown again, and no step of a flow gets it; audited"),
  r("DELETE", "admin/deploy/token", "no", "remove the deploy token: `{ removed }`; audited"),
  r("POST", "admin/mail/test", "no","send a test e-mail to your own address: `{ sent: true, to }` or `{ sent: false, error, unconfirmed? }`; 400 without a mail server or sender address, 409 while another test runs; audited"),
  r("POST", "admin/data/import-confirm", "no", "confirm an import: the watchers, schedules and queued runs start; 409 when nothing waits or a required item of the redo list is missing (override: true starts anyway); audited"),
  r("GET", "admin/data/export-hold", "no", "the export hold that drains the Foundry for `scf data export --out`, or null; run ids only"),
  r("POST", "admin/data/export-hold", "no", "start an export hold (`{ waitMinutes }`, 0 to 1440) or renew it (`{ id }`): no new run starts, and runs still active after the wait are stopped and resumed later; ends by itself after 10 minutes without renewal; 409 while a restart or a held start waits or another export holds; audited"),
  r("POST", "admin/data/export-release", "no", "end the export hold (`{ id }`): work starts again; audited"),
  r("GET", "changes", "yes", "your change requests on one repository (`repo` is required): each has a plain `state` (`thinking`, `questions`, `cards`, `planned` or `stuck`), no costs, models, run ids or labels; a published card has `issue`, the number of its GitHub issue (an unpublished card has none); only your own"),
  r("POST", "changes", "yes", "ask for a change in plain words, `{ repo, text, pictures? }` (text at most 10,000 characters; `pictures` is a list of at most 5 base64 strings, each a PNG, JPEG or WebP of at most 5 MB, found by its content, else 400; this route takes a body of up to 36 MiB, every other route 1 MB, else 413; 403 `not-yours` for a project that is not yours); the architect reads the pictures too; the architect then reads the code, asks its questions and writes the cards by itself (202, `thinking`)"),
  r("GET", "changes/:id", "yes", "one change request of yours, in its plain state: the open `questions` with their options, or the `cards` (title, what was understood, criteria in plain words; a published card also has `issue`, the number of its GitHub issue); only the owner (an admin who is not the owner: 403)"),
  r("GET", "changes/:id/pictures/:n", "yes", "one picture of a change request of yours (`n` from 1), as the raw image with its `image/*` type, `no-store` and `nosniff`; 404 for a number with no picture; only the owner (another account: 404, an admin who is not the owner: 403); no other route serves the pictures"),
  r("POST", "changes/:id/answers", "yes", "answer every open question of a change request at once, `{ answers: [{ question, option | text | unknown }] }`; the cards are then written (202); only the owner"),
  r("PUT", "changes/:id/cards/:did", "yes", "change the title and/or the criteria of a card of a change request; a card that is published is refused (409); only the owner"),
  r("POST", "changes/:id/build", "yes", "\"Yes, build this\": publishes every card and adds the build label (`Factory_go` on GitHub, state `go` locally); a repeat or a retry adds it once to each card; only the owner"),
  r("POST", "changes/:id/later", "yes", "\"Not now\": publishes every card without the build label; a later `build` adds it; only the owner"),
  r("POST", "changes/:id/retry", "yes", "starts the architect's step again after a change request is `stuck` (409 when it is not); only the owner"),
  r("GET", "refinement", "yes", "your refinement sessions and the repositories a new one can use: your GitHub names, then your local projects (`local:<slug>-<id8>`) (an admin: the sessions of all accounts, with the owner)"),
  r("POST", "refinement", "yes", "start a refinement session on one of your GitHub repositories or local projects, from an idea; from an open issue only on a GitHub repository (read with the repository's sign-in; 409 when the Foundry is building or has built the issue, or you have an open session for it; 400 `bad-repo` for a local name with an issue; 403 `not-yours` for a local project that is not yours; 400 `bad-repo` for a malformed name); with `guide: true` (and nothing else) the session of the Get started guide on the guide's local project, made once from the saved answers (201, then 200 with the same session; 409 without a project of the guide or outside your workspaces)"),
  r("GET", "refinement/backlog", "yes", "the open issues of one of your GitHub repositories (`?repo=owner/name`) that the Foundry is not building and has not built, newest first, each with four checks done by code: acceptance criteria, value sentence, \"Depends on\" issues exist, no open questions; read with the repository's sign-in; GitHub's newest 100 issues and pull requests are read, and `cut` says when that page was full so older open issues may be missing; no architect run starts and nothing is written (an admin who is not the owner: 403)"),
  r("GET", "refinement/:id", "yes", "read your refinement session, with the architect's brief and state and the talk (an admin: any session)"),
  r("PUT", "refinement/:id", "yes", "rename your refinement session"),
  r("POST", "refinement/:id/drop", "yes", "drop your refinement session (an admin: any session); it is removed after 30 days, and its architect run is cancelled"),
  r("POST", "refinement/:id/restore", "yes", "restore your dropped refinement session"),
  r("POST", "refinement/:id/source/remove-build-label", "yes", "remove the build label from the issue your refinement session came from, with the repository's sign-in (an admin who is not the owner: 403)"),
  r("POST", "refinement/:id/architect", "yes", "ask the architect to read the repository for your refinement session, or resume a paused read (one read per account at a time)"),
  r("POST", "refinement/:id/round", "yes", "ask the architect for a round of questions in your refinement session, or resume a paused round (one architect run per account at a time); `words: \"simple\"` asks for plain words"),
  r("POST", "refinement/:id/understand", "yes", "ask the architect to write 1 to 5 story drafts from the idea, the brief and the answered questions of your refinement session, linked by Depends on, or resume a paused run (one architect run per account at a time); `words: \"simple\"` asks for plain words; drafts it wrote before that are not on GitHub are replaced"),
  r("POST", "refinement/:id/ask", "yes", "ask the architect a question of your own in your refinement session, or resume a paused answer (one architect run per account at a time)"),
  r("POST", "refinement/:id/questions/:qid/answer", "yes", "answer a question of the architect in your refinement session: an option, your own text, or \"I don't know yet\""),
  r("POST", "refinement/:id/proposals/:pid/accept", "yes", "accept a proposed entry of your refinement session: it goes into its rules, examples or open questions"),
  r("POST", "refinement/:id/proposals/:pid/reject", "yes", "reject a proposed entry of your refinement session; it is removed"),
  r("PUT", "refinement/:id/map/:eid", "yes", "change the text of a rule, example or open question of your refinement session"),
  r("DELETE", "refinement/:id/map/:eid", "yes", "remove a rule, example or open question from your refinement session"),
  r("POST", "refinement/:id/drafts", "yes", "add an empty story draft to your refinement session (at most 20)"),
  r("PUT", "refinement/:id/drafts/:did", "yes", "save what you typed in a story draft of your refinement session; only the fields in the body change"),
  r("DELETE", "refinement/:id/drafts/:did", "yes", "remove a story draft from your refinement session"),
  r("POST", "refinement/:id/drafts/:did/suggest", "yes", "ask the architect for a suggestion for one field of a story draft of your refinement session, or resume a paused one (one architect run per account at a time)"),
  r("POST", "refinement/:id/drafts/:did/review", "yes", "ask the architect to review a story draft of your refinement session, or resume a paused review (one architect run per account at a time); no field changes"),
  r("POST", "refinement/:id/publish", "yes", "publish the ready story drafts of your refinement session as GitHub issues, with the repository's sign-in; a draft that has an issue is not created again, a split original is skipped, and `leftBehind` names split originals that still hold criteria; in a session that came from an issue, the draft that stands for it replaces the title and text of that issue first (one comment holds the old text, labels are added and kept) and is answered as `updated`, and a closed issue or one the Foundry builds is refused (409) with nothing written; when the issue's title or text changed on GitHub since the session read it, nothing is written and the answer is 409 with `changedOnGithub` (both versions and `seen`): send `source: { keep: \"mine\" | \"github\", seen }` to choose; a split source issue is replaced once all its parts are on GitHub (the issues that depend on it get the parts under \"Depends on\" and a comment with the old and new text, every trigger label of an issues watcher of the repository is taken off it, and it gets a comment naming the parts; it is then closed as not planned; it stays open, to be closed by hand, when more than 1,000 open issues were read, a dependant must be changed or checked by hand, or it is a story of the monitor, and an original closed in another way is left so) and the answer has `replaced: { issue, parts, dependants: [{ issue, outcome }], closed: \"not_planned\" | \"other\" | \"open\", closedAt? }`; an original that the Foundry builds is refused (409) before the first write, and so is a closed one unless its replacement had started already (it is then left closed), and a failed publish is finished by publishing again (an admin who is not the owner: 403); on a local project the stories are made in `.scf/stories/` with no GitHub sign-in, `go` is the build label, and 403 `not-yours` when the project is not yours (also if it was moved while the publish waited for the lock)"),
  r("PUT", "refinement/:id/drafts/:did/review-label", "yes", "choose whether a story draft of your refinement session gets the review label when it is published; nothing is sent to GitHub"),
  r("POST", "refinement/:id/drafts/:did/split", "yes", "ask the architect for ways to split a story draft of your refinement session, with an optional way of your own, or resume a paused one (one architect run per account at a time); nothing is split and no field changes"),
  r("POST", "refinement/:id/drafts/:did/split/confirm", "yes", "confirm a split of a story draft of your refinement session: each part becomes a new draft and the original is kept as a record; no architect run starts"),
  r("POST", "refinement/:id/drafts/:did/criteria/:cid/move", "yes", "move an acceptance criterion between a split story draft of your refinement session and its parts, or between two parts"),
  r("POST", "refinement/:id/drafts/:did/merge", "yes", "merge another story draft of your refinement session into this one; the other draft is removed and no architect run starts"),
  r("POST", "refinement/:id/drafts/:did/impact","yes", "ask the architect what a story draft of your refinement session touches, how risky it is and how big it is, or resume a paused one (one architect run per account at a time); no field changes"),
  r("POST", "refinement/:id/drafts/:did/move-to-notes", "yes", "move a text of a story draft of your refinement session that has a plan or how remark to the notes for the builder, as a wish"),
  r("POST", "refinement/:id/drafts/:did/ready-check", "yes", "check a story draft of your refinement session against the Definition of Ready of its repository: by code, and the architect judges what code cannot decide, or resume a paused check (one architect run per account at a time); no field changes"),
  r("POST", "refinement/:id/drafts/:did/ready/:item/accept", "yes", "accept an item of the Definition of Ready anyway for a story draft of your refinement session, with a reason; not for the implementation plan item"),
  r("DELETE", "refinement/:id/drafts/:did/ready/:item/accept", "yes", "remove the \"accepted anyway\" mark of an item from a story draft of your refinement session"),
  r("POST", "refinement/:id/drafts/:did/suggestions/:sid/accept", "yes", "accept a suggestion of the architect for a story draft of your refinement session, as it is or with your own text; it goes into the draft"),
  r("POST", "refinement/:id/drafts/:did/suggestions/:sid/reject", "yes", "reject a suggestion for a story draft of your refinement session, with an optional reason; it is removed"),
  r("PUT", "refinement/:id/epic", "yes", "set or clear the Epic of your refinement session"),
  r("GET", "refinement/:id/publish", "yes", "read the publish plan of your refinement session: the issues that would be created, their order, labels and dependencies (a split original is not listed: its parts are, and a draft that depended on the original depends on each part; `leftBehind: [{ draft, title, criteria }]` names split originals that still hold criteria, and is left out when there are none); an item with `updates: N` replaces issue #N of the session's source and is in `willUpdate`, not in `willCreate`, and `notChanged: N` says no draft stands for that issue, `replaces: { issue, parts, ready, cut?, staysOpen?, dependants }` says the issue was split and a publish will replace it by its parts, with the open issues that depend on it (`before` and `after` of their Depends on text, or `byHand`); `staysOpen` says the issue gets the comment but is not closed, and `changedOnGithub` is set when the issue it would update changed on GitHub; it reads the labels, the issue and the open issues from GitHub with the repository's sign-in and creates nothing (an admin who is not the owner: 403); on a local project it reads the local stories in `.scf/stories/` with no GitHub sign-in, `go` is the build label, and 403 `not-yours` when the project is not yours"),
  r("GET", "help/conversations", "yes", "your Ask Foundry conversations, last changed first, without their messages (`?archived=1`: the archived ones), whether Ask Foundry is switched on and whether it is paused (then you can read but not ask), and the limits; only your own, for an admin too, and not in a view of a user's display"),
  r("GET", "help/conversations/:id", "yes", "read one of your Ask Foundry conversations with its messages; a conversation of another account answers 404 like an unknown one, a deleted one 410"),
  r("POST", "help/conversations/:id/complete", "yes", "close one of your Ask Foundry conversations: it stays readable and takes no new question"),
  r("POST", "help/conversations/:id/feedback", "yes", "rate an answer in one of your Ask Foundry conversations: helpful or not helpful, with optional reasons from a fixed list and no free text; vote null (or none) takes it back; only counts are kept in the quality numbers; works while Ask Foundry is paused"),
  r("POST", "help/conversations/:id/archive", "yes", "move one of your Ask Foundry conversations to the archive"),
  r("POST", "help/conversations/:id/restore", "yes", "take one of your Ask Foundry conversations out of the archive; it gets the state it had"),
  r("DELETE", "help/conversations/:id", "yes", "delete one of your Ask Foundry conversations: its title and messages are removed at once and cannot be brought back"),
  r("POST", "help/conversations", "yes", "ask Ask Foundry a question in a new conversation (`question`, and optionally `context`: the page and one selected thing); answers 202 with the conversation, whose reply is `pending` until the turn ends; one turn per account at a time (409), 429 when the queue is full or your turns of today are used, 503 while Ask Foundry is switched off"),
  r("POST", "help/conversations/:id/messages", "yes", "ask the next question in one of your Ask Foundry conversations; the same answers as for a new one"),
  r("POST", "help/conversations/:id/retry", "yes", "try the failed or stopped last answer of one of your Ask Foundry conversations again; no message is added, and it counts as a turn of today"),
  r("POST", "help/conversations/:id/cancel", "yes", "stop the answer that is being written in one of your Ask Foundry conversations"),
  r("POST", "help/conversations/:id/actions", "yes", "follow an offer of an Ask Foundry reply (`message`, `offer`): the server checks again that you may open its page and answers `{type, to}`, or runs a read-only check (read it again, test the connection) and stores its result as a check message of the conversation, answering `{type, outcome, conversation}`; 404 when the thing is gone or you can no longer see it, 403 when you may not do it now, 409 when the conversation is not open, is waiting, is full, changed while the check ran, or already runs a check, 410 for a deleted conversation. Or see what an action Ask Foundry proposed in one of your answers would do (`message`, `index`): the server describes it in its own words and gives a confirmation token that works once for 5 minutes; nothing changes. 503 while Ask Foundry or its actions are switched off. An action about a story (restart it, give it the go) follows the owner rule of Your turn: 404 for a story you may not act on. A watch (`watch-run`, your own runs only) changes no run. A workspace fix (administrators, own runs only) first answers with its commands; sent again with that answer's `shown` it runs them on a throwaway copy in a sandbox, writes an audit line and answers with the files they change and a token. A repository change of a story (the owner of its watcher only) answers with the commands its question names, the branch, the changed files in a fresh clone and a token"),
  r("POST", "help/conversations/:id/actions/confirm", "yes", "carry out a previewed action with its token (`token`, `message`, `index`): the server checks the token, that the run did not change since the preview, the settings, your account and the rule of the same button on the run's page (your own runs only, an admin too; for a story action the owner rule of Your turn; for a workspace fix also that the workspace did not change, and it runs the shown commands in a sandbox, records them as the step `owner_fix` of the run and resumes it), then reads the result back from the run or the story and answers `{ outcome, stored }`; 409 for a token that is used, expired or does not fit, or a run or story that changed; a watch needs only the rule of reading the run, and its run may go on meanwhile; writes an audit line"),
  r("POST", "help/conversations/:id/actions/cancel", "yes", "drop the confirmation token of a preview (`token`); nothing changes"),
  r("GET", "help/conversations/:id/handoffs", "yes", "the pages you may take one answer of your Ask Foundry conversation to (`?message=`), with what each would copy; checked again for your account now; nothing is written"),
  r("POST", "help/conversations/:id/handoffs", "yes", "record that you took an answer of your Ask Foundry conversation to another page (`message`, `offer`, and the `page` and `fill` you saw); only the conversation changes, never the target; 409 when the offer, its page or what it copies changed"),
  r("POST", "help/context", "yes", "what Ask Foundry would take from a page context, before you send it with a question: the envelope as it would be kept (the page, the selected things, the filters, the marked text; what is too much is cut and named), its size and the limits, the page it is for your role, and the things on it that the server finds for your account; a thing that does not exist and one you may not see are only counted together; nothing is stored and no model is called; 400 for a context that holds anything else, 503 while Ask Foundry is switched off"),
  r("GET", "help/export", "yes", "all your Ask Foundry conversations with their messages, as one JSON document to keep (also the archived ones; not the deleted ones); only your own, for an admin too; writes an audit line without any text of a conversation"),
  r("GET", "help/usage", "no", "Ask Foundry for administrators: whether it is on, the provider and model that answer (or why none can), the limits, the rollout stage (off, paused, administrators, pilot, everyone), what runs and waits now, turns, failures, cost and tokens per account and day, and the quality numbers (daily counts of answers, failures, limits, sources, votes and latency buckets, with no account); no question and no answer"),
];

/** The key of a rule, e.g. "POST runs/:id/approve". */
export const ruleKey = (rule: Rule) => `${rule.method} ${rule.path}`;

/**
 * Routes a service account (#866) can never be given: the `secret` data class (#869, see dataClassOf). As path prefixes (a path matches when it is the prefix or goes on with `/`):
 * credentials, accounts (also service accounts and view-as), settings (the test command and release recipe are settings, so
 * `repos/:id/publish-remote`, which saves repository settings, is here too), autonomy, self-update, plugins, the audit export, the access report
 * and the own-account routes (`account`: the sharing answer of a person, #887; a service account has none).
 */
export const NEVER_GRANTED: readonly string[] = [
  "credentials", "admin/credentials", "admin/ai-accounts", "users", "scim", "roles", "service-accounts", "admin/view-as", "password", "account",
  "config", "settings", "restart", "onboarding/agents", "agent-roles", "admin/repos/:id/agent-roles", "admin/repos/:id/settings", "admin/repos/:id/standing-decisions", "repos/:id/publish-remote", "repos/:id/environments/:env/deploy", "repos/:id/environments/:env/rollback",
  "autonomy", "self-update", "plugins", "connectors", "audit/export", "access-report", "admin/data/export-hold", "admin/data/export-release", "admin/data/import", "admin/data/import-confirm", "admin/install", "admin/sonar", "admin/mail", "admin/copilot", "admin/deploy", "admin/controller-suggestions", "admin/webhooks",
  // accepting a security finding is a person's decision with a reason (#1721); a service account never makes it
  "runs/:id/security-gate/accept",
];

/** True when no scope may hold a rule with this path. */
export const neverGranted = (path: string): boolean => NEVER_GRANTED.some((p) => path === p || path.startsWith(`${p}/`));

const KEY_CLASS = new Map<string, GrantableClass>(GRANTABLE_CLASSES.flatMap((c) => CLASS_KEYS[c].map((k) => [k, c] as const)));

/** The scope entry that grants a class, e.g. "class:summary". */
export const classEntry = (c: DataClass): string => `class:${c}`;

/**
 * The data class of a rule (#869). `secret` is exactly the rules that can never be granted. Any other rule has the class that
 * names its key in CLASS_KEYS, or the inbox class by its path family. undefined only for a rule nobody has classed (a test fails).
 */
export function dataClassOf(rule: Rule): DataClass | undefined {
  if (neverGranted(rule.path)) return "secret";
  const named = KEY_CLASS.get(ruleKey(rule));
  if (named) return named;
  return INBOX_FAMILIES.some((f) => rule.path === f || rule.path.startsWith(`${f}/`)) ? "inbox" : undefined;
}

/**
 * True when the rule is in the service account's scope and can be granted at all: by its exact key, or (a GET rule only) by the
 * `class:<name>` entry of its data class. `secret` is never granted, also when users.json was edited by hand. Checked on every request.
 */
export function serviceAllows(user: Pick<User, "scope">, rule: Rule): boolean {
  if (neverGranted(rule.path)) return false;
  const scope = user.scope ?? [];
  if (scope.includes(ruleKey(rule))) return true;
  if (rule.method !== "GET") return false;
  const c = dataClassOf(rule);
  return c !== undefined && c !== "secret" && scope.includes(classEntry(c));
}

/**
 * For a handler check of an admin-only (`no`) rule that `authorize()` has already let through: an admin, or a service account whose
 * scope lists the rule by its key. Never use it on a rule that is open to users: there a service account answers as a user.
 */
export const adminOrGranted = (user: Pick<User, "role" | "kind">): boolean => user.role === "admin" || user.kind === "service";

/** The rules a scope may hold, each with its key, its note and whether it is an admin-only rule. */
export const grantableRules = (): { key: string; note: string; adminOnly: boolean; data: DataClass }[] =>
  RULES.filter((rule) => !neverGranted(rule.path)).map((rule) => ({ key: ruleKey(rule), note: rule.note, adminOnly: rule.user === "no", data: dataClassOf(rule) ?? "admin" }));

/** The rule for a call: the exact method and number of segments, and `:x` matches one segment. */
export function findRule(method: string, seg: string[]): Rule | undefined {
  return RULES.find((rule) => {
    if (rule.method !== method) return false;
    const parts = rule.path.split("/");
    return parts.length === seg.length && parts.every((p, i) => p.startsWith(":") || p === seg[i]);
  });
}

/**
 * Throws 403 when the user may not make the call, and 404 for a run that is not theirs. An admin always passes. Ownership is read from the run (or its
 * queue entry), never from the request. Then the rule's scope is checked (see workspace-scope.ts): an object of the user's that is outside their
 * workspaces answers 404, the same as an unknown one. Last, the roles granted to the account for the workspace or repository of the
 * call are checked (role-check.ts, #1702); they can only take a right away, never give one.
 * The access decider of a plugin (#1710) comes last: with one set, a deny or no answer gives 403, also for an admin. This
 * synchronous form cannot ask it. It uses the answers the request already has (`settleAccess` in access-scope.ts gets them first)
 * and fails closed (403) without one. `at` names the places when the caller knows them better than the rule does.
 */
export function authorize(ctx: ApiContext, user: User, rule: Rule, seg: string[], at?: () => readonly GrantTarget[]): void {
  ownChecks(ctx, user, rule, seg);
  if (needsAccessAnswer()) checkAccessVerdict(true, keptAccess(ctx, user, rule, seg, at));
}

/**
 * Like `authorize()`, then asks the access decider (#1710) when one is set and the own checks passed. Whether an answer is
 * required is fixed before the call is awaited, so a decider that is disposed meanwhile cannot waive a pending deny.
 * `signal` is the request's disconnect signal; it aborts the decider's call.
 */
export async function authorizeAsking(ctx: ApiContext, user: User, rule: Rule, seg: string[], signal?: AbortSignal): Promise<void> {
  ownChecks(ctx, user, rule, seg);
  // POST runs is asked by its handler at the repository the run works on (askPermissionsAt), not at the route's workspace
  if (asksInHandler(rule)) return;
  const required = needsAccessAnswer();
  const verdict = required ? await askAccess(ctx, user, rule, seg, signal ? { signal } : {}) : undefined;
  checkAccessVerdict(required, verdict);
}

/** The Foundry's own checks of `authorize()`: role, ownership, workspace, platform access and grants. */
function ownChecks(ctx: ApiContext, user: User, rule: Rule, seg: string[]): void {
  if (user.kind === "service") {
    // A service account (#866) passes only a rule listed in its scope, and never one that can not be granted (also not when the file was edited by hand).
    if (!serviceAllows(user, rule)) throw new HttpError(403, "outside the scope of this service account");
    // An admin-only rule that the admin listed by its key answers as it answers an admin; the role of the account stays `user`.
    if (rule.user === "no") {
      // an admin-only rule that names a repository, run or session is still kept to the GitHub access of the account it acts as (#1711)
      checkPlatformScope(ctx, user, rule, seg);
      return;
    }
  } else if (user.role === "admin") return;
  if (rule.user === "no") throw new HttpError(403, "not allowed for your role");
  // The same answer as for a run that does not exist: a guessed id tells nothing.
  if (rule.user === "own" && ctx.scheduler.ownerOf(seg[1] ?? "") !== user.id) throw new HttpError(404, "run not found");
  checkScope(ctx, user, rule.scope, seg);
  checkPlatformScope(ctx, user, rule, seg);
  checkGrants(ctx, user, rule, seg);
}

/**
 * A route a plugin registered: one file it serves at /plugins/<plugin>/<path>. Plugin routes are not in RULES, but they
 * follow the same law: no rule is 404, no session is 401, a role not listed is 403, and an admin passes every rule.
 */
export interface PluginRule {
  plugin: string;
  method: "GET";
  /** The path of the file inside the plugin's folder, e.g. "report.js". */
  path: string;
  roles: ("admin" | "user")[];
  note: string;
}

/** The rule of a plugin call: the exact plugin, the GET method and the file path. */
export function findPluginRule(entries: readonly { name: string; rules: readonly PluginRule[] }[], method: string, plugin: string, path: string): PluginRule | undefined {
  if (method !== "GET") return undefined;
  return entries.find((e) => e.name === plugin)?.rules.find((x) => x.method === "GET" && x.path === path);
}

/** Throws 403 when the user's role is not in the rule. An admin always passes. */
export function authorizePlugin(user: User, rule: PluginRule): void {
  if (user.role === "admin" || rule.roles.includes(user.role as "user")) return;
  throw new HttpError(403, "not allowed for your role");
}

/** The flows a user may see and start: valid, published ones whose name a run can use. The list and the start check both use this. */
export function publishedFlows(repo: string): FlowListing[] {
  return listFlows(repo).filter((f) => !f.error && NAME_RE.test(f.name) && f.published === true && !isRefinementFlow(f.name));
}

/** True for the release-build flow, or any flow with a shell step that runs the release-build tool. */
export function isReleaseBuildFlow(flow: Flow): boolean {
  return flow.name === "release-build" || flow.steps.some((s) => s.type === "shell" && s.run.includes("$FACTORY_TOOLS/release-build"));
}

/** Only an admin may choose the method "none" (the server's own access) or "local" (a folder on this machine). Throws 403. */
export function checkRepoMethod(user: Pick<User, "role">, method: unknown): void {
  if (user.role === "admin") return;
  if (method === "none") throw new HttpError(403, 'only an admin may choose "none" (the server\'s own access)');
  if (method === "local") throw new HttpError(403, 'only an admin may choose "local" (a folder on this machine)');
}

/**
 * A user (or an admin who starts like one) may build only the default branch of the repository. Finds the ref the run would build
 * (the given value, the fixed value, or the default branch) and refuses it with 403 unless it is exactly the default branch.
 * Returns the run's variables with `ref` set to that ref.
 */
export function checkReleaseRef(flow: Flow, given: Record<string, string>, runVars: Record<string, string>, defaultBranch: string): Record<string, string> {
  const spec = flow.publish?.vars.ref;
  const repo = runVars.github_repo ?? "the repository";
  let ref = defaultBranch;
  if (spec?.mode === "input") {
    if (given.ref !== undefined && given.ref !== "") ref = given.ref;
  } else if (spec?.mode === "fixed") {
    ref = runVars.ref ?? "";
    if (ref !== defaultBranch) {
      throw new HttpError(403, `this published flow builds "${ref}", not the default branch "${defaultBranch}" of ${repo}; only an admin can start it`);
    }
  }
  if (ref !== defaultBranch) {
    throw new HttpError(403, `you can build only the default branch of ${repo} ("${defaultBranch}"), not "${ref}"; only an admin can build another ref`);
  }
  return { ...runVars, ref };
}

/** The table of named permissions for the guide, in Markdown: what each allows, the built-in roles that hold it, and the calls that need it. */
export function permissionNamesTable(): string {
  const keys = (p: Permission) => RULES.filter((rule) => rule.permission === p).map((rule) => `\`${ruleKey(rule)}\``);
  const has = (role: "admin" | "user", p: Permission) => (BUILT_IN_ROLES[role].includes(p) ? "yes" : "no");
  return [
    "| Permission | What it allows | Admin | User | Number of calls |",
    "|---|---|---|---|---|",
    ...PERMISSIONS.map((p) => `| \`${p}\` | ${PERMISSION_NOTES[p]} | ${has("admin", p)} | ${has("user", p)} | ${keys(p).length} |`),
  ].join("\n");
}

/** The table for the guide, in Markdown. */
export function permissionTable(): string {
  const cell = (a: UserAccess) => (a === "yes" ? "yes" : a === "own" ? "own runs" : "no");
  return [
    "| Call | Admin | User | Data | What it does |",
    "|---|---|---|---|---|",
    ...RULES.map((rule) => `| \`${rule.method} /api/${rule.path}\` | yes | ${cell(rule.user)} | ${dataClassOf(rule) ?? ""} | ${rule.note} |`),
  ].join("\n");
}
