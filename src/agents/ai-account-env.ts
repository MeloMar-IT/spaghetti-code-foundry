import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AiAccountError, readAiAccount, type AiAccountKind, type AiAgent, type RunAiAccounts } from "../auth/ai-accounts.js";
import { AI_TOKEN_VARS } from "../auth/ai-token.js";
import { pause, transientWaits } from "../engine/transient-retry.js";
import type { Agent, Target } from "./targets.js";

/**
 * How an agent step signs in with the shared AI account of the run's owner (#1378). The ids are recorded in run.json at
 * start; the secret is read per step. Nothing here holds a secret in a message, and nothing falls back to the owner's login.
 */

/** The Claude login variables: a step with an account gets one of them, the others are removed. */
export const CLAUDE_LOGIN_VARS = AI_TOKEN_VARS;
/** The Codex login variables: both hold the account's key. */
export const CODEX_LOGIN_VARS = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;
/** The endpoint variables: a step with an account always uses the provider's own endpoint, never one the environment names. */
export const ENDPOINT_VARS = ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"] as const;
/** Claude Code's switches to another cloud (Bedrock, Vertex, Foundry): they use that cloud's own credentials, not the account's key. */
export const CLAUDE_CLOUD_VARS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] as const;

const NAMES: Record<Agent, string> = { claude: "Claude", codex: "Codex", copilot: "GitHub Copilot" };

export const aiAccountUnreadable = (agent: Agent): string =>
  `The AI account assigned to the owner of this run for its ${NAMES[agent]} steps was removed or cannot be read. An admin must check it (Administration → AI accounts); this run does not fall back to the owner's sign-in.`;

/** A passing problem: the words make it a brief outage (retried, then a pause), never a sign-in error. */
export const aiAccountBusy = (agent: Agent): string =>
  `The AI account for the ${NAMES[agent]} steps could not be read: the credential store is temporarily unavailable (another scf process holds it). The step is tried again.`;

export const aiAccountRefused = (agent: Agent): string =>
  `The ${NAMES[agent]} service refused the AI account assigned to the owner of this run (signed out or a wrong key). An admin must check that account; this run does not fall back to the owner's sign-in.`;

export const aiAccountSettingsConflict = (): string =>
  "The repository's Claude settings set a sign-in (apiKeyHelper or a key in env). This run must use the owner's assigned AI account, so the step was not started.";

/** The account id of a step, "unreadable" when the snapshot was broken, undefined when the step uses no account. */
export function accountIdFor(accounts: RunAiAccounts | undefined, t: Pick<Target, "agent" | "provider">): string | undefined {
  // GitHub Copilot has no AI accounts: it signs in with the stored Copilot token
  if (!accounts || t.agent === "copilot") return undefined;
  if (t.agent === "claude" ? t.provider.kind !== "anthropic" : t.provider.kind !== "openai") return undefined;
  if (accounts.unreadable) return "unreadable";
  return accounts[t.agent];
}

/** True when a Claude settings file of the checkout sets its own sign-in. Missing or invalid files count as none; no value is returned. */
export function claudeSettingsConflict(dir: string): boolean {
  for (const file of ["settings.json", "settings.local.json"]) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(join(dir, ".claude", file), "utf8"));
    } catch {
      continue;
    }
    if (typeof data !== "object" || data === null) continue;
    const settings = data as { apiKeyHelper?: unknown; env?: unknown };
    if (settings.apiKeyHelper !== undefined) return true;
    const env = settings.env;
    if (typeof env === "object" && env !== null && Object.keys(env).some((k) => k.startsWith("ANTHROPIC_") || k.startsWith("CLAUDE_CODE_USE_") || k === "CLAUDE_CODE_OAUTH_TOKEN")) return true;
  }
  return false;
}

export type AccountSignIn = { env: Record<string, string | undefined>; name: string } | { refused: string };

export type AiAccountReader = (id: string, agent: AiAgent) => { id: string; name: string; kind: AiAccountKind; secret: string };

/** The env overrides of a step that signs in with its account, a refusal, or undefined when the step uses no account. */
export function aiAccountSignIn(accounts: RunAiAccounts | undefined, t: Pick<Target, "agent" | "provider">, read: AiAccountReader = readAiAccount): AccountSignIn | undefined {
  if (t.agent === "copilot") return undefined;
  const id = accountIdFor(accounts, t);
  if (id === undefined) return undefined;
  const refused = { refused: aiAccountUnreadable(t.agent) };
  if (id === "unreadable") return refused;
  let account: ReturnType<AiAccountReader>;
  try {
    account = read(id, t.agent);
  } catch {
    return refused;
  }
  const { secret, kind, name } = account;
  // an endpoint set by the inherited environment, agent_env or the flow would receive the key: it is removed, so the key goes to the provider's own endpoint
  const env: Record<string, string | undefined> = {};
  for (const v of ENDPOINT_VARS) env[v] = undefined;
  if (t.agent === "codex") {
    if (kind !== "openai-api-key") return refused;
    env.OPENAI_API_KEY = secret;
    env.CODEX_API_KEY = secret;
    return { name, env };
  }
  if (kind !== "anthropic-api-key" && kind !== "claude-oauth-token") return refused;
  const own = kind === "anthropic-api-key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
  for (const v of CLAUDE_LOGIN_VARS) env[v] = v === own ? secret : undefined;
  for (const v of CLAUDE_CLOUD_VARS) env[v] = undefined;
  return { name, env };
}

const isBusy = (e: unknown): boolean => e instanceof AiAccountError && e.code === "busy";

/** `aiAccountSignIn` for an agent step: a busy credential store is `busy` (try again), not a refusal. */
export function stepAccountSignIn(accounts: RunAiAccounts | undefined, t: Pick<Target, "agent" | "provider">, read: AiAccountReader = readAiAccount): AccountSignIn | { busy: string } | undefined {
  let busy = false;
  const result = aiAccountSignIn(accounts, t, (id, agent) => {
    try {
      return read(id, agent);
    } catch (e) {
      busy = isBusy(e);
      throw e;
    }
  });
  return busy ? { busy: aiAccountBusy(t.agent) } : result;
}

const ACCOUNT_AGENTS: readonly AiAgent[] = ["claude", "codex"];

/**
 * The agents whose AI account a run's targets read: a target whose provider takes no account (a local model, another
 * provider) reads none. An account of an agent no step uses is never read, so it cannot delay or stop the start (#1428).
 */
export function accountAgentsOf(accounts: RunAiAccounts | undefined, targets: readonly Pick<Target, "agent" | "provider">[]): AiAgent[] {
  return ACCOUNT_AGENTS.filter((agent) => targets.some((t) => t.agent === agent && accountIdFor(accounts, t) !== undefined && accountIdFor(accounts, t) !== "unreadable"));
}

type ReadOutcome = { id: string; account: ReturnType<AiAccountReader> } | { id: string; error: unknown };

export type RunAccountsRead = { read: AiAccountReader } | { busy: true; agent: AiAgent } | { cancelled: true };

/**
 * Reads the AI accounts of a run before its container is prepared, so the credentials and the allowed hosts come from one
 * good read. A busy credential store is tried again after each of `transientWaits()`; a cancel stops the wait. The
 * returned reader replays what was read: the account, or the error that no other try would change.
 */
export async function readRunAccounts(
  accounts: RunAiAccounts | undefined,
  o: { signal?: AbortSignal; log: (line: string) => void; read?: AiAccountReader; agents?: readonly AiAgent[] },
): Promise<RunAccountsRead> {
  const read = o.read ?? readAiAccount;
  const waits = transientWaits();
  const agents = o.agents ?? ACCOUNT_AGENTS;
  const done = new Map<AiAgent, ReadOutcome>();
  const replay: AiAccountReader = (id, agent) => {
    const r = done.get(agent);
    if (!r || r.id !== id) throw new AiAccountError("unreadable", aiAccountUnreadable(agent));
    if ("error" in r) throw r.error;
    return r.account;
  };
  let busy: AiAgent = "claude";
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    let waiting = false;
    for (const agent of agents) {
      const id = accounts?.[agent];
      if (id === undefined || done.has(agent)) continue;
      try {
        done.set(agent, { id, account: read(id, agent) });
      } catch (e) {
        if (isBusy(e)) {
          busy = agent;
          waiting = true;
        } else done.set(agent, { id, error: e });
      }
    }
    if (!waiting) return { read: replay };
    const wait = waits[attempt];
    if (wait === undefined) break;
    o.log(`↻ the credential store is busy — reading the AI account again in ${Math.round(wait / 1000)}s`);
    if (!(await pause(wait, o.signal))) return { cancelled: true };
  }
  return { busy: true, agent: busy };
}
