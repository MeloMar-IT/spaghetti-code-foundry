import { describe, expect, it } from "vitest";
import {
  agreedFileContent,
  codeFingerprint,
  EXCEPTIONS_HEADER,
  EXCEPTIONS_PATH,
  exceptionEntry,
  exceptionId,
  exceptionsChange,
  isExceptionKey,
  isExceptionsFile,
  listedIds,
  parseAgreed,
  repoPath,
  SECURITY_REASON,
  withExceptions,
  type SonarException,
} from "../src/sonar-exceptions.js";
import { checkSonarFix, parseDiff, SONAR_GUARD_REASONS as R } from "../src/sonar-guard.js";

// The file of SonarQube findings that Claude and Codex both call wrong (#1405, #1226): its format and the rule of the guard for it.
const fp = (key: string): string => codeFingerprint(`code of ${key}`, 1) ?? "";
const e = (key: string, over: Partial<SonarException> = {}): SonarException => ({
  key,
  severity: "Medium",
  rule: "ts:S1",
  path: "src/a.ts",
  line: 7,
  fingerprint: fp(key),
  date: "2026-01-02",
  security: false,
  claude: "It is a false alarm.",
  codex: "I checked the code: it is fine.",
  ...over,
});
const id = (key: string) => exceptionId({ rule: "ts:S1", path: "src/a.ts", fingerprint: fp(key) });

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
  it("is made with the header and one entry, and an entry holds the rule, file, line, severity, fingerprint, date, key and both reasons", () => {
    const text = withExceptions("", [e("M1")]) ?? "";
    expect(text.startsWith(`${EXCEPTIONS_HEADER.join("\n")}\n`)).toBe(true);
    expect(text).toContain(
      `- Rule: \`ts:S1\`\n- File: \`src/a.ts\`\n- Line: 7\n- Severity: Medium\n- Fingerprint: \`${fp("M1")}\`\n- Date: 2026-01-02\n- Key: \`M1\`\n- Claude: It is a false alarm.\n- Codex: I checked the code: it is fine.\n`,
    );
    expect(fp("M1")).toMatch(/^[0-9a-f]{64}$/);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("keeps the text of an existing file, and does not write an entry twice", () => {
    const first = withExceptions("", [e("M1")]) ?? "";
    const second = withExceptions(first, [e("M1"), e("M2")]) ?? "";
    expect(second.startsWith(first)).toBe(true);
    expect([...listedIds(second)]).toEqual([id("M1"), id("M2")]);
    expect(withExceptions(second, [e("M1"), e("M2")])).toBe(second);
    expect(withExceptions("# my notes\n", [e("M1")])?.startsWith("# my notes\n")).toBe(true);
  });

  it("does not append to a file without a final newline, and writes no file for no entry or one that cannot be found again", () => {
    expect(withExceptions("# no newline", [e("M1")])).toBeUndefined();
    expect(withExceptions("", [])).toBe("");
    expect(withExceptions("", [e("bad key`")])).toBe("");
    expect(withExceptions("", [e("M1", { fingerprint: "abc" })])).toBe("");
    expect(withExceptions("", [e("M1", { date: "today" })])).toBe("");
    expect(isExceptionKey("ok.key:1-a_b")).toBe(true);
    expect(isExceptionKey("bad key")).toBe(false);
    expect(isExceptionKey("a".repeat(201))).toBe(false);
  });

  it("escapes control and text-direction characters, backticks, angle brackets and mentions in the reasons", () => {
    const text = exceptionEntry(e("M1", { claude: "x\u0000y @team <b> \u202e", codex: "`code` \u200bz", line: undefined })).join("\n");
    expect(text).toContain("- Line: none");
    expect(text).toContain("\\u202e");
    expect(text).toContain("\\u0000");
    expect(text).toContain("\\u200b");
    expect(text).not.toContain("<b>");
    expect(text).not.toContain("@team");
    expect(text).not.toContain("`code`");
    expect(text).not.toContain("\u202e");
  });

  it("writes no entry for a rule or path that safeText would change or cut", () => {
    for (const over of [{ rule: "r`x" }, { path: "a\u202eb.ts" }, { path: "a<c>.ts" }, { rule: "r".repeat(301) }, { path: "p".repeat(301) }, { path: "" }]) {
      expect(withExceptions("", [e("M1", over)])).toBe("");
    }
    expect(withExceptions("", [e("M1", { path: "p".repeat(300) })])).toContain("p".repeat(300));
  });

  it("holds back the reasons of a security finding and of one whose class is not known", () => {
    for (const security of [true, undefined]) {
      const { security: _s, ...rest } = e("M1", { claude: "secret-claude-reason", codex: "secret-codex-reason" });
      const text = withExceptions("", [security === undefined ? rest : { ...rest, security }]) ?? "";
      expect(text).toContain(`- Reason: ${SECURITY_REASON}`);
      expect(text).not.toContain("secret-claude-reason");
      expect(text).not.toContain("secret-codex-reason");
      expect(text).not.toContain("- Claude:");
      expect(text).toContain("- Rule: `ts:S1`");
    }
  });

  it("lists only well-formed Medium entries with a fingerprint", () => {
    const entry = (extra: string[] = []) => ["## x", "- Rule: `ts:S1`", "- File: `a.ts`", "- Severity: Medium", `- Fingerprint: \`${fp("A")}\``, ...extra].join("\n");
    expect([...listedIds(entry())]).toEqual([exceptionId({ rule: "ts:S1", path: "a.ts", fingerprint: fp("A") })]);
    expect(listedIds(entry().replace("Medium", "High")).size).toBe(0);
    expect(listedIds(entry().replace(/- Fingerprint.*/, "")).size).toBe(0);
    expect(listedIds(entry([`- Fingerprint: \`${fp("B")}\``])).size).toBe(0);
    expect(listedIds(entry().replace(fp("A"), "abc123")).size).toBe(0);
    expect(listedIds(entry(["- Rule: `other`"])).size).toBe(0);
    expect(listedIds(`${entry()}\n\n${entry().replace("a.ts", "b.ts")}`).size).toBe(2);
    // an old entry of #1405 has a key only
    expect(listedIds("## old\n- Rule: `ts:S1`\n- File: `a.ts`\n- Key: `A1`\n").size).toBe(0);
  });

  it("does not add the same rule, file and fingerprint twice, and adds the same key for a changed fingerprint", () => {
    const first = withExceptions("", [e("M1")]) ?? "";
    expect(withExceptions(first, [e("M9", { fingerprint: fp("M1") })])).toBe(first);
    expect(withExceptions("", [e("M1"), e("M9", { fingerprint: fp("M1") })])).toBe(first);
    const next = withExceptions(first, [e("M1", { fingerprint: fp("changed") })]) ?? "";
    expect(next.startsWith(first)).toBe(true);
    expect(listedIds(next).size).toBe(2);
  });
});

describe("codeFingerprint", () => {
  const code = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
  const at = (text: string[], line?: number, eol = "\n") => codeFingerprint(text.join(eol) + eol, line);
  const edit = (i: number, v: string) => code.map((l, n) => (n === i ? v : l));

  it("is the same when the lines only move or their line endings change", () => {
    expect(at(code, 5)).toBe(at(["x", "y", ...code], 7));
    expect(at(code, 5)).toBe(at(code, 5, "\r\n"));
    expect(at(code, 5)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with the flagged line and with a line within 2 of it, not with one 3 away", () => {
    expect(at(edit(4, "E"), 5)).not.toBe(at(code, 5));
    expect(at(edit(2, "C"), 5)).not.toBe(at(code, 5));
    expect(at(edit(6, "G"), 5)).not.toBe(at(code, 5));
    expect(at(edit(1, "B"), 5)).toBe(at(code, 5));
    expect(at(edit(7, "H"), 5)).toBe(at(code, 5));
  });

  it("changes with indentation or whitespace in the window", () => {
    expect(at(edit(4, "  e"), 5)).not.toBe(at(code, 5));
    expect(at(edit(3, "d "), 5)).not.toBe(at(code, 5));
  });

  it("clips the window at the start and the end, and gives undefined past the end", () => {
    expect(at(code, 1)).toBe(at(["a", "b", "c", "X"], 1));
    expect(at(code, 9)).toBe(at(["g", "h", "i"], 3));
    expect(at(code, 10)).toBeUndefined();
    expect(at(code, 0)).toBeUndefined();
    expect(codeFingerprint("", 1)).toBeUndefined();
  });

  it("hashes the whole file without a line, and keeps leading blank lines", () => {
    expect(at(code)).not.toBe(at(code.slice(1)));
    expect(codeFingerprint("\n\nfoo\n", 3)).toBe(codeFingerprint("\n\nfoo\n", 3));
    expect(codeFingerprint("\n\nfoo\n", 3)).toBeDefined();
    expect(codeFingerprint("foo\n", 3)).toBeUndefined();
  });
});

describe("repoPath and exceptionId", () => {
  it("takes the project key off a component, and refuses an unsafe path", () => {
    expect(repoPath("p:src/a.ts", "p")).toBe("src/a.ts");
    expect(repoPath("a.ts", "p")).toBe("a.ts");
    expect(repoPath("p:a.ts", "")).toBe("p:a.ts");
    for (const bad of ["", "p:", "/etc/x", "../x", "a/../../x", "p:/x", "a\\b", "a//b", "a\0b"]) expect(repoPath(bad, "p")).toBeUndefined();
  });

  it("keeps long paths and replaced characters apart", () => {
    const a = { rule: "r", path: `${"p".repeat(200)}a`, fingerprint: fp("A") };
    expect(exceptionId(a)).not.toBe(exceptionId({ ...a, path: `${"p".repeat(200)}b` }));
    expect(exceptionId({ ...a, path: "a<b" })).not.toBe(exceptionId({ ...a, path: "a?b" }));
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
    ["no fingerprint", JSON.stringify({ version: 1, agreed: [{ ...e("M1"), fingerprint: undefined }] })],
    ["a short fingerprint", JSON.stringify({ version: 1, agreed: [e("M1", { fingerprint: "abc" })] })],
    ["no date", JSON.stringify({ version: 1, agreed: [{ ...e("M1"), date: undefined }] })],
    ["a bad date", JSON.stringify({ version: 1, agreed: [e("M1", { date: "2026-1-2" })] })],
    ["a bad security flag", JSON.stringify({ version: 1, agreed: [{ ...e("M1"), security: "yes" }] })],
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
    expect(check(written([e("M1", { date: "2026-02-02" })]), [e("M1")])).toEqual([R.exceptions]);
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
