import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLoadSensitive } from "../src/self-tests.js";
import { failureCounts, overCap, rerunAlone, type AloneRun, type RerunOptions } from "../src/self-update-rerun.js";
import { allTestSlots } from "../src/self-update-tests.js";

const A = "tests/a.test.ts";
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const failing = (failed = 1, total = 1000) =>
  ` FAIL  ${A} > adds\nAssertionError: expected 1 to be 2\n Test Files  1 failed (1)\n      Tests  ${failed} failed | ${total - failed} passed (${total})\n`;
const PASS: AloneRun = { ok: true, code: 0, output: ` ✓ ${A} (1 test) 5ms\n` };
const FAIL: AloneRun = { ok: false, code: 1, output: failing() };

/** Calls the check with a made-up test folder; `runs` are what the runs alone return, in order. */
async function rerun(runs: AloneRun[], over: Partial<RerunOptions> = {}, report?: object) {
  const root = mkdtempSync(join(tmpdir(), "scf-rerun-"));
  roots.push(root);
  const cwd = join(root, "stage");
  const runDir = join(root, "reports");
  for (const d of [join(cwd, "tests"), runDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(cwd, A), "");
  writeFileSync(join(cwd, "package.json"), '{ "scripts": { "test": "vitest run" } }');
  writeFileSync(join(runDir, "marker"), "");
  if (report) writeFileSync(join(runDir, "test-report.json"), JSON.stringify(report));
  const commands: string[] = [];
  const result = await rerunAlone({
    output: failing(), cwd, runDir, cmd: "npm test", data: join(root, "data"), commit: "", stopped: () => false, redact: (s) => s,
    run: async (command) => (commands.push(command), runs[commands.length - 1]!), ...over,
  });
  return { result, commands, marks: readLoadSensitive(join(root, "data")).map((m) => m.file) };
}

describe("rerunAlone", () => {
  it("passes when the files pass alone, with one worker, and names the tests", async () => {
    const r = await rerun([PASS]);
    expect(r.result).toEqual({ outcome: "passed", tests: [`${A} > adds`], marked: [A] });
    expect(r.commands).toEqual([`npm test -- --no-file-parallelism '${A}'`]);
  });

  it("passes when only the second run alone passes", async () => {
    const r = await rerun([FAIL, PASS]);
    expect(r.result.outcome).toBe("passed");
    expect(r.commands).toHaveLength(2);
  });

  it("fails after two runs alone and names what failed again", async () => {
    const r = await rerun([FAIL, FAIL]);
    expect(r.result).toEqual({ outcome: "failed", tests: [`${A} > adds`], marked: [] });
    expect(r.commands).toHaveLength(2);
    expect(r.marks).toEqual([]);
  });

  it("does not pass a run that is not shown to have run the files, or that ran out of time", async () => {
    const r = await rerun([{ ok: true, code: 0, output: "nothing ran\n" }, { ...PASS, ok: false, code: null, timedOut: true }]);
    expect(r.result).toEqual({ outcome: "failed", tests: [], marked: [] });
  });

  it("runs nothing over the cap, without a count, or with errors outside any test", async () => {
    for (const output of [failing(51, 100_000), failing(2, 100), ` FAIL  ${A} > adds\n`, `${failing()}     Errors  1 error\n`]) {
      const r = await rerun([PASS], { output });
      expect(r.result.outcome, output).toBe("skipped");
      expect(r.commands).toEqual([]);
    }
  });

  it("takes the failing tests and the counts from the JSON report", async () => {
    const report = {
      numFailedTests: 1, numTotalTests: 500,
      testResults: [{ name: A, status: "failed", assertionResults: [{ fullName: "adds from the report", status: "failed", failureMessages: ["Error: no"] }] }],
    };
    // the output was cut: it holds only the summary
    const r = await rerun([PASS], { output: " Test Files  1 failed (1)\n" }, report);
    expect(r.result).toMatchObject({ outcome: "passed", tests: [`${A} > adds from the report`] });
  });

  it("runs nothing for a command that cannot run single files, and stops when asked", async () => {
    expect((await rerun([PASS], { cmd: "make check" })).result.outcome).toBe("skipped");
    expect((await rerun([{ ...PASS, killed: true }])).result).toEqual({ outcome: "stopped" });
  });

  it("is skipped when no slot comes free, and fails when only the second has none", async () => {
    const none: AloneRun = { ok: false, code: 75, output: "", noSlot: true };
    expect((await rerun([none])).result).toEqual({ outcome: "skipped", why: "no test slot came free" });
    expect((await rerun([FAIL, none])).result.outcome).toBe("failed");
  });
});

describe("the cap", () => {
  it("allows 1% and 50, and not one more", () => {
    expect(overCap({ failed: 10, total: 1000 })).toBeUndefined();
    expect(overCap({ failed: 11, total: 1000 })).toBeDefined();
    expect(overCap({ failed: 50, total: 26_600 })).toBeUndefined();
    expect(overCap({ failed: 51, total: 26_600 })).toBeDefined();
  });

  it("counts failed files too", () => {
    expect(failureCounts(" Test Files  3 failed (9)\n      Tests  900 passed (900)\n", undefined)).toEqual({ failed: 3, total: 900 });
  });
});

describe("allTestSlots", () => {
  it("is the largest number in use, and at least 2", () => {
    expect(allTestSlots([], {})).toBe(2);
    expect(allTestSlots([{ enabled: true, vars: { test_slots: "1" } }, { enabled: true, vars: { test_slots: "4" } }, { enabled: false, vars: { test_slots: "9" } }], {})).toBe(4);
  });
});
