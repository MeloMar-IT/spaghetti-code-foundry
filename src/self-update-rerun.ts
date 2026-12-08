import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanLine } from "./errors.js";
import { markLoadSensitive } from "./self-tests.js";
import { failedFileCount, failureLines, hung, lastAttempt, safeTestFile } from "./self-update-tests.js";

/**
 * The self-update's second look at a failed test run (#1013): only the failing test files run again, with one worker, up to
 * two times. What to run and whether it passed is decided by tools/load-check.mjs, the check the story runs use (#995).
 */

/** How often the failing files run again alone before the try counts as failed. */
export const ALONE_RUNS = 2;
/** More failing tests than this, or than this share of all tests, is not a busy machine: nothing is run again. */
export const MAX_ALONE_FAILURES = 50;
export const MAX_ALONE_SHARE = 0.01;
/** The time limit of one run alone. */
export const ALONE_LIMIT_MS = 30 * 60_000;
const MAX_NAMES = 50;

export interface AloneRun { ok: boolean; output: string; code?: number | null; killed?: boolean; timedOut?: boolean; noSlot?: boolean }

export type Rerun =
  /** Every failing file passed alone. `tests`: what failed only under load. `marked`: the files marked as load-sensitive. */
  | { outcome: "passed"; tests: string[]; marked: string[] }
  /** They did not pass alone. `tests`: what failed again (empty when that cannot be told). */
  | { outcome: "failed"; tests: string[]; marked: string[] }
  /** Nothing was run again; the try fails as it would without this. */
  | { outcome: "skipped"; why: string }
  | { outcome: "stopped" };

export interface RerunOptions {
  /** The output of the failed run (its last attempt). */
  output: string;
  /** The folder the tests ran in. */
  cwd: string;
  /** The report folder of the failed run, with the file `marker` made before it. */
  runDir: string;
  /** The test command of the failed run; undefined when it is not plain text. */
  cmd: string | undefined;
  data: string;
  commit: string;
  /** Runs `command` (shell text) in `cwd`, with its report in `reportDir`. */
  run: (command: string, reportDir: string) => Promise<AloneRun>;
  stopped: () => boolean;
  redact: (text: string) => string;
  now?: () => number;
}

interface Failure { target: string; test: string }
interface LoadCheck {
  judge(marker: string, runDir: string, cmd: string, o: object): { ok: true; command: string; targets: string[] } | { ok: false; why: string };
  snapshot(dir: string, root: string): void;
  aloneResult(targets: string[], dir: string, log: string, code: number, root: string): "passed" | "failed" | "unfinished" | "unproven";
  failuresFromJson(report: unknown, root: string): Failure[] | undefined;
  failuresFromLog(log: string): Failure[];
}

const loadCheck = (): Promise<LoadCheck> => import(new URL("../tools/load-check.mjs", import.meta.url).href);

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** How many tests failed and how many there were: from the JSON report, else from vitest's summary line. */
export function failureCounts(output: string, report: unknown): { failed: number; total: number } | undefined {
  const files = failedFileCount(output) ?? 0;
  const r = report as { numFailedTests?: unknown; numTotalTests?: unknown } | undefined;
  if (typeof r?.numFailedTests === "number" && typeof r.numTotalTests === "number") {
    // a file that did not load has no failing test of its own, so the files count too
    return { failed: Math.max(r.numFailedTests, files), total: r.numTotalTests };
  }
  const line = [...output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").matchAll(/^[^\S\r\n\u2028\u2029]*Tests\s+(?!\s)(?:(\d+) failed\b)?.*\((\d+)\)\s*$/gm)].at(-1);
  return line ? { failed: Math.max(Number(line[1] ?? 0), files), total: Number(line[2]) } : undefined;
}

/** Why this many failures are not run again; undefined when they may be. */
export function overCap({ failed, total }: { failed: number; total: number }): string | undefined {
  return failed > MAX_ALONE_FAILURES || failed > total * MAX_ALONE_SHARE
    ? `${failed} of ${total} tests failed, more than ${MAX_ALONE_FAILURES} or 1% of the tests`
    : undefined;
}

/** Runs the failing files of a failed test run again, alone. Never throws. */
export async function rerunAlone(o: RerunOptions): Promise<Rerun> {
  const skipped = (why: string): Rerun => ({ outcome: "skipped", why });
  try {
    const check = await loadCheck();
    const marker = join(o.runDir, "marker");
    const since = statSync(marker).mtimeMs;
    const reportFile = join(o.runDir, "test-report.json");
    let report: unknown;
    try {
      if (statSync(reportFile).mtimeMs >= since) report = readJson(reportFile);
    } catch {
      // no report: the output has to name everything
    }
    const counts = failureCounts(o.output, report);
    if (!counts) return skipped("the number of failing tests is not known");
    const tooMany = overCap(counts);
    if (tooMany) return skipped(tooMany);
    if (!o.cmd) return skipped("this test command cannot run single test files");
    writeFileSync(join(o.runDir, "tests.log"), o.output);
    const plan = check.judge(marker, o.runDir, o.cmd, {
      root: o.cwd, anyFailure: true, packageJson: readJson(join(o.cwd, "package.json")) ?? null,
      exists: (file: string) => {
        try {
          return statSync(join(o.cwd, file)).isFile();
        } catch {
          return false;
        }
      },
    });
    if (!plan.ok) return skipped(plan.why);

    const failuresOf = (json: unknown, log: string): Failure[] => {
      const fromReport = json ? check.failuresFromJson(json, o.cwd) : undefined;
      return fromReport?.length ? fromReport : check.failuresFromLog(log);
    };
    /** Redacted first; a name that is too long is dropped, never cut. */
    const names = (failures: Failure[]): string[] => {
      const all = failures.filter((f) => f.target).map((f) => cleanLine(o.redact(f.test ? `${f.target} > ${f.test}` : f.target)));
      return [...new Set(all)].filter((n) => n && n.length <= 300).slice(0, MAX_NAMES);
    };
    const first = failuresOf(report, o.output);
    const mark = (files: string[]): string[] => files.filter((file) => {
      if (!safeTestFile(file)) return false;
      try {
        markLoadSensitive(o.data, {
          file, tests: names(first.filter((f) => f.target === file)).slice(0, 20), lines: failureLines(o.redact(o.output), file),
          commit: o.commit, at: new Date((o.now ?? Date.now)()).toISOString(),
        });
        return true;
      } catch {
        return false; // a mark that cannot be saved changes no result
      }
    });

    let again: Failure[] = [];
    for (let i = 1; i <= ALONE_RUNS; i++) {
      if (o.stopped()) return { outcome: "stopped" };
      const dir = join(o.runDir, `alone-${i}`);
      mkdirSync(dir, { recursive: true });
      check.snapshot(dir, o.cwd);
      const r = await o.run(plan.command, dir);
      if (r.killed || o.stopped()) return { outcome: "stopped" };
      if (r.noSlot) {
        if (i === 1) return skipped("no test slot came free");
        break;
      }
      const log = lastAttempt(r.output);
      const code = r.timedOut || hung(r.output) ? 124 : r.ok ? 0 : (r.code ?? 1);
      const result = check.aloneResult(plan.targets, dir, log, code, o.cwd);
      if (result === "passed") return { outcome: "passed", tests: names(first), marked: mark(plan.targets) };
      again = result === "failed" ? failuresOf(readJson(join(dir, "test-report.json")), log) : [];
    }
    // the files that did not fail in the last run alone are load-sensitive, whatever the others are
    const bad = new Set(again.map((f) => f.target).filter(Boolean));
    return { outcome: "failed", tests: names(again), marked: bad.size ? mark(plan.targets.filter((t) => !bad.has(t))) : [] };
  } catch (e) {
    return skipped(`the check could not run (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
}
