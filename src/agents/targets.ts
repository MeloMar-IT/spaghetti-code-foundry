import type { Config, ProviderConfig } from "../config.js";
import { loadFlow } from "../flow/load.js";
import { AGENTS, AGENT_ROLES, type ClaudeStep, type Flow } from "../flow/schema.js";
import { roleOverride, type Agent, type RoleSpecs } from "./role-target.js";

export { DEFAULT_ROLE_AGENTS, type Agent, type AgentRole, type RoleSpecs } from "./role-target.js";

/** The roles that apply to a repository: its own entry, then the Foundry setting, one role at a time. */
export function roleSpecs(config: Pick<Config, "roles">, githubRepo?: string): RoleSpecs {
  const roles = config.roles;
  const key = githubRepo?.trim().toLowerCase();
  const own = key && roles?.repositories && Object.hasOwn(roles.repositories, key) ? roles.repositories[key] : undefined;
  const out: RoleSpecs = {};
  for (const role of AGENT_ROLES) {
    const spec = own?.[role] ?? roles?.[role];
    if (spec) out[role] = spec;
  }
  return out;
}

/** The roles a stored run started with. A run of an older version has none set. */
export function runRoles(summary: { roles?: RoleSpecs }): RoleSpecs {
  return summary.roles ?? {};
}

/** "Claude", "Codex" or "Copilot" from the target label of a step record ("codex:openai:gpt-5"). */
export function agentName(label: string): "Claude" | "Codex" | "Copilot" | undefined {
  const agent = label.split(":")[0];
  if (agent === "claude") return "Claude";
  if (agent === "copilot") return "Copilot";
  return agent === "codex" ? "Codex" : undefined;
}

/** The provider of GitHub Copilot. It is implied for `copilot` and is not one of the built-in providers. */
export const COPILOT_PROVIDER = "github";
const COPILOT_PROVIDER_CONFIG: ProviderConfig = { kind: "github" };

const DEFAULT_PROVIDERS: Record<Agent, string> = { claude: "anthropic", codex: "openai", copilot: COPILOT_PROVIDER };

export const BUILTIN_PROVIDERS: Record<string, ProviderConfig> = {
  anthropic: { kind: "anthropic" },
  openai: { kind: "openai" },
  ollama: { kind: "ollama", base_url: "http://localhost:11434" },
  lmstudio: { kind: "lmstudio", base_url: "http://localhost:1234" },
};

export const LOCAL_KINDS: ProviderConfig["kind"][] = ["ollama", "lmstudio"];

export function providers(config: Config): Record<string, ProviderConfig> {
  const merged: Record<string, ProviderConfig> = { ...BUILTIN_PROVIDERS };
  for (const [name, p] of Object.entries(config.providers)) {
    merged[name] = { ...BUILTIN_PROVIDERS[name], ...p, base_url: p.base_url ?? BUILTIN_PROVIDERS[name]?.base_url };
  }
  return merged;
}

export interface ModelSpec {
  agent?: Agent;
  provider?: string;
  model?: string;
  /** A read-only call through the provider's API, without an agent program (#1628). */
  via?: "api";
}

/**
 * "sonnet" · "codex" · "codex:gpt-5" · "copilot" · "copilot:github:gpt-5" · "ollama:qwen3-coder:30b" · "codex:ollama:gpt-oss:20b" · "api:openai:gpt-5".
 * Leading tokens that name an agent, then a provider, are peeled off; the rest is the model
 * (local model names may contain colons).
 */
export function parseSpec(spec: string | undefined, providerNames: string[]): ModelSpec {
  if (!spec?.trim()) return {};
  const parts = spec.trim().split(":");
  const out: ModelSpec = {};
  if (parts[0] === "api") {
    out.via = "api";
    parts.shift();
  } else if ((AGENTS as readonly string[]).includes(parts[0]!)) out.agent = parts.shift() as Agent;
  // `github` names a provider only after `copilot`: without it a spec like "github:x" stays a model name
  if (parts.length && (providerNames.includes(parts[0]!) || (out.agent === "copilot" && parts[0] === COPILOT_PROVIDER))) out.provider = parts.shift();
  if (parts.length && parts.join(":")) out.model = parts.join(":");
  return out;
}

export function formatSpec(t: { agent: Agent; provider: string; model?: string }): string {
  return [t.agent, t.provider, t.model].filter(Boolean).join(":");
}

export interface Target {
  agent: Agent;
  providerName: string;
  provider: ProviderConfig;
  model?: string;
  /** Local model or subscription login: no per-token cost is charged. */
  free: boolean;
  /** Human-readable, e.g. "codex:openai:gpt-5". */
  label: string;
  /** Set for an `api:` target: no Claude Code or Codex runs. `agent` then only names the provider's family. */
  via?: "api";
}

/** The `api:` target of a spec: only the anthropic and openai kinds, always with a model. The step's agent and provider do not apply. */
function apiTarget(spec: ModelSpec, config: Config): Target {
  const all = providers(config);
  const name = spec.provider;
  const provider = name ? all[name] : undefined;
  if (!name || !provider) throw new Error(`an api: model needs a known provider, e.g. api:anthropic:<model> or api:openai:<model> (known: ${Object.keys(all).join(", ")})`);
  if (provider.kind !== "anthropic" && provider.kind !== "openai") throw new Error(`the API can only be used with an anthropic or openai provider, not ${name} (${provider.kind})`);
  const model = spec.model ?? provider.default_model;
  if (!model) throw new Error(`api:${name} has no default_model: name a model, e.g. api:${name}:<model>`);
  const agent: Agent = provider.kind === "openai" ? "codex" : "claude";
  return { agent, providerName: name, provider, model, free: false, label: `api:${name}:${model}`, via: "api" };
}

const API_PROVIDER_NAMES: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI" };

/** The name of a provider as a person reads it: "Anthropic", "OpenAI", else the name in config.yaml. */
export function apiProviderName(providerName: string): string {
  return Object.hasOwn(API_PROVIDER_NAMES, providerName) ? API_PROVIDER_NAMES[providerName]! : providerName;
}

/** The variable of the server's environment that holds the key of an `api:` target. */
export function apiKeyVariable(t: Pick<Target, "provider">): string {
  return t.provider.api_key_env ?? (t.provider.kind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY");
}

/** Turn a spec into a runnable target, filling in the agent's default provider. */
export function toTarget(spec: ModelSpec, config: Config, overrides: { agent?: Agent; provider?: string } = {}): Target {
  if (spec.via === "api") return apiTarget(spec, config);
  const all = providers(config);
  const agent = overrides.agent ?? spec.agent ?? "claude";
  const providerName = overrides.provider ?? spec.provider ?? DEFAULT_PROVIDERS[agent];
  const provider = all[providerName] ?? (providerName === COPILOT_PROVIDER ? COPILOT_PROVIDER_CONFIG : undefined);
  if (!provider) throw new Error(`unknown provider "${providerName}" (known: ${Object.keys(all).join(", ")})`);
  if (agent === "copilot" && provider.kind !== "github") throw new Error(`GitHub Copilot can only use the github provider, not ${providerName}`);
  if (agent !== "copilot" && provider.kind === "github") throw new Error(`${agent === "codex" ? "Codex" : "Claude Code"} can't use the ${providerName} provider — use agent copilot`);
  if (agent === "claude" && provider.kind === "openai") throw new Error(`Claude Code can't use the openai provider — use agent codex`);
  if (agent === "codex" && (provider.kind === "anthropic" || provider.kind === "anthropic-compatible")) {
    throw new Error(`Codex can't use the ${providerName} provider — use openai, ollama or lmstudio`);
  }
  const model = spec.model ?? provider.default_model;
  const local = LOCAL_KINDS.includes(provider.kind);
  if (local && !model) throw new Error(`provider ${providerName} needs a model, e.g. ${providerName}:qwen3-coder`);
  return {
    agent,
    providerName,
    provider,
    model,
    free: agent === "copilot" || local || (provider.kind === "openai" && !provider.price && !process.env.CODEX_API_KEY),
    label: formatSpec({ agent, provider: providerName, model }),
  };
}

export function specOf(text: string | undefined, config: Config): ModelSpec {
  return parseSpec(text, Object.keys(providers(config)));
}

export type RouterRule = Config["router"]["rules"][number];

export interface RuleMatch {
  rule: RouterRule;
  /** Position in `router.rules`, from 0. */
  index: number;
}

/** A rule with `max_risk` needs a plan risk score at or below it: an unknown risk counts as high. */
export function riskAllows(rule: Pick<RouterRule, "max_risk">, risk: number | undefined): boolean {
  return rule.max_risk === undefined || (risk !== undefined && risk <= rule.max_risk);
}

/**
 * First router rule matching this step, if any. A rule with `agent` matches only when `agentOf()` gives that
 * agent (the agent the step would run on without the router). `risk` is the run's plan risk score.
 */
export function matchRule(config: Config, flowName: string, stepId: string, visit: number, agentOf?: () => Agent | undefined, risk?: number): RuleMatch | undefined {
  const index = config.router.rules.findIndex(
    (r) =>
      (!r.step || new RegExp(r.step).test(stepId)) &&
      (!r.flow || new RegExp(r.flow).test(flowName)) &&
      (!r.min_visit || visit >= r.min_visit) &&
      riskAllows(r, risk) &&
      (!r.agent || agentOf?.() === r.agent),
  );
  return index < 0 ? undefined : { rule: config.router.rules[index]!, index };
}

/** The model of the first matching router rule (see matchRule). */
export function routeModel(config: Config, flowName: string, stepId: string, visit: number, agentOf?: () => Agent | undefined, risk?: number): string | undefined {
  return matchRule(config, flowName, stepId, visit, agentOf, risk)?.rule.model;
}

/** The router's rule for this step. A rule with `agent` looks at the step's own target (once, and only when needed). */
export function stepRule(step: ClaudeStep, flow: Flow, config: Config, visit: number, roles?: RoleSpecs, risk?: number): RuleMatch | undefined {
  let own: Agent | undefined | null = null;
  const agentOf = () => {
    if (own === null) {
      try {
        const t = ownTarget(step, flow, config, roles);
        own = t.via ? undefined : t.agent; // a rule for an agent does not reroute an API call
      } catch {
        own = undefined; // the step's own error is reported when it runs
      }
    }
    return own;
  };
  return matchRule(config, flow.name, step.id, visit, agentOf, risk);
}

/** The router's model for this step (see stepRule). */
export function stepRoute(step: ClaudeStep, flow: Flow, config: Config, visit: number, roles?: RoleSpecs, risk?: number): string | undefined {
  return stepRule(step, flow, config, visit, roles, risk)?.rule.model;
}

/** The target of a rule's `else`, or undefined when it has none. Throws like `toTarget`. */
export function ruleElse(rule: Pick<RouterRule, "else">, config: Config): Target | undefined {
  return rule.else ? toTarget(specOf(rule.else, config), config) : undefined;
}

/** The `else` target of the router rule that matches this step (see stepRule). */
export function stepElse(step: ClaudeStep, flow: Flow, config: Config, visit: number, roles?: RoleSpecs, risk?: number): Target | undefined {
  const match = stepRule(step, flow, config, visit, roles, risk);
  return match ? ruleElse(match.rule, config) : undefined;
}

/**
 * The risk scores that can give different targets: no score, and every `max_risk` of the rules. For checks made
 * before a run has a score, so a rule with `max_risk` does not hide the model a step falls back to.
 */
export function routerRisks(config: Pick<Config, "router">): (number | undefined)[] {
  return [undefined, ...new Set(config.router.rules.flatMap((r) => (r.max_risk === undefined ? [] : [r.max_risk])))];
}

/** The run log line for a model that a rule with `max_risk` picked. */
export function riskRuleLine({ rule, index }: RuleMatch, risk: number): string {
  return `    · model ${rule.model}: routing rule ${index + 1} (plan risk ${risk}, at or below max_risk ${rule.max_risk})`;
}

/**
 * Which agent/provider/model runs this step, first that applies: a matching router rule (your global policy, and blocks
 * hard-code models), the step's own `model`/`agent`/`provider`, a flow that names an agent or provider, the step's role
 * (`agent_role`, see `roles` in config.yaml), then the flow's `defaults.model` and `default_model`.
 * `roles` are the ones a run started with; without them the current setting is read. `risk` is the run's plan risk score.
 */
export function resolveTarget(step: ClaudeStep, flow: Flow, config: Config, visit: number, roles?: RoleSpecs, risk?: number): Target {
  const routed = stepRoute(step, flow, config, visit, roles, risk);
  if (routed) return toTarget(specOf(routed, config), config);
  return ownTarget(step, flow, config, roles);
}

/** The target of a step without the router: step.model → flow defaults.model → config.default_model, with explicit agent/provider fields (step, then flow) on top. */
export function ownTarget(step: ClaudeStep, flow: Flow, config: Config, roles: RoleSpecs = roleSpecs(config)): Target {
  // The role as the explicit field a saved run holds (#1422), so both give the same target. A role that is not set
  // becomes the default agent, so a `default_model` of that agent keeps counting.
  const pin = roleOverride(step, flow.defaults, roles);
  if (pin) return ownTarget({ ...step, ...pin, provider: step.provider || undefined }, flow, config, roles);
  const d = flow.defaults;
  if (step.model) {
    const spec = specOf(step.model, config);
    return toTarget(spec, config, { agent: step.agent ?? (spec.agent ? undefined : d.agent), provider: step.provider });
  }
  const spec = specOf(d.model ?? config.default_model, config);
  const inheritedAgent = spec.agent ?? d.agent ?? "claude";
  // A step that switches agent (e.g. codex in a sonnet flow) must not inherit the other agent's model.
  if (step.agent && step.agent !== inheritedAgent) return toTarget({}, config, { agent: step.agent, provider: step.provider });
  return toTarget(spec, config, {
    agent: step.agent ?? (spec.agent ? undefined : d.agent),
    provider: step.provider ?? (spec.provider ? undefined : d.provider),
  });
}

/** Fallback targets, in order, that are usable (unknown providers are skipped). */
export function fallbackTargets(config: Config, filter: (t: Target) => boolean = () => true): Target[] {
  const out: Target[] = [];
  for (const f of config.router.fallback) {
    try {
      const t = toTarget(specOf(f, config), config);
      if (filter(t)) out.push(t);
    } catch {
      // misconfigured fallback — ignored here, shown by the provider check in the UI
    }
  }
  return out;
}

const LIMIT_RE = /hit your (?:[\w-]+ )?limit|(?:session|weekly|5-hour|daily) limit|rate.?limit|usage limit|limit reached|overloaded|too many requests|quota|\b429\b|\b529\b/i;

/** The service is briefly unavailable (overloaded, at capacity, network): worth a short wait and a retry. */
const TRANSIENT_RE = /at capacity|overloaded|temporarily unavailable|service unavailable|try again (?:later|in a)|internal server error|bad gateway|gateway time-?out|\b50[0234]\b|\b529\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|can't reach the api server|network error|connection (?:reset|refused|error)/i;

export function isTransientError(error: string | undefined, output: string): boolean {
  return TRANSIENT_RE.test(`${error ?? ""}\n${output.length < 400 ? output : ""}`);
}

/** A limit message is short; a long answer that merely mentions "quota" is not one. */
export function isLimitError(error: string | undefined, output: string): boolean {
  return LIMIT_RE.test(`${error ?? ""}\n${output.length < 400 ? output : ""}`);
}

const QUOTA_RE = /hit your (?:[\w-]+ )?limit|(?:session|weekly|5-hour|daily) limit|rate.?limit|usage limit|limit reached|too many requests|quota|\b429\b/i;

/** A real limit of the account (quota, rate limit), not an overloaded or unreachable service. */
export function isQuotaError(error: string | undefined, output: string): boolean {
  return QUOTA_RE.test(`${error ?? ""}\n${output.length < 400 ? output : ""}`);
}

const AUTH_RE = /OAuth session expired|Failed to authenticate|not (?:logged|signed) in|run \/login|codex login|invalid api key|authentication_error|\b401\b/i;

const SIGN_IN_RE = /Failed to refresh OAuth token|can['’]t save to the Keychain|OAuth token has expired/i;

/** Claude's own token is gone or cannot be renewed: a new sign-in fixes it, also for a boxed step. */
export function isSignInError(error: string | undefined, output: string): boolean {
  return SIGN_IN_RE.test(`${error ?? ""}\n${output.length < 400 ? output : ""}`);
}

/** The agent CLI is signed out (expired login, missing key): nothing a retry or another prompt fixes. */
export function isAuthError(error: string | undefined, output: string): boolean {
  return AUTH_RE.test(`${error ?? ""}\n${output.length < 400 ? output : ""}`) || isSignInError(error, output);
}

/** How deep sub-flows are looked into (the engine's own limit, MAX_FLOW_DEPTH). */
const SUB_FLOW_DEPTH = 5;

/**
 * Does a step of this flow, or of a sub-flow, run Claude on an anthropic provider? A step whose target or sub-flow
 * cannot be worked out does not count: it reports its own error when it runs. A rule with `max_risk` counts next to
 * the model the step gets without it, also when the rule starts on a later visit.
 */
export function needsClaudeSignIn(flow: Flow, config: Config, repo: string, load: typeof loadFlow = loadFlow, seen: ReadonlySet<string> = new Set(), depth = 0, roles?: RoleSpecs): boolean {
  const visits = [...new Set([1, ...config.router.rules.flatMap((r) => (r.max_risk === undefined ? [] : [r.min_visit ?? 1]))])];
  return flow.steps.some((step) => {
    try {
      if (step.type === "claude") {
        // an advisory review may be skipped when its agent is signed out: it must not hold the whole job for a sign-in
        if (step.skip_if_signed_out) return false;
        return visits.some((visit) =>
          routerRisks(config).some((risk) => {
            try {
              const t = resolveTarget(step, flow, config, visit, roles, risk);
              return !t.via && t.agent === "claude" && t.provider.kind === "anthropic";
            } catch {
              return false; // a broken spec of one rule must not hide another target
            }
          }),
        );
      }
      if (step.type !== "flow" || depth >= SUB_FLOW_DEPTH) return false;
      const child = load(step.flow, repo);
      if (seen.has(child.path)) return false;
      return needsClaudeSignIn(child.flow, config, repo, load, new Set([...seen, child.path]), depth + 1, roles);
    } catch {
      return false;
    }
  });
}

/** Variables that usually hold a provider key. Their values are hidden in output, and no list passes them to a user's step. */
export const KNOWN_KEY_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"];

/** The variables that hold a provider key: the config's `api_key_env` names and the well-known ones. */
export function providerKeyVars(config: Pick<Config, "providers">): string[] {
  const names = new Set(KNOWN_KEY_VARS);
  for (const p of Object.values(config.providers)) if (p.api_key_env) names.add(p.api_key_env);
  return [...names];
}

/** Environment for Claude Code talking to a non-Anthropic endpoint. */
export function claudeProviderEnv(t: Target, neverSend: readonly string[] = []): NodeJS.ProcessEnv {
  const p = t.provider;
  if (p.kind === "anthropic") return {};
  // a variable in `neverSend` (a GitHub token) is never passed on to the provider as its key; a Copilot token never is,
  // also for a caller without a list (#1661)
  const refused = (name: string) => name === "COPILOT_GITHUB_TOKEN" || neverSend.includes(name);
  const token = p.kind === "anthropic-compatible" ? (p.api_key_env && !refused(p.api_key_env) ? process.env[p.api_key_env] : undefined) : p.kind;
  if (p.kind === "anthropic-compatible" && !p.base_url) throw new Error(`provider ${t.providerName} needs base_url`);
  const env: NodeJS.ProcessEnv = {
    ANTHROPIC_BASE_URL: p.base_url,
    ANTHROPIC_AUTH_TOKEN: token ?? "none",
    ANTHROPIC_API_KEY: undefined,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (t.model) {
    // Background and sub-agent calls must hit the same model, not a Claude alias the server doesn't have.
    for (const k of ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) env[k] = t.model;
  }
  return env;
}
