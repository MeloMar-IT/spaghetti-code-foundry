import { platformHostOf } from "../code-platforms/project.js";
import type { Config } from "../config.js";
import { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { MAX_FLOW_DEPTH } from "./execute.js";
import { githubHostRefused } from "./repo-access.js";
import { render } from "./template.js";

type Vars = Readonly<Record<string, string | undefined>>;
type HostConfig = Partial<Pick<Config, "code_platform" | "code_platform_hosts">>;

/** The variables whose values decide the host check of a sub-flow. */
const HOST_VARS = ["github_repo", "github_host"] as const;

/**
 * A value of a sub-flow step as the step will see it before any step runs: `{{vars.x}}` is filled from the variables known now.
 * Undefined when a step's own output or an unknown template decides it: the execution check decides that value.
 */
function knownValue(text: string, vars: Vars): string | undefined {
  if (!text.includes("{{")) return text;
  try {
    const out = render(text, { vars }, ["vars"]);
    return out.includes("{{") ? undefined : out;
  } catch {
    return undefined;
  }
}

/**
 * Follows the sub-flow steps the way the engine runs them (execute.ts, "flow"): a child's variables are its defaults, then the
 * parent's, then the step's own. Each child's own variables are checked before anything else about it: a child whose variables
 * name another host than the code platform host of its repository is refused, also when it is a cycle. Only a value that is
 * not known before the run (a step's output, say) leaves the host check to the execution; an unrelated one does not.
 * Recursion stops at a flow already on the path (by its file) and past MAX_FLOW_DEPTH.
 */
function refusedIn(flow: Pick<Flow, "steps">, vars: Vars, config: HostConfig, repo: string, depth: number, path: ReadonlySet<string>): string | undefined {
  for (const s of flow.steps) {
    if (s.type !== "flow") continue;
    const stepVars: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(s.vars ?? {})) stepVars[k] = knownValue(v, vars);
    // the host of this child is not known before it runs: the execution check decides it then
    if (HOST_VARS.some((k) => Object.hasOwn(stepVars, k) && stepVars[k] === undefined)) continue;
    let loaded: ReturnType<typeof loadFlow>;
    try {
      loaded = loadFlow(s.flow, repo);
    } catch {
      continue; // a missing flow fails when its step runs
    }
    const child = loaded.flow;
    const childVars: Record<string, string | undefined> = { ...child.vars, ...vars, ...stepVars };
    const host = platformHostOf(config, childVars.github_repo)?.host;
    if (host !== undefined) {
      const refused = githubHostRefused(childVars, undefined, undefined, undefined, host);
      if (refused) return refused;
    }
    if (depth + 1 >= MAX_FLOW_DEPTH || path.has(loaded.path)) continue;
    const nested = refusedIn(child, childVars, config, repo, depth + 1, new Set([...path, loaded.path]));
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The refusal for a sub-flow, at any depth, whose variables name another host than the code platform host of its repository
 * (#2008). It is checked before any step runs, so no step before it has a side effect. Undefined when none does.
 */
export function subFlowHostRefused(flow: Pick<Flow, "steps">, vars: Vars, config: HostConfig, repo: string): string | undefined {
  return refusedIn(flow, vars, config, repo, 0, new Set());
}
