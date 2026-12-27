#!/usr/bin/env node
// Before a review, runs each new or changed test file alone and compares its time with the time budget.
//
//   test-budget.mjs <run-dir> <slots-dir> <test-cmd>
//       Reads the changed files of the repository in the working folder (the pending changes; for a local project also the
//       commits of the feature branch). Each test file runs alone, in a test slot, with a time limit. Prints one line per
//       file, or one line that says why nothing was checked. It also writes <run-dir>/testing-note.md (a TESTING.md
//       template for the story report) when the repository has no docs/TESTING.md, and removes it otherwise.
//   Env: FACTORY_VAR_TEST_FILE_BUDGET_SEC (default 20, 0 = off), FACTORY_VAR_PROPOSE_TESTING_DOC (no = off),
//        FACTORY_VAR_GITHUB_REPO and FACTORY_VAR_DEVELOP_BRANCH (local projects), FACTORY_TOOLS,
//        FACTORY_GIT (the git program for its own calls; it is removed from the environment of the test runs),
//        FACTORY_TEST_SLOT_MAX_WAIT_SEC (caps the wait for a slot of each file run; `factory-check budget` sets it).
//   Exit 0 unless the check itself failed (then 1, and the line says so); exit 2 on bad usage.
//   Each file run is recorded as `alone` in the step's test-runs record, so the monitor can compare the time per file.
//   A file over the budget is also recorded as `over`, so the monitor does not judge that visit's time (#2015).
//
// A file's time comes from the report of its own run (written after it started, and naming it). Without one, the time of
// the command counts, unless the command does more than run tests (` && `) or is Gradle or Maven (they may skip the run,
// and their time includes the build). File names come from git: only focusedCommand (strict patterns, quoted) puts one
// into a command.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { focusedCommand } from "./failed-first.mjs";
import { findReport, fromJson, fromJunit } from "./test-times.mjs";

const DEFAULT_BUDGET = 20;
const MAX_BUDGET = 3600;
/** All the measuring of one step; files after it are named as not measured. The step's own time limit is longer. */
const TOTAL_SEC = 3000;
const MAX_READ = 1024 * 1024;

const JS_TEST = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$)/;
const PY_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
const JVM_TEST = /(?:^|\/)src\/test\/(?:java|kotlin)\/((?:[^/]+\/)*[^/]*(?:Test|Tests|IT|Spec))\.(?:java|kt)$/;

/** What a test file is run as; undefined when it is not a test file. */
export function testTarget(path) {
  if (JS_TEST.test(path) && !path.endsWith(".d.ts")) return { kind: "file", target: path };
  if (PY_TEST.test(path)) return { kind: "python", target: path };
  if (path.endsWith("_test.go")) {
    const dir = posix.dirname(path);
    return { kind: "go", target: dir === "." ? "." : `./${dir}` };
  }
  const jvm = JVM_TEST.exec(path);
  return jvm ? { kind: "java", target: jvm[1].replaceAll("/", ".") } : undefined;
}

export const changedTestFiles = (names) => [...new Set(names)].filter((n) => testTarget(n));

export function budgetOf(value) {
  const text = String(value ?? "").trim();
  if (!text) return { seconds: DEFAULT_BUDGET };
  if (/^\d+$/.test(text) && Number(text) <= MAX_BUDGET) return { seconds: Number(text) };
  return { seconds: DEFAULT_BUDGET, note: `test_file_budget_sec is not a whole number from 0 to ${MAX_BUDGET}: using ${DEFAULT_BUDGET} s` };
}

export const limitOf = (budget) => Math.max(60, 3 * budget);

/** The comments that stand on their own line, as text. Strings (and, in JS, regular expressions) are not comments. */
function ownLineComments(text, python) {
  const out = [];
  const n = text.length;
  let i = 0;
  let lineStart = true; // only white space so far on this line
  let last = ""; // the last code character, to tell a regular expression from a division
  const braces = []; // for `${…}` in template strings: the open braces inside each
  const skipString = (quote, multiline) => {
    while (i < n) {
      if (text[i] === "\\") i += 2;
      else if (text.startsWith(quote, i)) {
        i += quote.length;
        return;
      } else if (!multiline && text[i] === "\n") return;
      else i++;
    }
  };
  const template = () => {
    while (i < n) {
      if (text[i] === "\\") i += 2;
      else if (text[i] === "`") {
        i++;
        return;
      } else if (text.startsWith("${", i)) {
        i += 2;
        braces.push(0);
        return;
      } else i++;
    }
  };
  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const own = lineStart;
    lineStart = false;
    if (python ? c === "#" : text.startsWith("//", i)) {
      let end = text.indexOf("\n", i);
      if (end < 0) end = n;
      if (own) out.push(text.slice(i, end));
      i = end;
    } else if (!python && text.startsWith("/*", i)) {
      let end = text.indexOf("*/", i + 2);
      if (end < 0) end = n;
      const lines = text.slice(i, end).split("\n");
      out.push(...(own ? lines : lines.slice(1)));
      i = end + 2;
    } else if (python && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const quote = text.slice(i, i + 3);
      i += 3;
      skipString(quote, true);
      last = "x";
    } else if (c === '"' || c === "'") {
      i++;
      skipString(c, false);
      last = "x";
    } else if (!python && c === "`") {
      i++;
      template();
      last = "x";
    } else if (!python && c === "/" && (!last || "(,=:[!&|?{};+-*<>~^%".includes(last))) {
      let inClass = false;
      for (i++; i < n && text[i] !== "\n"; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
        else if (text[i] === "/" && !inClass) {
          i++;
          break;
        }
      }
      last = "x";
    } else {
      i++;
      last = c;
      if (braces.length && c === "{") braces[braces.length - 1]++;
      else if (braces.length && c === "}") {
        if (braces.at(-1) === 0) {
          braces.pop();
          template();
        } else braces[braces.length - 1]--;
      }
    }
  }
  return out;
}

/** The reason of a `test-budget:` comment line in a test file; undefined when there is none or it is empty. */
export function reasonIn(text, file = "x.js") {
  for (const comment of ownLineComments(String(text), file.endsWith(".py"))) {
    const m = /^[\s/*#]*test-budget:(.*)$/.exec(comment.replace(/\r$/, ""));
    if (!m) continue;
    const reason = m[1].replace(/\*\/.*$/, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 200);
    if (reason) return reason;
  }
  return undefined;
}

const realFs = { open: openSync, write: (fd, text) => writeSync(fd, text), close: closeSync };
const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW } = fsConstants;

/**
 * Records one file over its budget as `over` in the step's test-runs record (#2015), so the monitor does not judge the
 * visit's time. Nothing is written without FACTORY_TEST_SLOT_WAIT_DIR, or inside a test slot (like tools/test-slot). When
 * the line cannot be added, this writer makes its own marker `test-runs.over-<pid>-<time>.missing` (exclusive, no link
 * followed): the counts are then not known. When that also fails, it throws, so the step fails visibly.
 */
export function recordOver(env = process.env, fsOps = realFs) {
  const dir = recordFolder(env);
  if (!dir) return false;
  try {
    putFile(fsOps, join(dir, "test-runs"), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, "over\n");
    return false;
  } catch (cause) {
    try {
      putFile(fsOps, join(dir, `test-runs.over-${process.pid}-${Date.now()}.missing`), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, "");
      return true;
    } catch (markerError) {
      // The same writer made this marker a moment ago (same pid and millisecond): the record is already marked.
      if (markerError?.code === "EEXIST") return true;
      throw new Error("test-budget: could not record a file over its budget, nor mark the record as incomplete", { cause: markerError ?? cause });
    }
  }
}

/**
 * Marks the step's record as not complete while this check runs (#2015). The name is the one test-slot uses for a command
 * (`test-runs.<ms>-<pid>.pending`), so older readers also take it as a marker. It stays when the check stops before every
 * file is recorded; only a finished check removes it (clearPending). Throws when it cannot be made.
 */
export function markPending(env = process.env, fsOps = realFs) {
  const dir = recordFolder(env);
  if (!dir) return undefined;
  const path = join(dir, `test-runs.${Date.now()}-${process.pid}.pending`);
  putFile(fsOps, path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, "");
  return path;
}

/** Removes the marker of markPending once every file of the check is recorded. */
export function clearPending(path) {
  if (path) rmSync(path, { force: true });
}

/** The folder where this process records its runs, or undefined: none without one, and none inside a test slot. */
function recordFolder(env) {
  return env.FACTORY_TEST_SLOT_WAIT_DIR && !env.FACTORY_IN_TEST_SLOT ? env.FACTORY_TEST_SLOT_WAIT_DIR : undefined;
}

/** Writes all of `text` to a new or appended file. A short write throws, so the caller marks the record as not complete. */
function putFile(fsOps, path, flags, text) {
  const fd = fsOps.open(path, flags, 0o600);
  try {
    const want = Buffer.byteLength(text);
    if (want && fsOps.write(fd, text) !== want) throw new Error("test-budget: short write to the test run record");
  } finally {
    fsOps.close(fd);
  }
}

const seconds = (t) => `${Math.round(t * 10) / 10} s`;

/** The line of one file, and whether it is over the budget. */
export function verdictLine(budget, r) {
  const why = r.reason ? `reason in the file: ${r.reason}` : "no test-budget: reason in the file";
  if (r.unmeasured) return { over: false, line: `${r.file}  not measured: ${r.unmeasured}` };
  if (r.stopped !== undefined) return { over: true, line: `OVER  ${r.file}  stopped at ${r.stopped} s (budget ${budget} s) — ${why}` };
  if (r.failed) return { over: false, line: `${r.file}  failed when run alone (a note, not a time verdict)` };
  if (r.seconds > budget) return { over: true, line: `OVER  ${r.file}  ${seconds(r.seconds)} (budget ${budget} s) — ${why}` };
  return { over: false, line: `ok    ${r.file}  ${seconds(r.seconds)}` };
}

export function testingNote(template) {
  return [
    "<details><summary>💡 This repository has no <code>docs/TESTING.md</code>. Here is a short template for one.</summary>",
    "",
    "````markdown",
    template.trimEnd(),
    "````",
    "",
    "Turn this tip off with `propose_testing_doc: no`.",
    "",
    "</details>",
    "",
  ].join("\n");
}

function note(runDir) {
  const path = join(runDir, "testing-note.md");
  rmSync(path, { force: true });
  if (process.env.FACTORY_VAR_PROPOSE_TESTING_DOC === "no" || existsSync("docs/TESTING.md") || existsSync("TESTING.md")) return;
  writeFileSync(path, testingNote(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "templates", "TESTING.md"), "utf8")));
}

// FACTORY_GIT (set by `factory-check budget`) is the real git past the read-only wrapper of an agent step. Only these own
// git calls use it; the test subprocess of a file run never gets it (see measure).
const git = (...args) => execFileSync(process.env.FACTORY_GIT || "git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);

function isFile(path) {
  try {
    return lstatSync(path).isFile(); // a link is not followed: its target may be anything
  } catch {
    return false;
  }
}

/** The new and changed files that still exist: pending ones, and for a local project the commits of the feature branch. */
function changedNames() {
  const diff = (range) => git("diff", "--name-only", "-z", "--diff-filter=AMR", range, "--");
  const names = [...diff("HEAD"), ...git("ls-files", "-z", "--others", "--exclude-standard")];
  const develop = process.env.FACTORY_VAR_DEVELOP_BRANCH;
  if (develop && (process.env.FACTORY_VAR_GITHUB_REPO ?? "").startsWith("local:")) {
    try {
      names.push(...diff(`origin/${develop}...HEAD`));
    } catch { /* no such branch: the pending changes only */ }
  }
  return names.filter(isFile);
}

/** The kind of test target the last part of a test command takes. */
function kindOf(cmd) {
  const part = cmd.split(" && ").at(-1).trim();
  if (/^(?:\.\/gradlew|gradle|\.\/mvnw|mvn)(?= |$)/.test(part)) return "java";
  if (/^(?:pytest|py\.test|python[\d.]* -m pytest)(?= |$)/.test(part)) return "python";
  if (/^go test(?= |$)/.test(part)) return "go";
  return "file";
}
const PROBE = { file: "a.test.js", python: "test_a.py", java: "ATest" };

/**
 * Whether a name in a report means this target. A JS or TS file must match exactly: a filter such as `a.test.ts` also runs
 * `extra.test.ts` in the same run, and that file's time is not this file's.
 */
export function namesTarget(entry, kind, target) {
  const file = entry.replace(/^\.\//, "");
  if (kind === "java") return file === target || file.startsWith(`${target}$`);
  if (kind === "file") return file === target;
  if (kind !== "python") return false;
  const module = target.replace(/\.py$/, "").replaceAll("/", ".");
  return file === target || file === module || file.startsWith(`${module}.`);
}

/**
 * The time limit of one alone run, and whether the step's own measuring time is what ends it first. A stop at a limit
 * that the step's time caused says nothing about the budget.
 */
export function capOf(budget, left) {
  const full = limitOf(budget);
  return left < full ? { limit: left, byDeadline: true } : { limit: full, byDeadline: false };
}

/** The time of the target in the report of the run that started at the marker; undefined when no such report names it. */
export function reportTime(marker, dir, kind, target, root = ".") {
  try {
    const found = findReport(marker, dir, root, 0);
    if (!found) return undefined;
    const read = (p) => (lstatSync(p).size > 64 * MAX_READ ? "" : readFileSync(p, "utf8"));
    const entries = found.source === "junit" ? fromJunit(found.files.map(read), root) : (fromJson(JSON.parse(read(found.files[0])), root) ?? []);
    const mine = entries.filter((e) => namesTarget(e.file, kind, target));
    return mine.length ? mine.reduce((sum, e) => sum + e.time, 0) : undefined;
  } catch {
    return undefined;
  }
}

function measure({ runDir, slotsDir, cmd, focused, target, kind, index, limit, wait }) {
  const dir = join(runDir, "test-budget", String(index));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const marker = join(dir, "marker");
  const started = join(dir, "started");
  const logFile = join(dir, "output.log");
  writeFileSync(marker, "");
  const log = openSync(logFile, "w");
  let run;
  const { FACTORY_GIT: _realGit, ...inherited } = process.env; // the real git handle stays with this helper
  try {
    run = spawnSync(join(process.env.FACTORY_TOOLS || dirname(fileURLToPath(import.meta.url)), "test-slot"), [slotsDir, "sh", "-c", focused], {
      stdio: ["ignore", log, log],
      env: {
        ...inherited,
        FACTORY_TEST_SLOT_LIMIT_SEC: String(limit),
        FACTORY_TEST_SLOT_WAIT_SEC: String(wait),
        FACTORY_TEST_SLOT_STARTED_FILE: started,
        FACTORY_TEST_REPORT_DIR: dir,
        FACTORY_TEST_SLOT_KIND: "alone",
      },
    });
  } finally {
    closeSync(log);
  }
  const ended = Date.now();
  const last = readFileSync(logFile, "utf8").trimEnd().split("\n").at(-1) ?? "";
  if (run.error) return { unmeasured: "the test run could not be started" };
  if (run.status === 124 && last.startsWith("test-slot: stopped after")) return { stopped: limit };
  if (run.status === 75) return { unmeasured: "no test slot came free" };
  if (run.status !== 0) return { failed: true };
  const reported = reportTime(marker, dir, kind, target);
  if (reported !== undefined) return { seconds: reported };
  // Only pytest's path filter runs exactly the file it names, so only its wall time is a fair stand-in for a missing report.
  if (kind !== "python") return { unmeasured: "no new report names this file" };
  if (cmd.includes(" && ")) return { unmeasured: "no report names this file, and the command does more than run tests" };
  // The started file holds whole seconds.
  const at = isFile(started) ? Number(readFileSync(started, "utf8").trim()) : Number.NaN;
  return at > 0 ? { seconds: Math.max(0, ended / 1000 - at - 0.5) } : { unmeasured: "no report names this file" };
}

function readReason(file) {
  try {
    return lstatSync(file).size > MAX_READ ? undefined : reasonIn(readFileSync(file, "utf8"), file);
  } catch {
    return undefined;
  }
}

function check(runDir, slotsDir, cmd, say) {
  const budget = budgetOf(process.env.FACTORY_VAR_TEST_FILE_BUDGET_SEC);
  if (budget.seconds === 0) return say("time budget: off (test_file_budget_sec is 0)");
  if (!cmd) return say("time budget: not checked — there is no test command");
  const files = changedTestFiles(changedNames());
  if (!files.length) return say("time budget: not checked — no new or changed test files");
  const kind = kindOf(cmd);
  if (kind === "go") return say("time budget: not checked — go test runs a whole package, not one file");
  let packageJson = null;
  try {
    packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  } catch { /* not a Node project */ }
  if (!focusedCommand(cmd, [{ target: PROBE[kind], test: "" }], { packageJson, exists: () => true })) {
    return say(`time budget: not checked — \`${cmd}\` cannot run one test file alone`);
  }
  if (budget.note) say(budget.note);
  say(`time budget: ${budget.seconds} s per test file, each run alone`);
  const end = Date.now() + TOTAL_SEC * 1000;
  const waitEnv = process.env.FACTORY_TEST_SLOT_MAX_WAIT_SEC ?? "";
  const maxWait = /^\d{1,6}$/.test(waitEnv) ? Math.min(600, Number(waitEnv)) : 600;
  let over = 0;
  // Kept when a file's line could not be added: an older reader ignores the writer's own marker, but not this one.
  let incomplete = false;
  const pending = markPending();
  files.forEach((file, index) => {
    const t = testTarget(file);
    const left = Math.floor((end - Date.now()) / 1000);
    const focused = t.kind === kind ? focusedCommand(cmd, [{ target: t.target, test: "" }], { packageJson, exists: isFile }) : "";
    let result;
    if (!focused) result = { unmeasured: "the test command cannot run this file alone" };
    else if (left < 30) result = { unmeasured: `the time of this step for measuring (${TOTAL_SEC} s) is used up` };
    else {
      const cap = capOf(budget.seconds, left);
      result = measure({ runDir, slotsDir, cmd, focused, target: t.target, kind, index, limit: cap.limit, wait: Math.min(maxWait, Math.floor(left / 2)) });
      // Stopped by the step's measuring time, before the budget's own limit: it says nothing about the budget.
      if (result.stopped !== undefined && cap.byDeadline) result = { unmeasured: `the measuring time of this step (${TOTAL_SEC} s) ran out first` };
    }
    const verdict = verdictLine(budget.seconds, { file: JSON.stringify(file).slice(1, -1), reason: readReason(file), ...result });
    // The verdict is printed first: a record that cannot be written then still leaves the line in the output.
    say(verdict.line);
    if (verdict.over) {
      over++;
      if (recordOver()) incomplete = true;
    }
  });
  if (over) say(`${over} file(s) over the budget.`);
  if (!incomplete) clearPending(pending);
}

/** Runs the check; a failure is said in one line and gives exit status 1 (the flow then reads the line). */
export function guarded(run, say) {
  try {
    run();
    return 0;
  } catch (e) {
    say(`time budget: not checked — the check stopped with an error (${e?.code ?? "error"})`);
    return 1;
  }
}

function main() {
  const [runDir, slotsDir, cmd, ...rest] = process.argv.slice(2);
  if (!runDir || !slotsDir || cmd === undefined || rest.length) {
    process.stderr.write("usage: test-budget.mjs <run-dir> <slots-dir> <test-cmd>\n");
    process.exitCode = 2;
    return;
  }
  // Written at once, so what was measured stays when the step is stopped.
  const say = (line) => void writeSync(1, `${line}\n`);
  try {
    note(runDir);
  } catch {
    say("testing note: could not be written");
  }
  process.exitCode = guarded(() => check(runDir, slotsDir, cmd.trim(), say), say);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
