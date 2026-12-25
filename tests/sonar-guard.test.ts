import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { checkSonarFix, guardReport, isTestFile, parseDiff, SKIP_PATTERN, SONAR_GUARD_REASONS as R, TEST_PATTERN } from "../src/sonar-guard.js";

// Skip markers are written in pieces: the factory's own guard step reads added lines.
const SKIPPED = ["it.sk" + "ip('x', f)", "@Dis" + "abled", "@Ig" + "nore", "@pytest" + ".mark.skip", "x" + "it('x', f)", "t" + ".Skip(\"x\")"];

/** A one-hunk diff of one file. Each line starts with " ", "+" or "-". */
function diff(path: string, lines: string[], o: { from?: string; created?: boolean; deleted?: boolean } = {}): string {
  const from = o.from ?? path;
  const olds = lines.filter((l) => !l.startsWith("+")).length;
  const news = lines.filter((l) => !l.startsWith("-")).length;
  return [
    `diff --git a/${from} b/${path}`,
    ...(o.created ? ["new file mode 100644"] : []),
    ...(o.deleted ? ["deleted file mode 100644"] : []),
    ...(o.from ? ["similarity index 90%", `rename from ${from}`, `rename to ${path}`] : []),
    ...(lines.length
      ? [`--- ${o.created ? "/dev/null" : `a/${from}`}`, `+++ ${o.deleted ? "/dev/null" : `b/${path}`}`, `@@ -${olds ? 1 : 0},${olds} +${news ? 1 : 0},${news} @@`, ...lines]
      : []),
    "",
  ].join("\n");
}

const check = (text: string) => checkSonarFix(parseDiff(text));
const reasons = (text: string) => check(text).map((p) => p.reason);
const added = (path: string, ...lines: string[]) => reasons(diff(path, lines.map((l) => `+${l}`)));

describe("the diff", () => {
  it("numbers the lines of both sides and does not take content for a header", () => {
    const [file] = parseDiff(diff("a.sql", [" one", "--- two", "+++ three", " four"]));
    expect(file).toMatchObject({ oldPath: "a.sql", newPath: "a.sql" });
    expect(file!.lines).toEqual([
      { kind: " ", text: "one", oldLine: 1, newLine: 1 },
      { kind: "-", text: "-- two", oldLine: 2 },
      { kind: "+", text: "++ three", newLine: 2 },
      { kind: " ", text: "four", oldLine: 3, newLine: 3 },
    ]);
  });

  it("reads new, deleted, renamed, empty and quoted files", () => {
    const text = diff("n.ts", ["+x"], { created: true }) + diff("d.ts", ["-x"], { deleted: true }) + diff("b.ts", [], { from: "a.ts" })
      + "diff --git a/my empty b/my empty\nnew file mode 100644\n"
      + 'diff --git "a/t\\tab.ts" "b/t\\tab.ts"\nnew file mode 100644\n';
    expect(parseDiff(text).map((f) => [f.oldPath, f.newPath])).toEqual([
      [undefined, "n.ts"], ["d.ts", undefined], ["a.ts", "b.ts"], [undefined, "my empty"], [undefined, "t\tab.ts"],
    ]);
  });

  it("passes an empty diff and a diff that only changes code", () => {
    expect(guardReport(check(""), 0)).toBe("SONAR GUARD: ok (0 files changed)");
    expect(check(diff("src/a.ts", [" const a = 1;", "-const b = a == 2;", "+const b = a === 2;"]))).toEqual([]);
  });
});

describe("comments that hide a finding", () => {
  it.each([
    ["a.ts", "run(); // NOSONAR"],
    ["a.ts", "/* eslint-disable */"],
    ["a.ts", "// eslint-disable-next-line no-eval"],
    ["a.ts", "x(); // eslint-disable-line"],
    ["a.ts", "// @ts-ignore"],
    ["a.ts", "// @ts-expect-error: no"],
    ["a.ts", "// @ts-nocheck"],
    ["a.ts", "// sonar-ignore"],
    ["a.py", "import os  # noqa"],
    ["a.py", "x = 1  #noqa: E501"],
    ["A.java", '@SuppressWarnings("java:S1234")'],
    ["A.java", '@SuppressWarnings({"unused", "squid:S00112"})'],
    ["A.kt", '@Suppress("kotlin:S100")'],
    ["a.xml", "<!-- NOSONAR -->"],
    ["a.ts", "const a = 'open // NOSONAR"],
    ["db/a.sql", "select 1; -- NOSONAR"],
  ])("refuses in %s: %s", (path, line) => {
    expect(added(path, line)).toEqual([R.hides]);
  });

  it.each([
    ["a.ts", 'const label = "NOSONAR";'],
    ["a.ts", 'const url = "https://example.invalid/NOSONAR"; run();'],
    ["a.py", 'help = "# noqa"'],
    ["A.java", '@SuppressWarnings("unchecked")'],
    ["A.java", '@SuppressWarnings("all") String s = "java:S1";'],
    ["docs/a.md", "Never add // NOSONAR."],
    ["db/a.sql", "select '-- NOSONAR' from t;"],
  ])("passes in %s: %s", (path, line) => {
    expect(added(path, line)).toEqual([]);
  });

  it("passes a removed comment", () => {
    expect(reasons(diff("a.ts", ["-run(); // NOSONAR", "+run();"]))).toEqual([]);
  });

  it("reads an annotation over several lines, new or with a new key", () => {
    expect(check(diff("A.java", ["+@SuppressWarnings({", '+  "java:S1234"', "+})"]))).toEqual([{ reason: R.hides, file: "A.java", line: 1 }]);
    expect(check(diff("A.java", [" @SuppressWarnings({", '   "unused",', '+  "java:S1234"', " })"]))).toEqual([{ reason: R.hides, file: "A.java", line: 3 }]);
    expect(reasons(diff("A.java", [' @SuppressWarnings("java:S1")', "+int a;"]))).toEqual([]);
  });

  it("reads a template literal over several lines as a string, not as code", () => {
    expect(reasons(diff("a.ts", ["+const s = `", "+NOSONAR and expect(true).toBe(true)", "+`;"]))).toEqual([]);
    expect(check(diff("a.ts", ["+const s = `", "+`; expect(true).toBe(true);"]))).toEqual([{ reason: R.alwaysPasses, file: "a.ts", line: 2 }]);
  });

  it("sees a word inside a block comment that was already open", () => {
    expect(reasons(diff("a.ts", [" /*", "+   eslint-disable", "  */"]))).toEqual([R.hides]);
  });
});

describe("the scanner's settings", () => {
  it.each(["sonar-project.properties", "sub/.sonarcloud.properties"])("refuses any change to %s", (path) => {
    expect(reasons(diff(path, ["-a=1", "+a=2"]))).toEqual([R.settings]);
    expect(reasons(diff(path, ["-a=1"], { deleted: true }))).toEqual([R.settings]);
    expect(reasons(diff("old.txt", [], { from: path }))).toEqual([R.settings]);
  });

  it.each([
    ["package.json", ["   {", '+    "sonar.exclusions": "**",', "   }"]],
    ["pom.xml", ["+<sonar.skip>true</sonar.skip>"]],
    ["pom.xml", ["+<sonar.exclusions/>"]],
    ["build.gradle", ['+property "sonar.exclusions", "**"']],
    ["build.gradle.kts", ['-property("sonar.sources", "src")']],
    ["pom.xml", ["   <sonar.exclusions>", "     a/**,", "-    b/**", "+    c/**", "   </sonar.exclusions>"]],
    ["package.json", ['   "sonar.exclusions": [', '-    "a"', '+    "b"', "   ],"]],
    ["build.gradle", [' property "sonar.exclusions",', "-    'a'", "+    '**'"]],
    ["build.gradle.kts", [' property("sonar.exclusions", listOf(', '-    "a"', '+    "**"', " ))"]],
  ])("refuses a changed setting in %s", (path, lines) => {
    expect(reasons(diff(path, lines))).toEqual([R.settings]);
  });

  it.each([
    ["package.json", ['   "sonar.projectKey": "a",', '-  "version": "1",', '+  "version": "2",']],
    ["package.json", ['   "sonar.exclusions": [', '     "a"', "   ],", '-  "name": "x"', '+  "name": "y"']],
    ["package.json", ['-  "sonar.projectKey": "a"', '+  "sonar.projectKey": "a",', '+  "private": true']],
    ["pom.xml", [" <sonar.exclusions>", "   a/**", " </sonar.exclusions>", "-<version>1</version>", "+<version>2</version>"]],
    ["build.gradle", ['-id "org.sonarqube" version "4"', '+id "org.sonarqube" version "5"']],
    ["build.gradle", [' property "sonar.sources", "src"', "-version = '1'", "+version = '2'"]],
  ])("passes another edit in %s", (path, lines) => {
    expect(reasons(diff(path, lines))).toEqual([]);
  });
});

describe("test files", () => {
  it("knows test files by their name", () => {
    for (const f of ["a.test.ts", "a.spec.js", "x_test.go", "test_x.py", "x_test.py", "FooTest.java", "FooIT.kt", "FooSpec.scala"]) expect(isTestFile(`tests/${f}`), f).toBe(true);
    for (const f of ["a.ts", "data.json", "Latest.ts", "testing.py"]) expect(isTestFile(`tests/${f}`), f).toBe(false);
  });

  it.each(["tests/a.test.ts", "src/test/java/FooTest.java", "test_x.py"])("refuses the deletion of %s", (path) => {
    expect(check(diff(path, ["-x"], { deleted: true }))).toEqual([{ reason: R.deletesTest, file: path }]);
  });

  it.each(["tests/a.ts", "tests/a.spec.ts", "src/a.test.ts"])("refuses a rename of tests/a.test.ts to %s", (to) => {
    expect(check(diff(to, [], { from: "tests/a.test.ts" }))).toEqual([{ reason: R.deletesTest, file: "tests/a.test.ts", detail: `renamed to ${to}` }]);
  });

  it("passes a rename that stays a test, and the deletion of a fixture", () => {
    expect(reasons(diff("tests/b.test.ts", [], { from: "tests/a.test.ts" }))).toEqual([]);
    expect(reasons(diff("tests/sub/b.test.ts", [" a", "-b", "+c"], { from: "tests/a.test.ts" }))).toEqual([]);
    expect(reasons(diff("tests/fixtures/data.json", ["-{}"], { deleted: true }))).toEqual([]);
  });
});

describe("removed and skipped tests", () => {
  it("refuses more removed than added tests, over the whole diff", () => {
    const text = diff("a.test.ts", ['-it("a", f)', '-test("b", f)']) + diff("b.test.ts", ['+it("c", f)']);
    expect(check(text)).toEqual([{ reason: R.removesTests, file: "a.test.ts", detail: "2 removed, 1 added" }]);
    expect(reasons(diff("a.test.ts", ['-it("a", f)', '+it("b", f)']))).toEqual([]);
  });

  it.each(SKIPPED)("refuses an added %s", (line) => {
    expect(added("a.test.ts", line)).toEqual([R.skips]);
    expect(reasons(diff("a.test.ts", [`-${line}`, "+run();"]))).toEqual([]);
  });

  it("uses the patterns of the guard step of issue-gitflow", () => {
    const flow = parseYaml(readFileSync("flows/issue-gitflow.yaml", "utf8")) as { steps: { id: string; run?: string }[] };
    expect(flow.steps.find((s) => s.id === "guard")?.run).toContain("change-guard.sh");
    const run = readFileSync("tools/change-guard.sh", "utf8").replaceAll("''", "");
    expect(run).toContain(`grep -E '${SKIP_PATTERN.source}'`);
    expect(run).toContain(`pat='${TEST_PATTERN.source}'`);
  });
});

describe("assertions that always pass", () => {
  it.each([
    ["a.ts", "expect(true).toBe(true);"],
    ["a.ts", 'expect("a").toEqual("a");'],
    ["a.ts", "expect(1).toStrictEqual(1);"],
    ["a.ts", "expect(true).toBeTruthy();"],
    ["a.ts", "expect(false).toBeFalsy();"],
    ["a.ts", "expect(null).toBeNull();"],
    ["a.ts", "expect(undefined).toBeUndefined();"],
    ["A.java", "assertTrue(true);"],
    ["A.java", 'assertTrue("fine", true);'],
    ["A.java", 'assertFalse(false, "fine");'],
    ["A.java", "Assert.assertNull(null);"],
    ["a.py", "self.assertTrue(True)"],
    ["a.py", "self.assertIsNone(None)"],
    ["a.py", "self.assertEqual(2, 2)"],
    ["A.java", "assertEquals(1, 1);"],
    ["A.java", 'assertSame("a", "a");'],
    ["a.rb", "assert_equal(1, 1)"],
    ["a.js", "assert.strictEqual(1, 1);"],
    ["a.js", "assert.deepEqual('a', 'a');"],
    ["A.java", "assertThat(true).isTrue();"],
    ["A.java", "assertThat(false).isFalse();"],
    ["A.java", "assertThat(3).isEqualTo(3);"],
    ["a.py", "assert True"],
    ["a.py", "    assert 1, 'no'"],
    ["a.py", 'assert "text"  # why'],
    ["a.js", "assert(true);"],
    ["a.js", "assert.ok(true);"],
    ["a_test.go", "assert.True(t, true)"],
    ["a_test.go", "require.False(t, false)"],
    ["a_test.go", "assert.Nil(t, nil)"],
  ])("refuses in %s: %s", (path, line) => {
    expect(added(path, line)).toEqual([R.alwaysPasses]);
  });

  it.each([
    ["a.ts", "expect(200).toBe(response.status);"],
    ["a.ts", "expect(true).not.toBe(true);"],
    ["a.ts", "expect(1).toBe(12);"],
    ["a.ts", 'const s = "expect(true).toBe(true)";'],
    ["a.ts", "// expect(true).toBe(true)"],
    ["A.java", "assertTrue(false);"],
    ["A.java", 'assertEquals("a", name);'],
    ["A.java", "assertTrue(trueValue);"],
    ["a.py", "assert x == 1"],
    ["a.py", "assert 1 == count()"],
    ["a.py", 'assert "ok" in body'],
    ["a.py", 'text = "assert True"'],
    ["a.py", 'assert ""'],
    ["a.py", "assert ''"],
  ])("passes in %s: %s", (path, line) => {
    expect(added(path, line)).toEqual([]);
  });

  it("joins a statement over several lines, when one of them is new", () => {
    expect(check(diff("a.ts", [" expect(true)", "+  .toBe(true);"]))).toEqual([{ reason: R.alwaysPasses, file: "a.ts", line: 2 }]);
    // Blank lines inside the statement count too: the added line is among the seven lines of the call.
    expect(check(diff("a.ts", [" expect(true)", "+", "+", "+", "+", "+", "+", "+  .toBe(true);"]))).toEqual([{ reason: R.alwaysPasses, file: "a.ts", line: 2 }]);
    expect(reasons(diff("a.ts", [" expect(true).toBe(true);", "+run();"]))).toEqual([]);
  });
});

describe("the report", () => {
  it("names each problem with its file and line, without control characters", () => {
    expect(guardReport([{ reason: R.hides, file: `a${String.fromCharCode(27, 0x202e)}.ts`, line: 3 }], 1)).toBe(`SONAR GUARD: refused (1 problem)\n- ${R.hides}: a.ts:3`);
    expect(guardReport([{ reason: R.deletesTest, file: "a.test.ts", detail: "renamed to a.ts" }, { reason: R.skips, file: "b".repeat(300) }], 2))
      .toBe(`SONAR GUARD: refused (2 problems)\n- ${R.deletesTest}: a.test.ts (renamed to a.ts)\n- ${R.skips}: ${"b".repeat(200)}`);
  });
});

describe("long input", () => {
  it.each(["expect(", "@SuppressWarnings(", 'assertEquals("', '"', "'\\", "([{", "sonar.", "<sonar.a>", "assert ", "/*", "# "])("checks a long line of %s fast", (piece) => {
    const line = piece.repeat(Math.ceil(50_000 / piece.length));
    const started = performance.now();
    for (const path of ["a.ts", "a.py", "pom.xml", "build.gradle"]) check(diff(path, [`+${line}`]));
    // Four files, and room for a busy machine.
    expect(performance.now() - started).toBeLessThan(4000);
  });
});
