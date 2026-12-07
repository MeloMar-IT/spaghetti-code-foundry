import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunBrief } from "../engine/state.js";
import { dayOf } from "./findings.js";

// The times of the test files over several days, from the `test-times.json` files of runs (written by
// tools/test-times.mjs). No clock, and no files but what readTestTimesFile and a caller's `read` read.

export const TEST_TIMES_DAYS = 7;
/** A file is heavy when it takes more than this share of the suite's total time ... */
export const SHARE_PERCENT = 10;
/** ... on each of this many days in a row. */
export const SHARE_DAYS = 3;
export const TEST_TIMES_MAX_BYTES = 8 * 1024 * 1024;
/** The key of a local project in a sample: a GitHub repository is its lower-case `owner/name`, which has a slash. */
export const TEST_TIME_LOCAL_KEY = "local:";
const BATCH = 25;
export const TOP_FILES = 10;
/** Fewer samples than this are too few to say that a file got slower. */
export const MIN_SAMPLES = 3;
export const SLOWER_FACTOR = 2;
const NAME_CHARS = 500;
const DAY_MS = 86_400_000;

export interface TestTimeEntry { file: string; time: number }
export interface TestTimesReport { at?: number; files: TestTimeEntry[] }
export interface TestTimeSample { repo: string; runId: string; at: number; files: readonly TestTimeEntry[] }
export interface FileTimes { file: string; median: number; latest: number; samples: number; slower: boolean }
export interface RepoTestTimes { repo: string; reports: number; files: FileTimes[] }

/** One test-times.json; undefined when the text is not a version 1 report. Entries that are not usable are left out. */
export function parseTestTimes(text: string): TestTimesReport | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const report = raw as { version?: unknown; at?: unknown; files?: unknown } | null;
  if (report?.version !== 1 || !Array.isArray(report.files)) return undefined;
  const files = new Map<string, number>();
  for (const e of report.files as ({ file?: unknown; time?: unknown } | null)[]) {
    if (typeof e?.file !== "string" || typeof e.time !== "number" || !Number.isFinite(e.time) || e.time < 0) continue;
    const file = e.file.slice(0, NAME_CHARS);
    if (file !== "" && !files.has(file)) files.set(file, e.time);
  }
  const at = typeof report.at === "string" ? Date.parse(report.at) : Number.NaN;
  return { ...(Number.isFinite(at) ? { at } : {}), files: [...files].map(([file, time]) => ({ file, time })) };
}

/** NaN for no values; for an even count the mean of the two in the middle. */
export function median(values: readonly number[]): number {
  if (!values.length) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function isSlower(f: Pick<FileTimes, "median" | "latest" | "samples">): boolean {
  return f.samples >= MIN_SAMPLES && f.latest > SLOWER_FACTOR * f.median;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const round = (n: number) => Math.round(n * 1000) / 1000;

interface Series { times: number[]; latest: number; at: number; runId: string }

/**
 * Per repository (sorted by name), over the samples from the last `days` up to `now`: the `top` files with the highest
 * median, plus every other file that got slower; all by median, highest first. `latest` is the file's own newest time.
 */
export function aggregateTestTimes(samples: readonly TestTimeSample[], o: { now: number; days?: number; top?: number }): RepoTestTimes[] {
  const from = o.now - (o.days ?? TEST_TIMES_DAYS) * DAY_MS;
  const top = o.top ?? TOP_FILES;
  const repos = new Map<string, { reports: number; files: Map<string, Series> }>();
  for (const s of samples) {
    if (!(s.at >= from && s.at <= o.now)) continue;
    const name = s.repo.toLowerCase();
    let repo = repos.get(name);
    if (!repo) repos.set(name, (repo = { reports: 0, files: new Map() }));
    repo.reports++;
    for (const { file, time } of s.files) {
      const f = repo.files.get(file);
      if (!f) {
        repo.files.set(file, { times: [time], latest: time, at: s.at, runId: s.runId });
        continue;
      }
      f.times.push(time);
      if (s.at > f.at || (s.at === f.at && s.runId > f.runId)) Object.assign(f, { latest: time, at: s.at, runId: s.runId });
    }
  }
  return [...repos]
    .filter(([, r]) => r.files.size > 0)
    .sort(([a], [b]) => byName(a, b))
    .map(([repo, r]) => {
      const all = [...r.files].map(([file, f]) => {
        const mid = median(f.times);
        return { file, median: mid, latest: f.latest, samples: f.times.length, slower: isSlower({ median: mid, latest: f.latest, samples: f.times.length }) };
      });
      all.sort((a, b) => b.median - a.median || byName(a.file, b.file));
      const files = all.filter((f, i) => i < top || f.slower).map((f) => ({ ...f, median: round(f.median), latest: round(f.latest) }));
      return { repo, reports: r.reports, files };
    });
}

/** A file's day: the medians over that day's reports that list it. `percent` is its share of the suite's total time. */
export interface ShareDay { day: string; percent: number; seconds: number; suiteSeconds: number; reports: number }
/** `days` are oldest first. */
export interface HeavyTestFile { repo: string; file: string; days: ShareDay[] }

/** The local day before `day` (YYYY-MM-DD), safe across month, year and DST changes. */
export function previousDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return dayOf(new Date(y, m - 1, d - 1, 12));
}

interface Report { total: number; files: Map<string, number> }

const tenth = (n: number) => Math.round(n * 10) / 10;

/** One file on one day; undefined when no report lists it or its share is not above `limit`. */
function shareDay(day: string, reports: readonly Report[], file: string, limit: number): ShareDay | undefined {
  const listed = reports.filter((r) => r.files.has(file));
  if (!listed.length) return undefined;
  const percent = median(listed.map((r) => r.files.get(file)! / r.total)) * 100;
  // Judged before rounding. The small margin keeps exactly the limit (as a sum of fractions) from counting.
  if (!(percent > limit + 1e-9)) return undefined;
  return { day, percent: tenth(percent), seconds: tenth(median(listed.map((r) => r.files.get(file)!))), suiteSeconds: tenth(median(listed.map((r) => r.total))), reports: listed.length };
}

/**
 * The files that took more than `percent` of their suite's total time on each of the `days` newest local days with data
 * (per repository, over the samples of the last 7 days up to `now`). Those days must be in a row and end today or
 * yesterday, and every one of them must list the file. A report without a total above zero is no data. The file with the
 * highest lowest share comes first.
 */
export function heavyTestFiles(samples: readonly TestTimeSample[], o: { now: number; percent?: number; days?: number }): HeavyTestFile[] {
  const limit = o.percent ?? SHARE_PERCENT;
  const count = o.days ?? SHARE_DAYS;
  const from = o.now - TEST_TIMES_DAYS * DAY_MS;
  const repos = new Map<string, Map<string, Report[]>>();
  for (const s of samples) {
    if (!(s.at >= from && s.at <= o.now)) continue;
    const total = s.files.reduce((sum, f) => sum + f.time, 0);
    if (!(total > 0 && Number.isFinite(total))) continue;
    const name = s.repo.toLowerCase();
    let byDay = repos.get(name);
    if (!byDay) repos.set(name, (byDay = new Map()));
    const day = dayOf(new Date(s.at));
    let reports = byDay.get(day);
    if (!reports) byDay.set(day, (reports = []));
    reports.push({ total, files: new Map(s.files.map((f) => [f.file, f.time])) });
  }
  const today = dayOf(new Date(o.now));
  const out: HeavyTestFile[] = [];
  for (const [repo, byDay] of repos) {
    const newest = [...byDay.keys()].sort(byName).slice(-count);
    const last = newest.at(-1)!;
    if (newest.length < count || (last !== today && last !== previousDay(today))) continue;
    if (newest.some((day, i) => i > 0 && previousDay(day) !== newest[i - 1])) continue;
    for (const file of new Set(byDay.get(last)!.flatMap((r) => [...r.files.keys()]))) {
      const days = newest.map((day) => shareDay(day, byDay.get(day)!, file, limit)).filter((d): d is ShareDay => !!d);
      if (days.length === count) out.push({ repo, file, days });
    }
  }
  const lowest = (f: HeavyTestFile) => Math.min(...f.days.map((d) => d.percent));
  return out.sort((a, b) => lowest(b) - lowest(a) || byName(a.repo, b.repo) || byName(a.file, b.file));
}

export interface TestTimesDeps {
  /** The text of the run's test-times.json. undefined: the run has none. Throws when it cannot be read. */
  read(b: RunBrief): Promise<string | undefined>;
  yieldEvery?: number;
}
export interface CollectedTestTimes { samples: TestTimeSample[]; reports: number; unreadable: number }

const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * The key of the run's project (lower case, as aggregateTestTimes groups it), or undefined when it has neither a GitHub
 * repository nor a local one. Repository ids are made in lower case, so the key still finds the record.
 */
export function testTimeKeyOf(b: RunBrief): string | undefined {
  if (b.githubRepo) return b.githubRepo.toLowerCase();
  return b.repoId ? `${TEST_TIME_LOCAL_KEY}${b.repoId.toLowerCase()}` : undefined;
}

/** Reads the reports of the runs that changed in the 7 days up to `now`. Never throws for one bad run. */
export async function collectTestTimes(briefs: readonly RunBrief[], now: Date, deps: TestTimesDeps): Promise<CollectedTestTimes> {
  const to = now.getTime();
  const from = to - TEST_TIMES_DAYS * DAY_MS;
  const recent = briefs.filter((b) => {
    const at = Date.parse(b.updatedAt);
    return testTimeKeyOf(b) !== undefined && at >= from && at <= to;
  });
  const every = Math.max(1, deps.yieldEvery ?? BATCH);
  const samples: TestTimeSample[] = [];
  let unreadable = 0;
  for (const [i, b] of recent.entries()) {
    if (i > 0 && i % every === 0) await turn();
    let text: string | undefined;
    try {
      text = await deps.read(b);
    } catch {
      unreadable++;
      continue;
    }
    if (text === undefined) continue;
    const report = parseTestTimes(text);
    if (!report) {
      unreadable++;
      continue;
    }
    samples.push({ repo: testTimeKeyOf(b)!, runId: b.runId, at: report.at ?? Date.parse(b.updatedAt), files: report.files });
  }
  return { samples, reports: samples.length, unreadable };
}

/** The test-times.json of a run folder. A link, something that is no file or a file over the limit is not read. */
export async function readTestTimesFile(runDir: string): Promise<string | undefined> {
  const path = join(runDir, "test-times.json");
  try {
    const s = await lstat(path);
    if (!s.isFile() || s.size > TEST_TIMES_MAX_BYTES) throw new Error("not a readable report");
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}
