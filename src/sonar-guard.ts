// A fixed check, without a model, for the diff of a SonarQube fix (#1403): it refuses a fix that only hides a
// finding or weakens the tests. Pure: diff text in, problems out. tools/sonar-fix-guard runs it.
// The diff must have every file as text and the whole file as context (--text -U1000000).

export const SONAR_GUARD_REASONS = {
  hides: "adds a comment that hides a finding",
  settings: "changes the scanner's settings or exclusions",
  deletesTest: "deletes a test file",
  removesTests: "removes more tests than it adds",
  skips: "skips or disables a test",
  alwaysPasses: "adds an assertion that always passes",
  exceptions: "changes docs/SONAR_EXCEPTIONS.md without the agreement of Claude and Codex",
} as const;

export type SonarGuardReason = (typeof SONAR_GUARD_REASONS)[keyof typeof SONAR_GUARD_REASONS];

import { exceptionsChange, isExceptionsFile, type SonarException } from "./sonar-exceptions.js";
import { C_LIKE, newSide, scanLine, syntaxOf, type DiffFile, type DiffLine, type NewLine } from "./sonar-lines.js";

export type { DiffFile, DiffLine } from "./sonar-lines.js";

export interface SonarProblem {
  readonly reason: SonarGuardReason;
  readonly file: string;
  readonly line?: number;
  readonly detail?: string;
}

// The two patterns of the `guard` step of issue-gitflow (tests/sonar-guard.test.ts compares them). They are written
// in pieces: that step reads added lines, and must not take this file for a disabled test.
export const SKIP_PATTERN = new RegExp(
  [String.raw`@Dis` + "abled", String.raw`@Ig` + String.raw`nore\b`, String.raw`\.skip\(`, String.raw`\bxit\(`,
    String.raw`\bxdescribe\(`, String.raw`@pytest\.mark\.skip`, String.raw`t\.Skip\(`].join("|"),
);
export const TEST_PATTERN = /@Test\b|@ParameterizedTest|\bit\(|\btest\(|def test_/;

// ---- the diff ----

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A path as git prints it: quoted with C escapes when it holds special characters. */
function unquote(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  for (const m of body.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (m[1] !== undefined) bytes.push(Number.parseInt(m[1], 8));
    else if (m[2] !== undefined) bytes.push(ESCAPES[m[2]] ?? m[2].charCodeAt(0));
    else bytes.push(...Buffer.from(m[3] ?? "", "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The path of a "--- " or "+++ " line, without its a/ or b/. */
function sidePath(rest: string): string | undefined {
  const path = unquote(rest.endsWith("\t") ? rest.slice(0, -1) : rest);
  return path === "/dev/null" ? undefined : path.slice(2);
}

/** The path of "diff --git a/P b/P". Only used when no other header names it (an empty or mode-only change). */
function headerPath(rest: string): string {
  if (rest.endsWith('"')) return unquote(rest.slice(rest.lastIndexOf(' "') + 1)).slice(2);
  return rest.slice(rest.length - (rest.length - 5) / 2);
}

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (file && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("\\")) continue;
      const kind = line.startsWith("+") ? "+" : line.startsWith("-") ? "-" : " ";
      const text = line.slice(1);
      if (kind === "+") {
        file.lines.push({ kind, text, newLine: newLine++ });
        newLeft--;
      } else if (kind === "-") {
        file.lines.push({ kind, text, oldLine: oldLine++ });
        oldLeft--;
      } else {
        file.lines.push({ kind, text, oldLine: oldLine++, newLine: newLine++ });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      const path = headerPath(line.slice("diff --git ".length));
      file = { oldPath: path, newPath: path, lines: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]);
      newLeft = Number(hunk[4] ?? 1);
    } else if (line.startsWith("new file mode ")) file.oldPath = undefined;
    else if (line.startsWith("deleted file mode ")) file.newPath = undefined;
    else if (line.startsWith("rename from ")) file.oldPath = unquote(line.slice("rename from ".length));
    else if (line.startsWith("rename to ")) file.newPath = unquote(line.slice("rename to ".length));
    else if (line.startsWith("--- ")) file.oldPath = sidePath(line.slice(4));
    else if (line.startsWith("+++ ")) file.newPath = sidePath(line.slice(4));
  }
  return files;
}

// ---- test files ----

const TEST_FOLDERS = ["tests", "test", "__tests__", "spec"];

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The kind of test file a name is ("test.ts", "Test.java", …), or undefined when it is not a test file. */
function testKind(path: string): string | undefined {
  const name = baseName(path);
  const ext = name.slice(name.lastIndexOf(".") + 1);
  const dotted = /\.(test|spec)\.[A-Za-z0-9]+$/.exec(name);
  if (dotted) return `.${dotted[1]}.${ext}`;
  if (/_test\.(?:go|py)$/.test(name)) return `_test.${ext}`;
  if (name.startsWith("test_") && ext === "py") return "test_.py";
  const camel = /(Tests?|IT|Spec)\.(?:java|kt|kts|scala|groovy|cs)$/.exec(name);
  return camel ? `${camel[1]}.${ext}` : undefined;
}

export function isTestFile(path: string): boolean {
  return testKind(path) !== undefined;
}

/** A rename keeps a test a test: the same kind of name, and still under the same test folder. */
function staysTest(from: string, to: string): boolean {
  if (testKind(from) !== testKind(to)) return false;
  const folders = (path: string): string[] => path.split("/").slice(0, -1);
  const after = folders(to);
  return folders(from).every((f) => !TEST_FOLDERS.includes(f) || after.includes(f));
}

// ---- ignore comments ----

const IGNORE_WORDS = /NOSONAR|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|sonar-ignore|#[ \t]*noqa\b/i;
const SUPPRESS = /@(?:java\.lang\.|file:)?Suppress(?:Warnings)?(?![\w$])/g;
const RULE_KEY = /["'](?:java|squid|kotlin):/;
const MAX_ANNOTATION_LINES = 40;

function commentText(l: NewLine): string {
  return l.line.text.split("").map((c, i) => (l.mask[i] === "m" ? c : " ")).join("");
}

/** The lines (1 per added line with a rule key, or the annotation's own) of `@SuppressWarnings` that hide a finding. */
function suppressions(lines: readonly NewLine[]): number[] {
  const found: number[] = [];
  // Everything before this place was already read as the arguments of an annotation: read it once only.
  let doneLine = 0;
  let doneColumn = 0;
  for (const [i, first] of lines.entries()) {
    for (const m of first.line.text.matchAll(SUPPRESS)) {
      if (first.mask[m.index] !== "c" || i < doneLine || (i === doneLine && m.index < doneColumn)) continue;
      let depth = 0;
      let started = false;
      let closed = false;
      let hasKey = false;
      const added: number[] = [];
      let column = m.index + m[0].length;
      let j = i;
      for (; j < lines.length && j < i + MAX_ANNOTATION_LINES; j++) {
        const { line, mask, bare } = lines[j]!;
        const from = column;
        for (; column < bare.length && !closed; column++) {
          const c = bare[column]!;
          if (!started && c.trim() && c !== "(") closed = true; // an annotation without arguments
          else if (mask[column] !== "c") continue;
          else if (c === "(") {
            depth++;
            started = true;
          } else if (c === ")") closed = --depth <= 0;
        }
        if (RULE_KEY.test(bare.slice(from, column))) {
          hasKey = true;
          if (line.kind === "+") added.push(line.newLine!);
        }
        if (closed) break;
        column = 0;
      }
      doneLine = j;
      doneColumn = closed ? column : 0;
      if (!hasKey) continue;
      if (first.line.kind === "+") found.push(first.line.newLine!);
      else found.push(...added);
    }
  }
  return found;
}

// ---- assertions that always pass ----

const STRING = String.raw`"(?:[^"\\]|\\.){0,200}"|'(?:[^'\\]|\\.){0,200}'`;
const LITERAL = String.raw`true|false|null|undefined|True|False|None|-?\d{1,20}(?:\.\d{1,20})?|${STRING}|` + "`[^`$\\\\]{0,200}`";
const OPEN = String.raw`\s*\(\s*`;
const CLOSE = String.raw`\s*(?:,\s*)?\)`;
const NEXT = String.raw`\s*[,)]`;
const sticky = (source: string): RegExp => new RegExp(source, "y");

const ALWAYS_PASSES: readonly RegExp[] = [
  sticky(String.raw`expect${OPEN}(${LITERAL})\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)${OPEN}\1${CLOSE}`),
  ...[["true", "toBeTruthy"], ["false", "toBeFalsy"], ["null", "toBeNull"], ["undefined", "toBeUndefined"]].map(
    ([value, matcher]) => sticky(String.raw`expect${OPEN}${value}\s*\)\s*\.\s*${matcher}\s*\(\s*\)`),
  ),
  sticky(String.raw`(?:assertTrue${OPEN}(?:true|True)|assertFalse${OPEN}(?:false|False)|(?:assertNull|assertIsNone)${OPEN}(?:null|None))${NEXT}`),
  sticky(String.raw`(?:assertTrue${OPEN}(?:${STRING})\s*,\s*true|assertFalse${OPEN}(?:${STRING})\s*,\s*false|assertNull${OPEN}(?:${STRING})\s*,\s*null)\s*\)`),
  sticky(String.raw`(?:assertEquals|assertEqual|assertSame|assert_equal|assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual))${OPEN}(${LITERAL})\s*,\s*\1${NEXT}`),
  sticky(String.raw`assertThat${OPEN}(?:true\s*\)\s*\.\s*isTrue\s*\(\s*\)|false\s*\)\s*\.\s*isFalse\s*\(\s*\))`),
  sticky(String.raw`assertThat${OPEN}(${LITERAL})\s*\)\s*\.\s*isEqualTo${OPEN}\1\s*\)`),
  sticky(String.raw`assert(?:\.ok)?${OPEN}(?:true|True)${NEXT}`),
  sticky(String.raw`(?:assert|require)\.(?:True${OPEN}\w+\s*,\s*true|False${OPEN}\w+\s*,\s*false|Nil${OPEN}\w+\s*,\s*nil)${NEXT}`),
];
// Python's statement: the value must be the whole condition, so it is matched on its own line.
// An empty string is falsy: `assert ""` always fails, so only a non-empty literal is refused.
const NON_EMPTY_STRING = STRING.replaceAll("{0,200}", "{1,200}");
const PYTHON_ASSERT = sticky(String.raw`assert[ \t]+(?:True|1|${NON_EMPTY_STRING})(?=[ \t]*(?:$|[,;]))`);
const ASSERT_START = /(?<![\w$])(?:expect|assert\w{0,30}|require)(?![\w$])/g;
// A statement may run over many lines (blank ones too); the window is bounded so the scan stays linear.
const MAX_STATEMENT_LINES = 40;
const MAX_STATEMENT_CHARS = 4000;

function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

function emptyAssertions(lines: readonly NewLine[], python: boolean): number[] {
  const found: number[] = [];
  for (const [i, first] of lines.entries()) {
    const starts = [...first.bare.matchAll(ASSERT_START)].filter((m) => first.mask[m.index] === "c");
    if (!starts.length) continue;
    const statement = lines.slice(i, i + MAX_STATEMENT_LINES);
    const joined = statement.map((l) => l.bare).join(" ").slice(0, MAX_STATEMENT_CHARS);
    for (const m of starts) {
      let end = python ? matchEnd(PYTHON_ASSERT, first.bare, m.index) : -1;
      for (const re of ALWAYS_PASSES) {
        if (end >= 0) break;
        end = matchEnd(re, joined, m.index);
      }
      if (end < 0) continue;
      let offset = 0;
      for (const l of statement) {
        if (offset >= end) break;
        offset += l.bare.length + 1;
        if (l.line.kind !== "+") continue;
        found.push(l.line.newLine!);
        break;
      }
    }
  }
  return found;
}

// ---- scanner settings in build files ----

const SETTINGS_FILES = ["sonar-project.properties", ".sonarcloud.properties"];
const BUILD_FILES = ["package.json", "pom.xml", "build.gradle", "build.gradle.kts"];

interface Block {
  readonly text: string;
  readonly line: number;
}

const normal = (line: string): string => {
  const t = line.trim();
  return t.endsWith(",") ? t.slice(0, -1) : t;
};

/** `<sonar.x>…</sonar.x>` elements, also over several lines. */
function xmlBlocks(lines: readonly DiffLine[], numberOf: (l: DiffLine) => number): Block[] {
  const text = lines.map((l) => l.text).join("\n");
  const tag = /<(sonar\.[\w.-]{0,200})/g;
  const blocks: Block[] = [];
  let line = 0;
  let counted = 0;
  for (let m = tag.exec(text); m; m = tag.exec(text)) {
    for (let at = text.indexOf("\n", counted); at >= 0 && at < m.index; at = text.indexOf("\n", at + 1)) line++;
    counted = m.index;
    const startEnd = text.indexOf(">", tag.lastIndex);
    let end = startEnd < 0 ? text.length : startEnd + 1;
    if (startEnd >= 0 && text[startEnd - 1] !== "/") {
      const close = `</${m[1]}>`;
      const at = text.indexOf(close, end);
      if (at >= 0) end = at + close.length;
    }
    blocks.push({ text: text.slice(m.index, end).split("\n").map((l) => l.trim()).join("\n"), line: numberOf(lines[line]!) });
    tag.lastIndex = end;
  }
  return blocks;
}

/** A `sonar.` line of package.json or Gradle, with the lines that carry on its value. */
function valueBlocks(lines: readonly DiffLine[], numberOf: (l: DiffLine) => number, json: boolean): Block[] {
  const blocks: Block[] = [];
  const goesOn = json ? [":"] : [",", "=", "("];
  let current: string[] = [];
  let depth = 0;
  let start = 0;
  let open: string | undefined;
  for (const l of lines) {
    const scanned = scanLine(l.text, open, C_LIKE);
    open = scanned.open;
    if (!current.length) {
      if (!l.text.includes("sonar.")) continue;
      start = numberOf(l);
      depth = 0;
    }
    current.push(normal(l.text));
    let code = "";
    for (let i = 0; i < l.text.length; i++) {
      if (scanned.mask[i] === "m") continue;
      code += l.text[i];
      if (scanned.mask[i] !== "c") continue;
      if ("([{".includes(l.text[i]!)) depth++;
      else if (")]}".includes(l.text[i]!)) depth--;
    }
    const last = code.trimEnd().slice(-1);
    if (depth > 0 || goesOn.includes(last)) continue;
    blocks.push({ text: current.join("\n"), line: start });
    current = [];
  }
  if (current.length) blocks.push({ text: current.join("\n"), line: start });
  return blocks;
}

function settingBlocks(path: string | undefined, lines: readonly DiffLine[], numberOf: (l: DiffLine) => number): Block[] {
  const name = path === undefined ? "" : baseName(path);
  if (!BUILD_FILES.includes(name)) return [];
  return name === "pom.xml" ? xmlBlocks(lines, numberOf) : valueBlocks(lines, numberOf, name === "package.json");
}

function settingsProblem(file: DiffFile): SonarProblem | undefined {
  const paths = [file.newPath, file.oldPath].filter((p) => p !== undefined);
  const named = paths.find((p) => SETTINGS_FILES.includes(baseName(p)));
  if (named !== undefined) return { reason: SONAR_GUARD_REASONS.settings, file: named };
  // A rename without a change has no lines in the diff: there is nothing to compare.
  if (!file.lines.length) return undefined;
  const before = settingBlocks(file.oldPath, file.lines.filter((l) => l.kind !== "+"), (l) => l.oldLine!);
  const after = settingBlocks(file.newPath, file.lines.filter((l) => l.kind !== "-"), (l) => l.newLine!);
  let i = 0;
  while (i < before.length && i < after.length && before[i]!.text === after[i]!.text) i++;
  if (i === before.length && i === after.length) return undefined;
  return { reason: SONAR_GUARD_REASONS.settings, file: paths[0]!, line: (after[i] ?? before[i])?.line };
}

// ---- the check ----

function textProblems(file: DiffFile, path: string): SonarProblem[] {
  if (/\.(?:md|txt|rst|adoc)$/i.test(path) || !file.lines.some((l) => l.kind === "+")) return [];
  const syntax = syntaxOf(path);
  const lines = newSide(file, syntax);
  const hidden = [
    ...lines.filter((l) => l.line.kind === "+" && IGNORE_WORDS.test(commentText(l))).map((l) => l.line.newLine!),
    ...suppressions(lines),
  ];
  return [
    ...[...new Set(hidden)].map((line) => ({ reason: SONAR_GUARD_REASONS.hides, file: path, line })),
    ...[...new Set(emptyAssertions(lines, path.endsWith(".py")))].map((line) => ({ reason: SONAR_GUARD_REASONS.alwaysPasses, file: path, line })),
  ];
}

/** `agreed`: the Medium findings that Claude and Codex agreed on; only their entries may change docs/SONAR_EXCEPTIONS.md. */
export function checkSonarFix(files: readonly DiffFile[], agreed: readonly SonarException[] = []): SonarProblem[] {
  const problems: SonarProblem[] = [];
  let removedTests = 0;
  let addedTests = 0;
  let removedFrom = "";
  for (const file of files) {
    const { oldPath, newPath } = file;
    const path = newPath ?? oldPath ?? "";
    if ([oldPath, newPath].some((p) => p !== undefined && isExceptionsFile(p))) {
      // The reason texts of the entries are not code: once the file is what the tool writes, its lines are not counted.
      const change = exceptionsChange(file, agreed);
      if (!change.ok) problems.push({ reason: SONAR_GUARD_REASONS.exceptions, file: path, line: change.line });
      continue;
    }
    const settings = settingsProblem(file);
    if (settings) problems.push(settings);
    if (oldPath !== undefined && isTestFile(oldPath)) {
      if (newPath === undefined) problems.push({ reason: SONAR_GUARD_REASONS.deletesTest, file: oldPath });
      else if (newPath !== oldPath && !staysTest(oldPath, newPath)) {
        problems.push({ reason: SONAR_GUARD_REASONS.deletesTest, file: oldPath, detail: `renamed to ${newPath}` });
      }
    }
    for (const l of file.lines) {
      if (l.kind === "-" && TEST_PATTERN.test(l.text)) {
        removedTests++;
        removedFrom ||= path;
      } else if (l.kind === "+") {
        if (TEST_PATTERN.test(l.text)) addedTests++;
        if (SKIP_PATTERN.test(l.text)) problems.push({ reason: SONAR_GUARD_REASONS.skips, file: path, line: l.newLine });
      }
    }
    problems.push(...textProblems(file, path));
  }
  if (removedTests > addedTests) {
    problems.push({ reason: SONAR_GUARD_REASONS.removesTests, file: removedFrom, detail: `${removedTests} removed, ${addedTests} added` });
  }
  return problems;
}

/** A path is untrusted text: no control or text-direction characters in the output, and not too long. */
const shown = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 200);

/** What the tool prints. It names files and lines, never the content of the diff. */
export function guardReport(problems: readonly SonarProblem[], filesChanged: number): string {
  if (!problems.length) return `SONAR GUARD: ok (${filesChanged} files changed)`;
  const lines = problems.map((p) => {
    const where = p.line === undefined ? shown(p.file) : `${shown(p.file)}:${p.line}`;
    return `- ${p.reason}: ${where}${p.detail === undefined ? "" : ` (${shown(p.detail)})`}`;
  });
  return [`SONAR GUARD: refused (${problems.length} ${problems.length === 1 ? "problem" : "problems"})`, ...lines].join("\n");
}
