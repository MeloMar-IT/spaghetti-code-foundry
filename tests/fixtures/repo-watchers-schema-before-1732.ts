// FROZEN ON PURPOSE. Do not update this file to follow src/config.ts or src/repos/watchers.ts.
// It is a copy of the repo-watchers.json schema of the version before pr-review watchers (#1732): commit 6641fc58, taken from
// `git show 6641fc58:src/config.ts` (watcherShape without github_repo and owner, the refines, referenceListProblem, validTimeZone)
// and `git show 6641fc58:src/repos/watchers.ts` (EntrySchema, FileSchema), with STATUS_LABEL_NAMES from src/words.ts and
// validGithubName from src/auth/repo-url.ts. It stands for the older reader: a file this schema rejects cannot be read after a rollback.
import { z } from "zod";

const STATUS_LABEL_NAMES = {
  working: "factory:working",
  done: "factory:done",
  needsInfo: "factory:needs-info",
  waiting: "factory:waiting-approval",
  failed: "factory:failed",
  queued: "factory:waiting",
} as const;

const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const isPlaceholder = (name: string) => name.toLowerCase() === "owner/repo";
const validGithubName = (name: string) => NAME_RE.test(name) && !name.endsWith("/.") && !name.endsWith("/..") && !isPlaceholder(name);

const watcherShape = {
  id: z.string().regex(/^[\w-]+$/),
  enabled: z.boolean().default(true),
  source: z.enum(["issues", "pr-feedback", "ci-failures", "schedule", "monitor"]).default("issues"),
  flow: z.string().default("default"),
  label: z.string().default("claude-factory"),
  every: z.string().default("5m"),
  max_per_tick: z.number().int().positive().default(1),
  priority_labels: z.array(z.string()).default(["bug"]),
  vars: z.record(z.string(), z.string()).default({}),
  task: z.string().max(5000).optional(),
  branch: z.string().regex(/^[\w./-]+$/).optional(),
  exclude_labels: z.array(z.string()).default([]),
  status_labels: z
    .object({ working: z.string(), done: z.string(), needs_info: z.string(), waiting: z.string(), failed: z.string(), queued: z.string() })
    .partial()
    .strict()
    .superRefine((o, ctx) => {
      if (o.queued === undefined) return;
      const norm = (s: string) => s.trim().toLowerCase();
      const d = STATUS_LABEL_NAMES;
      const others = [o.working ?? d.working, o.done ?? d.done, o.needs_info ?? d.needsInfo, o.waiting ?? d.waiting, o.failed ?? d.failed];
      if (others.some((n) => norm(n) === norm(o.queued!))) ctx.addIssue({ code: "custom", path: ["queued"], message: "must differ from the other status labels" });
    })
    .default({}),
  wait_for_dependencies: z.boolean().default(true),
  dependency_done_labels: z.array(z.string()).default([]),
  precheck_flow: z.string().optional(),
  auto_defaults: z.boolean().default(false),
  remove_on_done: z.array(z.string()).default([]),
  comment_on_failure: z.boolean().default(true),
  restart_on_environment_failure: z.boolean().default(true),
  status_comment: z.boolean().default(true),
  pause_while_pr_open: z.string().optional(),
  one_at_a_time: z.boolean().default(false),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM").optional(),
  timezone: z.string().optional(),
  release_build: z.boolean().default(false),
  reference_repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name")).max(10).optional(),
  reference_private_ok: z.boolean().optional(),
};

/** The keys of a repository watcher the older version knows. */
export const OLD_WATCHER_KEYS: readonly string[] = Object.keys(watcherShape);

const referenceFolderName = (repo: string): string => repo.toLowerCase().replace("/", "-");

function referenceListProblem(names: readonly string[]): string | undefined {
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

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const referencesOk = (w: { reference_repos?: string[] }, ctx: z.RefinementCtx) => {
  const problem = w.reference_repos ? referenceListProblem(w.reference_repos) : undefined;
  if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["reference_repos"] });
};
const scheduleNeedsTask = (w: { source: string; task?: string }) => w.source !== "schedule" || !!w.task?.trim();
const releaseNeedsSchedule = (w: { source: string; release_build?: boolean }) => !w.release_build || w.source === "schedule";
const zoneKnown = (w: { timezone?: string }) => !w.timezone || validTimeZone(w.timezone);

const OldRepoWatcherSchema = z
  .object({ ...watcherShape, source: z.enum(["issues", "pr-feedback", "ci-failures", "schedule"]).default("issues") })
  .strict()
  .refine(scheduleNeedsTask, { message: "a schedule watcher needs a task", path: ["task"] })
  .refine(zoneKnown, { message: "unknown time zone (use e.g. Europe/Berlin)", path: ["timezone"] })
  .refine(releaseNeedsSchedule, { message: "only a schedule watcher builds release files", path: ["release_build"] })
  .superRefine(referencesOk);

const RepoNameSchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

const EntrySchema = z
  .object({ repoId: z.uuid() })
  .passthrough()
  .transform((e, ctx) => {
    const { repoId, repoName, ...rest } = e;
    const r = OldRepoWatcherSchema.safeParse(rest);
    const name = repoName === undefined ? undefined : RepoNameSchema.safeParse(repoName);
    if (!r.success || (name && !name.success)) {
      ctx.addIssue({ code: "custom", message: "invalid" });
      return z.NEVER;
    }
    return { repoId, ...r.data, ...(name?.success ? { repoName: name.data } : {}) };
  });

/** What the older version reads repo-watchers.json with. */
export const OldRepoWatchersFileSchema = z
  .object({ version: z.literal(1), watchers: z.array(EntrySchema) })
  .strict()
  .refine((f) => new Set(f.watchers.map((w) => w.id)).size === f.watchers.length, { message: "an id is used twice", path: ["watchers"] });
