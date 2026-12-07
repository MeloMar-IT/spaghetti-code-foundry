import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTestTimes, runTestTimesView, TEST_TIME_MAX_SECONDS, TEST_TIMES_MAX_BYTES, TEST_TIMES_PROBLEMS } from "../src/server/test-times-view.js";

const entry = (file: string, time = 1, result = "passed", tests = 2) => ({ file, tests, time, result });
const report = (files: unknown, more: Record<string, unknown> = {}) => JSON.stringify({ version: 1, source: "json", at: "2026-01-31T12:00:00.000Z", files, ...more });

describe("parseTestTimes", () => {
  it("gives the 10 slowest, slowest first, with a total over every file (not the file's own total)", () => {
    const files = Array.from({ length: 12 }, (_, i) => entry(`t${i}.test.ts`, i + 0.5));
    const v = parseTestTimes(report(files, { total: { files: 99, tests: 99, time: 99, result: "failed" } }));
    expect(v).toMatchObject({ state: "available", at: "2026-01-31T12:00:00.000Z", source: "json", total: { files: 12, tests: 24, time: 72, result: "passed" } });
    expect(v.slowest.map((e) => e.file)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((i) => `t${i}.test.ts`));
    expect(v).not.toHaveProperty("dropped");
  });

  it("sorts equal times by name and rounds to the millisecond", () => {
    const v = parseTestTimes(report([entry("b", 1.00049), entry("a", 1)]));
    expect(v.slowest.map((e) => [e.file, e.time])).toEqual([["a", 1], ["b", 1]]);
  });

  it("drops and counts badly formed entries", () => {
    const bad = [
      { tests: 1, time: 1, result: "passed" }, entry(""), entry("neg", -1), { ...entry("nan"), time: null }, { ...entry("text"), tests: "2" },
      entry("float", 1, "passed", 1.5), entry("minus", 1, "passed", -1), entry("unsafe", 1, "passed", 2 ** 53), entry("huge", 1e308), entry("odd", 1, "flaky"), null, ["x"],
    ];
    const v = parseTestTimes(report([...bad, entry("good")]));
    expect(v.slowest.map((e) => e.file)).toEqual(["good"]);
    expect(v.dropped).toBe(bad.length);
    expect(v.total?.files).toBe(1);
    // a number too large for JavaScript is read as Infinity
    const inf = parseTestTimes('{"files":[{"file":"a","tests":1,"time":1e999,"result":"passed"},{"file":"b","tests":1,"time":1,"result":"passed"}]}');
    expect(inf).toMatchObject({ dropped: 1, total: { time: 1 } });
  });

  describe("sizes", () => {
    const sized = (file: string, size: unknown, time = 0.1, tests = 2) => ({ ...entry(file, time, "passed", tests), size });
    it("sums files, tests and time per size, and the sizes add up to the total", () => {
      const v = parseTestTimes(report([sized("a", "small", 0.1, 3), sized("b", "medium", 0.2), sized("c", "medium", 0.3), sized("bad", "small", -1)]));
      expect(v.sizes).toEqual({ small: { files: 1, tests: 3, time: 0.1 }, medium: { files: 2, tests: 4, time: 0.5 }, large: { files: 0, tests: 0, time: 0 } });
      const s = Object.values(v.sizes!);
      expect(s.reduce((n, x) => n + x.files, 0)).toBe(v.total?.files);
      expect(s.reduce((n, x) => n + x.tests, 0)).toBe(v.total?.tests);
    });
    it("rounds to the millisecond", () => {
      expect(parseTestTimes(report([sized("a", "large", 1.00049)])).sizes?.large.time).toBe(1);
    });
    it.each([
      ["no size", [entry("a")]],
      ["an unknown size", [sized("a", "huge"), sized("b", "small")]],
      ["a part without size", [entry("a"), sized("b", "small")]],
      ["no files", []],
    ])("leaves sizes out for %s", (_n, files) => {
      const v = parseTestTimes(report(files));
      expect(v).not.toHaveProperty("sizes");
      expect(v.state).toBe("available");
    });
  });

  it("cannot read a report whose totals pass the bounds", () => {
    const manyTests = [entry("a", 1, "passed", Number.MAX_SAFE_INTEGER), entry("b", 1, "passed", 1)];
    const longTime = [entry("a", TEST_TIME_MAX_SECONDS), entry("b", 1)];
    for (const files of [manyTests, longTime]) expect(parseTestTimes(report(files))).toMatchObject({ state: "unreadable", problem: { code: "invalid" }, slowest: [] });
    expect(parseTestTimes(report([entry("a", TEST_TIME_MAX_SECONDS, "passed", Number.MAX_SAFE_INTEGER)])).total).toEqual({ files: 1, tests: Number.MAX_SAFE_INTEGER, time: TEST_TIME_MAX_SECONDS, result: "passed" });
  });

  it("cuts long names and turns control characters into spaces", () => {
    const v = parseTestTimes(report([entry("x".repeat(600), 2), entry("a\nb\u001bc\u009bd", 1)]));
    expect(v.slowest.map((e) => e.file)).toEqual(["x".repeat(500), "a b c d"]);
  });

  it.each([
    [["passed", "failed", "skipped"], "failed"],
    [["skipped", "passed"], "passed"],
    [["skipped", "skipped"], "skipped"],
  ])("keeps the worst result of %j", (results, worst) => {
    expect(parseTestTimes(report(results.map((r, i) => entry(`f${i}`, 1, r)))).total?.result).toBe(worst);
  });

  it.each([
    ["a newer version", report([], { version: 2 }), "version"],
    ["another version", report([], { version: "1" }), "invalid"],
    ["no JSON", "{ secret", "invalid"],
    ["no object", "[]", "invalid"],
    ["files that are no list", report({}), "invalid"],
    ["only bad entries", report([null, entry("")]), "invalid"],
  ] as const)("cannot read %s", (_name, body, code) => {
    expect(parseTestTimes(body)).toEqual({ state: "unreadable", problem: { code, reason: TEST_TIMES_PROBLEMS[code] }, slowest: [] });
  });

  it("accepts an empty list and a missing version, and leaves out a bad time or source", () => {
    const v = parseTestTimes(JSON.stringify({ files: [], at: "soon", source: "other" }));
    expect(v).toEqual({ state: "available", total: { files: 0, tests: 0, time: 0, result: "skipped" }, slowest: [] });
  });
});

describe("runTestTimesView", () => {
  let tmp: string;
  let run: { runId: string; runDir: string; workdir: string; repo: string };
  const target = () => join(run.runDir, "test-times.json");
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tt-view-"));
    run = { runId: "r1", runDir: join(tmp, "runs", "r1"), workdir: join(tmp, "work"), repo: "acme/shop" };
    mkdirSync(run.runDir, { recursive: true });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  const problem = (code: keyof typeof TEST_TIMES_PROBLEMS) => ({ runId: "r1", state: "unreadable", problem: { code, reason: TEST_TIMES_PROBLEMS[code] }, slowest: [] });

  it("is absent without a run folder or a file", () => {
    for (const s of [run, { ...run, runDir: "" }]) expect(runTestTimesView(s, true)).toEqual({ runId: "r1", state: "absent", slowest: [] });
  });

  it("reads only a plain file, and never names a folder in a problem", () => {
    mkdirSync(target());
    expect(runTestTimesView(run, true)).toEqual(problem("not-a-file"));
    rmSync(target(), { recursive: true });
    writeFileSync(join(tmp, "elsewhere.json"), report([entry("a")]));
    symlinkSync(join(tmp, "elsewhere.json"), target());
    const link = runTestTimesView(run, true);
    expect(link).toEqual(problem("not-a-file"));
    expect(JSON.stringify(link)).not.toContain(tmp);
  });

  it("does not read a file over the size cap", () => {
    writeFileSync(target(), "");
    truncateSync(target(), TEST_TIMES_MAX_BYTES + 1);
    expect(runTestTimesView(run, true)).toEqual(problem("too-large"));
  });

  it("hides the server folders of a name from a user, also in a name that is cut", () => {
    const inRun = join(run.runDir, "a.test.ts");
    const long = `${"x".repeat(495)}${run.workdir}/b.test.ts`;
    writeFileSync(target(), report([entry(inRun, 2), entry(long, 1)]));
    expect(runTestTimesView(run, true).slowest[0]!.file).toBe(inRun);
    const user = runTestTimesView(run, false);
    expect(user.state).toBe("available");
    expect(JSON.stringify(user)).not.toContain(tmp.slice(0, 5));
    expect(user.slowest[0]!.file).toContain("a.test.ts");
  });
});
