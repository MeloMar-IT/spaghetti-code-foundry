#!/usr/bin/env node
// Keeps the time of each test file of a test step, so slow test files can be found.
//
//   test-times.mjs <marker-file> <run-dir>
//       Reads a report written after the marker and writes <run-dir>/test-times.json. The first of these that exists:
//       <run-dir>/test-report.json (vitest or jest JSON), all JUnit XML reports in the working folder (merged), or
//       the newest vitest or jest JSON report in the working folder.
//
// A test-times.json of an earlier test run is removed first.
// Without a report nothing is written or printed. A report that cannot be read prints one "test-times:" line.
// Exit 0 always (the times never change a step's result); exit 2 on bad usage.
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 64 * 1024 * 1024;
const NAME_CHARS = 500;
const JUNIT_NAME = /^TEST-.*\.xml$|^junit.*\.xml$/;
const JSON_NAME = /^(test|vitest|jest)[-_.]?(report|results?)\.json$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", ".gradle"]);

const NOT_A_REPORT = "not a test report";
const SKIPPED_STATUS = new Set(["skipped", "pending", "todo", "disabled"]);

const num = (v) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
};
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const round = (n) => Math.round(n * 1000) / 1000;

/** A path below the working folder becomes relative, with "/"; anything else is kept. */
export function fileName(name, root) {
  let out = String(name);
  if (isAbsolute(out)) {
    const bases = [resolve(root)];
    try {
      bases.push(realpathSync(root));
    } catch { /* the folder is gone: the plain path is enough */ }
    for (const base of bases) {
      const rel = relative(base, out);
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        out = rel.split(sep).join("/");
        break;
      }
    }
  }
  return out.slice(0, NAME_CHARS);
}

/** The reports written after the marker: the same walk and age rule as reports() in tools/test-env. */
function newFiles(root, since, matches) {
  const files = [];
  (function walk(dir, depth) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 8 && !SKIP_DIRS.has(e.name)) walk(path, depth + 1);
      } else if (e.isFile() && matches.test(e.name)) {
        const at = modified(path);
        if (at !== undefined && at >= since) files.push({ path, at });
      }
    }
  })(root, 0);
  return files;
}

function modified(path) {
  try {
    const s = statSync(path);
    return s.isFile() ? s.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The report to read; undefined when no report was written after the marker. `slack` (ms) also counts a report that is a
 * little older than the marker; 0 takes only reports written after it.
 */
export function findReport(marker, runDir, root = ".", slack = 1000) {
  let since = 0;
  try {
    since = statSync(marker).mtimeMs - slack;
  } catch { /* no marker: every report counts */ }
  const own = join(runDir, "test-report.json");
  const ownAt = modified(own);
  if (ownAt !== undefined && ownAt >= since) return { source: "json", files: [own] };
  const junit = newFiles(root, since, JUNIT_NAME);
  if (junit.length) return { source: "junit", files: junit.map((f) => f.path) };
  const json = newFiles(root, since, JSON_NAME);
  if (json.length) return { source: "json", files: json.sort((a, b) => b.at - a.at).map((f) => f.path) };
  return undefined;
}

function jsonTime(suite, assertions) {
  const spans = [[suite.startTime, suite.endTime], [suite.perfStats?.start, suite.perfStats?.end]];
  for (const [start, end] of spans) if (isNumber(start) && isNumber(end) && end >= start) return (end - start) / 1000;
  return assertions.reduce((sum, a) => sum + num(a?.duration), 0) / 1000;
}

/**
 * The files of a vitest or jest JSON report (both use jest's format); undefined when it is not one. One file that
 * several test projects ran is one entry: its tests and times are added up, and its worst result is kept.
 */
export function fromJson(report, root = ".") {
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) return undefined;
  const byFile = new Map();
  for (const suite of report.testResults) {
    if (!suite || typeof suite !== "object" || typeof suite.name !== "string") return undefined;
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    let result = "passed";
    if (suite.status === "failed" || assertions.some((a) => a?.status === "failed")) result = "failed";
    else if (assertions.every((a) => SKIPPED_STATUS.has(a?.status))) result = "skipped";
    const file = fileName(suite.name, root);
    const time = jsonTime(suite, assertions);
    const e = byFile.get(file);
    if (!e) byFile.set(file, { file, tests: assertions.length, time, result });
    else {
      e.tests += assertions.length;
      e.time += time;
      e.result = worst(e.result, result);
    }
  }
  return [...byFile.values()].map((e) => ({ ...e, time: round(e.time) }));
}

const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]);
export const attr = (s, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(s);
  return m ? unxml(m[1] ?? m[2] ?? "") : undefined;
};

/** Without CDATA sections and comments: test output in them may look like report tags. One pass over the text. */
function withoutRawText(xml) {
  const open = /<!\[CDATA\[|<!--/g;
  let out = "";
  let from = 0;
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    out += xml.slice(from, m.index);
    const close = m[0] === "<!--" ? "-->" : "]]>";
    const end = xml.indexOf(close, open.lastIndex);
    if (end < 0) return out;
    from = end + close.length;
    open.lastIndex = from;
  }
  return out + xml.slice(from);
}

/** The suites of one JUnit report, each with its own test cases (a nested suite keeps its cases itself). */
export function suitesOf(xml) {
  const tag = /<(\/?)(testsuite|testcase|failure|error|skipped)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*'){0,4096})>/g;
  const suites = [];
  const open = [];
  let current;
  for (const [, closing, kind, attrs] of withoutRawText(xml).matchAll(tag)) {
    const selfClosing = attrs.endsWith("/");
    if (kind === "testsuite") {
      current = undefined;
      if (closing) {
        open.pop();
        continue;
      }
      const parent = open.at(-1);
      if (parent) parent.nested = true;
      const suite = { attrs, cases: [], nested: false };
      suites.push(suite);
      if (!selfClosing) open.push(suite);
    } else if (kind === "testcase") {
      if (closing) {
        current = undefined;
        continue;
      }
      const c = { attrs, failed: false, skipped: false };
      open.at(-1)?.cases.push(c);
      current = selfClosing ? undefined : c;
    } else if (!closing && current) {
      if (kind === "skipped") current.skipped = true;
      else current.failed = true;
    }
  }
  // A suite that only holds other suites repeats their totals.
  return suites.filter((s) => s.cases.length || !s.nested);
}

/** The Python file of a pytest class name ("tests.test_a.TestX" → tests/test_a.py), when it exists. */
export function pythonFile(dotted, root) {
  const parts = String(dotted ?? "").split(".");
  if (!parts.every((p) => /^[\w-]+$/.test(p))) return undefined;
  for (let n = Math.min(parts.length, 20); n > 0; n--) {
    const file = `${parts.slice(0, n).join("/")}.py`;
    if (existsSync(join(root, file))) return file;
  }
  return undefined;
}

const worst = (a, b) => (a === "failed" || b === "failed" ? "failed" : a === "passed" || b === "passed" ? "passed" : "skipped");

/**
 * The files of JUnit XML reports. A suite is one file (its `file`, else its name, which is often a class name).
 * pytest puts many files in one suite: there the cases are grouped by their `file`, else by the .py file their
 * class name points to, else by the class name.
 */
export function fromJunit(xmlTexts, root = ".") {
  const byFile = new Map();
  const add = (name, tests, time, result) => {
    const file = fileName(name, root);
    const e = byFile.get(file);
    if (!e) byFile.set(file, { file, tests, time, result });
    else {
      e.tests += tests;
      e.time += time;
      e.result = worst(e.result, result);
    }
  };
  const python = new Map();
  const pythonOf = (dotted) => {
    if (!python.has(dotted)) python.set(dotted, pythonFile(dotted, root));
    return python.get(dotted);
  };
  const caseResult = (c) => (c.failed ? "failed" : c.skipped ? "skipped" : "passed");
  for (const xml of xmlTexts) {
    for (const suite of suitesOf(String(xml))) {
      const name = attr(suite.attrs, "name");
      const suiteFile = attr(suite.attrs, "file");
      const cases = suite.cases.map((c) => ({
        ...c,
        file: attr(c.attrs, "file"),
        // pytest names a module that could not be collected in `name`, with an empty class name.
        cls: attr(c.attrs, "classname") || (name === "pytest" ? attr(c.attrs, "name") : undefined),
        time: num(attr(c.attrs, "time")),
      }));
      const perCase = cases.some((c) => c.file) || (!suiteFile && (name === "pytest" ? cases.length > 0 : cases.some((c) => pythonOf(c.cls))));
      if (perCase) {
        for (const c of cases) add(c.file || pythonOf(c.cls) || c.cls || suiteFile || name || "(unknown)", 1, c.time, caseResult(c));
        continue;
      }
      const declared = attr(suite.attrs, "tests");
      const tests = declared === undefined ? cases.length : num(declared);
      const bad = num(attr(suite.attrs, "failures")) + num(attr(suite.attrs, "errors"));
      // An empty pytest run has no file to name.
      if (name === "pytest" && !suiteFile && !tests && !bad) continue;
      const key = suiteFile || name;
      if (!key) continue;
      const time = attr(suite.attrs, "time");
      const skipped = num(attr(suite.attrs, "skipped"));
      let result = "passed";
      if (bad > 0 || cases.some((c) => c.failed)) result = "failed";
      else if (tests === 0 || skipped >= tests || (cases.length > 0 && cases.every((c) => c.skipped))) result = "skipped";
      add(key, tests, time === undefined ? cases.reduce((sum, c) => sum + c.time, 0) : num(time), result);
    }
  }
  return [...byFile.values()].map((e) => ({ ...e, time: round(e.time) }));
}

/** The content of test-times.json: the files, slowest first, and the suite total. */
export function summarize(entries, source, at = new Date()) {
  const files = [...entries].sort((a, b) => b.time - a.time || (a.file < b.file ? -1 : 1));
  return {
    version: 1,
    source,
    at: at.toISOString(),
    total: {
      files: files.length,
      tests: files.reduce((sum, f) => sum + f.tests, 0),
      time: round(files.reduce((sum, f) => sum + f.time, 0)),
      result: files.reduce((all, f) => worst(all, f.result), "skipped"),
    },
    files,
  };
}

function readReport(path) {
  if (statSync(path).size > MAX_BYTES) throw new Error("larger than 64 MB");
  return readFileSync(path, "utf8");
}

function entriesOf(found, root) {
  if (found.source === "junit") {
    const entries = fromJunit(found.files.map(readReport), root);
    if (!entries.length) throw new Error(NOT_A_REPORT);
    return entries;
  }
  // Newest first: the first one that is a test report counts.
  let broken;
  for (const path of found.files) {
    try {
      const entries = fromJson(JSON.parse(readReport(path)), root);
      if (entries) return entries;
    } catch (e) {
      broken = e;
    }
  }
  if (broken) throw broken;
  return undefined;
}

/** Why a report could not be used, without any of its text. */
function reason(e) {
  if (e instanceof SyntaxError) return NOT_A_REPORT;
  return e?.code ?? (["larger than 64 MB", NOT_A_REPORT].includes(e?.message) ? e.message : "error");
}

/** Writes <run-dir>/test-times.json from the report of the tests that just ran. Never throws. */
export function keep(marker, runDir, root = ".") {
  const target = join(runDir, "test-times.json");
  let tmp;
  try {
    // The times of an earlier test run go first: without a usable report of this one there are none.
    rmSync(target, { force: true });
    const found = findReport(marker, runDir, root);
    if (!found) return { written: false };
    const entries = entriesOf(found, root);
    if (!entries) {
      // A JSON file in the working folder with such a name may be something else; the run folder's one may not.
      if (found.files[0] === join(runDir, "test-report.json")) return { written: false, error: NOT_A_REPORT };
      return { written: false };
    }
    tmp = `${target}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(summarize(entries, found.source), null, 2)}\n`);
    renameSync(tmp, target);
    return { written: true };
  } catch (e) {
    try {
      if (tmp) rmSync(tmp, { force: true });
    } catch { /* nothing more to do */ }
    return { written: false, error: reason(e) };
  }
}

function main() {
  const [marker, runDir, ...rest] = process.argv.slice(2);
  if (!marker || !runDir || rest.length) {
    process.stderr.write("usage: test-times.mjs <marker-file> <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  const { error } = keep(marker, runDir);
  if (error) process.stdout.write(`test-times: the report could not be read (${error})\n`);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
