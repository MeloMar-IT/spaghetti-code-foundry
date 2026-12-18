// The JUnit report this repository's own vitest setting writes, with one named test that fails or passes, and a test
// command that copies it. Used by the red-branch chain tests (red-branch-vitest-chain and red-branch-vitest-run).
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { Vitest } from "vitest/node";
import { JUNIT_FILE, QuietJunitReporter, reportOptions } from "../../vitest.config.js";

export const VITEST_FILE = "tests/help-tools.test.ts";
export const SUITE = "show_run";
export const TEST = "keeps amounts out of a budget stop, also for an administrator";
export const NAME = `${VITEST_FILE}.${SUITE} > ${TEST}`;

// The change of the fix story is the file feature.txt: without it the named test fails.
export const copyReport = (from: string): string => `mkdir -p .test-reports && cp '${from}' '${JUNIT_FILE}'`;
export const testCmd = (fail: string, pass: string): string => `if [ -f feature.txt ]; then ${copyReport(pass)}; else ${copyReport(fail)}; exit 1; fi`;

/** The JUnit report of this repository's reporter setting, for one file with the named test and a passing one. */
export async function writeReport(root: string, named: "pass" | "fail"): Promise<string> {
  mkdirSync(root, { recursive: true });
  const reporter = reportOptions({ FACTORY_TEST_REPORT_DIR: root }).reporters?.at(-1);
  if (!(reporter instanceof QuietJunitReporter)) throw new Error("step 0: the Foundry's report setting has no JUnit reporter");
  const log = vi.fn();
  await reporter.onInit({
    config: { root }, logger: { log, warn: log, error: log, formatError: () => ({ output: "AssertionError: boom" }) }, getProjectByName: () => undefined,
  } as unknown as Vitest);
  const task = (name: string, state: "pass" | "fail") =>
    ({ type: "test", name, mode: "run", result: { state, duration: 1, ...(state === "fail" ? { errors: [{ message: "boom" }] } : {}) }, annotations: [], artifacts: [], benchmarks: [] });
  const suite = { type: "suite", name: SUITE, mode: "run", result: { state: named }, tasks: [task(TEST, named), task("keeps the run of another user", "pass")] };
  const module = { task: { name: VITEST_FILE, filepath: join(root, VITEST_FILE), type: "suite", mode: "run", result: { state: named, duration: 2 }, tasks: [suite] } };
  await reporter.onTestRunEnd([module] as unknown as Parameters<QuietJunitReporter["onTestRunEnd"]>[0], []);
  const file = join(root, JUNIT_FILE);
  expect(existsSync(file), "step 0: the reporter writes the JUnit report").toBe(true);
  return file;
}
