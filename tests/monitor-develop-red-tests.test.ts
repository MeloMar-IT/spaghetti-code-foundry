import { describe, expect, it } from "vitest";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { alikeParts, batchRed, failingTestKey, firstOwnFix, staticChecksFailed, redVisitKeys, storiesAlike, summaryTestKeys, type StoryTests } from "../src/monitor/develop-red-tests.js";

const header = (from = "the test log", n = 1) => `| The failing tests (from ${from}), ${n} in all:`;
const keys = (output: string) => [...(summaryTestKeys(output) ?? [])];

describe("failingTestKey", () => {
  it.each([
    ["tests/a.test.ts > merge > needs the fix: AssertionError: x", "tests/a.test.ts"],
    ["tests/seams.test.ts > audit line fails > createUserWithLink: the account exists", "tests/seams.test.ts"],
    ["src/x.spec.js: boom", "src/x.spec.js"],
    ["tests/a.test.ts.first case: boom", "tests/a.test.ts"],
    ["tests/a.test.ts.merge > second case: boom", "tests/a.test.ts"],
    ["tests/test_a.py::test_one: assert 1 == 2", "tests/test_a.py"],
    ["a.B.c: boom RETEST", "a.B.c"],
    ["TestThing", "TestThing"],
    ["   ", undefined],
  ])("reads %s", (item, key) => {
    expect(failingTestKey(item)).toBe(key);
  });
});

describe("summaryTestKeys", () => {
  it("reads the list of the test log and of the JUnit reports, one key per file", () => {
    expect(keys(`${header()}\n|   - a.test.ts > one: AssertionError: expected fixed\n`)).toEqual(["a.test.ts"]);
    expect(keys(`${header("the JUnit reports", 2)}\r\n|   - a.test.ts.one: x\r\n|   - a.test.ts.two: y\r\n`)).toEqual(["a.test.ts"]);
  });

  it("stops at the end of the list", () => {
    expect(keys(`${header()}\n|   - a.test.ts > one: x\ngave up develop: later\n|   - b.test.ts > two: x\nfix attempt 1 of 2\n`)).toEqual(["a.test.ts"]);
  });

  it.each([
    "| No failing test could be named from the JUnit reports or the test log. The last 60 lines of the test log:",
    `| The tests did not finish (the step ran out of time or was stopped). The end of the test log:\n${header()}\n|   - a.test.ts > t`,
    `${header("the test log", 23)}\n|   - a.test.ts > one: x\n|   … and 3 more\n`,
    `${header()}\ngave up develop\n`,
    `${header("the test log", 2)}\n|   - a.test.ts > one: x\n`,
    "RETEST",
    "",
    "| x".repeat(40_000),
  ])("does not know the failing tests of %#", (output) => {
    expect(summaryTestKeys(output)).toBeUndefined();
  });
});

describe("redVisitKeys", () => {
  const rec = (id: string, over: Partial<StepRecord> = {}) => ({ id, output: `${header()}\n|   - a.test.ts > t\n`, ...over }) as StepRecord;

  it("reads only the red_develop record right after the visit", () => {
    expect([...(redVisitKeys([rec("test_develop"), rec("red_develop")], 0) ?? [])]).toEqual(["a.test.ts"]);
    expect(redVisitKeys([rec("test_develop"), rec("merge_develop"), rec("red_develop")], 0)).toBeUndefined();
    expect(redVisitKeys([rec("test_develop"), rec("red_develop", { parent: "sub" })], 0)).toBeUndefined();
    expect(redVisitKeys([rec("test_develop")], 0)).toBeUndefined();
  });
});

describe("storiesAlike", () => {
  const known = (...k: string[]): StoryTests => ({ unknown: false, keys: new Set(k) });
  const unknown: StoryTests = { unknown: true, keys: new Set() };
  const statics: StoryTests = { unknown: false, keys: new Set(), staticChecks: true };

  it.each([
    [[], 0],
    [[statics, statics], 2],
    [[statics, known("x")], 1],
    [[known("x"), known("y")], 1],
    [[known("x"), known("x", "y")], 2],
    [[unknown, known("y")], 2],
    [[unknown, unknown], 2],
  ])("counts %#", (stories, count) => {
    expect(storiesAlike(new Map(stories.map((s, i) => [String(i), s])))).toBe(count);
  });
});

describe("alikeParts", () => {
  const known = (...k: string[]): StoryTests => ({ unknown: false, keys: new Set(k) });
  const unknown: StoryTests = { unknown: true, keys: new Set() };
  const statics: StoryTests = { unknown: false, keys: new Set(), staticChecks: true };
  const parts = (...stories: StoryTests[]) => alikeParts(new Map(stories.map((s, i) => [String(i), s])));

  it("splits the unknown stories from the stories that share one test", () => {
    expect(parts()).toEqual({ unknown: 0, shared: 0, statics: 0 });
    expect(parts(unknown, known("y"))).toEqual({ unknown: 1, shared: 1, statics: 0 });
    expect(parts(known("x"), known("x", "y"))).toEqual({ unknown: 0, shared: 2, statics: 0 });
  });

  it("counts failed static checks as a group of their own", () => {
    expect(parts(statics, statics)).toEqual({ unknown: 0, shared: 0, statics: 2 });
    expect(parts(statics, known("x"), known("x"))).toEqual({ unknown: 0, shared: 2, statics: 1 });
    expect(parts(statics, known("x"))).toEqual({ unknown: 0, shared: 1, statics: 1 });
  });
});

describe("batchRed", () => {
  const rec = (id: string, output: string, over: Partial<StepRecord> = {}) => ({ id, output, ...over }) as StepRecord;
  const test = rec("test_develop", "");
  const batch = (output: string, over: Partial<StepRecord> = {}) => batchRed([test, rec("red_develop", output, over)], 0);

  it("is true for the output of a batch red", () => {
    expect(batch("batch b1: the tests fail on the merge — this story is tested on its own\nbatch b1: develop held for 3 min…\nRETEST\n")).toBe(true);
    expect(batch("RETEST")).toBe(true);
    expect(batch("RETEST \r\n")).toBe(true);
    expect(batch("BATCH_RED\ncould not give up develop (the area-lock release failed)\n")).toBe(true);
  });

  it("is false for other red_develop outputs and records", () => {
    expect(batch(`| The tests did not finish (the step ran out of time). The end of the test log:\nRETEST`)).toBe(false);
    expect(batch(`${header()}\n|   - a.test.ts > one: x\nfix attempt 1 of 2, on feature/1-x\n`)).toBe(false);
    expect(batch("RETEST", { parent: "sub" })).toBe(false);
    expect(batch("x\u2028RETEST")).toBe(false);
    expect(batchRed([test, rec("merge_develop", "RETEST")], 0)).toBe(false);
    expect(batchRed([test], 0)).toBe(false);
  });
});

describe("staticChecksFailed", () => {
  it("is true when the last non-empty line is the static-check result", () => {
    expect(staticChecksFailed("static checks FAILED (exit 2)\n\n=== summary ===\nresult: FAILED (static checks, exit 2)\n")).toBe(true);
    expect(staticChecksFailed("a\r\nresult: FAILED (static checks, exit 12)\r\n\r\n")).toBe(true);
  });

  it("is false for other results", () => {
    expect(staticChecksFailed("result: FAILED (static checks, exit 2)\nresult: FAILED (exit 1)\n")).toBe(false);
    expect(staticChecksFailed("result: FAILED (static checks, exit x)")).toBe(false);
    expect(staticChecksFailed("")).toBe(false);
  });
});

describe("firstOwnFix", () => {
  const NOW = Date.parse("2026-12-21T12:00:00Z");
  const flowDef = { defaults: { timeout_sec: 600 }, steps: [] };
  const runOf = (output: string | undefined, over: Record<string, unknown> = {}, next: Record<string, unknown> = {}): RunSummary =>
    // a minimal run record: only the fields firstOwnFix reads
    ({ status: "running", flowDef, history: [{ id: "test_develop", ok: false }, ...(output === undefined ? [] : [{ id: "red_develop", output, ...next }])], ...over }) as unknown as RunSummary;
  const at = NOW - 60_000;
  const FIX = "fix attempt 1 of 2, on feature/6-x";

  it("is true for a named or unnamed summary followed by the first-fix line, while the run goes on", () => {
    expect(firstOwnFix(runOf(`| The failing tests (from the test log), 1 in all:\n|   - a.test.ts > t: x\ngave up develop\n${FIX}\n`), 0, at, NOW)).toBe(true);
    expect(firstOwnFix(runOf(`| No failing test could be named\r\n${FIX}\r\n`), 0, at, NOW)).toBe(true);
    expect(firstOwnFix(runOf(FIX, { status: "failed", reason: "interrupted: the server stopped" }), 0, at, NOW)).toBe(true);
  });

  it("is false for the second fix, a stop and a test again", () => {
    expect(firstOwnFix(runOf("fix attempt 2 of 2, on x"), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf("stopped after 2 fix attempts"), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf("RETEST\ntest again 1 of 2"), 0, at, NOW)).toBe(false);
  });

  it("is false when the marker is inside the summary or after a Unicode line separator", () => {
    expect(firstOwnFix(runOf(`| ${FIX}`), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf(`x\u2028${FIX}`), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf(`x\u2029${FIX}`), 0, at, NOW)).toBe(false);
  });

  it("is false without a top-level red_develop record right after", () => {
    expect(firstOwnFix(runOf(undefined), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf(FIX, {}, { parent: "p" }), 0, at, NOW)).toBe(false);
  });

  it("is false once the story's fix has been tested again", () => {
    const retested = (...after: StepRecord[]): RunSummary =>
      ({ status: "running", flowDef, history: [{ id: "test_develop", ok: false }, { id: "red_develop", output: FIX }, { id: "fix_develop" }, { id: "commit_develop_fix" }, ...after] }) as unknown as RunSummary;
    expect(firstOwnFix(retested(), 0, at, NOW)).toBe(true); // the fix is pending, no retest yet
    expect(firstOwnFix(retested({ id: "test_develop", ok: false }), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(retested({ id: "test_develop", ok: true }), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(retested({ id: "test_develop", ok: false, parent: "x" }), 0, at, NOW)).toBe(true);
  });

  it("is false for an ended run, a run past its timeouts and a flow without timeouts", () => {
    for (const status of ["failed", "cancelled", "succeeded"]) expect(firstOwnFix(runOf(FIX, { status }), 0, at, NOW)).toBe(false);
    expect(firstOwnFix(runOf(FIX, { status: "failed", reason: "step failed" }), 0, at, NOW)).toBe(false);
    // 6 steps of 600 s (fix, commit, merge, wait, conflicts, test) plus the margin of 10 minutes
    expect(firstOwnFix(runOf(FIX), 0, NOW - 69 * 60_000, NOW)).toBe(true);
    expect(firstOwnFix(runOf(FIX), 0, NOW - 71 * 60_000, NOW)).toBe(false);
    expect(firstOwnFix(runOf(FIX, { flowDef: { steps: [] } }), 0, at, NOW)).toBe(false);
  });

  it("keeps waiting through the merge turn of develop (lock contention) and counts from a resume", () => {
    const long = { defaults: { timeout_sec: 600 }, steps: [{ id: "wait_develop", timeout_sec: 28_800 }] };
    const HOUR = 3_600_000;
    // red ended 8 hours ago: far past the limits of the fix steps alone (50 minutes), but the run waits for the lock (limit 8 hours)
    expect(firstOwnFix(runOf(FIX, { flowDef: long }), 0, NOW - 8 * HOUR, NOW)).toBe(true);
    expect(firstOwnFix(runOf(FIX, { flowDef: long, stepStartedAt: new Date(NOW - 2 * HOUR).toISOString() }), 0, NOW - 30 * HOUR, NOW)).toBe(true);
    // far past every limit, with no sign of life
    expect(firstOwnFix(runOf(FIX, { flowDef: long }), 0, NOW - 30 * HOUR, NOW)).toBe(false);
    // a restart: the time of the downtime does not count, the window starts at the resume
    const resumed = { flowDef: long, status: "failed", reason: "interrupted: the server stopped", resumeLog: [{ at: new Date(NOW - 5 * 60_000).toISOString(), from: "wait_develop" }] };
    expect(firstOwnFix(runOf(FIX, resumed), 0, NOW - 30 * HOUR, NOW)).toBe(true);
    // interrupted, not resumed yet: recovery removed stepStartedAt and saved the last write of the run as finishedAt
    const waiting = { flowDef: long, status: "failed", reason: "interrupted: the server stopped" };
    expect(firstOwnFix(runOf(FIX, { ...waiting, finishedAt: new Date(NOW - HOUR).toISOString() }), 0, NOW - 20 * HOUR, NOW)).toBe(true);
    expect(firstOwnFix(runOf(FIX, { ...waiting, finishedAt: new Date(NOW - 30 * HOUR).toISOString() }), 0, NOW - 31 * HOUR, NOW)).toBe(false);
    expect(firstOwnFix(runOf(FIX, { ...resumed, resumeLog: [{ at: new Date(NOW - 30 * HOUR).toISOString(), from: "wait_develop" }] }), 0, NOW - 31 * HOUR, NOW)).toBe(false);
  });
});
