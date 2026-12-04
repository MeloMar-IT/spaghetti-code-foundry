import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs tool without types
import { budgetOf, capOf, changedTestFiles, limitOf, namesTarget, reasonIn, reportTime, testingNote, testTarget, verdictLine } from "../tools/test-budget.mjs";

it("stops at the budget's own limit, or at the step's time when that comes first", () => {
  expect(capOf(20, 3000)).toEqual({ limit: 60, byDeadline: false });
  expect(capOf(3600, 3000)).toEqual({ limit: 3000, byDeadline: true });
  expect(capOf(3600, 20000)).toEqual({ limit: 10800, byDeadline: false });
});

it("matches a JS report entry only with the exact file, never a file that a filter also runs", () => {
  expect(namesTarget("tests/a.test.ts", "file", "tests/a.test.ts")).toBe(true);
  expect(namesTarget("tests/extra.test.ts", "file", "tests/a.test.ts")).toBe(false);
  expect(namesTarget("old/tests/a.test.ts", "file", "tests/a.test.ts")).toBe(false);
  expect(namesTarget("tests/test_a.py", "python", "tests/test_a.py")).toBe(true);
  expect(namesTarget("tests.test_a.TestX", "python", "tests/test_a.py")).toBe(true);
});

describe("testTarget", () => {
  it("knows test files of each runner", () => {
    for (const f of ["tests/a.test.ts", "src/x.spec.jsx", "src/__tests__/b.ts"]) expect(testTarget(f)).toEqual({ kind: "file", target: f });
    for (const f of ["tests/test_a.py", "pkg/a_test.py"]) expect(testTarget(f)).toEqual({ kind: "python", target: f });
    expect(testTarget("pkg/x/a_test.go")).toEqual({ kind: "go", target: "./pkg/x" });
    expect(testTarget("a_test.go")).toEqual({ kind: "go", target: "." });
    expect(testTarget("app/src/test/java/com/acme/FooTest.java")).toEqual({ kind: "java", target: "com.acme.FooTest" });
    expect(testTarget("src/test/kotlin/com/acme/FooIT.kt")).toEqual({ kind: "java", target: "com.acme.FooIT" });
    for (const f of ["src/a.ts", "README.md", "src/test/java/com/acme/Helper.java"]) expect(testTarget(f), f).toBeUndefined();
  });

  it("keeps the order and removes duplicates", () => {
    expect(changedTestFiles(["b.test.ts", "a.ts", "a.test.ts", "b.test.ts"])).toEqual(["b.test.ts", "a.test.ts"]);
  });
});

it("reads the budget and sets the limit", () => {
  expect(budgetOf("")).toEqual({ seconds: 20 });
  expect(budgetOf("0")).toEqual({ seconds: 0 });
  expect(budgetOf("30")).toEqual({ seconds: 30 });
  for (const bad of ["abc", "-1", "99999"]) expect(budgetOf(bad)).toMatchObject({ seconds: 20, note: expect.any(String) });
  expect(limitOf(20)).toBe(60);
  expect(limitOf(40)).toBe(120);
});

describe("reasonIn", () => {
  it("takes a comment line", () => {
    expect(reasonIn("a();\n  // test-budget: starts a real git server\n")).toBe("starts a real git server");
    expect(reasonIn("/**\n * test-budget: big\n */\n")).toBe("big");
    expect(reasonIn("/* test-budget: one line */\n")).toBe("one line");
    expect(reasonIn("x = 1\n# test-budget: a database\n", "test_a.py")).toBe("a database");
    expect(reasonIn("const re = /[\"'`]/;\n// test-budget: after a regex\n")).toBe("after a regex");
    expect(reasonIn("// test-budget: a\u0007b" + "x".repeat(300))).toHaveLength(200);
  });

  it("does not take strings, fixtures, trailing or empty comments", () => {
    for (const text of [
      'const s = "// test-budget: no";',
      "const fixture = `\n// test-budget: no\n`;",
      "const t = `${a ? `x` : 1}\n// test-budget: no\n`;",
      "run(); // test-budget: no",
      "// test-budget:   \n",
      "// this mentions test-budget: no",
    ]) expect(reasonIn(text), text).toBeUndefined();
    expect(reasonIn('S = """\n# test-budget: no\n"""\n', "test_a.py")).toBeUndefined();
  });
});

it("writes one line per result, and says which are over", () => {
  const line = (r: object) => verdictLine(20, { file: "a.test.ts", ...r });
  expect(line({ seconds: 31.24 })).toEqual({ over: true, line: "OVER  a.test.ts  31.2 s (budget 20 s) — no test-budget: reason in the file" });
  expect(line({ seconds: 31, reason: "why" }).line).toContain("reason in the file: why");
  expect(line({ seconds: 2 })).toEqual({ over: false, line: "ok    a.test.ts  2 s" });
  expect(line({ stopped: 60 })).toMatchObject({ over: true, line: expect.stringContaining("stopped at 60 s") });
  expect(line({ failed: true })).toMatchObject({ over: false, line: expect.stringContaining("failed when run alone") });
  expect(line({ unmeasured: "no slot" }).line).toBe("a.test.ts  not measured: no slot");
});

it("puts the template, which has no four backticks, into a collapsed note", () => {
  const template = readFileSync("tools/templates/TESTING.md", "utf8");
  expect(template).not.toContain("````");
  const note = testingNote(template);
  expect(note).toContain("<details>");
  expect(note).toContain("## Time budget");
  expect(note).toContain("propose_testing_doc: no");
});

describe("reportTime", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "test-budget-"));
    mkdirSync(join(root, "run"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const junit = (suites: [string, number][]) => `<testsuites>${suites.map(([n, t]) => `<testsuite name="${n}" tests="1" time="${t}"><testcase name="x"/></testsuite>`).join("")}</testsuites>`;
  const write = (name: string, text: string, at: number) => {
    writeFileSync(join(root, name), text);
    utimesSync(join(root, name), at, at);
  };
  const time = (target: string) => reportTime(join(root, "marker"), join(root, "run"), "java", target, root);

  it("counts only a report written after the run started, and only the target in it", () => {
    write("TEST-old.xml", junit([["a.FooTest", 90]]), 1000);
    write("marker", "", 1000.5);
    expect(time("a.FooTest")).toBeUndefined();
    write("TEST-new.xml", junit([["a.FooTest", 3], ["a.BarTest", 50]]), 1001);
    expect(time("a.FooTest")).toBe(3);
    expect(time("a.OtherTest")).toBeUndefined();
    // The next file's run: the report of the one before is old now.
    write("marker", "", 1002);
    expect(time("a.FooTest")).toBeUndefined();
  });
});
