import type { Config } from "../config.js";
import type { SetupItem } from "../setup-check.js";
import type { AgentStatus, ProviderStatus } from "./health.js";
import { apiKeyVariable, LOCAL_KINDS, specOf, toTarget, type Agent } from "./targets.js";

export type ChoiceState = "ready" | "not-checked" | "not-installed" | "signed-out" | "provider-down" | "model-missing" | "invalid";

export interface SpecReadiness {
  agent?: Agent;
  /** Only "ready" can be saved: a check that did not finish counts as not ready until it is run again. */
  ready: boolean;
  state: ChoiceState;
  detail: string;
}

/** What the setup check and the provider probes found; the readiness rule reads nothing else. */
export interface ReadinessFacts {
  setup: { items: readonly Pick<SetupItem, "id" | "state">[] };
  providers: readonly (Pick<ProviderStatus, "name" | "ok" | "detail"> & Partial<Pick<ProviderStatus, "models" | "agents">>)[];
  /** GitHub Copilot: its program and the stored token. Absent: not checked. */
  copilot?: Pick<AgentStatus, "installed" | "loggedIn"> & Partial<Pick<AgentStatus, "detail">>;
}

/**
 * Whether a model is in a local provider's inventory. Ollama names a model with its tag ("qwen3-coder:latest"), which a spec
 * may leave out. A model that is not listed is missing; an inventory that was not read is not checked (see specReadiness).
 */
export function inInventory(model: string, models: readonly string[]): boolean {
  return models.some((m) => m === model || m === `${model}:latest`);
}

export const AGENT_NAMES: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", copilot: "GitHub Copilot" };

/**
 * Whether a model spec can run on this computer now, judged as a run would resolve it (`toTarget`): the agent is installed
 * and signed in, or the local provider answers. A probe that gave no answer ("unknown", or no item) is "not-checked" and not ready.
 */
export function specReadiness(spec: string, config: Config, facts: ReadinessFacts): SpecReadiness {
  let target: ReturnType<typeof toTarget>;
  try {
    target = toTarget(specOf(spec, config), config);
  } catch (e) {
    return { ready: false, state: "invalid", detail: e instanceof Error ? e.message : "not a valid model" };
  }
  const agent = target.agent;
  // an API call needs no agent program: only the key in the server's environment (#1628)
  if (target.via) {
    const key = apiKeyVariable(target);
    if (process.env[key]?.trim()) return { agent, ready: true, state: "ready", detail: "ready" };
    return { agent, ready: false, state: "signed-out", detail: `set ${key} and restart the server` };
  }
  const name = AGENT_NAMES[agent];
  const stateOf = (id: SetupItem["id"]) => facts.setup.items.find((i) => i.id === id)?.state ?? "unknown";
  const unsure = (): SpecReadiness => ({ agent, ready: false, state: "not-checked", detail: `${name} could not be checked: check again` });
  if (agent === "copilot") {
    if (!facts.copilot) return unsure();
    if (!facts.copilot.installed) return { agent, ready: false, state: "not-installed", detail: `${name} is not installed` };
    // the status says why: no token, an invalid one, or a secret store that cannot be read
    if (facts.copilot.loggedIn !== true) return { agent, ready: false, state: "signed-out", detail: facts.copilot.detail ?? `${name} is not signed in: run \`scf auth set-copilot-token\`` };
    return { agent, ready: true, state: "ready", detail: "ready" };
  }
  const installed = stateOf(agent);
  if (installed === "missing") return { agent, ready: false, state: "not-installed", detail: `${name} is not installed` };
  if (installed !== "ok") return unsure();
  const kind = target.provider.kind;
  if (kind === "anthropic" || kind === "openai") {
    const signIn = stateOf(agent === "claude" ? "claude-sign-in" : "codex-sign-in");
    if (signIn === "signed-out") return { agent, ready: false, state: "signed-out", detail: `${name} is not signed in` };
    if (signIn !== "ok") return unsure();
    return { agent, ready: true, state: "ready", detail: "ready" };
  }
  const p = facts.providers.find((x) => x.name === target.providerName);
  if (!p?.ok) return { agent, ready: false, state: "provider-down", detail: `provider ${target.providerName}: ${p?.detail ?? "not checked"}` };
  // a local provider: the model the spec resolves to must be in the inventory read just now (a model removed since the list loaded is refused)
  if (LOCAL_KINDS.includes(kind)) {
    if (!p.models) return unsure();
    const model = target.model ?? "";
    if (!inInventory(model, p.models)) return { agent, ready: false, state: "model-missing", detail: `model ${model} is not in ${target.providerName}` };
  }
  return { agent, ready: true, state: "ready", detail: "ready" };
}
