// The saved weekly reliability report (#1035): one file in the data folder, written by the server once each Monday. The Overview
// page asks the server for a fresh one; the daily digest reads this file. Reading never throws; a broken file reads as no report.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mondayOf, REPORT_VERSION, type WeekReport } from "./week-report.js";

export const WEEK_FILE = "reliability-week.json";
export const weekFile = (dir: string): string => join(dir, WEEK_FILE);
/** A report older than this is not shown in the digest any more. */
const DIGEST_MAX_AGE_MS = 26 * 3_600_000;
const MAX_LINES = 80;
const MAX_LINE = 400;

/** The saved report, or undefined when there is none or it cannot be read. */
export function readWeekReport(file: string): WeekReport | undefined {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Partial<WeekReport> | null;
    if (!j || typeof j !== "object" || j.version !== REPORT_VERSION) return undefined;
    if (typeof j.day !== "string" || typeof j.at !== "string" || Number.isNaN(Date.parse(j.at)) || !Array.isArray(j.lines)) return undefined;
    const lines = j.lines.filter((l): l is string => typeof l === "string").slice(0, MAX_LINES).map((l) => l.slice(0, MAX_LINE));
    return { ...(j as WeekReport), lines };
  } catch {
    return undefined;
  }
}

export function saveWeekReport(file: string, report: WeekReport): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(report), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The lines the daily digest shows: the report of this week, from the last day. Nothing when there is none (a day that is not after a Monday's report). */
export function weekDigestLines(file: string, now: Date): string[] {
  const r = readWeekReport(file);
  if (!r || r.day !== mondayOf(now)) return [];
  const age = now.getTime() - Date.parse(r.at);
  return age >= 0 && age <= DIGEST_MAX_AGE_MS ? r.lines.map((l) => l.trim().replace(/^- /, "")) : [];
}
