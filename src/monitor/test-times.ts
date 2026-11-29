// The times of the test files over several days, from the `test-times.json` files of runs (written by
// tools/test-times.mjs). Pure: no files, no clock.

export const TEST_TIMES_DAYS = 7;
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
  const at = typeof report.at === "string" ? Date.parse(report.at) : NaN;
  return { ...(Number.isFinite(at) ? { at } : {}), files: [...files].map(([file, time]) => ({ file, time })) };
}

/** NaN for no values; for an even count the mean of the two in the middle. */
export function median(values: readonly number[]): number {
  if (!values.length) return NaN;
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
