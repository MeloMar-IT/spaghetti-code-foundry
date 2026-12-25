import { factoryHome } from "../home.js";
import { readFindings } from "../monitor/findings.js";
import { readIncidents } from "../monitor/incidents.js";
import type { OutcomeWindow } from "../outcomes.js";
import { readReleases, readUpFile, releasesFile } from "../reliability/record.js";
import { computeReliability, TARGET_DEFINITIONS, WINDOW_DAYS, type ReliabilityInput, type ReliabilitySettings, type TargetResult } from "../reliability/targets.js";
import { budgetFile, readBudgetFile, setOverride } from "../reliability/budget-record.js";
import { weekReportFor } from "./week-report-service.js";
import { roundsAnswer } from "./send-back-service.js";
import { slimRow } from "./api-runs.js";
import { factsCacheOf, loadWithFacts, narrowBriefs, visibleBriefs } from "./api-outcomes.js";
import { auditAction } from "../auth/audit.js";
import { MAX_OVERRIDE_HOURS } from "../reliability/budget.js";
import { HttpError, readOptionalJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

// GET /api/reliability (admin only): the reliability targets over 7 and 30 days with their error budgets (#1031).
// Reads only records the Foundry keeps: runs and their evidence, the incident record, the findings, and two small records of the data folder.

const DAY_MS = 86_400_000;

export interface ReliabilityAnswer {
  at: string;
  windows: readonly number[];
  targets: TargetResult[];
  definitions: { id: string; label: string; counts: string; setting: string; definition: string; exclusions: string }[];
  /** The error budget of each repository that has a spent one or an override (#1032). `spent`: the budget is used up, so reliability work goes first (unless `override` holds). */
  budgets: { repo: string; spent: boolean; since?: string; targets: string[]; override?: { until: string; by: string; at: string } }[];
}

/** The input, and what could not be read of it. */
export type ReadInput = ReliabilityInput & {
  /** The repository of each run that could not be loaded. */
  unloaded: (string | undefined)[];
  /** The incident file could not be read at all. */
  unreadable: boolean;
};

/** The records the targets are worked out from, as of `now`. Never throws for one unreadable record: that record counts as empty. */
export async function reliabilityInputFor(ctx: ApiContext, now: Date): Promise<ReadInput> {
  const dir = process.env.FACTORY_HOME ?? factoryHome();
  const days = Math.max(...WINDOW_DAYS);
  const from = new Date(now.getTime() - days * DAY_MS);
  const window: OutcomeWindow = { from, to: now, previousFrom: from };
  await ctx.scheduler.whenIndexReady();
  const visible = visibleBriefs(await ctx.scheduler.briefsAsync(), {});
  const briefs = narrowBriefs(visible, {}, window);
  const { runs, facts, failed } = await loadWithFacts(briefs, window, { load: async (b) => slimRow(ctx.scheduler, b.dirName, undefined), cache: factsCacheOf(ctx) });
  let incidents: ReliabilityInput["incidents"] = [];
  let unreadable = false;
  try {
    incidents = readIncidents().file.incidents;
  } catch {
    unreadable = true;
  }
  return {
    now, runs, facts, unloaded: failed.map((b) => b.githubRepo), unreadable,
    releases: readReleases(releasesFile(dir)).releases,
    incidents,
    findings: readFindings().findings,
    up: readUpFile(dir),
  };
}

/** The answer for `now`. */
export async function reliabilityFor(ctx: ApiContext, now: Date): Promise<ReliabilityAnswer> {
  const settings: ReliabilitySettings = ctx.config().reliability;
  const input = await reliabilityInputFor(ctx, now);
  const dir = process.env.FACTORY_HOME ?? factoryHome();
  const file = readBudgetFile(budgetFile(dir));
  return {
    at: now.toISOString(),
    windows: WINDOW_DAYS,
    targets: computeReliability(input, settings),
    definitions: TARGET_DEFINITIONS.map(({ id, label, counts, setting, definition, exclusions }) => ({ id, label, counts, setting, definition, exclusions })),
    budgets: Object.values(file.repos).map((e) => ({ repo: e.repo, spent: !!e.since, since: e.since, targets: e.targets, ...(e.override && Date.parse(e.override.until) > now.getTime() ? { override: e.override } : {}) })),
  };
}

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** GET /api/reliability, GET /api/reliability/week, POST /api/reliability/override (admin only). */
export const reliabilityRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "reliability") return false;
  if (seg.length === 1 && method === "GET") {
    if (user.role !== "admin") throw new HttpError(403, "only an admin can see the reliability targets");
    send(res, 200, await reliabilityFor(ctx, new Date()));
    return true;
  }
  if (seg.length === 2 && seg[1] === "week" && method === "GET") {
    if (user.role !== "admin") throw new HttpError(403, "only an admin can see the weekly reliability report");
    send(res, 200, await weekReportFor(ctx, new Date()));
    return true;
  }
  if (seg.length === 2 && seg[1] === "rounds" && method === "GET") {
    if (user.role !== "admin") throw new HttpError(403, "only an admin can see the send-back rounds");
    send(res, 200, await roundsAnswer(ctx, new Date()));
    return true;
  }
  if (seg.length === 2 && seg[1] === "override" && method === "POST") {
    if (user.role !== "admin") throw new HttpError(403, "only an admin can override the error budget");
    const body = await readOptionalJson(req);
    const repo = body.repo;
    if (typeof repo !== "string" || !REPO_NAME.test(repo)) throw new HttpError(400, '"repo" must be a repository as owner/name');
    const hours = body.hours;
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > MAX_OVERRIDE_HOURS) throw new HttpError(400, `"hours" must be a number from 0 (clear the override) to ${MAX_OVERRIDE_HOURS}`);
    const now = new Date();
    const override = setOverride(budgetFile(process.env.FACTORY_HOME ?? factoryHome()), repo, user.id, hours, now);
    // The audit line says who, for which repository and until when (or that it was cleared).
    auditAction(ctx.diagLog, user.id, "budget-override", repo, override ? `normal order until ${override.until}` : "override cleared");
    send(res, 200, { repo, override: override ?? null });
    return true;
  }
  return false;
};
