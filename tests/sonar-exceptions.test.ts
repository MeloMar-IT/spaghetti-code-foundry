import { describe, expect, it } from "vitest";
import {
  agreedFileContent,
  EXCEPTIONS_HEADER,
  EXCEPTIONS_PATH,
  exceptionEntry,
  exceptionsChange,
  isExceptionKey,
  isExceptionsFile,
  listedKeys,
  parseAgreed,
  withExceptions,
  type SonarException,
} from "../src/sonar-exceptions.js";
import { checkSonarFix, parseDiff, SONAR_GUARD_REASONS as R } from "../src/sonar-guard.js";

// The file of SonarQube findings that Claude and Codex both call wrong (#1405): its format and the rule of the guard for it.
const e = (key: string, over: Partial<SonarException> = {}): SonarException => ({
  key,
  severity: "Medium",
  rule: "ts:S1",
  path: "src/a.ts",
  line: 7,
  claude: "It is a false alarm.",
  codex: "I checked the code: it is fine.",
  ...over,
});

/** A one-file diff with the whole file as context. `lines` start with " ", "+" or "-". */
function diff(path: string, lines: string[], o: { created?: boolean; deleted?: boolean; from?: string } = {}): string {
  const olds = lines.filter((l) => !l.startsWith("+")).length;
  const news = lines.filter((l) => !l.startsWith("-")).length;
  return [
    `diff --git a/${o.from ?? path} b/${path}`,
    ...(o.created ? ["new file mode 100644"] : []),
    ...(o.deleted ? ["deleted file mode 100644"] : []),
    ...(o.from ? ["similarity index 90%", `rename from ${o.from}`, `rename to ${path}`] : []),
    `--- ${o.created ? "/dev/null" : `a/${o.from ?? path}`}`,
    `+++ ${o.deleted ? "/dev/null" : `b/${path}`}`,
    `@@ -${olds ? 1 : 0},${olds} +${news ? 1 : 0},${news} @@`,
    ...lines,
    "",
  ].join("\n");
}
const lines = (text: string, mark: string) => text.replace(/\n$/, "").split("\n").map((l) => `${mark}${l}`);
const check = (text: string, agreed: SonarException[]) => checkSonarFix(parseDiff(text), agreed).map((p) => p.reason);

/** The change of the tool: a new file, or entries added to an existing one. */
function written(agreed: SonarException[], before = ""): string {
  const after = withExceptions(before, agreed) ?? "";
  return diff(EXCEPTIONS_PATH, [...(before ? lines(before, " ") : []), ...lines(after.slice(before.length), "+")], { created: before === "" });
}

describe("the file", () => {
  it("is made with the header and one entry, and an entry holds the rule, file, line, key and both reasons", () => {
    const text = withExceptions("", [e("M1")]) ?? "";
    expect(text.startsWith(`${EXCEPTIONS_HEADER.join("\n")}\n`)).toBe(true);
    expect(text).toContain("- Rule: `ts:S1`\n- File: `src/a.ts`\n- Line: 7\n- Key: `M1`\n- Claude: It is a false alarm.\n- Codex: I checked the code: it is fine.\n");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("keeps the text of an existing file, and does not write a key twice", () => {
    const first = withExceptions("", [e("M1")]) ?? "";
    const second = withExceptions(first, [e("M1"), e("M2")]) ?? "";
    expect(second.startsWith(first)).toBe(true);
    expect([...listedKeys(second)]).toEqual(["M1", "M2"]);
    expect(withExceptions(second, [e("M1"), e("M2")])).toBe(second);
    expect(withExceptions("# my notes\n", [e("M1")])?.startsWith("# my notes\n")).toBe(true);
  });

  it("does not append to a file without a final newline, and writes no file for no entry or a key that cannot be found again", () => {
    expect(withExceptions("# no newline", [e("M1")])).toBeUndefined();
    expect(withExceptions("", [])).toBe("");
    expect(withExceptions("", [e("bad key`")])).toBe("");
    expect(isExceptionKey("ok.key:1-a_b")).toBe(true);
    expect(isExceptionKey("bad key")).toBe(false);
    expect(isExceptionKey("a".repeat(201))).toBe(false);
  });

  it("escapes control and text-direction characters, backticks, angle brackets and mentions in every text", () => {
    const text = exceptionEntry(e("M1", { rule: "r`x", path: "a‮b<c>.ts", claude: "x\u0000y @team <b>", codex: "`code` ​z", line: undefined })).join("\n");
    expect(text).toContain("- Line: none");
    expect(text).toContain("\\u202e");
    expect(text).toContain("\\u0000");
    expect(text).toContain("\\u200b");
    expect(text).not.toContain("<b>");
    expect(text).not.toContain("@team");
    expect(text).not.toContain("`code`");
    expect(text).not.toContain("‮");
  });

  it("lists only well-formed key lines", () => {
    const text = ["- Key: `A1`", "- Key: `B 2`", "  - Key: `C3`", "- Key: `D4` x", "- Key: `E5`"].join("\n");
    expect([...listedKeys(text)]).toEqual(["A1", "E5"]);
  });
});

describe("the file of agreed findings", () => {
  it("reads back what it wrote", () => {
    expect(parseAgreed(agreedFileContent([e("M1"), e("M2", { line: undefined })]))).toEqual([e("M1"), e("M2", { line: undefined })]);
  });

  it.each([
    ["empty", ""],
    ["broken", "{"],
    ["another version", JSON.stringify({ version: 2, agreed: [e("M1")] })],
    ["a High finding", JSON.stringify({ version: 1, agreed: [e("M1"), e("H1", { severity: "High" })] })],
    ["no reason", JSON.stringify({ version: 1, agreed: [e("M1", { codex: " " })] })],
    ["a bad key", JSON.stringify({ version: 1, agreed: [e("a b")] })],
    ["a bad line", JSON.stringify({ version: 1, agreed: [e("M1", { line: -1 })] })],
  ])("gives none for a file that is %s", (_name, text) => {
    expect(parseAgreed(text)).toEqual([]);
  });
});

describe("the guard rule", () => {
  it("knows the path in any case", () => {
    expect([EXCEPTIONS_PATH, "docs/sonar_exceptions.md", "DOCS/SONAR_EXCEPTIONS.MD"].map(isExceptionsFile)).toEqual([true, true, true]);
    expect(isExceptionsFile("docs/SONAR_EXCEPTIONS.txt")).toBe(false);
  });

  it("passes exactly the entries the tool writes, for a new file and for an existing one", () => {
    const first = withExceptions("", [e("M1")]) ?? "";
    expect(check(written([e("M1")]), [e("M1")])).toEqual([]);
    expect(check(written([e("M1"), e("M2")], first), [e("M1"), e("M2")])).toEqual([]);
  });

  it("refuses the file when no finding was agreed", () => {
    expect(check(written([e("M1")]), [])).toEqual([R.exceptions]);
  });

  it("refuses an extra or changed line, an entry for another key and an entry for a finding that is not Medium", () => {
    const extra = diff(EXCEPTIONS_PATH, [...lines(withExceptions("", [e("M1")]) ?? "", "+"), "+- extra"], { created: true });
    expect(check(extra, [e("M1")])).toEqual([R.exceptions]);
    expect(check(written([e("M2")]), [e("M1")])).toEqual([R.exceptions]);
    expect(check(written([e("H1", { severity: "High" })]), [e("H1", { severity: "High" })])).toEqual([R.exceptions]);
    expect(check(written([e("M1", { claude: "other reason" })]), [e("M1")])).toEqual([R.exceptions]);
  });

  it("refuses a removed or changed line of an existing file, a deletion and a rename", () => {
    const first = withExceptions("", [e("M1")]) ?? "";
    const kept = lines(first, " ");
    const changed = [...kept.slice(0, 5), `-${kept[5]!.slice(1)}`, "+- Rule: `x`", ...kept.slice(6)];
    expect(check(diff(EXCEPTIONS_PATH, changed), [e("M1")])).toEqual([R.exceptions]);
    expect(check(diff(EXCEPTIONS_PATH, lines(first, "-"), { deleted: true }), [e("M1")])).toEqual([R.exceptions]);
    expect(check(diff("docs/other.md", lines(first, " "), { from: EXCEPTIONS_PATH }), [e("M1")])).toEqual([R.exceptions]);
    expect(check(diff(EXCEPTIONS_PATH, lines(first, " "), { from: "docs/old.md" }), [e("M1")])).toEqual([R.exceptions]);
  });

  it("refuses the file under another case of its path, also with agreed findings", () => {
    const text = written([e("M1")]).replaceAll(EXCEPTIONS_PATH, "docs/sonar_exceptions.md");
    expect(check(text, [e("M1")])).toEqual([R.exceptions]);
    expect(check(text, [])).toEqual([R.exceptions]);
  });

  it("names the first wrong added line", () => {
    const entry = lines(withExceptions("", [e("M1")]) ?? "", "+");
    const extra = diff(EXCEPTIONS_PATH, [...entry, "+- extra"], { created: true });
    expect(exceptionsChange(parseDiff(extra)[0]!, [e("M1")])).toEqual({ ok: false, line: entry.length + 1 });
    expect(exceptionsChange(parseDiff(written([e("M1")]))[0]!, [e("M1")])).toEqual({ ok: true });
  });

  it("does not count the reason text as a test or a skip, and still counts a test that was removed elsewhere", () => {
    const testy = e("M1", { claude: "the it(x) call and test(y) are fine", codex: `no .${"sk" + "ip"}( here` });
    const skipOnly = written([testy]);
    expect(check(skipOnly, [testy])).toEqual([]);
    // a removed test in another file is not offset by the "it(" of the reason
    const removed = diff("tests/a.test.ts", ['-it("a", () => {});', " // end"]);
    expect(check(skipOnly + removed, [testy])).toEqual([R.removesTests]);
  });
});
