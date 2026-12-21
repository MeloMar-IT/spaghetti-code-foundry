import type { Config } from "../config.js";
import { freeWhenBoxed } from "../agents/boxed.js";
import { fallbackTargets, type Target } from "../agents/targets.js";

export type BudgetReached = "run" | "daily" | "owner";

/**
 * The free target agent steps continue on when a budget runs out; undefined when the fallback is off
 * or none is free. In a user's boxed run only a local model is free: Codex there is paid by key.
 */
export function budgetFallback(config: Config, boxed: boolean): Target | undefined {
  return config.router.fallback_on.includes("budget") ? fallbackTargets(config, (t) => t.free && (!boxed || freeWhenBoxed(t)))[0] : undefined;
}

/**
 * The run-log note that a GitHub Copilot step is not counted in budgets (#1697), once per step: the returned
 * function gives the line on its first call and undefined after, so a retry or fallback of the step does not repeat it.
 * Nothing is logged with cost limits off.
 */
export function copilotCostNoter(costLimits: boolean): () => string | undefined {
  let noted = false;
  return () => {
    if (!costLimits || noted) return undefined;
    noted = true;
    return "GitHub Copilot reports no cost: this step is not counted in budgets";
  };
}

/** The run-log line for the switch. GitHub Copilot reports no usage, so its line says so. */
export function budgetFallbackLine(reached: BudgetReached, t: Pick<Target, "agent" | "label">): string {
  const which = reached === "run" ? "run" : reached === "daily" ? "daily" : "the owner's daily";
  const line = `⚠ ${which} budget reached — agent steps continue on ${t.label}`;
  return t.agent === "copilot" ? `${line} (GitHub Copilot: its usage is not reported, so it is not counted in budgets)` : line;
}
