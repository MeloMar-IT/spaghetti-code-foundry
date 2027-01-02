/**
 * The catalogue of everything the Foundry keeps in its data folder (#1039). Every new file or folder in the data
 * folder gets an item here: the test setup (tests/setup-data-catalogue.ts) fails for a path that has none.
 * Paths are `/`-separated and relative to the data folder. `*` matches any characters of one segment; a leading
 * `**\/` means "at any depth". Folders that only hold items are not items: they are in CONTAINERS.
 */

export type ItemKind = "essential" | "state" | "history" | "cache" | "machine" | "lock";
export type ItemScope = "install" | "workspace" | "user";
export type Sensitivity = "secret" | "personal" | "normal";
export type HistoryType = "runs" | "audit" | "usage" | "telemetry" | "digests" | "findings";
/** Can a newer Foundry use what an older one wrote? `none`: the item is bound to this computer. */
export type Upgrade = "reads-older" | "rebuilt" | "none";
/** `file` matches a file or a link, `tree` a folder and everything in it, `any` all three. */
export type ItemType = "file" | "tree" | "any";
export type EntryType = "file" | "dir" | "link";

export interface CatalogueItem {
  id: string;
  path: string;
  type: ItemType;
  kind: ItemKind;
  scope: ItemScope;
  sensitivity: Sensitivity;
  /** Only for kind `history`. `time`: the JSON field with the time of a record, `mtime` or `file-name`. */
  history?: { type: HistoryType; time: string };
  /** The version this Foundry writes (1 for files without one); `field`: the key that holds it, when there is one. */
  schema: { version: number; field?: string; upgrade: Upgrade };
  what: string;
}

export const UPGRADE_OF: Readonly<Record<ItemKind, Upgrade>> = {
  essential: "reads-older",
  state: "reads-older",
  history: "reads-older",
  cache: "rebuilt",
  lock: "rebuilt",
  machine: "none",
};

interface Extra {
  type?: ItemType;
  scope?: ItemScope;
  sensitivity?: Sensitivity;
  history?: { type: HistoryType; time: string };
  /** The schema version, and the key that holds it. */
  v?: number;
  field?: "version" | "schema";
  id?: string;
}

function item(kind: ItemKind, path: string, what: string, x: Extra = {}): CatalogueItem {
  return {
    id: x.id ?? path,
    path,
    type: x.type ?? "file",
    kind,
    scope: x.scope ?? "install",
    sensitivity: x.sensitivity ?? "normal",
    ...(x.history ? { history: x.history } : {}),
    schema: { version: x.v ?? 1, ...(x.field ? { field: x.field } : {}), upgrade: UPGRADE_OF[kind] },
    what,
  };
}

const tree = (kind: ItemKind, path: string, what: string, x: Extra = {}) => item(kind, path, what, { ...x, type: "tree" });
const history = (path: string, what: string, type: HistoryType, time: string, x: Extra = {}) => item("history", path, what, { ...x, history: { type, time } });

const SECRET: Extra = { sensitivity: "secret" };
const PERSONAL: Extra = { sensitivity: "personal" };
const VERSIONED: Extra = { v: 1, field: "version" };

const ACCOUNTS: CatalogueItem[] = [
  item("essential", "config.yaml", "settings, with the Slack webhook and service environment", SECRET),
  item("state", "config.yaml.before-watcher-move-*", "the settings as they were before watchers moved to repositories", SECRET),
  item("essential", "users.json", "accounts", { ...SECRET, ...VERSIONED }),
  item("essential", "scim.json", "SCIM: the hashed directory token, the directory's user names linked to accounts, and its groups with their members", { ...SECRET, ...VERSIONED }),
  item("essential", "roles.json", "custom roles: names and permissions", VERSIONED),
  item("essential", "platform-logins.json", "the GitHub login an admin linked to each account, and link changes whose audit line is not written yet", { ...PERSONAL, ...VERSIONED }),
  item("state", "role-intents.json", "role and grant changes whose audit line is not written yet (names, permissions and account ids; no secret)", VERSIONED),
  item("essential", "users-downgrade-undone.json", "the time of the prepared users.json downgrade whose undo has already put fields back (no account data)", VERSIONED),
  item("essential", "users-downgrade.json","the grants taken out of users.json before going back to an older version, the accounts they belong to, and audit lines not yet written (account ids and role names; no secret)", { ...PERSONAL, ...VERSIONED }),
  item("essential", "mail-notify.json", "which accounts get e-mail when a run needs them or finishes", { ...PERSONAL, ...VERSIONED }),
  item("state", "mail-intents.json", "SMTP password changes and test e-mails whose audit line is not written yet (no password, no address)", { ...PERSONAL, ...VERSIONED }),
  item("state", "sessions.json", "browser and command line sessions", { ...SECRET, ...VERSIONED }),
  item("state", "reset-links.json", "pending password reset links (hashed token, e-mail, password fingerprint)", { ...SECRET, ...VERSIONED }),
  item("essential", "second-factors.json", "second factors of local accounts: one-time code keys, hashed recovery codes, pending set-ups and whether one is required", { ...SECRET, ...VERSIONED }),
  item("state", "reset-mails.json", "password reset mails not sent yet (account id, hashed link id)", { ...SECRET, ...VERSIONED }),
  item("state", "dependency-notices.json", "since when each dependency of runs is down, so it is told only once", VERSIONED),
  item("essential", "credentials.json","stored credentials", { ...SECRET, ...VERSIONED }),
  item("state", "webhook-deliveries.json", "the delivery ids of signed webhooks accepted lately, each kept until its timestamp is out of the window, and the tickets no check has finished yet (no secret)", VERSIONED),
  item("essential", "webhooks.json", "signed incoming webhooks: the id, watcher, owner and credential id of each (the secret is an encrypted credential)", VERSIONED),
  item("essential", "secrets.json", "encrypted tokens and credential keys (systems without the Keychain)", { ...SECRET, ...VERSIONED }),
  item("essential", "repos.json", "connected repositories", { ...PERSONAL, v: 2, field: "version" }),
  item("essential", "repo-enterprise.json", "which repositories are on a GitHub Enterprise Server host, and which keep the sign-in marker (ids only)", VERSIONED),
  // essential: it belongs to repos.json and credentials.json, so it never stays behind when they are copied
  item("essential", "repo-add.pending.json", "a repository add that a stop cut off before its token was saved, taken back at the next read (ids only, never the token)", { ...PERSONAL, ...VERSIONED }),
  item("essential", "sonar-off.json", "repositories kept out of SonarQube", VERSIONED),
  item("essential", "sonar-hold.json", "repositories whose daily release is held on new serious SonarQube findings", VERSIONED),
  // essential: it belongs to sonar-hold.json and repos.json, so it never stays behind when they are copied
  item("essential", "sonar-hold.pending.json", "an unfinished change of the release hold, put right at the next start or settings change", VERSIONED),
  // kept as opaque evidence: a record that did not parse may have any version field, so it is copied as it is (#1663)
  item("state", "sonar-hold.unresolved.json", "an unfinished change of the release hold that did not match the files, as an older version kept it"),
  item("state", "sonar-hold.unresolved.*.json", "an unfinished change of the release hold that did not match the files, kept to be looked at (one file each)"),
  item("essential", "review-acceptance.json", "per repository: the kind and outcome of the pr-review line comments, the posted counts per kind, and whether rarely accepted kinds are dropped (thread ids, pull request numbers and counts; no secret)", VERSIONED),
  item("essential", "standing-decisions.json", "the style rules each repository accepts without a fix for a limited time (rule ids and dates; no secret)", VERSIONED),
  item("essential", "repo-signing.json", "the signing key, required signatures and allowed signers of each repository", { ...PERSONAL, ...VERSIONED }),
  // essential: it belongs to repo-signing.json and repos.json, so it never stays behind when they are copied
  item("essential", "repo-signing.pending.json", "an unfinished change of the signing settings, put right at the next read", { ...PERSONAL, ...VERSIONED }),
  item("state", "repo-signing.unresolved.*.json", "an unfinished change of the signing settings that did not match the files, kept to be looked at (one file each)", PERSONAL),
  item("essential", "controller-off.json", "repositories where the controller changes nothing", VERSIONED),
  item("essential", "review-rules.json", "the review rules of each repository, for the pr-review flow", VERSIONED),
  item("essential", "run-docker.json", "repositories whose run containers get a Docker of their own for tests", VERSIONED),
  item("essential", "preview-environments.json", "which environment of each repository is used for previews of waiting stories (a name only), and a change whose audit line may not be written yet", VERSIONED),
  item("state", "preview-deploys.json", "the newest previews per story: branch, commit, state, link and who started it (never a token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "environment-checks.json", "the checks of the running app after each deploy or preview: addresses, status codes, times, the smoke workflow run and its artifact links, and who started the deploy (never a token)", { ...PERSONAL, ...VERSIONED }),
  item("essential", "environments.json","the environments an admin named for each repository (name, GitHub deployment environment, workflow, smoke paths)", VERSIONED),
  item("essential", "run-images.json", "the run image each repository names as its own, and the base version its last run found", VERSIONED),
  item("state", "controller-changes.json", "the controller's recent changes, for its limits (ids, setting names and times only)", VERSIONED),
  item("essential", "ai-accounts.json", "shared AI accounts (no secret) and which one each account's runs use", { ...PERSONAL, ...VERSIONED }),
  item("state", "ai-accounts-pending.json", "audit lines of an AI account removal that may not be written yet (ids and kinds only, never a secret)", { ...PERSONAL, ...VERSIONED }),
  item("state", "ai-accounts-pending.set-aside.*.json", "such a record that was not replayed, because the log shows another removal (ids and kinds only, never a secret)", { ...PERSONAL, ...VERSIONED }),
  item("state", "plugin-install-pending.json", "a plugin install whose audit line may not be written yet (the module name only, never options)", { ...PERSONAL, ...VERSIONED }),
  item("state", "plugin-install-pending-id.json", "the audit time that identifies that plugin install, so a recovery does not write its line twice (the module name and a time only)", { ...PERSONAL, ...VERSIONED }),
  item("state", "deploy-watch.json", "the watch after each deploy: rounds, verdicts, smoke run ids, rollback proposals and who started, dismissed or approved them (never a token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "deploys.json","the newest deploy of each environment: ref, commit, state, the GitHub run link and who started it (never a token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "deploys-pending.json", "a deploy whose audit line may not be written yet (names and actor only, never a token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "environments-pending.json", "an environments change whose audit line may not be written yet (names and actor only)", { ...PERSONAL, ...VERSIONED }),
  item("state", "deploy-token-pending.json", "a deploy token change whose audit line may not be written yet (action and actor only, never the token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "deploy-token-rev.json", "a random id that changes with every deploy token change, so a running server notices a change made by the command line (never the token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "copilot-token-pending.json", "a Copilot token change whose audit line may not be written yet (action and actor only, never the token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "copilot-token-tool.json", "the Keychain tool process of the Copilot token change that is running now (its id, pid and time, never the token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "copilot-token-busy.json","the Copilot token change that is running now (its id, process and time, never the token); older versions do not read it", { ...PERSONAL, ...VERSIONED }),
  item("essential", "app-repos.json","repositories of the GitHub App", { ...PERSONAL, ...VERSIONED }),
  item("essential", "limits.json", "limits per account", { ...PERSONAL, ...VERSIONED }),
  item("essential", "services-accounts.json", "the accounts of managed services", { ...PERSONAL, ...VERSIONED }),
  item("essential", "autonomy.json", "autonomy levels", { ...PERSONAL, ...VERSIONED }),
  item("essential", "repo-watchers.json", "watchers of repositories", VERSIONED),
  item("essential", "repo-watchers-downgrade.json", "the pr-review watchers and newer watcher options taken out of repo-watchers.json before going back to an older version (never a secret)", VERSIONED),
  item("essential", "workspaces-downgrade.json", "the team review rules taken out of config.yaml before going back to an older version (workspace ids and rule texts, free text an admin wrote: do not put a secret in it)", VERSIONED),
  item("state", "controller-suggestions.json", "suggested watcher changes that wait for an admin, and dismissed ones (never a secret)", { ...PERSONAL, ...VERSIONED }),
  item("state", "setting-backups.json", "backups of watcher changes, for undo (never a secret)", { ...PERSONAL, ...VERSIONED }),
  item("state", "setting-backups.*.done", "empty marks that a watcher change was saved, until its backup is completed"),
  item("state", "config-backups.json", "backups of settings changes, for undo (never a secret)", { ...PERSONAL, ...VERSIONED }),
  item("state", "config-backups.*.done", "empty marks that the settings were saved, until their backup is completed"),
  item("essential", "known_hosts", "SSH host keys"),
  tree("essential", "delivery-keys", "keys that sign delivery contracts", SECRET),
  item("essential", "skill-lifecycle.jsonl", "quarantined and revoked skill versions (a security record, never cleaned up)"),
  item("state", "ai-token.json", "notes about the AI token", VERSIONED),
  item("state", "sonar-token.json", "notes about the SonarQube token (when it was set)", VERSIONED),
  item("state", "sonar-projects.json", "the SonarQube project of each repository (made, or why not)", VERSIONED),
  item("state", "sonar-unscanned.json", "the repositories whose daily release could not be scanned with SonarQube (a cause code and a start time, no text)", VERSIONED),
  item("state", "sonar-records.json", "the open SonarQube findings (key hashes only) at recent scans of each repository, for the release hold", VERSIONED),
  item("machine", "cli-session.json", "the command line's sign-in", { ...SECRET, scope: "user" }),
  item("machine", "codex-logins/*.json", "Codex sign-ins of this computer", { ...PERSONAL, ...VERSIONED }),
  item("lock", "codex-logins/write-back.lock", "lock for writing a Codex sign-in back"),
  item("state", "onboarding/agents.json", "onboarding answers about the agents", VERSIONED),
  item("state", "onboarding-progress.json", "where each account is in the Get started guide", { ...PERSONAL, ...VERSIONED }),
  item("state", "policy-break-glass.json", "the active policy break-glass", { ...PERSONAL, ...VERSIONED }),
  item("lock", ".policy-break-glass.json.ending", "a break-glass that is being ended"),
  tree("lock", "auth.lock", "lock for writing accounts and settings"),
];

const CONTENT: CatalogueItem[] = [
  tree("essential", "flows", "your own flows"),
  tree("essential", "blocks", "your own blocks"),
  tree("essential", "policies", "policy packs, their last-known-good copies and replaced versions"),
  tree("essential", "promotions", "component versions and promotion records"),
  tree("essential", "tool-profiles", "tool profiles"),
  tree("essential", "context-selectors", "context selectors"),
  tree("essential", "starters", "your own starters"),
  tree("essential", "skill-releases", "published skill releases"),
  tree("essential", "skills", "administrator skills", { scope: "workspace" }),
  item("essential", "skills.lock.json", "pinned skill versions"),
  item("essential", "skill-overrides.yaml", "skill choices of the administrator", { v: 1, field: "schema" }),
  item("essential", "skill-approvals.json", "approved skill versions", { v: 1, field: "schema" }),
  item("essential", "data-selection.json", "the choice of what a move or backup takes along", VERSIONED),
];

const SERVER: CatalogueItem[] = [
  item("state", "queue.json", "the run queue", PERSONAL),
  item("state", "queue.json.story-start", "when a story job last started (a time), for the monitor after a restart"),
  item("state", "your-turn.json", "what waits for a person", PERSONAL),
  item("state", "status-comments.json", "status comments on issues"),
  item("state", "notices.json", "notices for the Mac", VERSIONED),
  item("state", "feed.json", "the change feed", VERSIONED),
  item("state", "clarity.json", "clarity results", VERSIONED),
  item("state", "notifications.json", "notifications already sent"),
  item("state", "red-base.json", "repositories whose base branch is red"),
  item("state", "reliability-budget.json", "the error budget of each repository and its overrides", VERSIONED),
  item("state", "reliability-week.json", "the weekly reliability report of this week", VERSIONED),
  item("state", "send-back-proposals.json", "the weekly proposals for the top cause of send-back rounds and their rounds before and after", VERSIONED),
  item("state", "reliability-up.json", "the minutes in which the server was up, for the reliability targets", VERSIONED),
  item("state", "reliability-releases.json", "the releases of main with the time each was installed", VERSIONED),
  item("state", "reliability-alerts.json", "the urgent reliability alerts that were sent, so none is sent twice", VERSIONED),
  item("state", "reliability-alerts-pending.json", "the urgent reliability alerts that are still being sent, and the channels that got them", VERSIONED),
  item("state", "reliability-alerts-plugin.json", "the plugin alerts that were sent, in the order they were last seen, so none is sent twice", VERSIONED),
  item("state", "reliability-alerts-failed.json", "the urgent reliability alerts that not every channel got after the last attempt, for `scf alerts retry`", VERSIONED),
  tree("lock", "reliability-alerts.json.lock", "held while the record of urgent alerts is changed"),
  tree("lock", "reliability-alerts.sending", "held for each urgent alert while a server is sending it"),
  item("state", "ci-watch.json", "GitHub CI of the watched repositories and its bug stories"),
  item("state", "docker-api-stories.json", "stories made about the Docker API"),
  item("state", "hand-merged.json", "stories whose work was merged on GitHub by hand", VERSIONED),
  item("state", "quarantine.json", "tests quarantined for failing only on a busy machine", { scope: "workspace", ...VERSIONED }),
  tree("lock", "quarantine.json.lock", "held while the quarantined tests are changed", { scope: "workspace" }),
  item("state", "security-rules.json", "scanner rules counted per repository and story, and their proposals", { scope: "workspace", ...VERSIONED }),
  tree("lock", "security-rules.json.lock", "held while the counted scanner rules are changed", { scope: "workspace" }),
  tree("lock", "security-rules.json.lock.recovered", "one folder for each dead lock of the counted scanner rules that was taken over, so a lock is taken over once", { scope: "workspace" }),
  // the engine changes the store of a sandboxed run's workspace in its own process (#1987), so these short-lived folders are seen there too
  tree("lock", "security-rules.json.lock.new-*", "a writer waiting for the lock of the counted scanner rules", { scope: "workspace" }),
  tree("lock", "security-rules.json.lock.done-*", "a lock of the counted scanner rules being given back", { scope: "workspace" }),
  item("state", "split-links.json", "links between split stories"),
  item("state", "issue-limits.json", "limits per issue", PERSONAL),
  item("essential", "refinements.json", "refinements", { ...PERSONAL, ...VERSIONED }),
  tree("essential", "campaigns", "campaigns: one change written once, with the repositories it applies to (one file each)", PERSONAL),
  item("state", "help.json", "Ask Foundry conversations", { ...PERSONAL, ...VERSIONED }),
  item("state", "help-holds.json", "what a model call of a question of Ask Foundry may cost, until its usage is stored (ids and amounts only)", { ...PERSONAL, ...VERSIONED }),
  item("state", "help-alone.json","which runs and changes Ask Foundry acted on without a press", VERSIONED),
  item("state", "help-self-heal.json", "which failed runs Ask Foundry investigated by itself, the cost and the question to the owner", { ...PERSONAL, ...VERSIONED }),
  item("state", "help-self-heal-spend.json", "what each investigation of self-healing spent on each day (run ids and amounts only)", { ...PERSONAL, ...VERSIONED }),
  item("state", "help-self-heal-actions.json","what self-healing did by itself on a failed run", { ...PERSONAL, ...VERSIONED }),
  history("help-stats.json", "daily quality numbers of Ask Foundry", "telemetry", "day", VERSIONED),
  tree("state", "change-pictures", "pictures of change requests", PERSONAL),
  tree("state", "release-builds", "state of release builds"),
  tree("state", "release-tags", "state of release tags"),
  tree("state", "releases", "built release files"),
  tree("state", "evals", "eval reports"),
  tree("state", "send-back-rules", "rule proposals handed to the learned review rules, and what they proposed and saw (kinds, times and hashes)"),
  tree("cache", "issue-lists", "issue lists read from GitHub", PERSONAL),
  tree("cache", "issue-states", "issue states read from GitHub"),
  tree("state", "work-posts", "which question comments, consumed answers and final status labels of each work-source watcher run were delivered (run ids and keys, no item text)"),
  tree("state", "jira-posts", "which comments and status changes of each Jira watcher run were delivered to Jira (run ids and post keys, no ticket text)"),
  tree("state", "linear-posts", "which comments and state changes of each Linear watcher run were delivered to Linear (run ids and post keys, no issue text)"),
  tree("state", "pr-fix", "the /fix commands of each pr-review watcher that wait for a later check, and where its sweep over the open pull requests is (comment and pull request numbers, times; no comment text)"),
  tree("state", "pr-review-resumes", "how often each pr-review watcher started a resume of a failed run at its posting step (run ids, counts, times; no pull request text)"),
  tree("state", "retry-asks", "the retries of failed stories asked for by removing the failed label that wait for their start (issue numbers, run ids, times; no issue text)"),
  tree("cache", "epic-forecasts", "epic forecasts"),
  tree("cache", "previews", "previews of repositories"),
  tree("cache", "generate", "logs of flow generation"),
  item("state", "metrics-share.json", "state of shared metrics", VERSIONED),
  item("cache", "metrics-share-last.json", "the last shared metrics report"),
  item("lock", "metrics-share.lock", "lock for sending shared metrics"),
  item("lock", "move-*.lock", "lock for moving a local project's stories"),
  item("lock", "project-*.lock", "lock for moving a local project to GitHub"),
];

const MACHINE: CatalogueItem[] = [
  item("machine", "import-pause.json", "an import waits for the owner: watchers and schedules are paused", { ...PERSONAL, ...VERSIONED }),
  item("machine", "redo-list.json", "what the owner sets up again after an import", VERSIONED),
  item("machine", "install.json", "the id of this install, and the installs it knows about", VERSIONED),
  item("machine", "retired.json", "this install is retired: the work moved to another computer", { ...PERSONAL, ...VERSIONED }),
  item("machine", "other-install.json", "another install was seen on the same repositories: watchers are paused", VERSIONED),
  item("machine", "handover.json", "the file that tells the old computer to retire", { ...PERSONAL, ...VERSIONED }),
  item("machine", "heartbeat.json", "the server's sign of life"),
  item("machine", "backup-state.json", "when the last backup and restore drill were, and the backup files this install made", VERSIONED),
  item("machine", "restart-guard.json", "guard against restart loops"),
  item("machine", "restart-intent.json", "a restart that was asked for"),
  item("machine", "self-update.json", "state of the self-update"),
  item("machine", "self-update-channel.json", "how the versions of the self-update ran, and the notes still to publish"),
  tree("lock", "self-update.json.lock", "lock for changing the state of the self-update"),
  item("machine", "self-update.json.claim-*", "who decided about a new version that was not yet confirmed"),
  tree("machine", "self-update-stage", "the build of a new version"),
  tree("machine", "containers", "the run container service: its socket and start-up lock (this computer only)"),
  tree("machine", "test-slot-waits", "runs waiting for a test slot"),
  item("state", "audit-sink-*.json", "how far each audit sink of a plugin has read the audit log, and how many lines it missed (never the text of a line)", VERSIONED),
  item("state", "audit-ids-intent.json", "a change of the audit id switch whose audit line is not written yet; no secret", VERSIONED),
  item("essential", "audit-ids.json", "whether new audit lines carry an id for a SIEM (on only when no older version reads this data folder); no secret", VERSIONED),
  item("state", "home-watch.json", "which runs of each repository changed the Keychain or the home folder", VERSIONED),
  tree("lock", "home-watch.lock", "lock for changing the home-watch state"),
  item("machine", "memory-growth.json", "memory measurements of the server"),
  item("machine", "service.log", "the log of the login service"),
  item("machine", "linger-enabled-by-scf", "a sign that `scf service install` switched on systemd linger for this account (Linux), so uninstall switches it off again"),
  tree("state", "service-backup", "copies of the installed service, kept while an install runs"),
  tree("machine", "services", "logs of managed services"),
  item("machine", ".migrated-from", "where this data folder was moved from"),
  item("machine", "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt", "the note in an old data folder that was moved"),
  tree("cache", "hooks", "the git hook of runs (written again when needed)"),
  tree("lock", "hooks/allow", "tokens that allow one protected push", SECRET),
  tree("cache", "tested-v2", "versions that passed their tests"),
];

const HISTORY: CatalogueItem[] = [
  history("audit.jsonl", "the audit log", "audit", "time", PERSONAL),
  history("usage/usage-*.jsonl", "usage events", "usage", "time"),
  history("telemetry/events-*.jsonl", "telemetry events", "telemetry", "time", { ...PERSONAL, v: 2, field: "version" }),
  history("monitor-findings.json", "monitor findings", "findings", "lastSeen", VERSIONED),
  history("monitor-incidents.json", "incidents the Foundry recorded by itself", "findings", "start", VERSIONED),
  history("monitor-incidents.product-faults.json", "incidents of serious product faults (kept apart so an older version cannot drop them)", "findings", "start", { ...PERSONAL, ...VERSIONED }),
  history("monitor-log*.jsonl", "the monitor's log", "findings", "at"),
  history("monitor-repairs*.jsonl", "automatic repairs", "findings", "at"),
  history("step-stats*.jsonl", "measures of each finished step", "findings", "at"),
  history("digest/*-*-*.md", "daily digests", "digests", "file-name"),
  history("docs/postmortems/*-*-*.md", "postmortems of incidents", "findings", "file-name"),
];

const JOBS: CatalogueItem[] = [
  item("state", "*.lost", "empty marks that history of a record was lost, for the reliability targets and the product fault lists"),
  item("state", "notices.json.broken-*", "a notices file that could not be read as notices, kept as it was (it may hold text that was not redacted)", PERSONAL),
  item("state", "monitor-findings.json.broken", "a findings file that could not be read"),
  item("state", "monitor-incidents.json.broken", "an incident file that could not be read"),
  item("state", "monitor-incidents.product-faults.json.broken", "a file of product fault incidents that could not be read", PERSONAL),
  item("state", "monitor-incidents.recovery.json", "the account logins and the search place that let the monitor take up a product fault's issue or gap story after a lost save (kept apart so an older version cannot drop them)", { ...PERSONAL, ...VERSIONED }),
  item("state", "monitor-incidents.recovery.json.broken", "a recovery file of the incident record that could not be read", PERSONAL),
  item("state", "product-faults.json", "faults the products of watched repositories reported, with their redacted alert text", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.investigations.json", "what the read-only investigation found for each product fault (kept apart so an older version cannot drop it)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.sources.json", "where each product fault from a fault source came from: its link and culprit (kept apart so an older version cannot drop them)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.sources.broken-*.json", "copies of a fault source file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-faults.resolved.json", "when a fault source said a product fault was resolved, such as a resolved PagerDuty incident (kept apart so an older version cannot drop it)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.resolved.broken-*.json", "copies of a resolved-note file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-faults.hotfix.json", "the urgent state of each product fault and the urgent alerts not yet applied: approvals and decisions of people (kept apart so an older version cannot drop them)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.stories.json", "the bug story made for each product fault, and why there is none (kept apart so an older version cannot drop it)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.verify.json", "the check of each product fault after its fix was released, the counts seen before, and the failed health checks (kept apart so an older version cannot drop it)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-faults.verify.broken-*.json", "copies of a fault check file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-faults.stories.broken-*.json", "copies of a fault story file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-faults.investigations.broken-*.json", "copies of an investigation file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-faults.broken-*.json", "copies of a fault file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-fault-polls.json", "where polling of each fault source stopped: an opaque mark of the plugin and the time polling began (no token)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-fault-polls.broken-*.json", "copies of a fault poll file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "product-health.json", "health faults the Foundry found in the products of watched repositories (a check's address and a fixed reason)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-health-pending.json", "health faults that must open but are not written yet (an address and a fixed reason)", { ...PERSONAL, ...VERSIONED }),
  item("state", "product-health.broken-*.json", "copies of a health fault file that could not be read or was partly damaged, one per recovery", PERSONAL),
  item("state", "monitor-unsent.json", "failed fixes not yet written to the monitor's logs", VERSIONED),
  item("state", "monitor-unsent.json.broken", "a file of unsent failed fixes that could not be read"),
  item("state", "monitor-guard.json","the monitor's switch and circuit breaker", PERSONAL),
  item("state", "monitor-guard.json.broken*", "a guard file that could not be read", PERSONAL),
  item("state", "monitor-stories.json", "the bug stories made in the last 7 days, the count behind the day limit", VERSIONED),
  item("state", "monitor-alarm.json", "since when the monitor has been off or silent"),
  item("state", "monitor-investigations.json", "what the monitor's investigations cost today"),
  item("state", "monitor-repair-state.json","how often in a row each automatic repair failed", VERSIONED),
  item("state", "monitor-repair-state.json.broken", "a repair state file that could not be read"),
  tree("lock", "monitor-repair-state.lock", "lock of the repair state"),
  tree("lock", "monitor.lock", "lock of the monitor"),
  tree("lock", "monitor-log.lock", "lock of the monitor's log"),
  tree("lock", "monitor-stories.lock", "lock of the count of bug stories"),
  tree("lock", "monitor-repairs.lock", "lock of the repair log"),
  tree("lock", "step-stats.lock", "lock of the step measures"),
  item("machine", "digest/report.md", "the last digest"),
  item("machine", "digest/digest.log", "the log of the digest job"),
  tree("machine", "governor", "the governor's state and caps"),
  tree("machine", "watchdog", "the watchdog's state"),
  tree("machine", "housekeeping", "the housekeeping job's state"),
  tree("state", "analyst", "advice and tuning of the analyst"),
  tree("state", "flaky", "flaky tests"),
  tree("state", "test-runs", "times of full runs of the Foundry's own tests"),
  tree("state", "limits", "advice about limits"),
  tree("cache", "blockage", "the blockage report"),
];

const SKILLS: CatalogueItem[] = [
  ...["skill-approvals", "skill-auto-updates", "skill-update-checks", "skill-plans", "skill-quarantine", "skill-library-choices"].map((n) =>
    tree("lock", `${n}.lock`, "a lock of the skill store"),
  ),
  tree("lock", "skill-auto-update-*.lock", "lock of the automatic update of one skill source"),
  item("state", "skill-auto-updates.json", "automatic skill updates", { v: 1, field: "schema" }),
  item("state", "skill-update-checks.json", "checks for skill updates", { v: 1, field: "schema" }),
  item("state", "skill-library-choices.json", "library versions of built-in skills the owner chose", { v: 1, field: "schema" }),
  item("state", "skill-gaps.json", "missing skills", VERSIONED),
  item("cache", "skill-source-candidates.json", "found skill sources"),
  tree("state", "skill-quarantine", "imported skills that wait for review"),
  tree("state", "skill-evaluations", "evaluations of staged skills"),
  tree("state", "skill-effects", "measured effects of skills"),
  tree("state", "skill-plans", "skill requests of plans"),
];

const RUN_DATA: CatalogueItem[] = [
  tree("lock", "locks", "area locks and markers of running runs", { scope: "workspace" }),
  tree("lock", "test-slots", "the test slots of this computer"),
  tree("lock", "sandbox-guard", "Linux: what the sandboxed steps that work now may not leave in their run folder"),
  item("lock", "workspaces/*/test-slots", "a workspace's link to the test slots", { id: "workspace-test-slots-link" }),
  tree("state", "learnings", "what runs learned about repositories", { scope: "workspace" }),
  tree("cache", "agent-java", "the Java stand-in for agents", { scope: "workspace" }),
  tree("cache", "cache", "package caches of sandboxed steps", { scope: "workspace" }),
  tree("cache", "mirrors", "local copies of GitHub repositories that runs clone from"),
  tree("state", "repo-broker", "the pull requests a run opened or merged through a code platform of a plugin (one file per run)"),
  tree("cache", "ws-fix", "throwaway copies of workspaces for the dry check of a workspace fix"),
];

/** The items of one run folder. A run folder is one record: flows may write any file into it. */
function runItems(root: string, prefix: string, scope: ItemScope): CatalogueItem[] {
  const at = (path: string) => ({ id: `${prefix}${path}`, scope });
  const run = (rel: string) => `${root}/${rel}`;
  return [
    history(root, "run records", "runs", "startedAt", { ...at(root), ...PERSONAL, type: "tree" }),
    tree("machine", run("workspace"), "run workspaces", at(run("workspace"))),
    ...["home", "sign-in"].map((n) => tree("machine", run(n), n === "home" ? "agent home folders of runs" : "sign-in files of runs", { ...at(run(n)), ...SECRET })),
    ...["tmp", "reference", "release"].map((n) => tree("cache", run(n), `the ${n} folders of runs`, at(run(n)))),
    history(run("logs"), "step logs", "runs", "mtime", { ...at(run("logs")), ...PERSONAL, type: "tree" }),
    history(run("tests*.log"), "test records", "runs", "mtime", at(run("tests*.log"))),
    item("lock", run(".state.lock"), "lock of a run's state", { ...at(run(".state.lock")), type: "tree" }),
    item("lock", run("driver.lock"), "which process drives a run", { ...at(run("driver.lock")), v: 1, field: "version" }),
    item("lock", run("step-pids"), "processes of running steps", { ...at(run("step-pids")), type: "tree" }),
    item("lock", run("slot-waits"), "steps waiting for a test slot", { ...at(run("slot-waits")), type: "tree" }),
  ];
}

/**
 * Temporary copies beside a secret or personal file: they hold what their source holds, so they have its sensitivity.
 * (A temporary file inside a tree belongs to the tree.)
 */
function tempItems(source: CatalogueItem): CatalogueItem[] {
  if (source.type !== "file" || source.sensitivity === "normal") return [];
  const cut = source.path.lastIndexOf("/") + 1;
  const dir = source.path.slice(0, cut);
  const name = source.path.slice(cut);
  return [`${source.path}.tmp`, `${source.path}.*.tmp`, `${source.path}.tmp-*`, `${dir}.${name}.*.tmp`].map((path) =>
    item("cache", path, `a temporary copy of ${source.path}`, { scope: source.scope, sensitivity: source.sensitivity }),
  );
}

/** Leftovers that may be anywhere. Every other item wins over them. */
const ANYWHERE: CatalogueItem[] = [
  ...["**/*.tmp", "**/*.tmp-*", "**/.tmp-*", "**/.DS_Store"].map((p) => item("cache", p, "a temporary or system file", { type: "any" })),
  ...["**/*.break", "**/*.stale-*"].map((p) => item("lock", p, "left over from breaking a stale lock", { type: "any" })),
];

const NAMED: CatalogueItem[] = [
  ...ACCOUNTS, ...CONTENT, ...SERVER, ...MACHINE, ...HISTORY, ...JOBS, ...SKILLS, ...RUN_DATA,
  ...runItems("runs/*", "", "workspace"),
  ...runItems("runs-archive/*", "archived-", "install"),
];

export const CATALOGUE: readonly CatalogueItem[] = [...NAMED, ...NAMED.flatMap(tempItems), ...ANYWHERE];

/** Folders that only hold items. */
export const CONTAINERS: readonly string[] = [
  "runs", "workspaces/*/runs", "runs-archive", "workspaces", "workspaces/*", "codex-logins", "onboarding", "usage", "telemetry", "digest", "docs", "docs/postmortems",
];

/** The patterns of an item: one of scope `workspace` is also in every workspace folder. */
export function patternsOf(i: CatalogueItem): string[] {
  return i.scope === "workspace" ? [i.path, `workspaces/*/${i.path}`] : [i.path];
}

const segmentRe = (s: string) => new RegExp(`^${s.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`, "s");

interface Pattern {
  item: CatalogueItem;
  segments: RegExp[];
  anywhere: boolean;
  /** Specificity: literal segments, then fewer stars, then longer literal text. */
  rank: [number, number, number];
}

function compile(i: CatalogueItem, pattern: string): Pattern {
  const anywhere = pattern.startsWith("**/");
  const parts = (anywhere ? pattern.slice(3) : pattern).split("/");
  const rest = parts.join("/");
  const stars = rest.split("*").length - 1;
  return { item: i, segments: parts.map(segmentRe), anywhere, rank: [parts.filter((p) => !p.includes("*")).length, -stars, rest.length - stars] };
}

const bySpecificity = (a: Pattern, b: Pattern) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2];
const ALL_PATTERNS = CATALOGUE.flatMap((i) => patternsOf(i).map((p) => compile(i, p)));
const EXACT = ALL_PATTERNS.filter((p) => !p.anywhere).sort(bySpecificity);
const LEFTOVER = ALL_PATTERNS.filter((p) => p.anywhere).sort(bySpecificity);
const CONTAINER_SEGMENTS = CONTAINERS.map((c) => c.split("/").map(segmentRe));

const fits = (type: ItemType, entry: EntryType) => type === "any" || (type === "tree" ? entry === "dir" : entry !== "dir");
const sameSegments = (res: RegExp[], segs: string[]) => res.length === segs.length && res.every((re, n) => re.test(segs[n]!));

/** The item whose own pattern names this path (not a leftover, and not the tree around it). */
export function exactItem(rel: string, entry: EntryType): CatalogueItem | undefined {
  const segs = rel.split("/");
  return EXACT.find((p) => fits(p.item.type, entry) && sameSegments(p.segments, segs))?.item;
}

/** The `**\/` item of this path. */
export function leftoverItem(rel: string, entry: EntryType): CatalogueItem | undefined {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return LEFTOVER.find((p) => fits(p.item.type, entry) && p.segments[0]!.test(name))?.item;
}

export function isContainer(rel: string, entry: EntryType): boolean {
  const segs = rel.split("/");
  return entry === "dir" && CONTAINER_SEGMENTS.some((c) => sameSegments(c, segs));
}

/** True when an item (not a leftover) could name something below this folder. */
export function couldMatchBelow(rel: string): boolean {
  const segs = rel.split("/");
  return EXACT.some((p) => p.segments.length > segs.length && segs.every((s, n) => p.segments[n]!.test(s)));
}

/**
 * The most specific item of a path: the item that names it, else the nearest tree around it, else a leftover item
 * (of the path itself, or of a folder around it). Undefined for a container and for a path the catalogue does not know.
 */
export function matchItem(rel: string, entry: EntryType): CatalogueItem | undefined {
  const exact = exactItem(rel, entry);
  if (exact) return exact;
  const segs = rel.split("/");
  const parents = segs.slice(1).map((_, n) => segs.slice(0, n + 1).join("/")).reverse(); // nearest first
  for (const parent of parents) {
    const around = exactItem(parent, "dir");
    if (around) return around;
  }
  if (isContainer(rel, entry)) return undefined;
  const own = leftoverItem(rel, entry);
  if (own) return own;
  for (const parent of parents) {
    const around = isContainer(parent, "dir") ? undefined : leftoverItem(parent, "dir");
    if (around) return around;
  }
  return undefined;
}
