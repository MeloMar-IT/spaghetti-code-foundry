import { FACTORY_HOME } from "../flow/load.js";
import { readFindings } from "../monitor/findings.js";
import { readIncidents } from "../monitor/incidents.js";
import type { OutcomeWindow } from "../outcomes.js";
import { readReleases, readUpFile, releasesFile } from "../reliability/record.js";
import { computeReliability, TARGET_DEFINITIONS, WINDOW_DAYS, type ReliabilityInput, type ReliabilitySettings, type TargetResult } from "../reliability/targets.js";
import { slimRow } from "./api-runs.js";
import { factsCacheOf, loadWithFacts, narrowBriefs, visibleBriefs } from "./api-outcomes.js";
import { HttpError, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

// GET /api/reliability (admin only): the reliability targets over 7 and 30 days with their error budgets (#1031).
// Reads only records the Foundry keeps: runs and their evidence, the incident record, the findings, and two small records of the data folder.

const DAY_MS = 86_400_000;

export interface ReliabilityAnswer {
  at: string;
  windows: readonly number[];
  targets: TargetResult[];
  definitions: { id: string; label: string; counts: string; setting: string; definition: string; exclusions: string }[];
}

/** The answer for `now`. Never throws for one unreadable record: that record counts as empty. */
export async function reliabilityFor(ctx: ApiContext, now: Date): Promise<ReliabilityAnswer> {
  const settings: ReliabilitySettings = ctx.config().reliability;
  const dir = process.env.FACTORY_HOME ?? FACTORY_HOME;
  const days = Math.max(...WINDOW_DAYS);
  const from = new Date(now.getTime() - days * DAY_MS);
  const window: OutcomeWindow = { from, to: now, previousFrom: from };
  await ctx.scheduler.whenIndexReady();
  const visible = visibleBriefs(await ctx.scheduler.briefsAsync(), {});
  const briefs = narrowBriefs(visible, {}, window);
  const { runs, facts } = await loadWithFacts(briefs, window, { load: async (b) => slimRow(ctx.scheduler, b.dirName, undefined), cache: factsCacheOf(ctx) });
  const input: ReliabilityInput = {
    now, runs, facts,
    releases: readReleases(releasesFile(dir)).releases,
    incidents: readIncidents().file.incidents,
    findings: readFindings().findings,
    up: readUpFile(dir),
  };
  return {
    at: now.toISOString(),
    windows: WINDOW_DAYS,
    targets: computeReliability(input, settings),
    definitions: TARGET_DEFINITIONS.map(({ id, label, counts, setting, definition, exclusions }) => ({ id, label, counts, setting, definition, exclusions })),
  };
}

/** GET /api/reliability. */
export const reliabilityRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "reliability" || seg.length !== 1 || method !== "GET") return false;
  if (user.role !== "admin") throw new HttpError(403, "only an admin can see the reliability targets");
  send(res, 200, await reliabilityFor(ctx, new Date()));
  return true;
};
