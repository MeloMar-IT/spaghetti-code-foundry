import { join } from "node:path";
import type { RunSummary } from "../engine/state.js";
import { readPlainBytes } from "../evidence/stream.js";
import { hidePaths } from "./user-view.js";

/**
 * The slowest test files of a run as `GET /api/runs/:id/test-times` answers them, read from the `test-times.json`
 * that tools/test-times.mjs writes. The file lies in the run folder, so nothing in it is trusted: badly formed
 * entries are left out, and the total is worked out here. No answer holds a message of Node (it would name a folder).
 */
export const TEST_TIMES_FILE = "test-times.json";
export const TEST_TIMES_MAX_BYTES = 16 * 1024 * 1024;
export const TEST_TIMES_SHOWN = 10;
export const TEST_TIME_NAME_CHARS = 500;
/** The longest time, in seconds, of one file and of all files together. It keeps every sum and rounding finite and exact. */
export const TEST_TIME_MAX_SECONDS = 1e9;

export type TestTimeResult = "passed" | "failed" | "skipped";
export type TestSize = "small" | "medium" | "large";
export const TEST_SIZES: readonly TestSize[] = ["small", "medium", "large"];
export interface SizeTotal { files: number; tests: number; time: number }
export interface TestTimeEntry { file: string; tests: number; time: number; result: TestTimeResult; size?: TestSize }
export type TestTimesProblem = "not-a-file" | "too-large" | "invalid" | "version";

export interface RunTestTimesView {
  runId: string;
  state: "available" | "absent" | "unreadable";
  problem?: { code: TestTimesProblem; reason: string };
  at?: string;
  source?: "junit" | "json";
  total?: { files: number; tests: number; time: number; result: TestTimeResult };
  /** Files, tests and time per size; only when every kept file has a valid size. Worked out here, not copied. */
  sizes?: Record<TestSize, SizeTotal>;
  slowest: TestTimeEntry[];
  /** How many badly formed entries were left out; only when there are some. */
  dropped?: number;
}

export const TEST_TIMES_PROBLEMS: Record<TestTimesProblem, string> = {
  "not-a-file": "The test times of this run are not a plain file.",
  "too-large": "The test times of this run are too large to show.",
  invalid: "The test times of this run cannot be read.",
  version: "The test times were written by a newer version of the Foundry.",
};

type Parsed = Omit<RunTestTimesView, "runId">;

const RANK: Record<TestTimeResult, number> = { skipped: 0, passed: 1, failed: 2 };
const isResult = (v: unknown): v is TestTimeResult => v === "passed" || v === "failed" || v === "skipped";
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const round = (n: number) => Math.round(n * 1000) / 1000;

const unreadable = (code: TestTimesProblem): Parsed => ({ state: "unreadable", problem: { code, reason: TEST_TIMES_PROBLEMS[code] }, slowest: [] });

function entryOf(v: unknown): TestTimeEntry | undefined {
  if (!isObject(v)) return undefined;
  const { file, tests, time, result } = v;
  if (typeof file !== "string" || !file) return undefined;
  if (typeof tests !== "number" || !Number.isSafeInteger(tests) || tests < 0) return undefined;
  if (typeof time !== "number" || !(time >= 0 && time <= TEST_TIME_MAX_SECONDS)) return undefined;
  if (!isResult(result)) return undefined;
  const size = TEST_SIZES.find((x) => x === v.size);
  return { file, tests, time: round(time), result, ...(size ? { size } : {}) };
}

/** Pure. The content of a test-times.json. `clean` is applied to each shown name before it is cut. */
export function parseTestTimes(text: string, clean: (name: string) => string = (n) => n): Parsed {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return unreadable("invalid");
  }
  if (!isObject(data)) return unreadable("invalid");
  const { version, files, at, source } = data;
  if (typeof version === "number" && version > 1) return unreadable("version");
  if ((version !== undefined && version !== 1) || !Array.isArray(files)) return unreadable("invalid");
  const entries = files.flatMap((f: unknown) => entryOf(f) ?? []);
  if (files.length && !entries.length) return unreadable("invalid");
  const total = { files: entries.length, tests: 0, time: 0, result: "skipped" as TestTimeResult };
  for (const e of entries) {
    total.tests += e.tests;
    total.time += e.time;
    if (RANK[e.result] > RANK[total.result]) total.result = e.result;
  }
  if (!Number.isSafeInteger(total.tests) || total.time > TEST_TIME_MAX_SECONDS) return unreadable("invalid");
  total.time = round(total.time);
  let sizes: Record<TestSize, SizeTotal> | undefined;
  if (entries.length > 0 && entries.every((e) => e.size)) {
    const sums: Record<TestSize, SizeTotal> = {
      small: { files: 0, tests: 0, time: 0 },
      medium: { files: 0, tests: 0, time: 0 },
      large: { files: 0, tests: 0, time: 0 },
    };
    for (const e of entries) {
      if (!e.size) continue;
      const t = sums[e.size];
      t.files += 1;
      t.tests += e.tests;
      t.time += e.time;
    }
    if (TEST_SIZES.every((k) => Number.isSafeInteger(sums[k].tests) && sums[k].time <= TEST_TIME_MAX_SECONDS)) {
      for (const k of TEST_SIZES) sums[k].time = round(sums[k].time);
      sizes = sums;
    }
  }
  const slowest = entries
    .sort((a, b) => b.time - a.time || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, TEST_TIMES_SHOWN)
    .map((e) => ({ ...e, file: clean(e.file).slice(0, TEST_TIME_NAME_CHARS).replace(/\p{Cc}/gu, " ") }));
  const dropped = files.length - entries.length;
  return {
    state: "available",
    ...(typeof at === "string" && !Number.isNaN(Date.parse(at)) ? { at } : {}),
    ...(source === "junit" || source === "json" ? { source } : {}),
    total,
    ...(sizes ? { sizes } : {}),
    slowest,
    ...(dropped > 0 ? { dropped } : {}),
  };
}

/** Never throws: a run without the file answers `absent`, a file that cannot be used answers `unreadable`. */
export function runTestTimesView(s: Pick<RunSummary, "runId" | "runDir" | "workdir" | "repo">, admin: boolean): RunTestTimesView {
  const view = (p: Parsed): RunTestTimesView => ({ runId: s.runId, ...p });
  try {
    if (!s.runDir) return view({ state: "absent", slowest: [] });
    let bytes: Buffer | undefined;
    try {
      bytes = readPlainBytes(join(s.runDir, TEST_TIMES_FILE), TEST_TIMES_MAX_BYTES);
    } catch (e) {
      // Node's messages name the file, so only a fixed sentence is kept
      return view(unreadable(e instanceof Error && e.message === "too large" ? "too-large" : "not-a-file"));
    }
    if (!bytes) return view({ state: "absent", slowest: [] });
    // the folders are hidden before a name is cut, so a cut never leaves a part of one
    return view(parseTestTimes(bytes.toString("utf8"), admin ? undefined : (name) => hidePaths(name, s)));
  } catch {
    return view(unreadable("invalid"));
  }
}
