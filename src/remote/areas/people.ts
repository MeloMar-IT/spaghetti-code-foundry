import { cols, fields, pick, table, type Column } from "../render.js";
import type { Cmd, Flag } from "../spec.js";

type Obj = Record<string, unknown>;
const obj = (d: unknown): Obj => (d && typeof d === "object" && !Array.isArray(d) ? (d as Obj) : {});
const list = (d: unknown): unknown[] => (Array.isArray(d) ? d : []);

const USER_KEYS = ["id", "name", "email", "role", "status", "hasPassword", "lockedUntil", "lastSignIn", "created", "runs"];
const user = (d: unknown) => fields(obj(d).user, USER_KEYS);

/**
 * An answer with a set-password token. The token is printed because handing it over is what the call is for;
 * the server keeps only a hash, so it cannot be shown a second time.
 */
const withToken = (d: unknown) =>
  [
    user(d),
    "",
    `set-password token (shown once): ${String(obj(d).token ?? "")}`,
    `valid until: ${String(obj(d).expires ?? "")}`,
    "The account sets its password at <server address>/#/set-password/<token>.",
  ].join("\n");

const SERVICE_KEYS = ["id", "name", "status", "token", "lastUse", "expires", "scope", "actsFor", "actsForName", "created", "runs"];
const BY_EMAIL = " (<id>: its id or e-mail address)";
const ACTS_FOR_FLAG: Flag = { type: "string", help: 'the id of the person whose work it sees and answers; "" for nobody' };
/** A service account with its token: printed because handing it over is what the call is for; the server keeps only a hash. */
const serviceWithToken = (d: unknown) => [fields(obj(d).account, SERVICE_KEYS), "", `token (shown once): ${String(obj(d).token ?? "")}`, "Use it only on this computer: Authorization: Bearer <token>."].join("\n");

const LIMIT_KEYS =["maxConcurrent", "maxRunsPerDay", "dailyBudgetUsd"];
/** The defaults as lines, then one row per account that has limits of its own. */
function limits(d: unknown): string {
  const users = Object.entries(obj(obj(d).users)).map(([account, own]) => ({ account, ...obj(own) }));
  return [
    "defaults:",
    (fields(obj(d).defaults, LIMIT_KEYS) || "none").replace(/^/gm, "  "),
    "",
    table(users, cols("account", ...LIMIT_KEYS), "no account has limits of its own"),
  ].join("\n");
}

// "null" must be possible (it clears a limit), so the value is read as JSON: a number or null.
const limit = (key: string, what: string): Flag => ({ type: "string", as: "json", key, help: `${what}; null clears it` });
const LIMIT_FLAGS: Record<string, Flag> = {
  "max-concurrent": limit("maxConcurrent", "runs at the same time (a whole number)"),
  "max-runs-per-day": limit("maxRunsPerDay", "runs per day (a whole number)"),
  "daily-budget": limit("dailyBudgetUsd", "the budget per day in USD"),
};

const appRepos = (d: unknown) => {
  const repos = list(obj(d).repos);
  return repos.length ? repos.join("\n") : "no repositories allowed";
};

/** Who or what an audit line is about: an account by name, anything else as its text. */
const party = (v: unknown): string => {
  const p = obj(v);
  return String(p.name ?? p.text ?? p.type ?? "");
};

const AI_COLS: Column[] = cols("id", "name", "kind", "fingerprint", "created", "ready", "assigned");
const aiAccounts = (d: unknown) =>
  table(list(d).map((a) => ({ ...obj(a), assigned: list(obj(a).assigned).map((u) => `${String(obj(u).userName)} (${String(obj(u).agent)})`).join(", ") })), AI_COLS, "no AI accounts");
const aiAccountsOf = (d: unknown) =>
  ["claude", "codex"].map((agent) => {
    const a = obj(obj(d)[agent]);
    return `${agent}: ${a.id === undefined ? "the owner's setup" : `${String(a.name)} (${String(a.id)})`}`;
  }).join("\n");
function audit(d: unknown): string {
  const rows = list(obj(d).entries).map((e) => ({ ...obj(e), actor: party(obj(e).actor), target: party(obj(e).target) }));
  const more = obj(d).more ? "\nThere are older lines: narrow the search with --to, or use scf audit export." : "";
  return table(rows, [...cols("time", "actor", "action", "target", "result"), { key: "detail", max: 70 }], "no audit lines") + more;
}
const AUDIT_FLAGS: Record<string, Flag> = {
  user: { type: "string", help: "only lines by or about this account (its id)" },
  action: { type: "string", help: "only this action, e.g. sign-in" },
  from: { type: "string", help: "not before this time, e.g. 2026-10-02T09:00:00Z" },
  to: { type: "string", help: "not after this time" },
};

const SECRET_COLS: Column[] = [...cols("id", "type", "name", "fingerprint", "created"), { key: "lastUsed", head: "last used" }];

const REPO_COLS: Column[] = [...cols("id"), { key: "url", max: 50 }, ...cols("method"), { key: "account.email", head: "owner" }, { key: "account.status", head: "owner status" }];
const repo = (d: unknown) => fields(d, ["id", "url", "github", "method", "account.email", "settings", "ready", "watcherProblem"]);

const WATCHER_COLS: Column[] = [...cols("id", "source", "flow", "every", "enabled"), { key: "state.name", head: "state" }];
const watcher = (d: unknown) => fields(d, ["id", "repoId", "github_repo", "owner", "source", "flow", "label", "every", "enabled", "task", "at", "timezone"]);
/** Why a setting is changed: kept with the backup of the change (at most 200 characters). */
const REASON_FLAG: Record<string, Flag> = { reason: { type: "string", to: "query", help: "why you make this change (kept with its backup, at most 200 characters)" } };

const BACKUP_COLS: Column[] = [
  ...cols("id", "at"), { key: "by.name", head: "who" }, ...cols("action"), { key: "watcherId", head: "watcher" }, { key: "reason", max: 40 },
  { key: "canUndo", head: "undo" },
];

const WATCHER_FLAGS: Record<string, Flag> = {
  source: { type: "string", help: "issues (default), pr-feedback, ci-failures, schedule or pr-review" },
  flow: { type: "string", help: "the flow to run (default: the flow for the source)" },
  label: { type: "string", help: "issues: the label that starts a run" },
  every: { type: "string", help: "how often to check, e.g. 5m" },
  task: { type: "string", help: "schedule: what the run should do" },
  at: { type: "string", help: 'schedule: once a day at this time, e.g. "17:00"' },
  "max-per-tick": { type: "string", as: "number", key: "max_per_tick", help: "how many runs one check may start" },
};

/** Accounts and administration: accounts, your own password and stored secrets, the audit log, and what only an admin may do. */
export const PEOPLE: Cmd[] = [
  // ---- accounts (admin) ----
  { area: "users", action: "list", method: "GET", path: "users",
    show: (d) => table(list(d), [...cols("id", "name", "email", "role", "status"), { key: "hasPassword", head: "password" }, { key: "lastSignIn", head: "last sign-in" }, ...cols("runs")], "no accounts") },
  { area: "users", action: "add", method: "POST", path: "users", args: ["name", "email"], fixed: { role: "user" },
    confirm: "This makes an admin: the account can read and change everything.", confirmIf: (body) => body.role !== "user",
    flags: { role: { type: "string", help: "admin or user (default user)" } },
    help: "add an account without a password; prints its set-password token, which is shown once", show: withToken },
  // the same call changes the role: that is `users role`, which asks first
  { area: "users", action: "set", method: "PUT", path: "users/:id", args: ["id"], locked: ["role"], help: `change the name or e-mail of an account${BY_EMAIL}`,
    flags: { name: { type: "string", help: "the new name" }, email: { type: "string", help: "the new e-mail address" } }, show: user },
  { area: "users", action: "role", method: "PUT", path: "users/:id", args: ["id", "role"], help: `make an account an admin or a user${BY_EMAIL}`,
    confirm: "This changes what the account may do: an admin can read and change everything.", show: user },
  { area: "users", action: "block", method: "POST", path: "users/:id/block", args: ["id"], help: `block an account, end its sessions and cancel its queued jobs${BY_EMAIL}`,
    flags: { "stop-work": { type: "boolean", help: "also stop the runs of the account that are running now" } },
    confirm: "This ends the sessions of the account and cancels its queued jobs.",
    show: (d) => `${user(d)}\ncancelled: ${JSON.stringify(obj(d).cancelled ?? null)}` },
  { area: "users", action: "unblock", method: "POST", path: "users/:id/unblock", args: ["id"], help: `unblock an account${BY_EMAIL}`, show: user },
  { area: "users", action: "unlock", method: "POST", path: "users/:id/unlock", args: ["id"], help: `remove the lock after too many wrong tries${BY_EMAIL}`, show: user },
  { area: "users", action: "link", method: "POST", path: "users/:id/link", args: ["id"],
    help: `a new set-password token for an account without a password; it is shown once and replaces the old one${BY_EMAIL}`, show: withToken },
  { area: "users", action: "reset", method: "POST", path: "users/:id/reset", args: ["id"],
    help: `take the password of an account away and print a set-password token, which is shown once${BY_EMAIL}`,
    confirm: "This takes the password of the account away and ends its sessions.", show: withToken },
  { area: "users", action: "remove", method: "DELETE", path: "users/:id", args: ["id"], help: `delete an account with its sessions, repositories and stored secrets${BY_EMAIL}`,
    confirm: "This deletes the account with its sessions, repositories, refinement sessions and stored secrets." },
  { area: "users", action: "limits", method: "GET", path: "users/limits", help: "the default limits and the limits of single accounts", show: limits },
  { area: "users", action: "set-default-limits", method: "PUT", path: "users/limits", flags: LIMIT_FLAGS, help: "set or clear the default limits for all accounts", show: limits },
  { area: "users", action: "set-limits", method: "PUT", path: "users/:id/limits", args: ["id"], flags: LIMIT_FLAGS, help: `set or clear the limits of one account${BY_EMAIL}`, show: limits },
  { area: "users", action: "app-repos", method: "GET", path: "users/:id/app-repos", args: ["id"], help: `the repositories an account may connect through the GitHub App${BY_EMAIL}`, show: appRepos },
  { area: "users", action: "set-app-repos", method: "PUT", path: "users/:id/app-repos", args: ["id"],
    flags: { repos: { type: "string", as: "list", required: true, help: 'all allowed repositories, with commas: owner/name or owner/*; "" allows none' } },
    help: `set the repositories an account may connect through the GitHub App (replaces the list)${BY_EMAIL}`,
    confirm: "This replaces the whole list of repositories the account may connect through the GitHub App.", show: appRepos },

  { area: "users", action: "ai-account", method: "PUT", path: "users/:id/ai-account", args: ["id"],
    flags: {
      claude: { type: "string", help: 'the id or the name of the AI account for Claude steps; "" for the owner\'s setup; name:<name> for a name that looks like an id' },
      codex: { type: "string", help: 'the id or the name of the AI account for Codex steps; "" for the owner\'s setup; name:<name> for a name that looks like an id' },
    },
    help: `choose the shared AI account of an account for its Claude and Codex steps${BY_EMAIL}`, show: aiAccountsOf },

  // ---- roles and grants (admin, #1702) ----
  { area: "roles", action: "list", method: "GET", path: "roles", help: "the permissions, the built-in and custom roles, and the grants of each account",
    show: (d) => [
      table(list(obj(d).roles).map((r) => ({ ...obj(r), permissions: list(obj(r).permissions).join(", ") || "none" })), [...cols("name"), { key: "builtIn", head: "built in" }, { key: "permissions", max: 90 }], "no roles"),
      "",
      table(list(obj(d).grants).map((g) => ({ ...obj(g), grants: JSON.stringify(obj(g).grants) })), [...cols("userId", "email"), { key: "grants", max: 90 }], "no account has grants"),
    ].join("\n") },
  { area: "roles", action: "add", method: "POST", path: "roles", args: ["name"],
    flags: { permissions: { type: "string", as: "list", required: true, help: 'the permissions, with commas, e.g. "see-work,approve"; "" gives none' } },
    help: "make a custom role", show: (d) => fields(obj(d).role, ["name", "permissions"]) },
  { area: "roles", action: "set", method: "PUT", path: "roles/:name", args: ["name"],
    flags: { permissions: { type: "string", as: "list", required: true, help: 'all permissions of the role, with commas; "" gives none' } },
    help: "replace the permissions of a custom role", confirm: "This replaces the permissions of the role for every account that holds it.", show: (d) => fields(obj(d).role, ["name", "permissions"]) },
  { area: "roles", action: "remove", method: "DELETE", path: "roles/:name", args: ["name"], help: "delete a custom role that no account holds",
    confirm: "This deletes the role.", show: () => "removed" },
  { area: "users", action: "grants", method: "PUT", path: "users/:id/grants", args: ["id"],
    flags: { grants: { type: "string", as: "json", required: true, help: 'all grants of the account as JSON, e.g. \'[{"role":"reader","workspace":"default"}]\' or {"role":"reader","repo":"<repository id>"}; [] takes them all away' } },
    help: `set the roles of an account for a workspace or a repository (replaces the list)${BY_EMAIL}`,
    confirm: "This replaces all grants of the account; a grant can only take rights away.", show: (d) => `${String(obj(d).userId ?? "")}: ${JSON.stringify(obj(d).grants ?? [])}` },

  // ---- service accounts (admin): accounts for programs, with a bearer token and a scope of routes ----
  { area: "service-accounts", action: "list", method: "GET", path: "service-accounts", help: "the service accounts with their scope, token state and last use",
    show: (d) => table(list(obj(d).accounts).map((a) => ({ ...obj(a), lastUse: obj(a).lastUse ?? "never", scope: list(obj(a).scope).join(", ") || "none" })), [...cols("id", "name", "status", "token"), { key: "lastUse", head: "last use" }, { key: "scope", max: 70 }], "no service accounts") },
  { area: "service-accounts", action: "add", method: "POST", path: "service-accounts", args: ["name"],
    flags: { scope: { type: "string", as: "list", required: true, help: 'the routes it may call, with commas, as rule keys such as "GET runs"; "" allows none' }, "acts-for": ACTS_FOR_FLAG },
    help: "add an account for a program; prints its token, which is shown once", show: serviceWithToken },
  { area: "service-accounts", action: "set", method: "PUT", path: "service-accounts/:id", args: ["id"], help: "change the name, the scope or the person of a service account (a scope replaces the whole list)",
    flags: { name: { type: "string", help: "the new name" }, scope: { type: "string", as: "list", help: 'all routes it may call, with commas; "" allows none' }, "acts-for": ACTS_FOR_FLAG },
    confirm: "This changes what the program may call or whose work it sees.", confirmIf: (body) => body.scope !== undefined || body.actsFor !== undefined, show: (d) => fields(obj(d).account, SERVICE_KEYS) },
  { area: "service-accounts", action: "rotate", method: "POST", path: "service-accounts/:id/rotate", args: ["id"],
    help: "give a service account a new token; the old one stops at once; the new one is shown once", confirm: "The old token stops working at once.", show: serviceWithToken },
  { area: "service-accounts", action: "revoke", method: "POST", path: "service-accounts/:id/revoke", args: ["id"],
    confirm: "The token stops working at once; rotate gives a new one.", show: (d) => fields(obj(d).account, SERVICE_KEYS) },

  // ---- your own account ----
  { area: "account", action: "password", method: "POST", path: "password",
    prompts: [{ field: "current", label: "Current password", hidden: true }, { field: "password", label: "New password", hidden: true, twice: true }],
    show: () => "the password was changed; the other sessions of the account have ended" },

  // ---- your stored secrets ("credential" is a file command) ----
  { area: "secrets", action: "list", method: "GET", path: "credentials", help: "your stored secrets (never their values)", show: (d) => table(list(d), SECRET_COLS, "no stored secrets") },
  { area: "secrets", action: "add", method: "POST", path: "credentials", args: ["name"], fixed: { type: "token" },
    flags: { type: { type: "string", help: "token (default) or ssh-key; a key has many lines: give it with --data @file.json" } },
    prompts: [{ field: "secret", label: "Secret", hidden: true }],
    help: "store a secret; its value is asked for and never shown again", show: (d) => fields(d, ["id", "type", "name", "fingerprint", "created"]) },
  { area: "secrets", action: "remove", method: "DELETE", path: "credentials/:id", args: ["id"], help: "remove a stored secret",
    confirm: "This removes the stored secret; what uses it stops working.", show: () => "removed" },

  // ---- audit log (admin) ----
  { area: "audit", action: "list", method: "GET", path: "audit", flags: AUDIT_FLAGS, help: "read the audit log, newest first (at most 500 lines)", show: audit },
  { area: "audit", action: "export", method: "GET", path: "audit/export", flags: AUDIT_FLAGS, help: "print the audit log as CSV, with the same filters",
    show: (d) => (typeof d === "string" ? d.trimEnd() : JSON.stringify(d)) },

  // ---- admin: the repositories and secrets of all accounts, and the view of a user's display ----
  { area: "admin", action: "repos", method: "GET", path: "admin/repos", show: (d) => table(list(d), REPO_COLS, "no repositories") },
  { area: "admin", action: "repo-settings", method: "PUT", path: "admin/repos/:id/settings", args: ["id"],
    flags: {
      "test-command": { type: "string", help: "the command that runs the tests" },
      docs: { type: "string", as: "list", help: "paths of the documents, with commas" },
      "protected-branches": { type: "string", as: "list", help: "branch patterns nothing may push to, with commas" },
      "main-branch": { type: "string", help: "the name of the main branch" },
      "develop-branch": { type: "string", help: "the name of the develop branch" },
      "release-recipe": { type: "string", help: "the release-build recipe as YAML text, e.g. \"$(cat recipe.yaml)\"" },
    },
    help: "set all settings of a repository at once; a setting you leave out is cleared",
    confirm: "This replaces all settings of the repository: a setting you do not name is cleared.", show: repo },
  { area: "admin", action: "repo-ready", method: "PUT", path: "admin/repos/:id/ready", args: ["id"],
    flags: { items: { type: "string", as: "json", required: true, help: `the whole list as JSON, e.g. '[{"text":"Has a test plan"}]'; null puts the default list back` } },
    confirm: "This replaces the Definition of Ready of the repository.", show: repo },
  { area: "admin", action: "repo-budget-show", method: "GET", path: "admin/repos/:id/budget", args: ["id"],
    help: "the daily spending cap of a repository, the Simple default, the cap in effect and today's spend" },
  { area: "admin", action: "repo-budget", method: "PUT", path: "admin/repos/:id/budget", args: ["id"],
    flags: { "daily-budget-usd": { type: "string", as: "json", required: true, help: "the cap in USD, a number above 0; null clears it" } },
    help: "set or clear the daily spending cap of a repository" },
  { area: "admin", action: "standing-decisions", method: "GET", path: "admin/repos/:id/standing-decisions", args: ["id"],
    help: "the style rules whose static-check failures are accepted for a while, with the day each decision ends" },
  { area: "admin", action: "standing-decisions-set", method: "PUT", path: "admin/repos/:id/standing-decisions", args: ["id"],
    flags: { rules: { type: "string", as: "json", required: true, help: `the whole list as JSON, e.g. '[{"rule":"semi","days":14}]' (1 to 30 days; 14 when left out); [] removes all` } },
    help: "set the style rules whose static-check failures are accepted for a while; a rule you leave out is no longer accepted",
    confirm: "This replaces the standing decisions of the repository: a rule you do not name is no longer accepted." },
  { area: "admin", action: "repo-transfer", method: "POST", path: "admin/repos/:id/transfer", args: ["id", "email"],
    confirm: "This moves the repository to the other account; a personal token stored for it is removed.", show: repo },
  { area: "admin", action: "watchers", method: "GET", path: "admin/repos/:id/watchers", args: ["id"], show: (d) => table(list(d), WATCHER_COLS, "no watchers") },
  // <id> is the repository; the watcher's own id is a body field with the same name, so it is a flag
  { area: "admin", action: "watcher-add", method: "POST", path: "admin/repos/:id/watchers", args: ["id"],
    flags: { id: { type: "string", required: true, help: "the id of the new watcher (<id> is the repository)" }, ...WATCHER_FLAGS, ...REASON_FLAG },
    help: "add a watcher to a repository (<id>) on GitHub; it starts switched on", show: watcher },
  { area: "admin", action: "watcher-set", method: "PUT", path: "admin/repos/:id/watchers/:wid", args: ["id", "wid"], flags: { ...WATCHER_FLAGS, ...REASON_FLAG },
    help: "change options of a watcher of a repository", show: watcher },
  { area: "admin", action: "watcher-enable", method: "PUT", path: "admin/repos/:id/watchers/:wid", args: ["id", "wid"], fixed: { enabled: true }, flags: REASON_FLAG, help: "switch a watcher of a repository on", show: watcher },
  { area: "admin", action: "watcher-disable", method: "PUT", path: "admin/repos/:id/watchers/:wid", args: ["id", "wid"], fixed: { enabled: false }, flags: REASON_FLAG, help: "switch a watcher of a repository off", show: watcher },
  { area: "admin", action: "watcher-remove", method: "DELETE", path: "admin/repos/:id/watchers/:wid", args: ["id", "wid"],
    flags: REASON_FLAG, confirm: "This deletes the watcher; it starts no more runs.", show: () => "removed" },
  { area: "admin", action: "settings-history", method: "GET", path: "admin/setting-backups",
    flags: { repo: { type: "string", help: "only changes of this repository (its id)" }, watcher: { type: "string", help: "only changes of this watcher (its id)" }, limit: { type: "string", as: "number", help: "how many, newest first (1 to 200, default 50)" } },
    help: "the recent changes of watcher settings, newest first, with who, when, why and whether each can be undone",
    show: (d) => table(list(d), BACKUP_COLS, "no changes kept") },
  { area: "admin", action: "settings-undo", method: "POST", path: "admin/setting-backups/:id/undo", args: ["id"], flags: REASON_FLAG,
    confirm: "This puts the watcher back to its value before that change.",
    help: "undo one change of a watcher (<id> from settings-history); the undo is kept too, so it can be undone again",
    show: (d) => `undone: ${String(pick(d, "undo.watcherId") ?? "")}` },
  { area: "admin", action: "secrets", method: "GET", path: "admin/credentials", help: "the stored secrets of all accounts (never their values)",
    show: (d) => table(list(d), [{ key: "ownerName", head: "owner" }, ...SECRET_COLS], "no stored secrets") },
  { area: "admin", action: "ai-accounts", method: "GET", path: "admin/ai-accounts", help: "the shared AI accounts and who uses them (never their secrets)", show: aiAccounts },
  { area: "admin", action: "ai-account-add", method: "POST", path: "admin/ai-accounts", args: ["name"],
    flags: { kind: { type: "string", required: true, help: "anthropic-api-key, claude-oauth-token or openai-api-key" } },
    prompts: [{ field: "secret", label: "Secret", hidden: true }],
    help: "store a shared AI account; its secret is asked for and never shown again", show: (d) => fields(d, ["id", "name", "kind", "fingerprint", "created"]) },
  { area: "admin", action: "ai-account-remove", method: "DELETE", path: "admin/ai-accounts/:id", args: ["id"], help: "remove a shared AI account that nobody uses (<id>: its id or name; name:<name> for a name that looks like an id)",
    confirm: "This removes the AI account and its secret for good.", show: () => "removed" },
  { area: "admin", action: "view-as", method: "POST", path: "admin/view-as", args: ["userId"],
    help: "start a read-only view of a user's display for 30 minutes: then scf api GET '<path>?as=<userId>'",
    show: (d) => `viewing as ${String(pick(d, "name") ?? "")} (${String(pick(d, "id") ?? "")}) for 30 minutes; read with: scf api GET '<path>?as=${String(pick(d, "id") ?? "")}'` },
  { area: "admin", action: "view-end", method: "DELETE", path: "admin/view-as", show: () => "the view has ended" },
];
