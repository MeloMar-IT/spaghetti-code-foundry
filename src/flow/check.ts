import { takesTooBig } from "../engine/auto-retry.js";
import { placeholders, varEnvName } from "../engine/template.js";
import { RESERVED_TARGETS, type Flow, type Step } from "./schema.js";

/** Something in a flow that still runs but looks wrong. A warning never stops a flow from loading, saving or running. */
export interface FlowWarning {
  path: (string | number)[];
  message: string;
}

/**
 * Variables a run sets itself, so a flow need not declare them: the watchers (src/queue), the refinement
 * (src/refinement) and the evals (src/evals.ts, src/skill-eval).
 */
export const RUN_VARS: readonly string[] = [
  "github_repo", "issue", "issues", "pr", "ref", "trigger_label", "needs_info_label", "status_label_names", "auto_defaults",
  "ci_run", "ci_workflow", "ci_sha", "ci_url", "chore_watcher", "chore_day",
  "release_build_watcher", "release_build_submission", "ask", "words", "field", "pictures", "items",
  "eval_repo", "eval_fixture", "eval_check",
];

type Checked = Pick<Flow, "steps" | "vars" | "defaults">;

const ENV_VAR = /\$\{?(?:FACTORY|SCF)_VAR_([A-Z0-9_]+)/g;

/** The step the engine itself jumps to when `implement` keeps running out of time (see timeLimitHandover). */
function handoverTarget(flow: Checked, step: Step): string | undefined {
  const eligible = step.id === "implement" && (step.type === "claude" || step.type === "shell") && step.on_failure === undefined;
  return eligible && takesTooBig(flow) ? "force_split" : undefined;
}

interface Graph {
  /** Steps the run can start or jump to: their own jumps are followed. */
  entered: Set<number>;
  /** Steps a reachable parallel step runs. They count as reached, not as entered. */
  children: Set<number>;
  /**
   * The automatic jumps of each step, for loop detection, whether or not the step is reachable. A parallel child that nothing
   * else enters has none: the engine ignores its jumps. A resume needs a person or a watcher, so it is not one of them.
   */
  jumps: number[][];
}

function graphOf(flow: Checked): Graph {
  const { steps } = flow;
  const indexOf = new Map(steps.map((s, i) => [s.id, i]));
  const sequential = (i: number) => {
    while (i < steps.length && steps[i]!.jump_only) i++;
    return i;
  };
  const target = (t: string, from: number): number | undefined => {
    if (t === "next") {
      const i = sequential(from + 1);
      return i < steps.length ? i : undefined;
    }
    return (RESERVED_TARGETS as readonly string[]).includes(t) ? undefined : indexOf.get(t);
  };
  const out: number[][] = steps.map((s, i) =>
    [s.on_success ?? "next", s.on_failure ?? "fail", s.type === "claude" ? s.on_no_result : undefined, ...(s.routes ?? []).map((r) => r.goto), handoverTarget(flow, s)]
      .map((t) => (t === undefined ? undefined : target(t, i)))
      .filter((to): to is number => to !== undefined),
  );
  const parallelChildren = new Set<number>();
  for (const s of steps) if (s.type === "parallel") for (const id of s.steps) parallelChildren.add(indexOf.get(id)!);

  const entered = new Set<number>();
  const children = new Set<number>();
  const todo: number[] = [];
  const enter = (i: number | undefined) => {
    if (i === undefined || i >= steps.length || entered.has(i)) return;
    entered.add(i);
    todo.push(i);
  };
  enter(sequential(0));
  while (todo.length) {
    const i = todo.pop()!;
    const s = steps[i]!;
    for (const to of out[i]!) enter(to);
    if (s.resume_from) enter(indexOf.get(s.resume_from));
    if (s.type === "parallel") for (const id of s.steps) children.add(indexOf.get(id)!);
  }
  const jumps = steps.map((_s, i) => (entered.has(i) || !parallelChildren.has(i) ? out[i]! : []));
  return { entered, children, jumps };
}

/** The groups of steps that can loop without passing a step with max_visits (strongly connected components, Tarjan). */
function unlimitedLoops(flow: Checked, jumps: number[][]): number[][] {
  const free = (i: number) => flow.steps[i]!.max_visits === undefined;
  const order = new Map<number, number>();
  const low = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const loops: number[][] = [];
  const visit = (v: number) => {
    order.set(v, order.size);
    low.set(v, order.get(v)!);
    stack.push(v);
    onStack.add(v);
    for (const w of jumps[v]!.filter(free)) {
      if (!order.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, order.get(w)!));
    }
    if (low.get(v) !== order.get(v)) return;
    const group = stack.splice(stack.indexOf(v));
    for (const i of group) onStack.delete(i);
    if (group.length > 1 || jumps[v]!.includes(v)) loops.push(group.sort((a, b) => a - b));
  };
  flow.steps.forEach((_s, i) => {
    if (free(i) && !order.has(i)) visit(i);
  });
  return loops;
}

/** The texts of a step that may name a variable. */
function textsOf(s: Step): [string[], string | undefined][] {
  if (s.type === "claude") return [[["prompt"], s.prompt], [["system_prompt"], s.system_prompt]];
  if (s.type === "shell") return [[["run"], s.run]];
  if (s.type === "approval") return [[["message"], s.message]];
  if (s.type === "flow") return Object.entries(s.vars ?? {}).map(([k, v]) => [["vars", k], v]);
  return [];
}

/** Warnings for a parsed flow, in step order. [] when nothing is found. */
export function checkFlow(flow: Checked): FlowWarning[] {
  const { steps } = flow;
  const { entered, children, jumps } = graphOf(flow);

  const pointedAt = new Set<string>();
  for (const s of steps) {
    const refs = [s.on_success, s.on_failure, s.type === "claude" ? s.on_no_result : undefined, ...(s.routes ?? []).map((r) => r.goto), s.resume_from, handoverTarget(flow, s), ...(s.type === "parallel" ? s.steps : [])];
    for (const t of refs) if (t !== undefined && t !== s.id) pointedAt.add(t);
  }

  const loops = new Map<number, number[]>();
  if (flow.defaults?.max_visits === undefined) for (const group of unlimitedLoops(flow, jumps)) loops.set(group[0]!, group);

  const declared = new Set([...Object.keys(flow.vars), ...RUN_VARS]);
  const declaredEnv = new Set([...declared].map(varEnvName));

  const warnings: FlowWarning[] = [];
  steps.forEach((s, i) => {
    if (s.jump_only && !pointedAt.has(s.id)) {
      warnings.push({ path: ["steps", i, "jump_only"], message: `step "${s.id}" is jump_only, but no jump, route, resume_from or parallel step points at it, so it never runs` });
    } else if (!entered.has(i) && !children.has(i)) {
      warnings.push({ path: ["steps", i], message: `nothing reaches step "${s.id}", so it never runs` });
    }

    const loop = loops.get(i);
    if (loop) {
      const names = loop.map((n) => `"${steps[n]!.id}"`).join(", ");
      const what = loop.length === 1 ? `step ${names} can jump back to itself` : `steps ${names} can loop`;
      warnings.push({ path: ["steps", i], message: `${what} with no max_visits; set max_visits on a step in every such loop (or defaults.max_visits)` });
    }

    for (const [field, text] of textsOf(s)) {
      if (text === undefined) continue;
      const unknown = new Set<string>();
      for (const p of placeholders(text)) {
        const [root, name] = p.split(".");
        if (root === "vars" && name && !declared.has(name)) unknown.add(`{{vars.${name}}}`);
      }
      for (const m of text.matchAll(ENV_VAR)) {
        // shown with the prefix the author wrote (FACTORY_ or SCF_)
        if (!declaredEnv.has(`FACTORY_VAR_${m[1]}`)) unknown.add(m[0].replace("{", ""));
      }
      for (const name of unknown) {
        warnings.push({ path: ["steps", i, ...field], message: `${name} in step "${s.id}" is not declared in vars and the run does not set it` });
      }
    }
  });
  return warnings;
}
