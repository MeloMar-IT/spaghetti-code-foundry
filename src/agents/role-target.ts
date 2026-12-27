import { AGENTS, AGENT_ROLES, type ClaudeStep, type Flow } from "../flow/schema.js";

/**
 * What a step's role (`agent_role`, see `roles` in config.yaml) means as explicit step fields, and how those fields are
 * written into the saved flow of a run (#1422) so that a version that does not know roles runs the step on the same agent.
 */

export type Agent = (typeof AGENTS)[number];
export type AgentRole = (typeof AGENT_ROLES)[number];

/** The model specs set for the roles (`roles` in config.yaml). A role that is not set has no entry. */
export interface RoleSpecs {
  coder?: string;
  reviewer?: string;
}

/** The agent of a role that is not set; a role without one follows the flow. */
export const DEFAULT_ROLE_AGENTS: Readonly<Partial<Record<AgentRole, Agent>>> = { reviewer: "codex" };

/** The explicit step field that stands for a step's role. */
export type RoleOverride = { model: string } | { agent: Agent };

/**
 * The field the role gives this step, or undefined when the role does not apply: the step or flow names a model, agent
 * or provider itself, or the role has neither a spec nor a default agent. A step provider blocks the configured spec,
 * not the default agent of the role.
 */
export function roleOverride(
  step: Pick<ClaudeStep, "agent_role" | "model" | "agent" | "provider">,
  defaults: Partial<Flow["defaults"]> | undefined,
  roles: RoleSpecs,
): RoleOverride | undefined {
  const d = defaults ?? {};
  const role = step.agent_role ?? d.agent_role;
  // `defaults.model` names an agent when its first token is one (as parseSpec reads it)
  const flowAgent = (AGENTS as readonly string[]).includes(d.model?.trim().split(":")[0] ?? "");
  if (!role || step.model || step.agent || d.agent || d.provider || flowAgent) return undefined;
  const spec = roles[role];
  if (spec && !step.provider) return { model: spec };
  const agent = DEFAULT_ROLE_AGENTS[role];
  return agent ? { agent } : undefined;
}

/**
 * A field that was written into a step of the saved flow. `prior`: the value it replaced (an empty `model`).
 * `emptyProvider`: the step had `provider: ""`, which the role target ignores; the saved step has no provider, and the
 * restore puts `""` back.
 */
export interface RolePin {
  step: string;
  field: "agent" | "model";
  value: string;
  prior?: string;
  emptyProvider?: true;
}

function isAgent(value: string): value is Agent {
  return (AGENTS as readonly string[]).includes(value);
}

/** A copy of the step with one field set, or removed when `value` is undefined. An agent that is not known leaves the step as it is. */
function withField(step: ClaudeStep, field: RolePin["field"], value: string | undefined): ClaudeStep {
  const copy: ClaudeStep = { ...step };
  if (field === "model") {
    if (value === undefined) delete copy.model;
    else copy.model = value;
  } else if (value === undefined) delete copy.agent;
  else if (isAgent(value)) copy.agent = value;
  return copy;
}

/** The flow with the role of every claude step written out. The same object when no role applies. */
export function pinRoleTargets(flow: Flow, roles: RoleSpecs): { flow: Flow; pins: RolePin[] } {
  const pins: RolePin[] = [];
  const steps = flow.steps.map((step) => {
    if (step?.type !== "claude") return step;
    const override = roleOverride(step, flow.defaults, roles);
    if (!override) return step;
    const field = "model" in override ? "model" : "agent";
    const value = "model" in override ? override.model : override.agent;
    const prior = step[field];
    const emptyProvider = step.provider === "" ? true : undefined;
    pins.push({ step: step.id, field, value, ...(prior === undefined ? {} : { prior }), ...(emptyProvider ? { emptyProvider } : {}) });
    // the role target reads an empty provider as none; the saved step says so too, so an older version does not fail on ""
    const pinned: ClaudeStep = { ...step, ...override };
    if (emptyProvider) delete pinned.provider;
    return pinned;
  });
  return pins.length ? { flow: { ...flow, steps }, pins } : { flow, pins };
}

function isRolePin(pin: unknown): pin is RolePin {
  if (!pin || typeof pin !== "object") return false;
  const p = pin as Record<string, unknown>;
  return (
    typeof p.step === "string" &&
    (p.field === "agent" || p.field === "model") &&
    typeof p.value === "string" &&
    (p.prior === undefined || typeof p.prior === "string") &&
    (p.emptyProvider === undefined || p.emptyProvider === true)
  );
}

function readRoles(roles: unknown): RoleSpecs {
  const out: RoleSpecs = {};
  if (!roles || typeof roles !== "object") return out;
  for (const role of AGENT_ROLES) {
    const spec = (roles as Record<string, unknown>)[role];
    if (typeof spec === "string") out[role] = spec;
  }
  return out;
}

/**
 * Takes the written fields out of a saved flow again. A field goes only when it still has the written value and the
 * role would write it again, so this never changes where a step runs. Bad `pins` are ignored; never throws.
 */
export function unpinRoleTargets(flow: Flow, pins: unknown, roles: unknown): Flow {
  if (!Array.isArray(pins) || !Array.isArray(flow?.steps)) return flow;
  const valid = pins.filter((p): p is RolePin => isRolePin(p));
  const specs = readRoles(roles);
  let changed = false;
  const steps = flow.steps.map((step) => {
    if (step?.type !== "claude") return step;
    const pin = valid.find((p) => p.step === step.id);
    if (!pin || step[pin.field] !== pin.value) return step;
    const restored = withField(step, pin.field, pin.prior);
    if (pin.emptyProvider) restored.provider = "";
    // the role must still write the same field, or the step is left as it is
    const again = roleOverride(restored, flow.defaults, specs);
    const same = pin.field === "model" ? again !== undefined && "model" in again && again.model === pin.value : again !== undefined && "agent" in again && again.agent === pin.value;
    if (!same) return step;
    changed = true;
    return restored;
  });
  return changed ? { ...flow, steps } : flow;
}

/** The flow definition as `run.json` holds it, from a run in memory (or one already in the saved form). */
export function storedFlowDef(run: { flowDef: Flow; roles?: unknown; rolePins?: unknown }): { flowDef: Flow; pins: RolePin[] } {
  if (!Array.isArray(run.flowDef?.steps)) return { flowDef: run.flowDef, pins: [] };
  const { flow, pins } = pinRoleTargets(unpinRoleTargets(run.flowDef, run.rolePins, run.roles), readRoles(run.roles));
  return { flowDef: flow, pins };
}

/**
 * Where run.json keeps the flow of a run with an outside gate (#1772), in place of `flowDef` and `rolePins`. An engine from
 * before outside gates reads an `outside` step as an approval of a person. It does not know this key, finds no `flowDef`
 * and refuses to resume the run.
 */
export interface GatedFlow {
  flowDef: Flow;
  rolePins?: RolePin[];
}

/** True when a person's approval must never stand in for a step of this flow. */
export const hasOutsideGate = (flow: Flow | undefined): boolean => Array.isArray(flow?.steps) && flow.steps.some((s) => s?.type === "approval" && s.outside !== undefined);

/** The flow definition of a parsed run.json, under whichever key it was saved. */
export function recordFlowDef(record: unknown): unknown {
  const r = record as { flowDef?: unknown; gatedFlow?: { flowDef?: unknown } } | null | undefined;
  return r?.gatedFlow?.flowDef ?? r?.flowDef;
}
