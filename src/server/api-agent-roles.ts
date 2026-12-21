// The coder and the reviewer, chosen from lists (#1389): the Models page (`roles.coder`, `roles.reviewer` in config.yaml) and
// one GitHub repository's own entry (`roles.repositories["owner/name"]`). The server works out what each choice is worth
// (installed, signed in, reachable), so the lists and the save check cannot drift apart.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { auditActions } from "../auth/audit.js";
import { changeDetail, configChanges } from "../auth/audit-changes.js";
import { githubNameOf } from "../auth/repo-url.js";
import { getRepo } from "../auth/repos.js";
import { API_CODER_REFUSED, CONFIG_PATH, configVersion, editConfigText, parseConfigText, readConfigText, STALE_CONFIG, type Config } from "../config.js";
import { writeAtomic } from "../engine/policy-store.js";
import { CODEX_CONTAINER_DEFAULT_MODEL } from "../agents/codex-model.js";
import { copilotStatus, providerStatuses } from "../agents/health.js";
import { specReadiness, type ReadinessFacts, type SpecReadiness } from "../agents/readiness.js";
import { AGENT_ROLES } from "../flow/schema.js";
import { sharedSetupCheck } from "../setup-check.js";
import { apiProviderName, DEFAULT_ROLE_AGENTS, providers, roleSpecs, specOf, toTarget, type Agent, type AgentRole } from "../agents/targets.js";
import { writeSettingsFile } from "../settings/config-backups.js";
import { settingsWriteError } from "./api-admin.js";
import { guardedRepos } from "./api-repos.js";
import { reasonOf } from "./change-reason.js";
import { storedConfigProblem } from "./config-view.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

export type RolesChange = Partial<Record<AgentRole, string | null>>;

export interface RoleChoice extends SpecReadiness {
  /** The model spec; "" is the default (or, for a repository, the Foundry setting). */
  spec: string;
  label: string;
  /** Set for an API choice: a read-only call through the provider's API, for the reviewer only. */
  via?: "api";
  /** What the page says next to an API choice. */
  note?: string;
}

export interface RolesView {
  /** The repository route only: "owner/name", or null for a repository that is not on GitHub (with `note`). */
  repository?: string | null;
  /** The repository's own choice, per role (null: none). */
  own?: Record<AgentRole, string | null>;
  /** The Foundry setting, per role (null: none). */
  foundry: Record<AgentRole, string | null>;
  /** What a run gets: the repository's own choice, then the Foundry setting; null when the flow decides (coder) or the default applies. */
  effective: Record<AgentRole, string | null>;
  /** The entry of an empty choice, with the readiness of what it gives. */
  defaults: Record<AgentRole, RoleChoice>;
  choices: RoleChoice[];
  warning?: string;
  note?: string;
}

export const LOCAL_ONLY = "Only a GitHub repository can have its own coder and reviewer.";
const MAX_SPEC = 200;
const MAX_LOCAL_MODELS = 10;

/** The warning for one agent in both roles. */
const WARNING_NAMES: Record<Agent, string> = { claude: "Claude", codex: "Codex", copilot: "GitHub Copilot" };
export const sameAgentWarning = (agent: Agent): string => `Coder and reviewer are both ${WARNING_NAMES[agent]}: the review is less independent.`;

const bad = (msg: string): HttpError => new HttpError(400, msg);

/** The model of an API choice when the provider has no `default_model`. */
const API_CHOICE_MODELS = { anthropic: "claude-sonnet-5-5", openai: CODEX_CONTAINER_DEFAULT_MODEL };

export const apiChoiceNote = (providerName: string): string =>
  `API review, no repository search — the diff and requested files are sent to ${apiProviderName(providerName)}`;

function apiExtras(spec: string, config: Config): Pick<RoleChoice, "via" | "note"> {
  const { via, provider } = specOf(spec, config);
  return via === "api" ? { via, note: apiChoiceNote(provider ?? "the provider") } : {};
}

/** One API choice per built-in provider, as long as the provider of that name is still of its own kind. */
function apiChoiceSpecs(config: Config): string[] {
  const all = providers(config);
  return (["anthropic", "openai"] as const).flatMap((name) => {
    const p = all[name];
    return p?.kind === name ? [`api:${name}:${p.default_model ?? API_CHOICE_MODELS[name]}`] : [];
  });
}

const isApiSpec = (spec: string): boolean => spec.split(":")[0] === "api";
const apiCoderError = (): HttpError =>
  new HttpError(400, `coder: ${API_CODER_REFUSED}`, undefined, { issues: [{ path: "coder", message: API_CODER_REFUSED }] });

/** The body of a PUT: `coder` and/or `reviewer`, each a model spec or null (back to the default). A key that is left out is kept. */
export function parseRolesBody(body: unknown): RolesChange {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad("the body must be an object");
  const out: RolesChange = {};
  for (const [key, value] of Object.entries(body)) {
    if (!(AGENT_ROLES as readonly string[]).includes(key)) throw bad(`"${key}" is not a role: use coder or reviewer`);
    if (value === null) {
      out[key as AgentRole] = null;
      continue;
    }
    if (typeof value !== "string") throw bad(`${key} must be a model or null`);
    const spec = value.trim();
    if (!spec || spec.length > MAX_SPEC) throw bad(`${key} must be a model of 1 to ${MAX_SPEC} characters, or null`);
    if (key === "coder" && isApiSpec(spec)) throw apiCoderError();
    out[key as AgentRole] = spec;
  }
  if (!Object.keys(out).length) throw bad("name coder or reviewer");
  return out;
}

const agentOfSpec = (spec: string, config: Config): Agent | undefined => {
  try {
    return toTarget(specOf(spec, config), config).agent;
  } catch {
    return undefined;
  }
};

/** The spec to check for a role: the one set, else the agent the role defaults to; a coder with nothing set follows the flow, so there is none. */
const specToCheck = (role: AgentRole, spec: string | undefined): string | undefined => spec ?? DEFAULT_ROLE_AGENTS[role];

const nameOfSpec = (spec: string): string => {
  const parts = spec.split(":");
  if (parts[0] === "api") {
    const names: Record<string, string> = { anthropic: "Claude API", openai: "OpenAI API" };
    const provider = parts[1] ?? "";
    const name = Object.hasOwn(names, provider) ? names[provider]! : `${provider} API`;
    const model = parts.slice(2).join(":");
    return `${name}${model ? `: ${model}` : ""} (no command-line tool)`;
  }
  if (parts[0] === "copilot") {
    const model = parts.slice(1).join(":");
    return model ? `GitHub Copilot: ${model}` : "GitHub Copilot";
  }
  const codex = parts[0] === "codex";
  const rest = (codex ? parts.slice(1) : parts).join(":");
  if (spec === "sonnet") return "Claude Sonnet";
  if (spec === "opus") return "Claude Opus";
  if (spec === "haiku") return "Claude Haiku";
  if (spec === "codex") return "Codex (ChatGPT)";
  return codex ? `Codex: ${rest}` : spec.replace(":", ": ");
};

/** The specs the lists offer, each with its readiness. `keep` are current values that must stay listed (marked as set by hand). */
export function roleChoices(config: Config, facts: ReadinessFacts, keep: readonly string[] = []): RoleChoice[] {
  const specs = ["sonnet", "opus", "codex", "copilot", ...apiChoiceSpecs(config)];
  for (const p of facts.providers) {
    if (!p.ok || !p.models?.length) continue;
    for (const m of p.models.slice(0, MAX_LOCAL_MODELS)) {
      specs.push(`${p.name}:${m}`);
      if (p.agents?.includes("codex")) specs.push(`codex:${p.name}:${m}`);
    }
  }
  const choice = (spec: string, label: string): RoleChoice => ({ spec, label, ...specReadiness(spec, config, facts), ...apiExtras(spec, config) });
  const out = specs.map((spec) => choice(spec, nameOfSpec(spec)));
  for (const spec of keep) {
    if (spec && !specs.includes(spec)) {
      specs.push(spec);
      out.push(choice(spec, `${nameOfSpec(spec)} (set by hand)`));
    }
  }
  return out;
}

const none = (): Record<AgentRole, string | null> => ({ coder: null, reviewer: null });

/** The whole answer of both GET routes. `repository`: "owner/name" for a repository's view, null for one that is not on GitHub. */
export function rolesView(config: Config, facts: ReadinessFacts, repository?: string | null): RolesView {
  const foundry = none();
  const own = none();
  const key = repository?.toLowerCase();
  const entry = key && Object.hasOwn(config.roles.repositories, key) ? config.roles.repositories[key] : undefined;
  for (const role of AGENT_ROLES) {
    foundry[role] = config.roles[role] ?? null;
    own[role] = entry?.[role] ?? null;
  }
  const specs = roleSpecs(config, key);
  const effective = { coder: specs.coder ?? null, reviewer: specs.reviewer ?? null };
  const defaults = {} as Record<AgentRole, RoleChoice>;
  for (const role of AGENT_ROLES) {
    const given = key ? foundry[role] : null;
    const check = specToCheck(role, given ?? undefined);
    const base: SpecReadiness = check ? specReadiness(check, config, facts) : { ready: true, state: "ready", detail: "ready" };
    const what = given ? nameOfSpec(given) : role === "reviewer" ? "Codex" : "the flow's own model";
    defaults[role] = { spec: "", label: key ? `Foundry setting: ${what}` : `Default: ${what}`, ...base, ...(given ? apiExtras(given, config) : {}) };
  }
  const keep = [...new Set([...Object.values(foundry), ...Object.values(own)].filter((s): s is string => !!s))];
  const view: RolesView = { foundry, effective, defaults, choices: roleChoices(config, facts, keep) };
  if (repository !== undefined) {
    view.repository = repository;
    view.own = own;
    if (repository === null) view.note = LOCAL_ONLY;
  }
  const coder = effective.coder ? agentOfSpec(effective.coder, config) : undefined;
  const reviewer = effective.reviewer ? agentOfSpec(effective.reviewer, config) : DEFAULT_ROLE_AGENTS.reviewer;
  if (coder && coder === reviewer) view.warning = sameAgentWarning(coder);
  return view;
}

export interface Applied {
  text: string;
  before: Config;
  config: Config;
  changed: boolean;
}

/**
 * The text of config.yaml with the change applied (pure; nothing is written). Errors are 400 HttpErrors.
 * A role whose value in effect changes (also by a reset to the default) must be ready; a value that stays as it is is never checked,
 * so a signed-out reviewer does not block changing the coder.
 */
export function applyRolesChange(o: { text: string; change: RolesChange; repository?: string; facts: ReadinessFacts }): Applied {
  let before: Config;
  try {
    before = parseConfigText(o.text);
  } catch (e) {
    throw bad(`invalid config: ${storedConfigProblem(e)}`);
  }
  if (typeof o.change.coder === "string" && isApiSpec(o.change.coder.trim())) throw apiCoderError();
  const body = structuredClone(before) as Config;
  let target: Partial<Record<AgentRole, string>> = body.roles;
  if (o.repository) target = body.roles.repositories[o.repository] ??= {};
  for (const role of AGENT_ROLES) {
    const value = o.change[role];
    if (value === undefined) continue;
    if (value === null || value === undefined) delete target[role];
    else target[role] = value;
  }
  if (o.repository && !Object.keys(target).length) delete body.roles.repositories[o.repository];
  let out: { text: string; config: Config };
  try {
    out = editConfigText(o.text, body);
  } catch (e) {
    throw bad(`invalid config: ${e instanceof Error ? e.message : "the settings would not be valid"}`);
  }
  const issues: { path: string; message: string }[] = [];
  for (const role of Object.keys(o.change) as AgentRole[]) {
    const was = roleSpecs(before, o.repository)[role];
    const now = roleSpecs(out.config, o.repository)[role];
    if (was === now) continue;
    const check = specToCheck(role, now);
    if (!check) continue;
    const r = specReadiness(check, out.config, o.facts);
    if (!r.ready) issues.push({ path: role, message: r.detail });
  }
  if (issues.length) throw new HttpError(400, issues.map((i) => `${i.path}: ${i.message}`).join("; "), undefined, { issues });
  return { text: out.text, before, config: out.config, changed: out.text !== o.text };
}

/** The setup check (Claude Code, Codex), the provider probes and the Copilot check, together. */
export async function readinessFacts(ctx: Parameters<Route>[0], config: Config): Promise<ReadinessFacts> {
  const [setup, providers, copilot] = await Promise.all([sharedSetupCheck({ claudeBin: ctx.opts.claudeBin }), providerStatuses(config), copilotStatus()]);
  return { setup, providers, copilot };
}

function configOf(text: string): Config {
  try {
    return parseConfigText(text);
  } catch (e) {
    throw bad(`invalid config: ${storedConfigProblem(e)}`);
  }
}

/** `/api/agent-roles` (the Foundry setting) and `/api/admin/repos/:id/agent-roles` (one repository's own choice): GET and PUT, admin only. */
export const agentRoleRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const foundry = seg.length === 1 && seg[0] === "agent-roles";
  const repoRoute = seg.length === 4 && seg[0] === "admin" && seg[1] === "repos" && seg[3] === "agent-roles";
  if (!foundry && !repoRoute) return false;
  if (method !== "GET" && method !== "PUT") throw new HttpError(405, "method not allowed");
  let repository: string | null | undefined;
  if (repoRoute) {
    const rec = guardedRepos(ctx, () => getRepo(seg[2]!));
    if (!rec) throw new HttpError(404, "no such repository");
    repository = githubNameOf(rec.url)?.toLowerCase() ?? null;
  }
  const change = method === "PUT" ? parseRolesBody(await readJson(req)) : undefined;
  const reason = change ? reasonOf(req) : undefined;
  if (change && repository === null) throw new HttpError(409, LOCAL_ONLY);
  // The probes run on the providers of this copy of config.yaml, so what is checked is what is saved onto.
  const probed = readConfigText();
  const facts = await readinessFacts(ctx, configOf(probed));
  // From here to the write there is no await, so two saves cannot interleave.
  const text = readConfigText();
  if (!change) {
    res.setHeader("x-config-version", configVersion(probed));
    return send(res, 200, rolesView(configOf(probed), facts, repository)), true;
  }
  // The file changed while the probes ran (a provider may have moved): the facts do not describe it, so nothing is saved.
  if (configVersion(text) !== configVersion(probed)) throw new HttpError(409, STALE_CONFIG);
  const sent = req.headers["x-config-version"];
  if (typeof sent === "string" && sent !== configVersion(text)) throw new HttpError(409, STALE_CONFIG);
  const applied = applyRolesChange({ text, change, repository: repository ?? undefined, facts });
  if (applied.changed) {
    try {
      writeSettingsFile({
        meta: { by: user.id, reason }, action: "change", source: "agent-roles", before: applied.before, after: applied.config, currentText: text, nextText: applied.text,
        write: () => {
          mkdirSync(dirname(CONFIG_PATH()), { recursive: true });
          writeAtomic(CONFIG_PATH(), applied.text);
        },
      });
    } catch (e) {
      throw settingsWriteError(ctx.diagLog, e) ?? e;
    }
    auditActions(ctx.diagLog, user.id, "settings-change", "config.yaml", configChanges(applied.before, applied.config).map((c) => changeDetail(c)));
  }
  // Also on an unchanged save: a retry after a failed load must load it again (#1432).
  try {
    ctx.reloadConfig();
  } catch {
    throw new HttpError(500, "saved to config.yaml, but the running server could not take it up: restart the server");
  }
  res.setHeader("x-config-version", configVersion(applied.text));
  return send(res, 200, rolesView(applied.config, facts, repository)), true;
};
