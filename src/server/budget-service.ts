import { selfBuild } from "../engine/guards.js";
import { factoryHome } from "../flow/load.js";
import { packageRepo } from "../monitor/builtin.js";
import { refOf } from "../notices.js";
import { spentFor, type RepoBudget } from "../reliability/budget.js";
import { budgetAlert } from "../reliability/alerts.js";
import { budgetFile, readBudgetFile, settleBudget } from "../reliability/budget-record.js";
import { sendAlerts } from "./alert-service.js";
import type { ReliabilityInput } from "../reliability/targets.js";
import { reliabilityInputFor } from "./api-reliability.js";
import type { ApiContext } from "./server.js";

/** The records are read again after this long; a watcher asks at every check. */
export const BUDGET_CACHE_MS = 5 * 60_000;

/** The Foundry's own repository (owner/name), where its own targets (updates, health) count. */
export function ownRepoName(ctx: ApiContext): string | undefined {
  try {
    return ctx.config().self_update.repo ?? selfBuild()?.repo ?? packageRepo();
  } catch {
    return undefined;
  }
}

/**
 * The error budget of one repository, for the queue (#1032). It reads the records at most every 5 minutes, saves what it found,
 * and tells the owner once when a budget is spent (a notice for programs). Never throws: no answer means the normal order.
 */
export function budgetService(ctx: ApiContext, now: () => Date = () => new Date()): (repo: string) => Promise<RepoBudget | undefined> {
  let cached: { at: number; input: Promise<ReliabilityInput> } | undefined;
  return async (repo) => {
    try {
      const at = now();
      if (!cached || at.getTime() - cached.at > BUDGET_CACHE_MS) cached = { at: at.getTime(), input: reliabilityInputFor(ctx, at) };
      const input = await cached.input.catch((e) => { cached = undefined; throw e; });
      const spent = spentFor(input, ctx.config().reliability, repo, ownRepoName(ctx));
      const { budget, change } = settleBudget(budgetFile(process.env.FACTORY_HOME ?? factoryHome()), repo, spent, at);
      if (change === "on" && budget.notice) {
        ctx.notices?.record([{ kind: "budget", title: "Foundry · error budget spent", text: budget.notice, ref: refOf(`budget|${repo.toLowerCase()}|${at.toISOString()}`) }]);
        ctx.diagLog?.(`[${repo}] ${budget.notice}`);
      }
      // A target far out of budget is urgent (#1035): the owner is told through every channel, once for each budget period.
      const since = readBudgetFile(budgetFile(process.env.FACTORY_HOME ?? factoryHome())).repos[repo.toLowerCase()]?.since;
      const alert = since ? budgetAlert(repo, since, budget.targets) : undefined;
      if (alert) void sendAlerts(ctx, [alert], at);
      return budget;
    } catch {
      return undefined;
    }
  };
}
