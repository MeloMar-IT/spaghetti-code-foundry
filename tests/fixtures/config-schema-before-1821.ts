import { z } from "zod";
import { ConfigSchema } from "../../src/config.js";

/**
 * The top-level keys of config.yaml just before #1821 (`scf size`) was merged, written out by hand. A key added later to ConfigSchema
 * makes tests/story-size-downgrade.test.ts fail until this list is updated on purpose. #1821 (69f43e50) added only `size` to
 * src/config.ts; the value schemas of the other keys are today's, which #1821 did not change.
 */
export const PRE_1821_TOP_KEYS = {
  server: true, runs_archive_days: true, audit: true, retired: true, default_model: true, providers: true, router: true, roles: true,
  cost_limits: true, daily_budget_usd: true, simple_project_daily_budget_usd: true, limits: true, concurrency: true,
  bug_slots_percent: true, protected_branches: true, hotfix_to_main: true, isolate_agents: true, secret_scan: true, approvals: true,
  ui: true, simple: true, governor: true, watchdog: true, reliability: true, backup: true, sonar: true, local_models: true,
  containers: true, governance: true, notify: true, mail: true, failure_summary: true, help: true, bot: true, github_app: true,
  step_env: true, sandbox: true, watchers: true, monitor: true, controller: true, skills: true, self_update: true, policy: true,
  promotion: true, auto_retry: true, contracts: true, restarts: true, delivery: true, telemetry: true, metrics_sharing: true,
  context: true, usage: true, workspaces: true, identity: true, platform_access: true, plugins: true, services: true,
  connectors: true, github_enterprise: true, code_platform_hosts: true, product_signals: true, code_platform: true,
  plugin_settings: true,
} as const;

type SettingsKey = keyof typeof ConfigSchema.shape;

// Built from the frozen list. A name that is not a key of today's schema is left out, and the frozen-list test then fails.
const oldShape = Object.fromEntries(
  Object.keys(PRE_1821_TOP_KEYS)
    .filter((k): k is SettingsKey => k in ConfigSchema.shape)
    .map((k) => [k, ConfigSchema.shape[k]]),
);

/** The older reader: the frozen top-level keys with today's value schemas, strict, so an unknown top-level key refuses the file. */
export const OldConfigReader = z.object(oldShape).strict();

export const olderVersionReads = (tree: unknown): boolean => OldConfigReader.safeParse(tree).success;
