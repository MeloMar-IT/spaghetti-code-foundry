import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flakyReport, withLoadSensitive } from "../src/ops/flaky.js";
import { opsCommand } from "../src/ops/cli.js";
import {
  diagnose, fileTimes, filesToCheck, fullRunCommand, markLoadSensitive, MAX_RECORDS, observeRun, readLoadSensitive, readTestRuns,
  recordTestRun, slowRun, watchedRun, workingMs, type DiagnoseOptions, type RunRecord,
} from "../src/self-tests.js";
import { failedFileCount, failingFiles, failureLines, hasUnhandledErrors, hung, lastAttempt, safeTestFile } from "../src/self-update-tests.js";

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";
/** What vitest prints for a run in which these files fail. */
const failing = (files: string[], count = files.length, extra = "") =>
  `${files.map((f) => ` FAIL  ${f} > suite > adds numbers\nAssertionError: expected 1 to be 2\n\n⎯⎯⎯[1/1]⎯\n`).join("")}\n Test Files  ${count} failed | 3 passed (${count + 3})\n      Tests  ${count} failed (9)\n${extra}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "self-tests-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the output parsers", () => {
  it("takes only safe test file names", () => {
    expect(safeTestFile("tests/a-b_c.test.ts")).toBe(true);
    for (const bad of ["/etc/a.test.ts", "../a.test.ts", "tests/../a.test.ts", "-u.test.ts", "a;rm.test.ts", "a$(x).test.ts", "a b.test.ts", "a.ts", 3]) expect(safeTestFile(bad), String(bad)).toBe(false);
  });

  it("reads the failing files, also one that did not load, once each", () => {
    expect(failingFiles(` FAIL  ${A} > one\n FAIL  ${A} > two\n FAIL  ${B} [ ${B} ]\n FAIL  ../x.test.ts > no\n \x1b[41m FAIL \x1b[0m c.spec.js > three\n`)).toEqual([A, B, "c.spec.js"]);
  });

  it("reads a failing file behind a project label, coloured or not", () => {
    // the first line is as vitest prints it with colour (CI=1); without colour the label is |main|
    const coloured = `\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m \u001b[30m\u001b[45m main \u001b[49m\u001b[39m ${A}\u001b[2m > \u001b[22madds numbers`;
    expect(failingFiles(`${coloured}\n FAIL  |alone| ${B} [ ${B} ]\n`)).toEqual([A, B]);
    expect(failureLines(`${coloured}\nAssertionError: expected 1 to be 2\n`, A)).toEqual([`FAIL   main  ${A} > adds numbers`, "AssertionError: expected 1 to be 2"]);
  });

  it("reads the count of failed files and unhandled errors", () => {
    expect(failedFileCount(failing([A], 2))).toBe(2);
    expect(failedFileCount(" Test Files  4 passed (4)\n")).toBeUndefined();
    expect(hasUnhandledErrors("     Errors  1 error\n")).toBe(true);
    expect(hasUnhandledErrors("     Errors  2 errors\n")).toBe(true);
    expect(hasUnhandledErrors(failing([A]))).toBe(false);
  });

  it("keeps the failure lines of one file", () => {
    expect(failureLines(failing([A, B]), B)).toEqual([`FAIL  ${B} > suite > adds numbers`, "AssertionError: expected 1 to be 2"]);
  });

  it("cuts the output to the last attempt and drops start marks", () => {
    const mark = "scf-tests-start-0123456789abcdef";
    expect(lastAttempt(`old FAIL\n\ntest-silence: no output for 20 min — the tests were stopped and run once more\n${mark}\nnew\n`)).toBe("new\n");
    expect(lastAttempt("only\n")).toBe("only\n");
    expect(hung("x\ntest-silence: stopped — no output for 20 min, twice\n")).toBe(true);
    expect(hung("x\ntest-silence: no output for 20 min — the tests were stopped and run once more\n")).toBe(false);
  });

  it("reads the slowest files from the lines vitest prints", () => {
    const out = ` ✓ ${A} (4 tests) 12ms\n \x1b[33m❯\x1b[0m ${B} (3 tests | 1 failed) 1.5s\n ✓ tests/c.test.ts (1 test) 900ms\n ✓ ../d.test.ts (1 test) 99999ms\n   ✓ suite > a slow test 500ms\n`;
    expect(fileTimes(out)).toEqual([{ file: B, ms: 1500 }, { file: "tests/c.test.ts", ms: 900 }, { file: A, ms: 12 }]);
    expect(fileTimes(out, 1)).toHaveLength(1);
  });

  it("reads the file times also when vitest prints the project as a label", () => {
    const out = [
      " \x1b[32m✓\x1b[39m \x1b[30m\x1b[46m main \x1b[49m\x1b[39m tests/a.test.ts \x1b[2m(4 tests)\x1b[22m\x1b[32m 12\x1b[2mms\x1b[22m\x1b[39m",
      " ✓ |main| tests/b.test.ts (3 tests) 1500ms",
      " ✓  alone  tests/index-scale.test.ts (2 tests) 900ms",
      " ×  main  tests/c.test.ts (2 tests | 1 failed) 300ms",
      " ✓  main  ../d.test.ts (1 test) 99999ms",
    ].join("\n");
    const r = fileTimes(out);
    expect(r).toEqual([
      { file: "tests/b.test.ts", ms: 1500 }, { file: "tests/index-scale.test.ts", ms: 900 },
      { file: "tests/c.test.ts", ms: 300 }, { file: "tests/a.test.ts", ms: 12 },
    ]);
    expect(r.some((e) => e.file === "main" || e.file === "alone")).toBe(false);
  });

  it("is not fooled by a long line", () => {
    expect(fileTimes(" ✓ " + "ab  ".repeat(50_000))).toEqual([]);
  });
});

const NOW = new Date("2026-03-10T12:00:00Z");
const record = (minutesAgo: number, minutes: number, cmd = "npm test"): RunRecord => ({
  at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(), commit: "a".repeat(40), cmd, ms: minutes * 60_000, ok: true, slowest: [{ file: A, ms: 1000 }],
});
const earlier = (n: number, minutes = 10, from = 1000) => Array.from({ length: n }, (_, i) => record(from - i, minutes));

describe("the records", () => {
  it("keeps the newest 300, and reads broken ones as nothing", () => {
    const runs = join(dir, "test-runs");
    mkdirSync(runs);
    for (let i = 0; i < MAX_RECORDS; i++) writeFileSync(join(runs, `2020-01-01T00-00-00-000Z-${String(i).padStart(4, "0")}.json`), "{broken");
    expect(readTestRuns(dir)).toEqual([]);
    recordTestRun(dir, record(1, 10));
    recordTestRun(dir, record(2, 11));
    expect(readdirSync(runs)).toHaveLength(MAX_RECORDS);
    expect(readTestRuns(dir).map((r) => r.ms)).toEqual([11 * 60_000, 10 * 60_000]);
    expect(readTestRuns(join(dir, "nothing"))).toEqual([]);
  });

  it("keeps one mark per file, counting the sightings", () => {
    const seen = { file: A, tests: [`${A} > one`], lines: ["boom"], commit: "", at: "2026-03-01T00:00:00.000Z" };
    markLoadSensitive(dir, seen);
    markLoadSensitive(dir, { ...seen, tests: [], lines: [], at: "2026-03-02T00:00:00.000Z" });
    expect(readLoadSensitive(dir)).toEqual([{ ...seen, first: seen.at, last: "2026-03-02T00:00:00.000Z", times: 2, at: undefined }].map(({ at: _, ...m }) => m));
    writeFileSync(join(dir, "flaky", "load-sensitive", "bad.json"), JSON.stringify({ file: "../x.test.ts" }));
    expect(readLoadSensitive(dir)).toHaveLength(1);
  });

  it("lists the marks in the flaky report, also without other suspects, and replaces an old list", () => {
    expect(flakyReport([], 0, 7)).not.toContain("Load-sensitive");
    markLoadSensitive(dir, { file: A, tests: [], lines: [], commit: "", at: NOW.toISOString() });
    const text = flakyReport([], 0, 7, {}, readLoadSensitive(dir));
    expect(text).toContain("None found.");
    expect(text).toContain(`| ${A} | 1 | 2026-03-10 | 2026-03-10 |`);
    expect(withLoadSensitive(text, readLoadSensitive(dir))).toBe(text);
    expect(withLoadSensitive(text, [])).not.toContain("Load-sensitive");
  });

  it("`scf flaky report` shows a mark before the first check", async () => {
    const home = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = dir;
    try {
      markLoadSensitive(dir, { file: A, tests: [], lines: [], commit: "", at: NOW.toISOString() });
      const out: string[] = [];
      await opsCommand("flaky", ["report"], "cli", (t) => out.push(t));
      expect(out.join("\n")).toContain(A);
    } finally {
      process.env.FACTORY_HOME = home;
    }
  });
});

describe("a slow run", () => {
  it("is more than twice the median of the runs before it", () => {
    expect(slowRun([...earlier(5), record(1, 20)], NOW)).toBeUndefined();
    expect(slowRun([...earlier(5), record(1, 20.01)], NOW)).toMatchObject({ medianMs: 600_000, earlier: 5 });
  });

  it("needs 5 earlier runs of the same command", () => {
    expect(slowRun([...earlier(4), record(1, 25)], NOW)).toBeUndefined();
    expect(slowRun([...earlier(5), record(1, 25, "npm ci && npm test")], NOW)).toBeUndefined();
  });

  it("looks at the 20 runs before it only", () => {
    // 30 quick runs, then 20 of 10 minutes, all more than 7 days old: only the last run can be reported
    const runs = [...earlier(30, 1, 40_000), ...earlier(20, 10, 20_000), record(1, 15)];
    expect(slowRun(runs, NOW)).toBeUndefined();
  });

  it("stays after a normal run, for 7 days", () => {
    const runs = [...earlier(5), record(10, 25), record(1, 10)];
    expect(slowRun(runs, NOW)?.run.ms).toBe(25 * 60_000);
    expect(slowRun(runs, new Date(NOW.getTime() + 8 * 86_400_000))).toBeUndefined();
  });

  it("does not count the waits and pauses", () => {
    mkdirSync(join(dir, "waits"));
    const began = Date.now() - 10_000;
    writeFileSync(join(dir, "waits", `${began}-1.done`), "");
    // the wait lasted from `began` until the file was last touched: now
    expect(workingMs(join(dir, "waits"), began, began + 12_000)).toBeLessThan(2500);
    expect(workingMs(join(dir, "none"), began, began + 12_000)).toBe(12_000);
  });
});

describe("which runs count", () => {
  const flow = (cmd: string) => ["/f/tools/test-slot", "/d/test-slots", "sh", "-c", cmd];
  const update = (...cmd: string[]) => ["node", "/f/tools/test-slot", "/d/test-slots", "sh", "-c", 'echo scf-tests-start-0123456789abcdef; exec "$@"', "sh", ...cmd];

  it("knows the full command in both forms", () => {
    for (const cmd of ["npm test", "npm ci && npm test", "npm run build && npm test", "npm ci --no-audit && npm run build --silent && npm test"]) {
      expect(fullRunCommand(flow(cmd)), cmd).toEqual({ slotsDir: "/d/test-slots", cmd });
    }
    expect(fullRunCommand(update("npm", "test"))).toEqual({ slotsDir: "/d/test-slots", cmd: "npm test" });
  });

  it("leaves quick tests and other commands out", () => {
    for (const cmd of ["npx vitest run --changed", "npm test -- tests/a.test.ts", "npm run build && npx vitest run --changed", "cd x && npm test", "npm test || true"]) expect(fullRunCommand(flow(cmd)), cmd).toBeUndefined();
    expect(fullRunCommand(update("sh", "test.sh"))).toBeUndefined();
    expect(fullRunCommand(["sh", "-c", "npm test"])).toBeUndefined();
  });

  it("leaves another package out", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "someone-else" }));
    expect(watchedRun(flow("npm test"), dir)).toBeUndefined();
    expect(watchedRun(flow("npm test"), process.cwd())).toBeDefined();
  });
});

describe("diagnose", () => {
  const run = async (files: string[], results: Record<string, boolean>, over: Partial<DiagnoseOptions> = {}) => {
    const ran: string[] = [];
    const d = await diagnose({ output: failing(files), data: dir, commit: "", stopped: () => false, redact: (s) => s, run: async (f) => (ran.push(f), { ok: results[f] ?? true }), ...over });
    return { ...d, ran };
  };
  const marked = () => readLoadSensitive(dir).map((m) => m.file);

  it("runs an unmarked file twice, marks it, and runs a marked one once", async () => {
    expect(await run([A], {})).toEqual({ outcome: "passed", marked: [A], ran: [A, A] });
    expect(readLoadSensitive(dir)[0]).toMatchObject({ times: 1, tests: [`${A} > suite > adds numbers`], lines: [`FAIL  ${A} > suite > adds numbers`, "AssertionError: expected 1 to be 2"] });
    expect(await run([A], {})).toEqual({ outcome: "passed", marked: [A], ran: [A] });
    expect(readLoadSensitive(dir)[0]?.times).toBe(2);
  });

  it("asks for two passes again when the mark is old", async () => {
    markLoadSensitive(dir, { file: A, tests: [], lines: [], commit: "", at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    expect((await run([A], {})).ran).toEqual([A, A]);
  });

  it("fails and marks nothing when the second alone run fails", async () => {
    let n = 0;
    expect(await run([A], {}, { run: async () => ({ ok: ++n === 1 }) })).toMatchObject({ outcome: "failed", marked: [] });
    expect(marked()).toEqual([]);
  });

  it.each([[[A, B]], [[B, A]]])("judges each file on its own, in the order %j", async (files) => {
    const r = await run(files, { [A]: false });
    expect(r.outcome).toBe("failed");
    expect(r.ran.filter((f) => f === A)).toHaveLength(1);
    expect(r.ran.filter((f) => f === B)).toHaveLength(2);
    expect(marked()).toEqual([B]);
  });

  it("redacts the text before it is saved, and survives a redaction that fails", async () => {
    await run([A], {}, { redact: (s) => s.replaceAll("adds numbers", "<hidden>") });
    expect(JSON.stringify(readLoadSensitive(dir))).not.toContain("adds numbers");
    await run([B], {}, { redact: () => { throw new Error("no"); } });
    expect(readLoadSensitive(dir).find((m) => m.file === B)).toMatchObject({ tests: [B], lines: [] });
  });

  const six = Array.from({ length: 6 }, (_, i) => `tests/f${i}.test.ts`);
  it.each([
    ["more than 5 files", failing(six)],
    ["a count that does not match", failing([A], 2)],
    ["an unsafe file name", failing([A, "../x.test.ts"])],
    ["no summary", ` FAIL  ${A} > x\n`],
    ["unhandled errors", failing([A], 1, "     Errors  1 error\n")],
    ["a run the watchdog stopped", failing([A], 1, "test-silence: stopped — no output for 20 min, twice\n")],
    ["no failing file", " Test Files  4 passed (4)\n"],
  ])("runs nothing alone with %s", async (_what, output) => {
    expect(filesToCheck(output)).toEqual([]);
    expect(await run([], {}, { output })).toEqual({ outcome: "failed", marked: [], ran: [] });
  });

  it.each([1, 2])("stops during alone run %i without a mark", async (at) => {
    let stopped = false;
    let n = 0;
    const r = await run([A, B], {}, { stopped: () => stopped, run: async () => { if (++n === at) stopped = true; return { ok: true }; } });
    expect(r).toMatchObject({ outcome: "stopped", marked: [] });
    expect(n).toBe(at);
    expect(marked()).toEqual([]);
  });

  it("counts a killed run as stopped", async () => {
    expect(await run([A], {}, { run: async () => ({ ok: false, killed: true }) })).toMatchObject({ outcome: "stopped" });
  });

  it("does not run a file that is not eligible, and does not pass", async () => {
    const r = await run([A, B], {}, { eligible: (f) => f === B });
    expect(r).toMatchObject({ outcome: "failed", marked: [B], ran: [B, B] });
  });
});

describe("observeRun", () => {
  const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: join(dir, "repo"), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const setup = () => {
    mkdirSync(join(dir, "repo", "tests"), { recursive: true });
    mkdirSync(join(dir, "data", "test-slots"), { recursive: true });
    g("init", "-b", "main");
    for (const f of [A, B]) writeFileSync(join(dir, "repo", f), "v1\n");
    g("add", "-A");
    g("commit", "-m", "v1");
    g("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  const observe = async (over: Partial<Parameters<typeof observeRun>[0]> = {}) => {
    const ran: string[] = [];
    await observeRun({
      watched: { slotsDir: join(dir, "data", "test-slots"), cmd: "npm test" }, cwd: join(dir, "repo"), output: failing([A]), ms: 1234, code: 1, diagnose: true,
      stopped: () => false, run: async (f) => (ran.push(f), { ok: true }), ...over,
    });
    return { ran, runs: readTestRuns(join(dir, "data")), marks: readLoadSensitive(join(dir, "data")).map((m) => m.file) };
  };

  it("records the run next to the slots folder and diagnoses a failure", async () => {
    setup();
    const r = await observe();
    expect(r.runs).toMatchObject([{ cmd: "npm test", ms: 1234, ok: false, commit: g("rev-parse", "HEAD") }]);
    expect(r.marks).toEqual([A]);
  });

  it.each([{ code: 75 }, { code: 124 },{ code: 143 }, { output: "npm ERR! build failed\n" }])("records nothing for a run that was cut off or never started: %j", async (over) => {
    setup();
    expect(await observe(over)).toEqual({ ran: [], runs: [], marks: [] });
  });

  it("records but does not diagnose when told not to, or when the tree is not clean", async () => {
    setup();
    expect((await observe({ diagnose: false })).ran).toEqual([]);
    writeFileSync(join(dir, "repo", "new.txt"), "x");
    const r = await observe();
    expect(r.ran).toEqual([]);
    expect(r.runs).toHaveLength(2);
  });

  it("leaves out a test file that differs from origin/main", async () => {
    setup();
    writeFileSync(join(dir, "repo", A), "v2\n");
    writeFileSync(join(dir, "repo", "tests/new.test.ts"), "v1\n");
    g("add", "-A");
    g("commit", "-m", "v2");
    const r = await observe({ output: failing([A, B, "tests/new.test.ts"]) });
    expect(r.ran).toEqual([B, B]);
    expect(r.marks).toEqual([B]);
  });
});
