import type { Config } from "../config.js";
import { isShippedFlow } from "../engine/guards.js";
import type { RunSummary } from "../engine/state.js";
import { cleanLine, errorKind, explainRule, isRestartStop } from "../errors.js";
import { failure, ownerRepo, unexplainedFailure, unexplainedFingerprint, type Unexplained } from "../monitor/detectors.js";
import type { Scheduler } from "../queue/scheduler.js";
import { helpPaused, helpTarget } from "./turn.js";

/**
 * The pure checks of which failed runs self-healing looks into, and whether it is on. They live here, not in `server/`,
 * because the record builder (`server/next.ts`) needs them and the server modules of Ask Foundry import that builder.
 * Two kinds of failure: one no fixed rule explains, and (acting alone on) one a fixed rule explains whose repair was
 * already tried: the same step failed with the same error before.
 */

/** The built-in flows whose runs are story work: none of them releases. Another or a changed flow keeps the button. */
export const ALONE_FLOWS: readonly string[] = ["issue-gitflow", "issue-code-daily", "issue-plan", "daily-pr", "repo-review"];

const storyFlow = (run: RunSummary): boolean => !!run.flowDef && ALONE_FLOWS.includes(run.flowDef.name) && isShippedFlow(run.flowDef);

/** Whether a failed run is one that may be started again without a press. */
export function runMayGoAlone(run: RunSummary | undefined, config: { hotfix_to_main?: boolean }, flows: (run: RunSummary) => boolean = storyFlow): boolean {
  if (!run || run.status !== "failed" || run.waiting || run.heldContent || run.refused) return false;
  return config.hotfix_to_main !== true && flows(run);
}

/** A failed run that a fixed rule explains, and that the rule's repair did not solve. */
export interface RuleFailure extends Unexplained {
  kind: "rule";
  rule: { what: string; why: string; todo: string };
  tried: { where: "run" } | { where: "previous"; run: string };
}
export type HealFailure = (Unexplained & { kind?: undefined }) | RuleFailure;
export interface LookOptions {
  /** Acting alone is on: a failure a rule explains is looked into too. */
  actOn?: boolean;
  /** The story's previous run, as plain data. */
  previous?: RunSummary;
}

type HistoryRecord = RunSummary["history"][number];
const STEP_PREFIX = /^step "[\w./-]+" failed:\s*/;

/** Whether the run was stopped by a rule only a person can fix (a budget, a limit): its own reason, not a step's error. */
const stoppedByPerson = (run: RunSummary): boolean => explainRule((run.reason ?? "").replace(STEP_PREFIX, ""))?.personOnly === true;

/**
 * A failed story run whose error a fixed rule explains, when the same step already failed with the same explained error
 * (same rule, same error) earlier in this run, or in the story's previous run. Never one only a person can fix. Pure.
 */
export function ruleFailureNotSolved(run: RunSummary, previous?: RunSummary): RuleFailure | undefined {
  if (run.status !== "failed" || isRestartStop(run.reason)) return undefined;
  const { step, error, record } = failure(run);
  if (!record) return undefined;
  const rule = explainRule(error);
  if (!rule || rule.personOnly || stoppedByPerson(run)) return undefined;
  const kind = errorKind(error);
  const same = (r: HistoryRecord): boolean =>
    r !== record && !r.ok && r.id === record.id && r.parent === record.parent && errorKind(r.error) === kind && explainRule(r.error)?.index === rule.index;
  const history = Array.isArray(run.history) ? run.history : [];
  let tried: RuleFailure["tried"] | undefined;
  if (history.slice(0, history.indexOf(record)).some(same)) tried = { where: "run" };
  else if (previous && previous.runId !== run.runId && (Array.isArray(previous.history) ? previous.history : []).some(same)) tried = { where: "previous", run: previous.runId };
  if (!tried) return undefined;
  const line = cleanLine(error.split("\n").find((l) => l.trim()) ?? "").slice(0, 160);
  const repo = ownerRepo(run);
  return { kind: "rule", step, line, rule: { what: rule.what, why: rule.why, todo: rule.todo }, tried, ...(repo ? { repo } : {}), record };
}

/** The failure of a run that may be looked into: a failed story run that no fixed rule explains, or (acting alone) one whose rule did not solve it. */
export function shouldLookInto(run: RunSummary, flows?: (run: RunSummary) => boolean, look?: LookOptions): HealFailure | undefined {
  if (!runMayGoAlone(run, {}, flows)) return undefined;
  return unexplainedFailure(run) ?? (look?.actOn ? ruleFailureNotSolved(run, look.previous) : undefined);
}

/** The fingerprint of a failure; the two kinds never share one. */
export const healFingerprint = (flow: string, f: HealFailure): string =>
  f.kind === "rule" ? `rule-failure|${f.repo ?? ""}|${flow}|${f.step}|${f.line}` : unexplainedFingerprint(flow, f);

/** The step and the fingerprint of the failure of a run that may be looked into, as the claim of the record takes them. */
export function healCandidate(run: RunSummary, flows?: (run: RunSummary) => boolean, look?: LookOptions): { step: string; fingerprint: string; kind?: "rule" } | undefined {
  const found = shouldLookInto(run, flows, look);
  return found ? { step: found.step, fingerprint: healFingerprint(run.flow, found), ...(found.kind ? { kind: found.kind } : {}) } : undefined;
}

/** Whether the run still fails at this step with this kind of failure (the repair is refused when it does not). */
export function stillFailsAt(run: RunSummary, step: string, kind?: "rule"): boolean {
  if (kind !== "rule") return unexplainedFailure(run)?.step === step;
  const f = failure(run);
  const rule = explainRule(f.error);
  return f.step === step && !!rule && !rule.personOnly && !stoppedByPerson(run);
}

/**
 * The story's previous run: the newest other run with the same repository and issue that started strictly earlier; a tie
 * goes to the smaller run id. Status is not looked at. Reads at most one run; undefined when it cannot be read.
 */
export function previousStoryRun(scheduler: Pick<Scheduler, "briefs" | "get">, run: Pick<RunSummary, "runId" | "startedAt" | "vars">): RunSummary | undefined {
  const repo = run.vars?.github_repo;
  const issue = run.vars?.issue;
  if (!repo || !issue) return undefined;
  let best: { dirName: string; runId: string; startedAt: string } | undefined;
  for (const b of scheduler.briefs()) {
    if (b.githubRepo !== repo || b.issue !== issue || b.runId === run.runId || !(b.startedAt < run.startedAt)) continue;
    if (!best || b.startedAt > best.startedAt || (b.startedAt === best.startedAt && b.runId < best.runId)) best = b;
  }
  if (!best) return undefined;
  try {
    return scheduler.get(best.dirName);
  } catch {
    return undefined;
  }
}

export const selfHealOn = (config: Config): boolean => config.help.self_heal.enabled && config.help.enabled && !helpPaused(config);

/** Self-healing may act alone: it is on, and so are Ask Foundry's actions and acting alone. */
export const healActOn = (config: Config): boolean =>
  config.help.enabled && !helpPaused(config) && config.help.actions === true && config.help.act_alone === true && config.help.self_heal.enabled;

/** The model of an investigation: `help.self_heal.model`, else the one of Ask Foundry. */
export const healTarget = (config: Config): ReturnType<typeof helpTarget> =>
  helpTarget({ ...config, help: { ...config.help, model: config.help.self_heal.model ?? config.help.model } });
