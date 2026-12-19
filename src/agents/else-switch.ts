import type { Config } from "../config.js";
import type { Engine, Scope, StepResult } from "../engine/execute.js";
import { RESTART_INTERRUPT } from "../engine/running.js";
import type { ElseTry } from "../engine/state.js";
import { placeholders } from "../engine/template.js";
import { isNoResult, isTimedOut } from "../errors.js";
import { readOnlyStep, stepRepoOps, type ClaudeStep, type Flow } from "../flow/schema.js";
import { isAuthError, isQuotaError, isTransientError, ruleElse, type RuleMatch, type Target } from "./targets.js";

/**
 * A routing rule with `else` (#1583): when the step cannot get a usable result from the rule's model, it runs once more on the
 * `else` model in the same visit. The decisions are here; the tries themselves are in run.ts.
 */

export type SwitchWhy = "could not be reached" | "ran out of time" | "ended without a result" | "gave no verdict line" | "changed nothing" | "waited too long for the model";

export interface ElseRoute {
  /** The routing rule, from 1. */
  rule: number;
  /** The label of the rule's own model: only a try on it can switch. */
  from: string;
  to: Target;
}

/** The `else` route of a matched rule. None without `else`, for the rule's own model, or for a spec that cannot be used. */
export function elseRouteOf(match: RuleMatch, config: Config, from: Target, log: (line: string) => void): ElseRoute | undefined {
  try {
    const to = ruleElse(match.rule, config);
    return to && to.label !== from.label ? { rule: match.index + 1, from: from.label, to } : undefined;
  } catch (e) {
    log(`    ! routing rule ${match.index + 1}: else ${match.rule.else} cannot be used — ${(e as Error).message}`);
    return undefined;
  }
}

/** Why a failed try makes the step switch. A rate limit, a sign-in error and any other failure do not. */
export function failedWhy(r: Pick<StepResult, "error" | "output"> & { noResult?: boolean }): SwitchWhy | undefined {
  if (isTimedOut(r.error)) return "ran out of time";
  if (isQuotaError(r.error, r.output) || isAuthError(r.error, r.output)) return undefined;
  if (isTransientError(r.error, r.output)) return "could not be reached";
  return isNoResult(r.error) || r.noResult ? "ended without a result" : undefined;
}

/** A review: its prompt asks for a `VERDICT:` line. */
export function asksVerdict(step: Pick<ClaudeStep, "prompt">): boolean {
  return /\bVERDICT:/.test(step.prompt);
}

export function hasVerdict(output: string): boolean {
  return /^VERDICT:[ \t]*\S/m.test(output);
}

/** A step that is there to change files. */
export function codingStep(step: ClaudeStep, defaults: Flow["defaults"]): boolean {
  return !readOnlyStep(step, defaults) && step.skill_role !== "reviewer" && !stepRepoOps(step) && !asksVerdict(step);
}

/** Why a finished try gave no usable result. `changed` is undefined when it cannot be known. */
export function unusableWhy(step: ClaudeStep, defaults: Flow["defaults"], output: string, changed: boolean | undefined): SwitchWhy | undefined {
  if (asksVerdict(step)) return hasVerdict(output) ? undefined : "gave no verdict line";
  return codingStep(step, defaults) && changed === false ? "changed nothing" : undefined;
}

export function switchLine(from: string, to: string, why: SwitchWhy, rule: number): string {
  return `    ↪ ${from} ${why} — the step runs on ${to} (else of routing rule ${rule})`;
}

/** Splits the hand-over from the step's own prompt while both go through the context index together. */
export const HANDOFF_END = "\u0000handoff\u0000";

const STEP_OUTPUT = /^steps\.([\w-]+)\.output$/;

/**
 * The template of the hand-over for a step that resumes `step.resume` but may have to start a new session: what that step was
 * given (the context index, the task and earlier answers its prompt names) and what it answered. Every value goes in as a data
 * block of this step. None when no target would need it, there is no answer, or the prompt already has the answer.
 */
export function handoffText(step: Pick<ClaudeStep, "resume" | "prompt">, scope: Pick<Scope, "ctx" | "flow">, records: Record<string, Record<string, unknown>>, targets: Pick<Target, "agent" | "via">[]): string | undefined {
  const id = step.resume;
  const prev = id ? records[id] : undefined;
  const steps = scope.ctx.steps as Record<string, Record<string, unknown>>;
  // a sub-flow starts with no outputs of its own: there is then no answer to hand over
  if (!id || !prev || !steps[id]?.output) return undefined;
  const prevAgent = String(prev.agent || "claude").split(":")[0];
  if (!prev.switched && targets.every((t) => !t.via && t.agent === prevAgent)) return undefined;
  const has = new Set(placeholders(step.prompt));
  const answer = `steps.${id}.output`;
  const earlier = scope.flow.steps.find((s) => s.id === id);
  const named = earlier?.type === "claude" ? placeholders(earlier.prompt) : [];
  const given = [...new Set(named)].filter((p) => {
    if (has.has(p) || p === answer) return false;
    if (p === "context.index") return true;
    if (p === "task") return Boolean(scope.ctx.task);
    const other = STEP_OUTPUT.exec(p)?.[1];
    return other !== undefined && Boolean(steps[other]?.output);
  });
  // each item is judged on its own: an item the prompt already has is not repeated, and the others still come
  const parts = [
    ...(given.length ? [`What ${id} was given:`, ...given.map((p) => `{{${p}}}`)] : []),
    ...(has.has(answer) ? [] : [`What ${id} answered:`, `{{${answer}}}`]),
  ];
  if (!parts.length) return undefined;
  return [`The step ${id} ran in a session that this step cannot continue, so this is a new session. What follows is context only: do what this step asks.`, ...parts].join("\n\n");
}

/** The try a restart goes on with: the one the saved state names, among the targets this step can run on (#1583 review). */
export function resumedTarget(saved: Pick<ElseTry, "active"> | undefined, targets: Target[]): Target | undefined {
  return saved?.active ? targets.find((t) => t.label === saved.active) : undefined;
}

/** Writes the state of the step's switch to run.json. Never throws: the step goes on without it. */
export function keepElseTry(engine: Pick<Engine, "summary" | "save" | "log">, state: ElseTry): void {
  engine.summary.elseTry = state;
  try {
    engine.save();
  } catch (e) {
    engine.log(`    ! the model switch of this step could not be saved: ${(e as Error).message}`);
  }
}

/** At the end of a step: the state stays only when a restart stopped it, or while the kept step still waits to be picked up. */
export function settleElseTry(engine: Pick<Engine, "summary" | "signal">, stepId: string): void {
  const state = engine.summary.elseTry;
  if (state?.step !== stepId) return;
  // the result of the interrupted try is recorded with its earlier costs: they are not added again
  if (engine.signal?.aborted && engine.signal.reason === RESTART_INTERRUPT) state.recorded = true;
  // the step goes on in the run container and was not picked up: the resume that picks it up needs its state (#1618)
  else if (engine.signal?.aborted || engine.summary.containerStep?.stepId !== stepId) delete engine.summary.elseTry;
}
