#!/usr/bin/env node
// Is a failed test run a busy machine, or a real fault? Used by the test steps that are followed by a fix.
//
//   load-check.mjs judge <marker-file> <run-dir> <test-cmd>
//       When every failure of the run is a timeout, prints the command that runs only those test files with one worker
//       (and notes the files in <run-dir>/load-targets.json). Else says why on stderr and exits 1.
//   load-check.mjs snapshot <alone-dir>
//       Before the run alone: notes the reports that are there, so only the reports that run writes count.
//   load-check.mjs alone <run-dir> <alone-dir> <log-file> <exit-code>
//       After the run alone: prints "passed" (every one of the files ran and passed), "failed" (tests failed),
//       "unfinished" (it did not finish or could not run) or "unproven" (exit 0, but not every file is shown to have run).
//   load-check.mjs calm <run-dir>
//       Waits until the load governor (<run-dir>/../../governor/state.json) says the machine is calmer. Exit 0.
//   load-check.mjs busy <run-dir>
//       Writes the reason "the machine was too busy: …" to FACTORY_ENV_STOP_FILE (the run then ends at the step). Exit 1.
//
// Every message starts with "load check: ". A check that cannot run exits 1 (the step then goes on as without it).
// Bad usage exits 2. Env: FACTORY_LOAD_CALM_WAIT_SEC (longest wait; 1800), FACTORY_LOAD_CALM_POLL_MS (30000),
// FACTORY_TEST_SLOT_WAIT_DIR (the wait is recorded there as a pause, so the step's time limit leaves it out).
import { existsSync, readFileSync, realpathSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { reportFiles } from "./failing-tests.mjs";
import { focusedCommand, isFile, JS_FAIL, pytestSpreads, readPackageJson } from "./failed-first.mjs";
import { findReport, fromJson, fromJunit, pythonFile } from "./test-times.mjs";

const TARGETS = "load-targets.json";
const SNAPSHOT = "before.json";
export const BUSY_REASON = "the machine was too busy: the tests failed by timeouts twice and passed alone each time";
/** A reading of the load governor older than this says nothing (HOLD_MS in src/ops/governor.ts). */
const FRESH_MS = 4 * 60_000;
const BUSY_SIGNS = ["hot", "severe", "paused", "tests", "workers", "strain"];
const BLOCK_LINES = 20;

// ── what a timeout looks like ──

/** The start of an error that is a timeout. Only the start counts: "expected timeout to equal 5" is an assertion. */
export const TIMEOUT = new RegExp(
  "^(?:E\\s+)?(?:thrown:\\s*\"?)?(?:Error:\\s*)?(?:" +
    [
      "(?:Test|Hook) timed out in \\d+ ?ms",
      "Exceeded timeout of \\d+ ?ms",
      "Test timeout of \\d+ ?ms exceeded",
      "(?:Failed: )?Timeout \\(?>\\d",
      "panic: test timed out after \\d",
      "test timed out after \\d",
      "[\\w$]+\\(\\) timed out after \\d",
      "(?:[\\w$]+\\.)*(?:[\\w$]*Timeout(?:Exception|Error)|TestTimedOutException|TimeoutExpired)(?=:|\\s+at\\s|\\s*$)",
      // Maven's short summary: "» TestTimedOut test timed out…"
      "»\\s*(?:Timeout|TestTimedOut|ConditionTimeout)(?=\\s|$)",
    ].join("|") +
    ")",
);
const TIMEOUT_TYPE = /(?:^|\.)(?:\w*Timeout(?:Exception|Error)|TestTimedOutException|TimeoutExpired)$/;

const firstLine = (text) => String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
const isTimeout = (f) => TIMEOUT.test(firstLine(f.text)) || TIMEOUT_TYPE.test(f.type ?? "");
const plain = (text) => String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

/** A path below the working folder becomes relative. */
function local(name, root) {
  let out = String(name);
  if (isAbsolute(out)) {
    const bases = [resolve(root)];
    try {
      bases.push(realpathSync(root));
    } catch { /* the plain path is enough */ }
    for (const base of bases) {
      const rel = relative(base, out);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        out = rel.split(sep).join("/");
        break;
      }
    }
  }
  return out.replace(/^\.\//, "");
}

// ── the failures a run names ──

const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]);
const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(s);
  return m ? unxml(m[1] ?? m[2] ?? "") : undefined;
};
const TAG_ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*?)`;

/**
 * One entry for each failure or error of a JUnit report. A report that counts more failures than it names gets an
 * entry without a text, which is not a timeout.
 */
export function failuresFromJunit(xmlText, root = ".") {
  // CDATA is text: tags inside it (a test that prints XML) are not tags of the report
  const xml = String(xmlText)
    .replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => (text === undefined ? "" : xmlEscape(text)));
  const out = [];
  let failingCases = 0;
  for (const m of xml.matchAll(new RegExp(`<testcase\\b${TAG_ATTRS}(?:\\/>|>([\\s\\S]*?)<\\/testcase>)`, "g"))) {
    const inner = m[2] ?? "";
    const tags = [...inner.matchAll(new RegExp(`<(failure|error)\\b${TAG_ATTRS}(?:\\/>|>([\\s\\S]*?)<\\/\\1>)`, "g"))];
    if (!tags.length) continue;
    failingCases++;
    const test = attr(m[1], "name") ?? "";
    const cls = attr(m[1], "classname") || "";
    const file = attr(m[1], "file");
    const target = local(file || pythonFile(cls, root) || cls || test, root);
    for (const [, , attrs, body] of tags) {
      const message = attr(attrs, "message") ?? "";
      out.push({ target, test, text: message.trim() ? message : unxml(body ?? ""), type: attr(attrs, "type") ?? "" });
    }
  }
  let counted = 0;
  for (const m of xml.matchAll(new RegExp(`<testsuite(?=[\\s>])${TAG_ATTRS}\\/?>`, "g"))) {
    counted += (Number(attr(m[1], "failures")) || 0) + (Number(attr(m[1], "errors")) || 0);
  }
  if (counted > failingCases) out.push({ target: "", test: "", text: "" });
  return out;
}

/** One entry for each failure message of a vitest or jest JSON report; undefined when it is not such a report. */
export function failuresFromJson(report, root = ".") {
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) return undefined;
  const out = [];
  for (const suite of report.testResults) {
    const target = local(suite?.name ?? "", root);
    const failed = (Array.isArray(suite?.assertionResults) ? suite.assertionResults : []).filter((a) => a?.status === "failed");
    for (const a of failed) {
      const test = String(a.fullName ?? a.title ?? "");
      const messages = Array.isArray(a.failureMessages) && a.failureMessages.length ? a.failureMessages : [""];
      for (const text of messages) out.push({ target, test, text: plain(text) });
    }
    // a file that could not be loaded, or whose hook failed
    if (suite?.status === "failed" && (!failed.length || (suite.message && !failed.some((a) => a.failureMessages?.length)))) {
      out.push({ target, test: "", text: plain(suite.message ?? "") });
    }
  }
  return out;
}

const PY_HEAD = /^(?:FAILED|ERROR)\s+([^\s:]+\.py)/;
const PY_DASH = /(?<!\s)\s+-\s/g;

/** A pytest summary line: `FAILED file.py`, then an optional `::name`, then an optional ` - message`. */
function pyLine(line) {
  const head = PY_HEAD.exec(line);
  if (!head) return null;
  const rest = line.slice(head[0].length);
  const named = rest.startsWith("::") && rest.length > 2;
  // A name has at least one character, so the message cannot start before the fourth one.
  PY_DASH.lastIndex = named ? 3 : 0;
  const dash = PY_DASH.exec(rest);
  if (!named && rest !== "" && dash?.index !== 0) return null;
  const test = named ? rest.slice(2, dash?.index) : "";
  return { target: head[1], test, inline: dash ? rest.slice(dash.index + dash[0].length).trimStart() : undefined };
}
const GRADLE_LINE = /^((?:[\w$]+\.)*[A-Z][\w$]*)\s>\s(.+?)\sFAILED$/;
const MAVEN_LINE = /^\[ERROR\]\s+((?:[\w$]+\.)*[A-Z][\w$]*)\.([\w$]+)(?=[\s:([]|$)(.*)$/;
const JEST_HEAD = /^\s*●\s+(?!Console\b|Deprecation Warning|Validation Warning)(\S(?:.*\S)?)\s*$/;

/** What a line of a test log starts: a failure, or nothing. */
function headerOf(line) {
  let m;
  if ((m = JS_FAIL.exec(line))) return { kind: "js", target: m[1], test: m[2] ?? "", file: m[2] === undefined && !line.includes("[") };
  if ((m = JEST_HEAD.exec(line))) return { kind: "jest", target: "", test: m[1] };
  const py = pyLine(line);
  if (py) return { kind: "python", ...py };
  if ((m = /^\s*--- FAIL:\s+(\S+)/.exec(line))) return { kind: "go-test", target: "", test: m[1] };
  if ((m = /^FAIL\t(\S+)((?:\s.*)?)$/.exec(line))) return { kind: "go-package", target: m[1], test: "", build: /\[(?:build|setup) failed\]/.test(m[2]) };
  if (/^panic: /.test(line)) return { kind: "go-panic", target: "", test: "", inline: line };
  if ((m = GRADLE_LINE.exec(line))) return { kind: "gradle", target: m[1], test: m[2] };
  if ((m = /^> Task (\S+) FAILED$/.exec(line))) return /test$/i.test(m[1]) ? { kind: "stop" } : { kind: "other", target: "", test: m[1] };
  if (/^[^>\s].*\s>\s.+\sFAILED$/.test(line)) return { kind: "other", target: "", test: line };
  if ((m = MAVEN_LINE.exec(line)) && m[2] !== "java") {
    const rest = m[3].replace(/^(?::\d+)+/, "").replace(/^\([^)]*\)/, "").trim();
    const mark = rest.indexOf("»");
    const summary = mark < 0 ? undefined : rest.slice(mark);
    return { kind: "maven", target: m[1], test: m[2], inline: summary ?? (/^(?:--\s*)?(?:Time elapsed|$)/.test(rest) ? undefined : rest) };
  }
  if (/^\s*FAIL\s+\S/.test(line)) return { kind: "other", target: "", test: line.trim() };
  return undefined;
}

/**
 * The failures a test log names (vitest, jest, pytest, go, gradle, maven). The text of a failure is its message on the
 * same line, else the first line below it. A failure with nothing to read keeps an empty text: it is not a timeout.
 */
export function failuresFromLog(text) {
  const lines = plain(text).split(/\r?\n/);
  const heads = [];
  lines.forEach((line, at) => {
    const h = headerOf(line);
    if (h) heads.push({ ...h, at });
  });
  heads.forEach((h, i) => {
    const end = Math.min(heads[i + 1]?.at ?? lines.length, h.at + 1 + BLOCK_LINES);
    const block = lines.slice(h.at + 1, end).filter((l) => !/^test-silence: /.test(l));
    h.text = h.inline ?? firstLine(block.join("\n"));
    h.empty = !block.some((l) => l.trim());
  });
  // vitest prints one error under several headers that share it
  for (let i = heads.length - 2; i >= 0; i--) {
    const h = heads[i], next = heads[i + 1];
    if (h.kind === "js" && next.kind === "js" && !h.file && !next.file && h.empty) h.text = next.text;
  }
  const out = [];
  let jsFile = "";
  let goTests = [];
  let goPanic;
  heads.forEach((h, i) => {
    if (h.kind === "stop") return;
    if (h.kind === "js") {
      jsFile = h.target;
      // jest's "FAIL file" only names the file of the "●" failures below it
      if (h.file && heads[i + 1]?.kind === "jest") return;
      out.push({ target: h.target, test: h.test, text: h.file ? "" : h.text });
    } else if (h.kind === "jest") out.push({ target: jsFile, test: h.test, text: h.text });
    else if (h.kind === "go-test") goTests.push(h);
    else if (h.kind === "go-panic") goPanic = h;
    else if (h.kind === "go-package") {
      // a parent test only repeats what its subtests say
      const tests = goTests.filter((t) => !(t.empty && goTests.some((s) => s.test.startsWith(`${t.test}/`))));
      for (const t of tests) out.push({ target: h.target, test: t.test, text: t.text });
      if (goPanic) out.push({ target: h.target, test: "", text: goPanic.text });
      else if (!tests.length) out.push({ target: h.target, test: "", text: "", ...(h.build ? { build: true } : {}) });
      goTests = [];
      goPanic = undefined;
    } else out.push({ target: h.target, test: h.test, text: h.text });
  });
  // Go failures that no package line followed (the run was cut off)
  for (const t of goTests) out.push({ target: "", test: t.test, text: t.text });
  if (goPanic) out.push({ target: "", test: "", text: goPanic.text });
  return out;
}

const all = (text, re) => [...text.matchAll(re)];
const most = (text, re) => Math.max(0, ...all(text, re).map((m) => Number(m[1])));
const sum = (list) => list.reduce((a, b) => a + b, 0);

/** The counts of pytest's summary lines ("1 failed, 2 passed in 0.5s"), without the time. */
const pytestSummaries = (log) =>
  all(log, /^(?:=+ )?(\d+ (?:failed|passed|errors?|skipped)\b.*)$/gm)
    .map((m) => m[1].split(/ in [\d.]+s\b/))
    .filter((parts) => parts.length > 1)
    .map((parts) => parts[0]);

/** How many tests and test files the runner's own summary lines count as failed (0: it says nothing). */
function reported(text) {
  const log = plain(text);
  const tests = Math.max(
    most(log, /^[^\S\r\n\u2028\u2029]*Tests\s+(\d+) failed\b/gm),
    most(log, /^Tests:\s+(\d+) failed\b/gm),
    sum(all(log, /\b\d+ tests? completed, (\d+) failed/g).map((m) => Number(m[1]))),
    sum(all(log, /^(?:\[[A-Z]+\]\s+)?Tests run: \d+, Failures: (\d+), Errors: (\d+), Skipped: \d+\s*$/gm).map((m) => Number(m[1]) + Number(m[2]))),
    ...pytestSummaries(log).map((counts) => sum(all(counts, /(?<!\d)(\d+) (?:failed|errors?)\b/g).map((n) => Number(n[1])))),
  );
  const files = Math.max(most(log, /^[^\S\r\n\u2028\u2029]*Test Files\s+(\d+) failed\b/gm), most(log, /^Test Suites:\s+(\d+) failed\b/gm));
  // vitest: errors outside any test (an unhandled rejection)
  const outside = /^[^\S\r\n\u2028\u2029]*Errors\s+\d+ errors?\b/m.test(log);
  return { tests, files, outside };
}

// ── the reports of one run ──

const mtime = (path) => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** The vitest or jest JSON report files that are there: the run folder's own, and those in the working folder. */
function jsonReports(runDir, root) {
  const own = join(runDir, "test-report.json");
  const found = findReport(undefined, runDir, root);
  const others = found?.source === "json" ? found.files : [];
  return [...new Set([...(existsSync(own) ? [own] : []), ...others])];
}

/** Every failure the evidence of a full run names, one list per source. Throws when a fresh report cannot be read. */
function evidence(marker, runDir, root) {
  const since = mtime(marker);
  if (since === undefined) throw new Error("the marker of the test run is missing");
  const junit = reportFiles(root, since).flatMap((f) => failuresFromJunit(readFileSync(f, "utf8"), root));
  const json = jsonReports(runDir, root).filter((f) => (mtime(f) ?? 0) >= since).flatMap((f) => {
    const failures = failuresFromJson(JSON.parse(readFileSync(f, "utf8")), root);
    if (!failures) throw new Error("a test report cannot be read");
    return failures;
  });
  const log = readFileSync(join(runDir, "tests.log"), "utf8");
  return { junit, json, logged: failuresFromLog(log), log };
}

/** A test name without the "(...)" at its end. */
function withoutArguments(name) {
  const open = name.indexOf("(", name.lastIndexOf("\n") + 1);
  return open >= 0 && name.endsWith(")") ? name.slice(0, open) : name;
}

/** One test, whether its class is written with or without the package. */
const testKey = (f) => `${/^(?:[\w$]+\.)*[A-Z][\w$]*$/.test(f.target) ? f.target.split(".").at(-1) : f.target}\t${withoutArguments(f.test)}`;

/**
 * Whether every failure of the last test run is a timeout (or the run was stopped for silence), and the command that
 * runs only those test files with one worker. All sources count: one failure that is not a timeout, or that cannot
 * be read or named, rules the check out. With `o.anyFailure` (the self-update) a failure of any kind may be run again.
 */
export function judge(marker, runDir, cmd, o = {}) {
  const root = o.root ?? ".";
  const { junit, json, logged, log } = evidence(marker, runDir, root);
  const last = plain(log).trimEnd().split("\n").at(-1) ?? "";
  const silent = /^test-silence: stopped — /.test(last);
  if (silent && /could not be stopped/.test(last)) return { ok: false, why: "some processes of the stopped tests are still there" };
  const failures = [...junit, ...json, ...logged];
  if (!failures.length) {
    return { ok: false, why: silent ? "the tests were stopped for silence and no test file can be named" : "no failing test could be named" };
  }
  const count = reported(log);
  if (o.anyFailure && count.outside) return { ok: false, why: "there are errors outside any test" };
  if (!o.anyFailure && (!failures.every(isTimeout) || count.outside)) return { ok: false, why: "not every failing test failed by a timeout" };
  const named = Math.max(...[junit, json, logged].map((list) => new Set(list.map(testKey)).size));
  if (count.tests > named) return { ok: false, why: "not every failing test could be named" };
  const targets = [...new Set(failures.map((f) => f.target))];
  if (targets.some((t) => !t)) return { ok: false, why: "not every failing test file could be named" };
  if (count.files > targets.length) return { ok: false, why: "not every failing test file could be named" };
  const options = { packageJson: o.packageJson ?? null, exists: o.exists ?? (() => false), pytestSpreads: !!o.pytestSpreads };
  const list = targets.map((target) => ({ target, test: "" }));
  let command = focusedCommand(cmd, list, { ...options, oneWorker: true, complete: true });
  if (!command) {
    if (!focusedCommand(cmd, list, options)) return { ok: false, why: "this test command cannot run single test files" };
    if (!focusedCommand(cmd, list, { ...options, complete: true })) return { ok: false, why: "not every failing test file can be run on its own" };
    return { ok: false, why: "this test command cannot be held to one worker" };
  }
  // pytest names the tests that passed only with -rA: that shows every file ran
  if (targets.every((t) => t.endsWith(".py"))) command += " -rA";
  return { ok: true, command, targets, failures: failures.map(({ target, test }) => ({ target, test })) };
}

// ── the run alone ──
const REPORT_NAME = /^TEST-.*\.xml$|^junit.*\.xml$/;
const stamp = (path) => {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "";
  }
};

/** The report files in the working folder with their time and size, as they are now. */
export function snapshot(aloneDir, root = ".") {
  const found = [...reportFiles(root, 0), ...jsonReports(aloneDir, root)];
  writeFileSync(join(aloneDir, SNAPSHOT), JSON.stringify(Object.fromEntries(found.map((f) => [f, stamp(f)]))));
}

/** The reports the run alone wrote: new or changed since the snapshot. Without a snapshot none counts. */
function aloneReports(aloneDir, root) {
  let before;
  try {
    before = JSON.parse(readFileSync(join(aloneDir, SNAPSHOT), "utf8"));
  } catch {
    return { junit: [], json: [] };
  }
  const fresh = (f) => stamp(f) !== before[f];
  return {
    junit: reportFiles(root, 0).filter((f) => REPORT_NAME.test(f.split(sep).at(-1)) && fresh(f)),
    json: jsonReports(aloneDir, root).filter(fresh),
  };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isClass = (t) => /^(?:[a-z_$][\w$]*\.)*[A-Z][\w$]*$/.test(t);
const sameTarget = (file, t) => file === t || file.endsWith(`/${t}`) || (isClass(t) && file.endsWith(`.${t}`));

/** Whether the log shows that this one file, class or package ran tests that passed. */
function loggedPass(log, target) {
  const t = escape(target);
  if (new RegExp(`^\\s*(?:✓|✔|√|PASS)\\s+(?:\\|[^|]*\\|\\s+)?${t}(?=\\s|$)`, "m").test(log)) return true;
  if (new RegExp(`^(?:PASSED\\s+${t}::|${t}::\\S+\\s+PASSED\\b)`, "m").test(log)) return true;
  if (new RegExp(`^ok\\s+${t}\\s(?!.*(?:\\[no tests|\\(cached\\)))`, "m").test(log)) return true;
  if (!isClass(target)) return false;
  const maven = new RegExp(`Tests run: (\\d+), Failures: 0, Errors: 0, Skipped: (\\d+),.* (?:--|-) in (?:[\\w$]+\\.)*${t}\\s*$`, "gm");
  return all(log, maven).some((m) => Number(m[1]) > Number(m[2]));
}

/** Whether the summary lines count every one of the chosen files as passed. */
function summaryPass(log, count) {
  const files = [/^[^\S\r\n\u2028\u2029]*Test Files\s+(\d+) passed \((\d+)\)/m, /^Test Suites:\s+(\d+) passed, (\d+) total/m];
  if (files.some((re) => {
    const m = re.exec(log);
    return m && m[1] === m[2] && Number(m[1]) >= count;
  })) return true;
  // with one file, any passed test is a test of that file
  return count === 1 && [/^[^\S\r\n\u2028\u2029]*Tests\s+[1-9]\d* passed\b/m, /^Tests:\s+(?:\d+ \w+, )*[1-9]\d* passed\b/m, /^(?:=+ )?(?:\d+ \w+, )*[1-9]\d* passed\b.* in [\d.]+s/m].some((re) => re.test(log));
}

/** How the run alone ended: "passed", "failed", "unfinished" (did not finish or could not run) or "unproven". */
export function aloneResult(targets, aloneDir, logText, code, root = ".") {
  const log = plain(logText);
  const reports = aloneReports(aloneDir, root);
  const junit = reports.junit.map((f) => readFileSync(f, "utf8"));
  const json = reports.json.map((f) => JSON.parse(readFileSync(f, "utf8")));
  if (Number(code) !== 0) {
    // the slot, the time limit, the watchdog, a program that is not there, a signal
    if ([75, 124, 125, 126, 127].includes(Number(code)) || Number(code) >= 128) return "unfinished";
    const failures = [...junit.flatMap((x) => failuresFromJunit(x, root)), ...json.flatMap((x) => failuresFromJson(x, root) ?? []), ...failuresFromLog(log).filter((f) => !f.build)];
    return failures.some((f) => f.target) || reported(log).tests > 0 ? "failed" : "unfinished";
  }
  const entries = [...(junit.length ? fromJunit(junit, root) : []), ...json.flatMap((x) => fromJson(x, root) ?? [])];
  if (!targets.length || entries.some((e) => e.result === "failed")) return "unproven";
  const reportedPass = (t) => entries.some((e) => sameTarget(e.file, t) && e.result === "passed" && e.tests > 0);
  if (targets.every((t) => reportedPass(t) || loggedPass(log, t))) return "passed";
  // a report of this run that lacks a file is believed over the totals
  return !entries.length && summaryPass(log, targets.length) ? "passed" : "unproven";
}

// ── waiting for a calmer machine ──
/** The governor's reading: undefined when there is none that is fresh; else whether the machine is busy. */
function reading(governorDir, now) {
  try {
    const s = JSON.parse(readFileSync(join(governorDir, "state.json"), "utf8"));
    if (!(now - Date.parse(s.at) <= FRESH_MS)) return undefined;
    return { busy: BUSY_SIGNS.some((k) => !!s[k]) };
  } catch {
    return undefined;
  }
}

/** Waits (at most `waitMs`) while the machine is busy; returns the line that says what happened. */
export async function waitCalm({ governorDir, waitMs, pollMs, waitDir, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const start = now();
  let record = "";
  const minutes = () => Math.round((now() - start) / 60_000);
  try {
    for (let waited = false; ; waited = true) {
      const r = reading(governorDir, now());
      if (!r) return "no reading of the load governor — running the whole suite again now";
      if (!r.busy) return waited ? `waited ${minutes()} min for a calmer machine` : "the machine is calm";
      const left = waitMs - (now() - start);
      if (left <= 0) return `still busy after ${minutes()} min — running the whole suite again anyway`;
      if (!waited && waitDir) {
        try {
          const file = join(waitDir, `${start}-${process.pid}-pause.wait`);
          writeFileSync(file, "");
          record = file;
        } catch { /* not recorded: the wait then counts against the step's time limit */ }
      }
      // a record that is not touched for 15 s no longer counts
      await sleep(Math.min(record ? Math.min(pollMs, 5000) : pollMs, left));
      if (record) {
        try {
          const at = new Date();
          utimesSync(record, at, at);
        } catch { /* not recorded */ }
      }
    }
  } finally {
    if (record) {
      try {
        renameSync(record, record.replace(/\.wait$/, ".done"));
      } catch { /* the file counts up to its last touch */ }
    }
  }
}

/** Notes why the run ends at this step; returns the reason. */
export function busyStop(runDir, file = process.env.FACTORY_ENV_STOP_FILE) {
  writeFileSync(file || join(runDir, "env-stop.txt"), `${BUSY_REASON}\n`);
  return BUSY_REASON;
}

// ── command line ──
const say = (text) => process.stdout.write(`load check: ${text}\n`);
const num = (v, d) => (/^\d+$/.test(v ?? "") ? Number(v) : d);

async function main() {
  const [mode, ...a] = process.argv.slice(2);
  if (mode === "judge" && a.length === 3) {
    const r = judge(a[0], a[1], a[2], { packageJson: readPackageJson(), exists: isFile, pytestSpreads: pytestSpreads(".") });
    if (!r.ok) {
      process.stderr.write(`load check: ${r.why}\n`);
      process.exitCode = 1;
      return;
    }
    writeFileSync(join(a[1], TARGETS), JSON.stringify(r.targets));
    writeFileSync(join(a[1], "load-failures.json"), JSON.stringify(r.failures)); // read by tools/quarantine.mjs
    process.stdout.write(`${r.command}\n`);
  } else if (mode === "snapshot" && a.length === 1) snapshot(a[0]);
  else if (mode === "alone" && a.length === 4 && /^\d+$/.test(a[3])) {
    const targets = JSON.parse(readFileSync(join(a[0], TARGETS), "utf8"));
    process.stdout.write(`${aloneResult(targets, a[1], readText(a[2]), Number(a[3]))}\n`);
  } else if (mode === "calm" && a.length === 1) {
    say(await waitCalm({
      governorDir: join(a[0], "..", "..", "governor"),
      waitMs: num(process.env.FACTORY_LOAD_CALM_WAIT_SEC, 1800) * 1000,
      pollMs: num(process.env.FACTORY_LOAD_CALM_POLL_MS, 30_000) || 30_000,
      waitDir: process.env.FACTORY_TEST_SLOT_WAIT_DIR || "",
    }));
  } else if (mode === "busy" && a.length === 1) {
    say(busyStop(a[0]));
    process.exitCode = 1;
  } else {
    process.stderr.write("usage: load-check.mjs judge <marker-file> <run-dir> <test-cmd> | snapshot <alone-dir> | alone <run-dir> <alone-dir> <log-file> <exit-code> | calm <run-dir> | busy <run-dir>\n");
    process.exitCode = 2;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) {
  try {
    await main();
  } catch (e) {
    // no text of a report or log: only what kind of error it was
    process.stderr.write(`load check: could not run (${e.code ?? (e instanceof SyntaxError ? "a report cannot be read" : String(e.message).split("\n")[0].slice(0, 200))})\n`);
    process.exitCode = 1;
  }
}
