import { selfBuild } from "../engine/guards.js";
import { factoryHome } from "../home.js";
import { statSync } from "node:fs";
import { findingsFile, readFindings } from "../monitor/findings.js";
import { incidentsFile, readIncidents } from "../monitor/incidents.js";
import { recordDamaged, releasesFile, upFile } from "../reliability/record.js";
import { packageRepo } from "../monitor/builtin.js";
import { refOf } from "../notices.js";
import { BUDGET_DAYS, BURN_DAYS, SHRINK_DAYS, budgetOf, burningTargets, edgeTargets, inputForRepo, lowTargets, pendingTargets, shrinkTargets, spentTargets, untilAborted, type RepoBudget } from "../reliability/budget.js";
import { budgetAlert } from "../reliability/alerts.js";
import { budgetFile, readBudgetFile, settleBudget } from "../reliability/budget-record.js";
import { sendAlerts } from "./alert-service.js";
import { workKey } from "../stats.js";
import { computeReliability, pendingAnalysis, WINDOW_DAYS, type TargetId } from "../reliability/targets.js";
import { reliabilityInputFor, type ReadInput } from "./api-reliability.js";
import { isRefinementRun } from "../auth/run-owner.js";
import type { ApiContext } from "./server.js";

/** The records are read again after this long; a watcher asks at every check. */
export const BUDGET_CACHE_MS = 5 * 60_000;

const WINDOW_MS = BUDGET_DAYS * 86_400_000;

/** True when `<file>.broken` or `<file>.lost` was made less than the 7 days of the budget window ago: history of the record is then missing. */
function lostRecently(file: string, now: Date): boolean {
  return [".broken", ".lost"].some((suffix) => {
    try {
      // ctime changes when a file is renamed or written, so it is the time of the loss
      return now.getTime() - statSync(`${file}${suffix}`).ctimeMs < WINDOW_MS;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  });
}

/**
 * The targets whose record cannot be trusted now: it cannot be read in full, or lost history less than 7 days ago. The
 * readers count what is lost as nothing, which looks healthy. The marker files stay through a restart.
 */
export function damagedTargets(now: Date = new Date()): TargetId[] {
  const dir = process.env.FACTORY_HOME ?? factoryHome();
  const sources: [TargetId, string, () => boolean][] = [
    ["branches_green", incidentsFile(), () => { const r = readIncidents(); return r.broken || !!r.partial; }],
    ["fault_found", findingsFile(), () => readFindings().broken || recordDamaged(upFile(dir), "days") || lostRecently(upFile(dir), now)], // reads the up record too (#1916)
    ["release_installed", releasesFile(dir), () => recordDamaged(releasesFile(dir), "releases")],
    ["health_up", upFile(dir), () => recordDamaged(upFile(dir), "days")],
  ];
  return sources.flatMap(([id, file, damaged]) => {
    try {
      return damaged() || lostRecently(file, now) ? [id] : [];
    } catch {
      return [id];
    }
  });
}

/**
 * True when a run of the repository that may count in the 7 days cannot be read in full: a run file that cannot be used
 * (of any repository: it cannot say which), a run that cannot be loaded, or a finished one without sound evidence.
 */
function storiesUncertain(ctx: ApiContext, input: ReadInput, repo: string, now: Date): boolean {
  const since = now.getTime() - WINDOW_MS;
  const key = repo.toLowerCase();
  if (ctx.scheduler.unreadableRunSince?.(since) || input.unloaded.some((r) => r?.toLowerCase() === key)) return true;
  return input.runs.some((r) => {
    if (r.status !== "succeeded" || isRefinementRun(r.source) || !(Date.parse(r.finishedAt ?? "") >= since)) return false;
    if (typeof r.vars?.github_repo !== "string" || r.vars.github_repo.toLowerCase() !== key) return false;
    const f = input.facts.get(r.runId);
    return !f?.evidence.read || f.evidence.incomplete || f.linesSkipped > 0;
  });
}

/**
 * True when a succeeded run of one of the given stories (work keys) has no sound evidence: that run might have delivered the
 * story, which would make it no pending one (#2036). Runs of other stories do not count. `firstDeliveries` looks at earlier
 * runs too, so this is not limited to the 7 days of `storiesUncertain`.
 */
export function deliveryEvidenceUncertain(input: Pick<ReadInput, "runs" | "facts">, keys: ReadonlySet<string>): boolean {
  if (keys.size === 0) return false;
  return input.runs.some((r) => {
    if (r.status !== "succeeded" || isRefinementRun(r.source) || !keys.has(workKey(r))) return false;
    const f = input.facts.get(r.runId);
    return !f?.evidence.read || f.evidence.incomplete || f.linesSkipped > 0;
  });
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
  let cached: { at: number; input: Promise<{ input: ReadInput; damaged: TargetId[] }> } | undefined;
  return async (repo, signal) => {
    try {
      const at = now();
      // Damage is looked for after the read: a writer notes a loss before it replaces damaged data, so none is missed.
      if (!cached || at.getTime() - cached.at > BUDGET_CACHE_MS) cached = { at: at.getTime(), input: reliabilityInputFor(ctx, at).then((input) => ({ input, damaged: damagedTargets(at) })) };
      const read = cached;
      const { input, damaged } = await untilAborted(read.input.catch((e) => { cached = undefined; throw e; }), signal);
      // A request that was given up saves nothing and tells nobody: a newer one is the answer.
      signal?.throwIfAborted();
      const self = ownRepoName(ctx);
      const scoped = inputForRepo(input, repo, self);
      const results = computeReliability(scoped, ctx.config().reliability, [...WINDOW_DAYS, BURN_DAYS, SHRINK_DAYS]);
      const spent = spentTargets(results);
      const file = budgetFile(process.env.FACTORY_HOME ?? factoryHome());
      // Without the incidents nothing is saved: "back within the budget" would be told for a file that cannot be read.
      const { budget, change } = input.unreadable
        ? { budget: budgetOf(repo, spent, readBudgetFile(file).repos[repo.toLowerCase()]?.override, at), change: undefined }
        : settleBudget(file, repo, spent, at);
      if (change === "on" && budget.notice) {
        ctx.notices?.record([{ kind: "budget", title: "Foundry · error budget spent", text: budget.notice, ref: refOf(`budget|${repo.toLowerCase()}|${at.toISOString()}`) }]);
        ctx.diagLog?.(`[${repo}] ${budget.notice}`);
      }
      // A target far out of budget is urgent (#1035): the owner is told through every channel, once for each budget period.
      const since = readBudgetFile(file).repos[repo.toLowerCase()]?.since;
      const alert = since ? budgetAlert(repo, since, budget.targets) : undefined;
      if (alert) void sendAlerts(ctx, [alert], at);
      const low = lowTargets(results);
      const burning = burningTargets(results);
      const edge = edgeTargets(results);
      const shrink = shrinkTargets(results);
      const analysis = pendingAnalysis(scoped.runs, scoped.facts);
      const pending = pendingTargets(results, analysis);
      // Pending-only uncertainty (#2036): an unreadable or unloaded run anywhere, a failed analysis, or missing evidence of a
      // story that is still open. It goes to pendingUnsure, not to `unknown`, so the low, burn and edge warnings are not hidden.
      const key = repo.toLowerCase();
      const pendingUnsure = analysis.failed === true || ctx.scheduler.unreadableRunSince?.(0) === true
        || input.unloaded.some((r) => r?.toLowerCase() === key) || deliveryEvidenceUncertain(scoped, new Set(analysis.openKeys));
      const unknown = new Set(damaged);
      if (storiesUncertain(ctx, input, repo, at)) unknown.add("stories_unaided");
      // Which repository is the Foundry's own is not known: its two own targets cannot be judged.
      if (self === undefined) { unknown.add("release_installed"); unknown.add("health_up"); }
      // No minute counted: the record of the minutes only just began.
      else if (self.toLowerCase() === repo.toLowerCase() && !results.find((r) => r.id === "health_up")?.windows.find((w) => w.days === BUDGET_DAYS)?.counted) unknown.add("health_up");
      return { ...budget, ...(low.length ? { low } : {}), ...(burning.length ? { burning } : {}), ...(edge.length ? { edge } : {}), ...(shrink.length ? { shrink } : {}), ...(pending.length ? { pending } : {}), ...(pendingUnsure ? { pendingUnsure: true } : {}), ...(unknown.size ? { unknown: [...unknown] } : {}), readAt: new Date(read.at).toISOString() };
    } catch {
      return undefined;
    }
  };
}
