import { readOnlyStep, stepRepoOps, type ClaudeStep } from "../flow/schema.js";
import { DEFAULT_PERMISSION_MODE, type Engine, type Scope } from "../engine/execute.js";
import type { CodexSandbox } from "../steps/codex.js";
import type { EvidenceEventBody } from "../evidence/stream.js";
import type { SkillPayload } from "../skills/payload.js";
import type { ToolCheck } from "../skills/tool-policy.js";
import type { LegacyToolSettings } from "../tool-profile/legacy.js";
import {
  adapterFit, codexShellFilesystem, declaredToolProfile, mapSessionSettings, mappedExcess, toolSession,
  type AdapterFit, type FitGap, type SessionMapping, type ToolSession,
} from "../tool-profile/session.js";
import type { Connector } from "../connectors/schema.js";
import type { ConnectorListing } from "../containers/connector-hosts.js";
import { resolveStepConnectors, type StepConnectorGrant } from "../tool-profile/resolve.js";
import { checkedConnectorIds } from "../workspaces/list.js";
import { claudeConnectorNameCollisions, grantedServers } from "../connectors/session.js";
import { offeredPluginTools } from "../connectors/plugin-contract.js";
import { ALL_TARGETS, type ToolProfile } from "../tool-profile/schema.js";
import { ToolProfileSchemaError } from "../tool-profile/version.js";
import { codexMustIsolate, codexPushAllowed } from "./codex-home.js";
import type { Target } from "./targets.js";

/**
 * The tool profile of an agent step, as the engine uses it. `resolveStepProfile` works the profile out once per step,
 * `gateTarget` checks it for the agent of one try. Text made here carries only fixed words, error codes, counts and
 * the first 12 characters of the profile's hash: never an id, a version, a rule or the text of an exception, so
 * nothing in it can look like a limit, an outage or a sign-in problem to the classifiers of targets.ts.
 */

/** Map Claude permission settings onto Codex's sandbox modes. */
export function codexSandbox(step: ClaudeStep, scope: Pick<Scope, "flow">, sandboxed: boolean): CodexSandbox {
  const d = scope.flow.defaults;
  const mode = step.permission_mode ?? d.permission_mode ?? DEFAULT_PERMISSION_MODE;
  if (readOnlyStep(step, d)) return "read-only";
  if (mode === "bypassPermissions" && !sandboxed) return "danger-full-access";
  return "workspace-write";
}

/** Does the flow ask for the agent's own sandbox on this step? */
export function agentSandboxed(step: ClaudeStep, scope: Pick<Scope, "flow">, engine: Pick<Engine, "config">): boolean {
  return step.sandbox ?? scope.flow.sandbox.claude ?? engine.config.sandbox.claude ?? false;
}

/** An agent session (Claude or Codex) runs without the personal setup when the server says so, on a user's run, and always when the run's lock holds skills. */
export function claudeIsolated(isolateAgents: boolean, userRun: boolean, skills?: Pick<SkillPayload, "loaded" | "omitted">, reviewer = false): boolean {
  return isolateAgents || userRun || reviewer || Boolean(skills && (skills.loaded.length || skills.omitted.length));
}

/** The skills that count for isolation: a skill left out for its tools still isolates the session. */
export function isolationSkills(s: SkillPayload | undefined, check?: Pick<ToolCheck, "leftOut">): Pick<SkillPayload, "loaded" | "omitted"> | undefined {
  return s && { loaded: s.loaded, omitted: [...s.omitted, ...(check?.leftOut.map((l) => l.key) ?? [])] };
}

/** Does a Codex session run in its own clean folder, without the personal setup? (Runs the server starts always do.) */
export function codexIsolated(o: { source?: string; isolateAgents: boolean; isolated: boolean; skills?: Pick<SkillPayload, "loaded" | "omitted"> }): boolean {
  return codexMustIsolate({ source: o.source, isolate: claudeIsolated(o.isolateAgents, o.isolated, o.skills) });
}

/** The tool settings one agent step runs with, from the step, the flow defaults and the server settings. */
export function stepToolSettings(step: ClaudeStep, scope: Pick<Scope, "flow">, engine: Pick<Engine, "config">, o: { boxed: boolean; isolated: boolean }): LegacyToolSettings {
  const d = scope.flow.defaults;
  const ops = stepRepoOps(step);
  return {
    permissionMode: step.permission_mode ?? d.permission_mode ?? DEFAULT_PERMISSION_MODE,
    allowedTools: step.allowed_tools ?? d.allowed_tools ?? [],
    sandbox: o.boxed ? false : agentSandboxed(step, scope, engine),
    boxed: o.boxed,
    noTools: false,
    mcpServers: !claudeIsolated(engine.config.isolate_agents, o.isolated, undefined, step.skill_role === "reviewer"),
    credential: "none",
    ...(ops ? { repoOps: [...ops], repoCredential: o.isolated ? ("repository" as const) : ("machine" as const) } : {}),
  };
}

export type StepProfiledFields = Omit<Extract<EvidenceEventBody, { type: "step.profiled" }>, "type" | "step">;

export interface StepProfile {
  session: ToolSession;
  /** The sandboxes the step runs with today. */
  today: SessionMapping;
  /** The sandboxes it runs with under the profile (only ever narrower). */
  mapping: SessionMapping;
}

type Refusal = { refused: string; event: StepProfiledFields };

/** Counts in text and logs stop at 99. */
export const countText = (n: number): string => (n <= 99 ? String(n) : "many");

const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", copilot: "GitHub Copilot" } as const;
const shaOf = (s: ToolSession): string => s.ref.sha256.slice(0, 12);
const gapText = (g: FitGap): string => `${g.kind} ${g.restriction}`;

function listed(items: string[]): string {
  const more = items.length - 10;
  return items.slice(0, 10).join(", ") + (more > 0 ? `, and ${countText(more)} more` : "");
}

/** The refusal for a profile that could not be read or checked. */
export function profileUnusable(e: unknown): Refusal {
  const known = e instanceof ToolProfileSchemaError;
  const code = known ? e.code : "error";
  const refused = known ? `tools: the declared tool profile cannot be used (${code}, ${countText(e.issues.length)} fields)` : "tools: the declared tool profile could not be checked";
  return { refused, event: { source: "declared", unreadable: code, outcome: "refused", gaps: [], excess: [], unmappedRules: 0, personalSetup: false } };
}

function fields(s: ToolSession, fit: AdapterFit): StepProfiledFields {
  return {
    ...(fit.agent ? { agent: fit.agent } : {}),
    source: s.source,
    profile: s.ref,
    outcome: fit.outcome,
    gaps: [...fit.unsupported.map((g) => ({ kind: g.kind, restriction: g.restriction })), ...fit.held.map((g) => ({ kind: g.kind, restriction: g.restriction, heldBy: g.by }))].slice(0, 100),
    excess: fit.excess.slice(0, 200),
    unmappedRules: fit.unmappedRules,
    personalSetup: fit.personalSetup,
  };
}

function refusalText(s: ToolSession, fit: AdapterFit): string {
  const parts: string[] = [];
  if (fit.excess.length) parts.push(`the step's settings allow more (${listed(fit.excess.map((e) => `${e.kind} ${e.operation} ${e.field}`))})`);
  if (fit.unmappedRules) parts.push(`${countText(fit.unmappedRules)} tool rules have no meaning in a profile`);
  if (fit.dataClassGaps.length) parts.push(`data classes below restricted cannot be held (${listed(fit.dataClassGaps.map((g) => g.kind))})`);
  const gaps = fit.unsupported.filter((g) => g.restriction !== "data-class");
  if (fit.agent && gaps.length) parts.push(`${AGENT_NAMES[fit.agent]} cannot hold ${listed(gaps.map(gapText))}`);
  if (fit.personalSetup) parts.push("the session would load the personal setup");
  return `tools: the declared tool profile ${shaOf(s)} cannot be held${fit.agent ? ` on ${AGENT_NAMES[fit.agent]}` : ""}: ${parts.join("; ")}`;
}

/**
 * The profile of a step, worked out once before any agent is picked. A declared profile (from the run) that cannot be
 * read, or that the step's settings exceed, is refused here. Never throws.
 */
export function resolveStepProfile(
  step: ClaudeStep,
  scope: Pick<Scope, "flow">,
  engine: Pick<Engine, "config" | "toolProfile">,
  o: { boxed: boolean; isolated: boolean },
): StepProfile | Refusal {
  try {
    const settings = stepToolSettings(step, scope, engine, o);
    const declared = engine.toolProfile === undefined ? undefined : declaredToolProfile(engine.toolProfile);
    let session: ToolSession;
    try {
      session = toolSession(settings, declared);
    } catch (e) {
      // A generated profile is only recorded: a flow that is valid today (e.g. more than 100 Bash rules) must still run.
      // It is recorded without its rules. A declared profile stays fail-closed.
      if (declared) throw e;
      session = toolSession({ ...settings, allowedTools: [] });
    }
    const today: SessionMapping = { claudeSandbox: settings.sandbox, codexSandbox: codexSandbox(step, scope, settings.sandbox) };
    const mapping = mapSessionSettings(session, today);
    const fit = adapterFit(session);
    const more = mappedExcess(session, mapping).filter((x) => !fit.excess.some((y) => y.kind === x.kind && y.operation === x.operation && y.field === x.field));
    if (fit.outcome === "refused" || more.length) {
      const refused: AdapterFit = { ...fit, outcome: "refused", excess: [...fit.excess, ...more] };
      return { refused: refusalText(session, refused), event: fields(session, refused) };
    }
    return { session, today, mapping };
  } catch (e) {
    return profileUnusable(e);
  }
}

/**
 * The connectors one step gets (#1739), once per step like the profile. A refusal carries the reason (code `connector-unavailable`).
 * The watcher's list comes from run.json, so it is checked again here: a value that fails the check grants nothing.
 * `line` is set only when the step names connectors. Pure apart from reading the engine's settings.
 */
export function stepConnectorGrant(o: {
  /** The step's `connectors` value as stored (checked by resolveStepConnectors). */
  connectors: unknown;
  approved: readonly Connector[];
  /** The watcher's list as saved in run.json: untrusted on resume, checked here. */
  watcherConnectors: unknown;
  workspaceAllows: readonly string[];
  /** The declared tool profile of the run, when there is one. */
  declared?: ToolProfile;
}): { grant: StepConnectorGrant; line?: string } | { refused: string } {
  const r = resolveStepConnectors({
    step: o.connectors,
    approved: o.approved,
    allowed: { workspace: o.workspaceAllows, repository: checkedConnectorIds(o.watcherConnectors) ?? [] },
    offered: offeredPluginTools,
    ...(o.declared ? { profile: o.declared } : {}),
  });
  if (!r.ok) return { refused: r.reason };
  if (!Array.isArray(o.connectors) || o.connectors.length === 0) return { grant: r.grant };
  const g = r.grant;
  const line = `connectors: granted ${g.connectors.length ? g.connectors.join(", ") : "none"} — ${countText(g.mcp.length)} MCP tool(s), ${countText(g.withheld.length)} left out (write tools need a declared tool profile that allows them)`;
  return { grant: g, line };
}

/** Does any allow rule reach an MCP server or tool (`mcp__…`, `mcp`, `mcp(…)`)? Such a rule can widen a connector grant. */
export function reachesMcp(rules: readonly string[]): boolean {
  return rules.some((r) => /^mcp(?:__|$|\()/.test(r));
}

/**
 * Why the agent of one try cannot be held to the connectors the step was granted (#1740), or undefined. A step that names
 * no connectors is never refused here. Fixed words, ids and counts only. Pure.
 */
export function connectorTargetRefusal(o: {
  agent: Target["agent"];
  via: boolean;
  container: boolean;
  permissionMode: string;
  requested: readonly string[];
  grant: StepConnectorGrant;
  approved: readonly Connector[];
  /** The allow rules the session really gets: the step's, or the flow's when the step has none. */
  allowedRules: readonly string[];
  /** In a run container: which granted connectors' hosts are on the proxy's list (#1743). Not known in a container: refused (#2126). */
  hosts?: ConnectorListing;
}): string | undefined {
  if (o.requested.length === 0) return undefined;
  // a plugin connector that got no tool (its plugin is not loaded, or offers none of its read tools, #1942): refused first, so no session starts
  const plugin = o.requested.filter((id) => o.approved.find((c) => c.id === id)?.transport.type === "plugin" && !o.grant.connectors.includes(id));
  if (plugin.length) return `connectors: ${plugin.slice(0, 10).join(", ")}${plugin.length > 10 ? ` (+${plugin.length - 10} more)` : ""} is supplied by a plugin that is not loaded, or that offers none of its read tools [connector-plugin]`;
  if (o.via) return "connectors: the API runner cannot load connectors [connector-api]";
  if (o.container) {
    // plugin code runs in the server with full rights, so the container's host list does not limit it (#2126)
    const plugged = o.grant.connectors.filter((id) => o.approved.find((c) => c.id === id)?.transport.type === "plugin");
    if (plugged.length) return `connectors: ${plugged.slice(0, 10).join(", ")}${plugged.length > 10 ? ` (+${plugged.length - 10} more)` : ""} is supplied by a plugin, which a run container cannot use yet [connector-container-plugin]`;
    if (o.agent === "codex") return "connectors: Codex cannot load connectors in a run container yet; run the step on Claude Code [connector-container-codex]";
    if (!o.hosts) return "connectors: the hosts of the run container's list are not known, so the connectors cannot be checked against it [connector-host]";
    const listed = o.hosts.listed;
    const off = o.grant.connectors.filter((id) => !listed.includes(id));
    if (off.length) {
      const shown = off.slice(0, 10).map((id) => `${id} (${o.hosts?.gaps.find((g) => g.id === id)?.why ?? "its hosts are not on the run container's list"})`);
      return `connectors: ${shown.join(", ")}${off.length > 10 ? ` (+${off.length - 10} more)` : ""} cannot be reached from the run container [connector-host]`;
    }
  }
  const none = o.requested.filter((id) => !o.grant.connectors.includes(id));
  if (none.length) return `connectors: ${none.slice(0, 10).join(", ")}${none.length > 10 ? ` (+${none.length - 10} more)` : ""} has no granted tool [connector-none]`;
  const stdio = o.grant.connectors.filter((id) => o.approved.find((c) => c.id === id)?.transport.type === "stdio");
  if (stdio.length) return `connectors: ${stdio.slice(0, 10).join(", ")} uses a stdio transport, which cannot be held yet [connector-stdio]`;
  if (o.agent === "copilot") return `connectors: ${AGENT_NAMES.copilot} cannot yet be held to the granted connectors [connector-copilot]`;
  const servers = grantedServers(o.grant, o.approved);
  // Codex takes its MCP servers on the command line, where the broker address of a step would be visible to other processes (#1741)
  const credentialed = o.agent === "codex" ? servers.filter((s) => o.approved.find((c) => c.id === s.id)?.credential) : [];
  if (credentialed.length) return `connectors: ${credentialed.slice(0, 10).map((s) => s.id).join(", ")} has a credential, which Codex cannot use yet; run the step on Claude Code [connector-credential-codex]`;
  // a plugin connector is reached through the run's plugin endpoint; Codex takes its servers on the command line (#1942)
  const plugged = o.agent === "codex" ? servers.filter((s) => o.approved.find((c) => c.id === s.id)?.transport.type === "plugin") : [];
  if (plugged.length) return `connectors: ${plugged.slice(0, 10).map((s) => s.id).join(", ")}${plugged.length > 10 ? ` (+${plugged.length - 10} more)` : ""} is supplied by a plugin, which Codex cannot use yet; run the step on Claude Code [connector-plugin-codex]`;
  if (o.agent === "claude") {
    if (o.permissionMode === "bypassPermissions" || o.permissionMode === "auto") return `connectors: Claude Code in permission mode ${o.permissionMode} would not keep to the granted tools [connector-permission-mode]`;
    // any allow rule that reaches an MCP server (a whole server, a wildcard, or a tool the connector does not list) would widen the grant
    if (reachesMcp(o.allowedRules)) return "connectors: an allow rule names an MCP server or tool outside the grant; remove it, the granted connectors set the MCP rules [connector-own-rule]";
    if (claudeConnectorNameCollisions(o.grant, servers).length) return "connectors: two connector or tool names become the same Claude Code name [connector-name]";
    return undefined;
  }
  const partial = servers.filter((s) => !s.all);
  if (partial.length) {
    const shown = partial.slice(0, 10).map((s) => `${s.id} (${s.tools.length} of ${countText(o.approved.find((c) => c.id === s.id)?.tools.length ?? 0)} tool(s) granted)`);
    return `connectors: Codex cannot limit a connector to some of its tools — ${shown.join(", ")}${partial.length > 10 ? ` (+${partial.length - 10} more)` : ""} [connector-partial]; grant every tool of the connector, or run the step on Claude Code`;
  }
  return undefined;
}

export interface GateOptions {
  step: ClaudeStep;
  engine: Pick<Engine, "config" | "summary">;
  boxed: boolean;
  isolated: boolean;
  skills?: SkillPayload;
  check?: ToolCheck;
  /** The skill block is for a draft plan under review: it does not isolate a Codex session. */
  draft: boolean;
  /** The repository the run works on, as "owner/name". */
  repo?: string;
}

type GateResult = { event: StepProfiledFields; line: string; refused?: string; mapping: SessionMapping };

/**
 * What the API runner cannot hold of a profile. It offers one thing, reading the listed files; other kinds are never
 * offered, so forbidding them is held.
 */
function apiGaps(profile: ToolProfile): FitGap[] {
  const reads = profile.grants.filter((g) => g.kind === "files" && (g.operations as readonly string[]).includes("read"));
  if (!reads.length) return [{ kind: "files", restriction: "limit-operations" }];
  const wrong: FitGap["restriction"][] = [];
  if (reads.some((g) => !g.targets.includes("*") && !g.targets.includes(ALL_TARGETS.files))) wrong.push("limit-targets");
  if (reads.some((g) => g.approval === "required")) wrong.push("require-approval");
  if (reads.some((g) => g.timeoutMs !== null)) wrong.push("timeout");
  if (reads.some((g) => g.maxConcurrent !== null)) wrong.push("concurrency");
  if (reads.some((g) => g.outputCapBytes !== null)) wrong.push("output-cap");
  return wrong.map((restriction) => ({ kind: "files", restriction }));
}

function gateApi({ session, mapping }: StepProfile): GateResult {
  const gaps = apiGaps(session.profile);
  const declared = session.source === "declared";
  const more = mappedExcess(session, mapping).filter((x) => !session.excess.some((y) => y.kind === x.kind && y.operation === x.operation && y.field === x.field));
  const excess = [...session.excess, ...more];
  const refused = declared && (gaps.length > 0 || excess.length > 0 || session.unmappedRules > 0 || session.dataClassGaps.length > 0);
  const partial = !declared && gaps.length > 0;
  const clean = partial ? "partial" : "enforced";
  const fit: AdapterFit = { outcome: refused ? "refused" : clean, unsupported: [...gaps, ...session.dataClassGaps], held: [], excess, dataClassGaps: session.dataClassGaps, unmappedRules: session.unmappedRules, personalSetup: false };
  const event = fields(session, fit);
  if (refused) {
    const cannot = gaps.length ? `, which cannot hold ${listed(gaps.map(gapText))}` : "";
    const line = `${refusalText(session, fit)} (on the API runner${cannot})`;
    return { event, line, refused: line, mapping };
  }
  const note = partial ? ` — it cannot hold ${listed(gaps.map(gapText))} (recorded only)` : "";
  return { event, line: `tools: ${session.source} profile ${shaOf(session)} on the API runner: ${fit.outcome}${note}`, mapping };
}

/** How well the agent of one try holds the profile of the step; the evidence fields, the log line and, when refused, the refusal. */
export function gateTarget(t: Pick<Target, "agent" | "via">, p: StepProfile, o: GateOptions): GateResult {
  if (t.via) return gateApi(p);
  const { session, mapping } = p;
  const name = AGENT_NAMES[t.agent];
  let fit: AdapterFit;
  if (t.agent === "claude") {
    const personalSetup = !claudeIsolated(o.engine.config.isolate_agents, o.isolated, isolationSkills(o.skills, o.check), o.step.skill_role === "reviewer");
    fit = adapterFit(session, { agent: "claude", personalSetup, mapping });
  } else if (t.agent === "copilot") {
    // every run has its own COPILOT_HOME: the personal setup is never loaded
    fit = adapterFit(session, { agent: "copilot", personalSetup: false, mapping });
  } else {
    const clean = codexIsolated({ source: o.engine.summary.source, isolateAgents: o.engine.config.isolate_agents, isolated: o.isolated, skills: o.draft ? undefined : o.skills });
    fit = adapterFit(session, {
      agent: "codex",
      personalSetup: !(o.boxed || clean),
      mapping,
      codex: {
        sandbox: o.boxed ? "danger-full-access" : mapping.codexSandbox,
        shellFilesystem: codexShellFilesystem(mapping.codexSandbox, o.boxed),
        noNetwork: (o.boxed || clean) && !codexPushAllowed(session.profile, o.repo),
      },
    });
  }
  const event = fields(session, fit);
  if (fit.outcome === "refused") return { event, line: refusalText(session, fit), refused: refusalText(session, fit), mapping };
  const gaps = fit.unsupported.map(gapText);
  const line = `tools: ${session.source} profile ${shaOf(session)} on ${name}: ${fit.outcome}${fit.outcome === "partial" ? ` — ${name} cannot hold ${listed(gaps)} (recorded only)` : ""}`;
  return { event, line, mapping };
}
