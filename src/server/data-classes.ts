/**
 * Data classes (#869): every API rule has one class of data. A service account's scope may hold `class:<name>` for a grantable class,
 * which covers the GET rules of that class (never a change: POST, PUT and DELETE are granted by their own key). The sixth class,
 * `secret`, is not listed here: it is exactly the set of rules that can never be granted (`NEVER_GRANTED` in permissions.ts), so the
 * two cannot drift apart. A rule with no class fails a test; it does not break the module load.
 */
export type DataClass = "inbox" | "summary" | "log" | "diff" | "admin" | "secret";

export const DATA_CLASSES: readonly DataClass[] = ["inbox", "summary", "log", "diff", "admin", "secret"];
export type GrantableClass = Exclude<DataClass, "secret">;
export const GRANTABLE_CLASSES: readonly GrantableClass[] = ["inbox", "summary", "log", "diff", "admin"];

/** The rule keys (`METHOD path`) of each grantable class. Families of the inbox class are in INBOX_FAMILIES. */
export const CLASS_KEYS: Readonly<Record<GrantableClass, readonly string[]>> = {
  diff: ["GET runs/:id/diff"],
  log: ["GET runs/:id/events", "GET runs/:id/transcript/:n", "GET runs/:id/security-gate", "GET runs/:id/security-report", "GET audit", "GET repos/:id/preview", "GET product-faults/:id"],
  inbox: [
    "POST product-faults/:id/hotfix", "POST runs/:id/not-now", "POST runs/:id/answer", "POST runs/:id/approve", "POST runs/:id/reject", "POST runs/:id/checks/add", "POST runs/:id/checks",
    "GET your-turn", "POST your-turn/dismiss", "POST your-turn/restore", "GET your-turn/detail", "POST your-turn/act", "POST your-turn/change", "GET your-turn/mine", "GET clarity", "GET notices",
  ],
  summary: [
    "GET stats", "GET queue", "GET runs", "GET run-owners", "GET run-filters", "GET outcomes", "GET test-times", "POST runs", "GET runs/:id",
    "POST runs/:id/cancel", "POST runs/:id/archive", "POST runs/:id/unarchive", "POST runs/:id/resume", "GET runs/:id/evidence", "GET runs/:id/context", "GET runs/:id/test-times", "GET runs/:id/environments",
    "GET next", "GET live", "POST forgot-password", "GET identity/start", "GET identity/callback", "POST identity/finish", "GET board", "GET search", "GET since", "GET feed","GET repos", "GET repos/:id/ready", "GET repos/:id/review-acceptance","GET repos/:id/epics", "GET repos/:id/epics/:issue", "POST product-signals/:owner/:name", "POST webhooks/:id", "GET product-faults", "GET campaigns", "POST campaigns", "GET campaigns/:id", "PATCH campaigns/:id", "DELETE campaigns/:id", "POST campaigns/:id/start", "POST campaigns/:id/approve", "POST campaigns/:id/pause", "POST campaigns/:id/resume", "POST campaigns/:id/stop", "POST campaigns/:id/take-back","GET repos/:id/safe-points", "GET repos/:id/ci", "GET repos/:id/run-image", "GET repos/:id/environments", "GET repos/:id/deploys",
  ],
  admin: [
    "GET info", "GET watchers", "POST watchers/:id/tick", "POST watchers/:id/pause", "POST watchers/:id/resume", "GET governor", "GET busy", "POST busy", "DELETE busy",
    "GET monitor", "GET reliability", "GET reliability/week", "GET reliability/rounds", "POST reliability/override", "GET monitor/findings/:id", "GET monitor/trends", "POST monitor/story", "POST monitor/off", "POST monitor/on", "POST monitor/mutes", "DELETE monitor/mutes/:id", "POST monitor/retry",
    "POST clean", "GET providers", "POST providers/test", "GET onboarding/progress", "PUT onboarding/progress", "DELETE onboarding/progress",
    "POST onboarding/sign-in", "POST onboarding/test-call", "GET starters", "POST starters/:id/project", "GET setup-check", "GET evals",
    "GET flows", "GET flows/:name", "PUT flows/:name", "DELETE flows/:name", "GET promotions", "POST promotions",
    "GET blocks", "PUT blocks/:id", "DELETE blocks/:id", "POST validate", "POST generate",
    "GET runs/:id/issue-limit", "PUT runs/:id/issue-limit", "GET health", "GET me/view", "PUT me/view",
    "GET skills/lifecycle", "POST skills/lifecycle", "POST skills/lifecycle/allow-run", "GET skills/library", "GET skills/library-versions", "POST skills/library-versions",
    "GET repos/methods", "POST repos", "PUT repos/:id/auth", "POST repos/:id/move-to-github", "POST repos/:id/test", "POST repos/:id/safe-points/restore",
    "PUT repos/:id/run-image", "POST repos/:id/preview", "DELETE repos/:id/preview", "DELETE repos/:id", "DELETE repos/:owner/:name",
    "GET admin/repos", "GET admin/repos/:id/budget", "PUT admin/repos/:id/budget", "PUT admin/repos/:id/workspace", "PUT admin/repos/:id/ready", "PUT repos/:id/review-acceptance","PUT admin/repos/:id/controller", "PUT admin/repos/:id/run-docker", "PUT admin/repos/:id/environments", "PUT admin/repos/:id/review-rules",
    "POST admin/repos/:id/transfer", "GET admin/repos/:id/watchers", "POST admin/repos/:id/watchers", "PUT admin/repos/:id/watchers/:wid", "DELETE admin/repos/:id/watchers/:wid",
    "POST admin/repos/:id/watchers/preview", "POST admin/repos/:id/watchers/:wid/preview", "POST admin/repos/:id/watchers/:wid/review", "GET admin/setting-backups", "POST admin/setting-backups/:id/undo",
    "GET admin/components", "GET help/usage", "POST audit/service-line", "GET admin/data/inventory",
    "GET admin/data/selection", "PUT admin/data/selection",
  ],
};

/** Every rule whose path is one of these or starts with one of these plus `/` is in the inbox class (unless CLASS_KEYS names it). */
export const INBOX_FAMILIES: readonly string[] = ["changes", "refinement", "help"];

/**
 * Admin-only rules that never touch the data of a repository: they stay open to a service account while a repository is
 * closed to service accounts (`services: none`). `POST skills/lifecycle` is not here: it returns a scan across all runs.
 */
export const REPO_FREE: ReadonlySet<string> = new Set([
  "GET governor", "GET connectors", "GET busy", "POST busy", "DELETE busy", "GET providers", "POST providers/test", "POST onboarding/sign-in", "POST onboarding/test-call",
  "GET starters", "POST starters/:id/project", "GET setup-check", "GET flows/:name", "PUT flows/:name", "DELETE flows/:name",
  "GET blocks", "PUT blocks/:id", "DELETE blocks/:id", "POST validate", "GET promotions", "POST promotions", "GET skills/lifecycle", "GET admin/components", "GET help/usage",
  "POST audit/service-line",
]);
