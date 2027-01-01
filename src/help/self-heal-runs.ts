import type { Config } from "../config.js";
import { isShippedFlow } from "../engine/guards.js";
import type { RunSummary } from "../engine/state.js";
import { unexplainedFailure, unexplainedFingerprint, type Unexplained } from "../monitor/detectors.js";
import { helpPaused, helpTarget } from "./turn.js";

/**
 * The pure checks of which failed runs self-healing looks into, and whether it is on. They live here, not in `server/`,
 * because the record builder (`server/next.ts`) needs them and the server modules of Ask Foundry import that builder.
 */

/** The built-in flows whose runs are story work: none of them releases. Another or a changed flow keeps the button. */
export const ALONE_FLOWS: readonly string[] = ["issue-gitflow", "issue-code-daily", "issue-plan", "daily-pr", "repo-review"];

const storyFlow = (run: RunSummary): boolean => !!run.flowDef && ALONE_FLOWS.includes(run.flowDef.name) && isShippedFlow(run.flowDef);

/** Whether a failed run is one that may be started again without a press. */
export function runMayGoAlone(run: RunSummary | undefined, config: { hotfix_to_main?: boolean }, flows: (run: RunSummary) => boolean = storyFlow): boolean {
  if (!run || run.status !== "failed" || run.waiting || run.heldContent || run.refused) return false;
  return config.hotfix_to_main !== true && flows(run);
}

/** The failure of a run that may be looked into: a failed story run that no fixed rule explains. */
export function shouldLookInto(run: RunSummary, flows?: (run: RunSummary) => boolean): Unexplained | undefined {
  return runMayGoAlone(run, {}, flows) ? unexplainedFailure(run) : undefined;
}

/** The step and the fingerprint of the failure of a run that may be looked into, as the claim of the record takes them. */
export function healCandidate(run: RunSummary, flows?: (run: RunSummary) => boolean): { step: string; fingerprint: string } | undefined {
  const failure = shouldLookInto(run, flows);
  return failure ? { step: failure.step, fingerprint: unexplainedFingerprint(run.flow, failure) } : undefined;
}

export const selfHealOn = (config: Config): boolean => config.help.self_heal.enabled && config.help.enabled && !helpPaused(config);

/** The model of an investigation: `help.self_heal.model`, else the one of Ask Foundry. */
export const healTarget = (config: Config): ReturnType<typeof helpTarget> =>
  helpTarget({ ...config, help: { ...config.help, model: config.help.self_heal.model ?? config.help.model } });
