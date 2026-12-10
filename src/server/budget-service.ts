import { selfBuild } from "../engine/guards.js";
import { FACTORY_HOME } from "../flow/load.js";
import { statSync } from "node:fs";
import { findingsFile, readFindings } from "../monitor/findings.js";
import { incidentsFile, readIncidents } from "../monitor/incidents.js";
import { recordDamaged, releasesFile, upFile } from "../reliability/record.js";
import { packageRepo } from "../monitor/builtin.js";
import { refOf } from "../notices.js";
import { BUDGET_DAYS, inputForRepo, lowTargets, spentTargets, untilAborted, type RepoBudget } from "../reliability/budget.js";
import { budgetAlert } from "../reliability/alerts.js";
import { budgetFile, readBudgetFile, settleBudget } from "../reliability/budget-record.js";
import { sendAlerts } from "./alert-service.js";
import { computeReliability, type ReliabilityInput } from "../reliability/targets.js";
import { reliabilityInputFor } from "./api-reliability.js";
import type { ApiContext } from "./server.js";

/** The records are read again after this long; a watcher asks at every check. */
export const BUDGET_CACHE_MS = 5 * 60_000;

/** True when `<file>.broken` was made less than the 7 days of the budget window ago: the monitor kept a damaged file there and started a fresh one. */
function quarantinedRecently(file: string, now: Date): boolean {
  try {
    // ctime changes when the file is renamed, so it is the time of the quarantine
    return now.getTime() - statSync(`${file}.broken`).ctimeMs < BUDGET_DAYS * 86_400_000;
  } catch {
    return false;
  }
}

/**
 * True when a record the targets are counted from (incidents, findings, releases, uptime) cannot be read, or was damaged and
 * put aside less than 7 days ago: its history is then missing, and it counts as empty. The `.broken` file is the marker: it
 * stays through a restart, and the lost days leave the window after 7 days.
 */
export function sourcesDamaged(now: Date = new Date()): boolean {
  try {
    const dir = process.env.FACTORY_HOME ?? FACTORY_HOME;
    return readIncidents().broken || readFindings().broken || recordDamaged(releasesFile(dir), "releases") || recordDamaged(upFile(dir), "days")
      || quarantinedRecently(incidentsFile(), now) || quarantinedRecently(findingsFile(), now);
  } catch {
    return true;
  }
}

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
export function budgetService(ctx: ApiContext, now: () => Date = () => new Date()): (repo: string, signal?: AbortSignal) => Promise<RepoBudget | undefined> {
  let cached: { at: number; input: Promise<{ input: ReliabilityInput; damaged: boolean }> } | undefined;
  return async (repo, signal) => {
    try {
      const at = now();
      if (!cached || at.getTime() - cached.at > BUDGET_CACHE_MS) cached = { at: at.getTime(), input: reliabilityInputFor(ctx, at).then((input) => ({ input, damaged: sourcesDamaged(at) })) };
      const { input, damaged } = await untilAborted(cached.input.catch((e) => { cached = undefined; throw e; }), signal);
      // A request that was given up saves nothing and tells nobody: a newer one is the answer.
      signal?.throwIfAborted();
      const results = computeReliability(inputForRepo(input, repo, ownRepoName(ctx)), ctx.config().reliability);
      const spent = spentTargets(results);
      const { budget, change } = settleBudget(budgetFile(process.env.FACTORY_HOME ?? FACTORY_HOME), repo, spent, at);
      if (change === "on" && budget.notice) {
        ctx.notices?.record([{ kind: "budget", title: "Foundry · error budget spent", text: budget.notice, ref: refOf(`budget|${repo.toLowerCase()}|${at.toISOString()}`) }]);
        ctx.diagLog?.(`[${repo}] ${budget.notice}`);
      }
      // A target far out of budget is urgent (#1035): the owner is told through every channel, once for each budget period.
      const since = readBudgetFile(budgetFile(process.env.FACTORY_HOME ?? FACTORY_HOME)).repos[repo.toLowerCase()]?.since;
      const alert = since ? budgetAlert(repo, since, budget.targets) : undefined;
      if (alert) void sendAlerts(ctx, [alert], at);
      const low = lowTargets(results);
      // A damaged record reads as empty, which looks healthy: such an answer is no reading, so a finding about the budget stays open (#1274).
      return damaged ? budget : { ...budget, ...(low.length ? { low } : {}), readAt: at.toISOString() };
    } catch {
      return undefined;
    }
  };
}
