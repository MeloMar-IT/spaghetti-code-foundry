import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runDirOf } from "../engine/state.js";
import { FACTORY_HOME } from "../flow/load.js";
import { knownIssueState } from "../issue-states.js";
import { readFindings } from "../monitor/findings.js";
import { readIncidents } from "../monitor/incidents.js";
import { aggregateTestTimes, collectTestTimes, readTestTimesFile } from "../monitor/test-times.js";
import { readWeekReport, saveWeekReport, weekFile } from "../reliability/week-record.js";
import { mondayOf, reportDue, weekReport, type FailingTest, type SlowTest, type StoryRef, type WeekReport } from "../reliability/week-report.js";
import { reliabilityInputFor } from "./api-reliability.js";
import type { ApiContext } from "./server.js";

const dataDir = (): string => process.env.FACTORY_HOME ?? FACTORY_HOME;
/** How often the server looks whether the report of the week is due. */
export const WEEK_CHECK_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** The slowest test files of the week over all repositories, slowest first. A repository whose reports cannot be read adds nothing. */
async function slowTests(ctx: ApiContext, now: Date): Promise<SlowTest[]> {
  try {
    const { samples } = await collectTestTimes(await ctx.scheduler.briefsAsync(), now, {
      read: async (b) => {
        const dir = runDirOf(ctx.opts.runsDir, b.dirName);
        return dir === undefined ? undefined : readTestTimesFile(dir);
      },
    });
    return aggregateTestTimes(samples, { now: now.getTime() })
      .flatMap((r) => r.files.map((f) => ({ repo: r.repo, file: f.file, seconds: f.median })))
      .sort((a, b) => b.seconds - a.seconds);
  } catch {
    return [];
  }
}

/** The tests the flaky check named in the last week (the digest's "Unreliable tests"), the ones that failed in most stories first. */
function failingTests(now: Date): FailingTest[] {
  try {
    const j = JSON.parse(readFileSync(join(dataDir(), "flaky", "latest.json"), "utf8")) as { at?: string; suspects?: { test?: unknown; failedIn?: unknown }[] };
    if (!(now.getTime() - Date.parse(j.at ?? "") <= 7 * DAY_MS)) return [];
    return (j.suspects ?? [])
      .flatMap((s) => (typeof s.test === "string" && Array.isArray(s.failedIn) ? [{ test: s.test, failedIn: s.failedIn.length }] : []))
      .sort((a, b) => b.failedIn - a.failedIn);
  } catch {
    return [];
  }
}

/** The stories the Foundry made for reliability problems: the gap stories of postmortems and the bug stories of findings. */
function reliabilityStories(incidents: ReturnType<typeof readIncidents>["file"]["incidents"]): StoryRef[] {
  const out: StoryRef[] = [];
  for (const i of incidents) for (const g of i.postmortem?.gaps ?? []) if (g.repo && g.issue !== undefined) out.push({ repo: g.repo, issue: g.issue });
  try {
    for (const f of readFindings().findings) if (f.report) out.push({ repo: f.report.repo, issue: f.report.issue });
  } catch {
    // no findings to count
  }
  return out;
}

/** The report for `now`, made from the records. */
export async function buildWeekReport(ctx: ApiContext, now: Date): Promise<WeekReport> {
  const input = await reliabilityInputFor(ctx, now);
  const incidents = readIncidents().file.incidents;
  return weekReport({
    now, settings: ctx.config().reliability, input, incidents,
    stateOf: (repo, issue) => {
      const s = knownIssueState(repo, issue);
      return s === "open" || s === "closed" ? s : undefined;
    },
    reliabilityStories: reliabilityStories(incidents),
    slowTests: await slowTests(ctx, now),
    failingTests: failingTests(now),
  });
}

let building: Promise<WeekReport> | undefined;

/** The report of this week: the saved one, or one made now and saved. Never makes two at once. */
export async function weekReportFor(ctx: ApiContext, now: Date): Promise<WeekReport> {
  const saved = readWeekReport(weekFile(dataDir()));
  if (saved && saved.day === mondayOf(now)) return saved;
  building ??= buildWeekReport(ctx, now)
    .then((r) => {
      try {
        saveWeekReport(weekFile(dataDir()), r);
      } catch {
        // the report is still shown; the digest has none this week
      }
      return r;
    })
    .finally(() => {
      building = undefined;
    });
  return building;
}

/** Makes the report of the week from Monday 06:00 on (before the digest at 07:30), at most once a week. Returns the timer. */
export function startWeekReport(ctx: ApiContext, log: (line: string) => void, everyMs = WEEK_CHECK_MS): NodeJS.Timeout {
  const tick = async (): Promise<void> => {
    try {
      const now = new Date();
      if (reportDue(now, readWeekReport(weekFile(dataDir()))?.day)) {
        await weekReportFor(ctx, now);
        log("the weekly reliability report is made");
      }
    } catch (e) {
      log(`the weekly reliability report failed: ${(e as Error).message}`);
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref();
  return timer;
}
