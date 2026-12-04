import { randomBytes, createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { redactText } from "./credentials/redact.js";
import { FACTORY_HOME } from "./flow/load.js";
import { foundryDir, git, headOf, isClean, runStep, type UpdateStep } from "./self-update-state.js";
import { failedFileCount, failingFiles, failingTests, failureLines, hasUnhandledErrors, hung, safeTestFile } from "./self-update-tests.js";
import { readSlotWaits, slotClock } from "./steps/slot-waits.js";

/**
 * What the Foundry knows about its own test suite: the time of every full run, and the test files that fail in a full run and
 * pass on their own (load-sensitive). One file per run record and per mark, so that several runs can write at once. Test
 * output is untrusted: only safe file names are run, as arguments, and text is redacted before it is saved.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** A slow run record and a mark count for this long. */
export const SELF_TEST_WINDOW_MS = 7 * DAY;
export const MAX_RECORDS = 300;
const SLOWEST = 10;
const MIN_EARLIER = 5;
const MAX_EARLIER_RUNS = 20;
const MAX_LOAD_FILES = 5;
const ALONE_LIMIT_MS = 10 * MIN;
const MAX_FILE_BYTES = 100_000;
const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

const File = z.string().refine(safeTestFile);
const Time = z.string().refine((s) => !Number.isNaN(Date.parse(s)));
const Commit = z.string().regex(/^(?:[0-9a-f]{40})?$/);
const RunRecordSchema = z.object({
  at: Time,
  commit: Commit,
  cmd: z.string().max(300),
  /** Working time: without the waits for a test slot and the pauses. */
  ms: z.number().finite().min(0),
  ok: z.boolean(),
  slowest: z.array(z.object({ file: File, ms: z.number().finite().min(0) })).max(SLOWEST),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

const MarkSchema = z.object({
  file: File,
  tests: z.array(z.string().max(300)).max(20),
  lines: z.array(z.string().max(300)).max(5),
  commit: Commit,
  first: Time,
  last: Time,
  times: z.number().int().min(1),
});
export type LoadMark = z.infer<typeof MarkSchema>;

export interface SelfTests { runs: RunRecord[]; marks: LoadMark[] }

const dataHome = (): string => process.env.FACTORY_HOME ?? FACTORY_HOME;
const runsDirOf = (data: string) => join(data, "test-runs");
export const marksDirOf = (data: string) => join(data, "flaky", "load-sensitive");
const markName = (file: string) => `${createHash("sha256").update(file).digest("hex").slice(0, 32)}.json`;

function writeSafely(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The file when it is there and valid; undefined otherwise. */
function readOne<T>(path: string, schema: z.ZodType<T>): T | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
    const r = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

function jsonNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

const readAll = <T>(dir: string, schema: z.ZodType<T>): T[] => jsonNames(dir).map((n) => readOne(join(dir, n), schema)).filter((x): x is T => x !== undefined);

/** Saves one run and keeps the newest `MAX_RECORDS`. */
export function recordTestRun(data: string, record: RunRecord): void {
  const dir = runsDirOf(data);
  const stamp = new Date(record.at).toISOString().replace(/[:.]/g, "-"); // the names sort by time
  writeSafely(join(dir, `${stamp}-${randomBytes(4).toString("hex")}.json`), record);
  const names = jsonNames(dir);
  for (const old of names.slice(0, Math.max(0, names.length - MAX_RECORDS))) rmSync(join(dir, old), { force: true });
}

/** The saved runs, oldest first. */
export const readTestRuns = (data = dataHome()): RunRecord[] => readAll(runsDirOf(data), RunRecordSchema).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

export const readLoadSensitive = (data = dataHome()): LoadMark[] => readAll(marksDirOf(data), MarkSchema).sort((a, b) => a.file.localeCompare(b.file));

const markOf = (data: string, file: string) => readOne(join(marksDirOf(data), markName(file)), MarkSchema);

/** Marks `file`, or counts one more sighting of it. `tests` and `lines` must be redacted already. */
export function markLoadSensitive(data: string, seen: { file: string; tests: string[]; lines: string[]; commit: string; at: string }): void {
  const had = markOf(data, seen.file);
  writeSafely(join(marksDirOf(data), markName(seen.file)), {
    file: seen.file,
    tests: (seen.tests.length ? seen.tests : had?.tests ?? []).slice(0, 20),
    lines: (seen.lines.length ? seen.lines : had?.lines ?? []).slice(0, 5),
    commit: seen.commit,
    first: had?.first ?? seen.at,
    last: seen.at,
    times: (had?.times ?? 0) + 1,
  } satisfies LoadMark);
}

export const loadSelfTests = (data = dataHome()): SelfTests => ({ runs: readTestRuns(data), marks: readLoadSensitive(data) });

const median = (list: number[]): number => {
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/**
 * The newest run of the last 7 days that took more than twice the median of the up to 20 runs of the same command before it.
 * A normal run after it changes nothing. `runs` are oldest first.
 */
export function slowRun(runs: readonly RunRecord[], now: Date): { run: RunRecord; medianMs: number; earlier: number } | undefined {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (now.getTime() - Date.parse(run.at) > SELF_TEST_WINDOW_MS) return undefined;
    const earlier = runs.slice(0, i).filter((r) => r.cmd === run.cmd).slice(-MAX_EARLIER_RUNS);
    if (earlier.length < MIN_EARLIER) continue;
    const medianMs = median(earlier.map((r) => r.ms));
    if (run.ms > 2 * medianMs) return { run, medianMs, earlier: earlier.length };
  }
  return undefined;
}

const FILE_LINE = /^\s*[✓✗×❯↓]\s+(?:\|[^|]*\|\s+)?(\S+)\s+\(\d+ tests?\b[^)]*\)\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/;

/** The slowest test files in vitest's output, slowest first. */
export function fileTimes(output: string, max = SLOWEST): RunRecord["slowest"] {
  const times = new Map<string, number>();
  for (const line of plain(output).split("\n")) {
    const m = FILE_LINE.exec(line);
    if (!m || !safeTestFile(m[1])) continue;
    const ms = Math.round(Number(m[2]) * (m[3] === "s" ? 1000 : 1));
    times.set(m[1], Math.max(ms, times.get(m[1]) ?? 0));
  }
  return [...times].map(([file, ms]) => ({ file, ms })).sort((a, b) => b.ms - a.ms).slice(0, max);
}

// ---- which runs count ----

const START_MARK = /^echo scf-tests-start-[0-9a-f]{16}; exec "\$@"$/;
/** `npm test`, alone or after the install and the build. Anything else (a quick test, one file) is not a full run. */
const FULL_RUN = /^(?:npm ci(?: --[\w=-]+)* && )?(?:npm run build(?: --silent)? && )?npm test$/;

/** For `test-slot <slots> sh -c …` that runs the whole suite: the slots folder and the command; else undefined. */
export function fullRunCommand(argv: readonly string[]): { slotsDir: string; cmd: string } | undefined {
  const i = argv.findIndex((a) => basename(a) === "test-slot");
  if (i < 0) return undefined;
  const [slotsDir, sh, dashC, text, ...rest] = argv.slice(i + 1);
  if (!slotsDir || sh !== "sh" || dashC !== "-c" || text === undefined) return undefined;
  // the self-update: sh -c '<start mark>' sh npm test; the flows: sh -c "$cmd"
  const cmd = START_MARK.test(text) && rest[0] === "sh" ? rest.slice(1).join(" ") : rest.length ? undefined : text.trim();
  return cmd !== undefined && FULL_RUN.test(cmd) ? { slotsDir, cmd } : undefined;
}

function packageName(dir: string): string | undefined {
  try {
    const name = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/** A full run of the Foundry's own suite in `cwd`; undefined for anything else. */
export function watchedRun(argv: readonly string[], cwd: string): { slotsDir: string; cmd: string } | undefined {
  const full = fullRunCommand(argv);
  const own = full && packageName(foundryDir());
  return own && packageName(cwd) === own ? full : undefined;
}

// ---- diagnosis ----

export interface AloneResult { ok: boolean; killed?: boolean }

export interface Diagnosis {
  /** "passed": every failing file passed on its own. "stopped": cut off, and nothing more was run or marked. */
  outcome: "passed" | "failed" | "stopped";
  /** The files that were marked now. */
  marked: string[];
}

export interface DiagnoseOptions {
  /** The output of one attempt of the full run. */
  output: string;
  data: string;
  commit: string;
  /** Runs one test file on its own. */
  run: (file: string) => Promise<AloneResult>;
  stopped: () => boolean;
  /** False: this file is not run and not marked. */
  eligible?: (file: string) => boolean | Promise<boolean>;
  redact?: (text: string) => string;
  now?: () => number;
}

/** The failing files that may be run on their own; none unless the output says for certain that these are all that failed. */
export function filesToCheck(output: string): string[] {
  if (hung(output) || hasUnhandledErrors(output)) return [];
  const files = failingFiles(output);
  const n = failedFileCount(output);
  return n !== undefined && n === files.length && n >= 1 && n <= MAX_LOAD_FILES ? files : [];
}

/** What a mark keeps of the failure: redacted first, then read. */
function proof(output: string, file: string, redact: (text: string) => string): { tests: string[]; lines: string[] } {
  try {
    const text = plain(redact(output));
    const mine = text.split("\n").filter((l) => /^\s*FAIL\s/.test(l) && l.includes(`${file} > `));
    const tests = failingTests(mine.join("\n")).filter((t) => t.length <= 300);
    return { tests: tests.length ? tests : [file], lines: failureLines(text, file) };
  } catch {
    return { tests: [file], lines: [] };
  }
}

/**
 * Runs each failing test file on its own: twice for a file that is not marked, once for a marked one. A file that passes is
 * marked at once. Each file is judged on its own. Never throws.
 */
export async function diagnose(o: DiagnoseOptions): Promise<Diagnosis> {
  const marked: string[] = [];
  const end = (outcome: Diagnosis["outcome"]): Diagnosis => ({ outcome, marked });
  try {
    const files = filesToCheck(o.output);
    let failed = files.length === 0;
    for (const file of files) {
      if (o.stopped()) return end("stopped");
      if (o.eligible && !(await o.eligible(file))) {
        failed = true;
        continue;
      }
      const now = (o.now ?? Date.now)();
      const had = markOf(o.data, file);
      const needed = had && now - Date.parse(had.last) <= SELF_TEST_WINDOW_MS ? 1 : 2;
      let passed = true;
      for (let i = 0; i < needed && passed; i++) {
        if (o.stopped()) return end("stopped");
        let r: AloneResult;
        try {
          r = await o.run(file);
        } catch {
          r = { ok: false };
        }
        if (r.killed || o.stopped()) return end("stopped");
        passed = r.ok;
      }
      if (!passed) {
        failed = true;
        continue;
      }
      try {
        markLoadSensitive(o.data, { file, ...proof(o.output, file, o.redact ?? redactText), commit: o.commit, at: new Date((o.now ?? Date.now)()).toISOString() });
        marked.push(file);
      } catch {
        // a mark that cannot be saved changes no result
      }
    }
    return end(o.stopped() ? "stopped" : failed ? "failed" : "passed");
  } catch {
    return end(o.stopped() ? "stopped" : "failed");
  }
}

/** The self-update's diagnosis: `<cmd> <alone…> <file>` in the stage folder, without a test slot or the watchdog. */
export function diagnoseStep(step: UpdateStep & { alone: string[] }, cwd: string, o: Omit<DiagnoseOptions, "run">): Promise<Diagnosis> {
  return diagnose({ ...o, run: (file) => runStep({ name: "test", cmd: step.cmd, args: [...step.alone, file], env: step.env, timeoutMs: ALONE_LIMIT_MS }, cwd) });
}

// ---- what the watchdog tells ----

/** The time from `began` to `ended` without the waits for a test slot and the pauses test-slot recorded in `waitDir`. */
export function workingMs(waitDir: string, began: number, ended: number): number {
  const { waitedMs } = slotClock(readSlotWaits(waitDir, ended), { began, limitMs: ended - began, maxExtraMs: ended - began, now: ended });
  return Math.max(0, ended - began - waitedMs);
}

export interface ObservedAttempt {
  /** What `watchedRun` said. */
  watched: { slotsDir: string; cmd: string };
  cwd: string;
  /** The output of this attempt only. */
  output: string;
  /** Its working time. */
  ms: number;
  code: number;
  /** False: the caller diagnoses a failure itself (the self-update). */
  diagnose: boolean;
  stopped: () => boolean;
  /** For tests. */
  run?: (file: string) => Promise<AloneResult>;
}

/** A file is only judged in a story when it is the same as on main: a test that is not merged yet never becomes a bug story. */
async function sameAsMain(cwd: string, file: string): Promise<boolean> {
  const at = (ref: string) => git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}:./${file}`]);
  const [main, head] = await Promise.all([at("refs/remotes/origin/main"), at("HEAD")]);
  return main.ok && head.ok && main.out === head.out;
}

/** `npm test -- <file>`, one at a time, all of them together within one time limit. */
function aloneRunner(cwd: string): (file: string) => Promise<AloneResult> {
  let left = ALONE_LIMIT_MS;
  return async (file) => {
    if (left <= 0) return { ok: false };
    const began = Date.now();
    const r = await runStep({ name: "test", cmd: "npm", args: ["test", "--", file], timeoutMs: left }, cwd);
    left -= Date.now() - began;
    return r;
  };
}

/**
 * One completed attempt of a full run of the Foundry's suite: records its time and, when it failed, marks the load-sensitive
 * files. It never changes the result of the run, and never throws.
 */
export async function observeRun(o: ObservedAttempt): Promise<void> {
  try {
    // 75: no test slot; 124: the time limit; above 128: a signal. Without vitest's summary the tests did not finish.
    if (o.code === 75 || o.code === 124 || o.code > 128 || !/^\s*Test Files\s/m.test(plain(o.output))) return;
    const data = dirname(realpathSync(o.watched.slotsDir));
    const commit = (await headOf(o.cwd)) ?? "";
    try {
      recordTestRun(data, { at: new Date().toISOString(), commit, cmd: o.watched.cmd, ms: Math.max(0, Math.round(o.ms)), ok: o.code === 0, slowest: fileTimes(o.output) });
    } catch {
      // not recorded; the diagnosis goes on
    }
    if (o.code === 0 || !o.diagnose || o.stopped() || !(await isClean(o.cwd))) return;
    await diagnose({ output: o.output, data, commit, stopped: o.stopped, run: o.run ?? aloneRunner(o.cwd), eligible: (file) => sameAsMain(o.cwd, file) });
  } catch {
    // watching a run never changes it
  }
}

export { killSteps as stopAloneRuns } from "./self-update-state.js";
