// Self-update settings that only the person starting the server can give, through the environment (for tests and rehearsals).
// They are never read from config.yaml or the API, and with none set nothing changes. The supervisor imports this file too.
import { z } from "zod";
import { isLocalRepoName } from "./auth/local-name.js";
import { tryParseRepoUrl } from "./auth/repo-url.js";
import { DEFAULT_STEPS, type UpdateStep } from "./self-update-state.js";
import { HEALTH_MS } from "./supervise.js";
import type { UpdaterOptions } from "./self-update.js";

/** The SCF_ names are mirrored to these before they are read. */
const CHECK = "FACTORY_SELF_UPDATE_CHECK_MS";
const HEALTH = "FACTORY_SELF_UPDATE_HEALTH_MS";
const MAX = "FACTORY_SELF_UPDATE_MAX_HEALTH_MS";
const STEPS = "FACTORY_SELF_UPDATE_STEPS";
const ORIGIN = "FACTORY_SELF_UPDATE_ORIGIN";
const RETRY = "FACTORY_SELF_UPDATE_RETRY_MS";
const STORY_TO = "FACTORY_SELF_UPDATE_STORY_TO";

export interface SelfUpdateEnv {
  /** How often the self-update looks. */
  checkMs?: number;
  /** How long the supervisor waits for a new version to confirm its start. */
  healthMs?: number;
  /** The longest wait for a new version that reports progress. */
  maxHealthMs?: number;
  /** All steps, with the replaced ones in place. */
  steps?: UpdateStep[];
  /** An origin URL that counts as `self_update.repo`. */
  origin?: string;
  /** How long to wait before another try of a failed update. */
  retryMs?: number;
  /** A local project (`local:…`) that gets the bug story of an update whose tests failed. */
  storyTo?: string;
  /** One line for each setting that is not used. */
  problems: string[];
}

const Step = z.strictObject({
  cmd: z.string().min(1).max(200),
  args: z.array(z.string().max(1000)).max(50).optional(),
  timeoutMs: z.number().int().min(1000).max(7_200_000).optional(),
});
const Steps = z.strictObject({ install: Step.optional(), build: Step.optional(), test: Step.optional() });

function number(env: NodeJS.ProcessEnv, name: string, min: number, max: number, problems: string[]): number | undefined {
  const text = env[name];
  if (!text) return undefined;
  const n = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (n >= min && n <= max) return n;
  problems.push(`${name} is not used: it must be a whole number from ${min} to ${max}`);
  return undefined;
}

/** The default steps with the named ones replaced, in the same order. A replaced step runs no file on its own (`alone`). */
function steps(env: NodeJS.ProcessEnv, problems: string[]): UpdateStep[] | undefined {
  const text = env[STEPS];
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined; // refused below
  }
  const parsed = Steps.safeParse(value);
  if (!parsed.success) {
    problems.push(`${STEPS} is not used: it must be JSON with install, build or test, each with cmd and optionally args and timeoutMs`);
    return undefined;
  }
  if (!Object.keys(parsed.data).length) return undefined;
  return DEFAULT_STEPS.map((d) => {
    const own = parsed.data[d.name];
    if (!own) return d;
    const timeoutMs = own.timeoutMs ?? d.timeoutMs;
    return { name: d.name, cmd: own.cmd, args: own.args ?? [], ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
  });
}

function origin(env: NodeJS.ProcessEnv, problems: string[]): string | undefined {
  const text = env[ORIGIN];
  if (!text) return undefined;
  if (text.length <= 500 && !/\p{Cc}/u.test(text)) return text;
  problems.push(`${ORIGIN} is not used: it must be at most 500 characters without control characters`);
  return undefined;
}

/** Only a local project name: a GitHub name is refused, so a rehearsal can never file a story on GitHub. */
function storyTo(env: NodeJS.ProcessEnv, problems: string[]): string | undefined {
  const text = env[STORY_TO];
  if (!text) return undefined;
  if (isLocalRepoName(text)) return text;
  problems.push(`${STORY_TO} is not used: it must be the name of a local project (local:…)`);
  return undefined;
}

export function selfUpdateEnv(env: NodeJS.ProcessEnv = process.env): SelfUpdateEnv {
  const problems: string[] = [];
  const retryMs = number(env, RETRY, 1000, 86_400_000, problems);
  const story = storyTo(env, problems);
  const checkMs = number(env, CHECK, 1000, 86_400_000, problems);
  const healthMs = number(env, HEALTH, 5000, 600_000, problems);
  let maxHealthMs = number(env, MAX, 5000, 600_000, problems);
  const silentMs = healthMs ?? HEALTH_MS;
  if (maxHealthMs !== undefined && maxHealthMs < silentMs) {
    problems.push(`${MAX} is not used: it must not be below the health wait (${silentMs})`);
    maxHealthMs = undefined;
  }
  const replaced = steps(env, problems);
  const url = origin(env, problems);
  return {
    ...(checkMs !== undefined ? { checkMs } : {}),
    ...(healthMs !== undefined ? { healthMs } : {}),
    ...(maxHealthMs !== undefined ? { maxHealthMs } : {}),
    ...(replaced ? { steps: replaced } : {}),
    ...(url !== undefined ? { origin: url } : {}),
    ...(retryMs !== undefined ? { retryMs } : {}),
    ...(story !== undefined ? { storyTo: story } : {}),
    problems,
  };
}

/** For `new SelfUpdater`. `repo`: the configured `self_update.repo`, which the mapped origin stands for. */
export function updaterEnvOptions(e: SelfUpdateEnv, repo: () => string | undefined): Pick<UpdaterOptions, "checkEveryMs" | "everyMs" | "steps" | "originRepo" | "retryWaitMs"> {
  const mapped = e.origin;
  return {
    ...(e.retryMs !== undefined ? { retryWaitMs: e.retryMs } : {}),
    ...(e.checkMs !== undefined ? { checkEveryMs: e.checkMs, everyMs: Math.min(15_000, e.checkMs) } : {}),
    ...(e.steps ? { steps: e.steps } : {}),
    ...(mapped !== undefined ? { originRepo: (url: string) => (url === mapped ? repo() : tryParseRepoUrl(url)?.github) } : {}),
  };
}

/**
 * For the supervisor's `startGuard`. A health wait that the starter sets is fixed (no load stretch), so a busy machine cannot
 * make a rehearsal wait longer than asked. The longest wait for a new version that reports progress is the maximum when set,
 * else the same value.
 */
export function guardEnvOptions(e: SelfUpdateEnv): { healthMs?: number; maxHealthMs?: number; loadStepMs?: number; steps?: UpdateStep[] } {
  return {
    ...(e.healthMs !== undefined ? { healthMs: e.healthMs, loadStepMs: 0, maxHealthMs: e.maxHealthMs ?? e.healthMs } : e.maxHealthMs !== undefined ? { maxHealthMs: e.maxHealthMs } : {}),
    ...(e.steps ? { steps: e.steps } : {}),
  };
}

/** One line that names what is set (never a command or an address); undefined when nothing is. */
export function envSummary(e: SelfUpdateEnv): string | undefined {
  const all = [[CHECK, e.checkMs], [HEALTH, e.healthMs], [MAX, e.maxHealthMs], [STEPS, e.steps], [ORIGIN, e.origin], [RETRY, e.retryMs], [STORY_TO, e.storyTo]] as const;
  const set = all.filter(([, v]) => v !== undefined).map(([name]) => name);
  return set.length ? `settings from the environment: ${set.join(", ")}` : undefined;
}
