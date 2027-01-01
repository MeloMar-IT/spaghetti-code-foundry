#!/usr/bin/env node
// Runs the chain tests of the risky areas a story touches (#1127), and keeps proof that they ran.
//
//   risky-check.mjs <run-dir> <slots-dir> <test-cmd>
//       Run in the top folder of the repository. Writes <run-dir>/risky-check.json after each result; the work folders are
//       in <run-dir>/risky-check/. The last line is `RISKY: none`, `ok`, `missing` or `cannot-check`.
//       Before `RISKY: cannot-check`, a line `RISKY_WAIT: …` says that only a test slot was missing (#2133): the flow steps aside
//       and runs the check again later.
//   Env: FACTORY_RISKY_CHECK_SEC (one deadline for all slot waits and test runs; 1 to 7200, default 3000),
//   Env: FACTORY_RISKY_CHECK_SEC (the working time of all chain tests together; 1 to 7200, default 3000; waits for a slot and
//        pauses by the load governor do not count),
//        FACTORY_RISKY_CHECK_WAIT_SEC (the total wait for slots of all chain tests; 0 to 21600, default 5400),
//        FACTORY_VAR_DEVELOP_BRANCH (default develop), FACTORY_TOOLS.
//   Every `RISKY: cannot-check` is preceded by a line `risky: cannot check — <reason>` (counts and fixed words only).
//   Exit 0 for none and ok, 1 for missing, 3 for cannot-check, 2 for bad usage.
//
// Each chain test run is recorded as `alone` in the step's test-runs record, so the monitor compares the time per test file (#1936).
// A test passes only when a report written by its own run names it with a passed case and no failed one. The exit code
// alone is never proof. The report flags are added here, so the repository's own config is not relied on. File names come
// from the repository: only focusedCommand (strict patterns, quoted) puts one into a command.
import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { focusedCommand } from "./failed-first.mjs";
import { namesTarget, testTarget } from "./test-budget.mjs";
import { testRunner } from "./test-command.mjs";
import { attr, fileName, fromJson, fromJunit, pythonFile, suitesOf } from "./test-times.mjs";

const DEFAULT_SEC = 3000;
const MAX_SEC = 7200;
const DEFAULT_WAIT_SEC = 5400;
const MAX_WAIT_SEC = 21600;
/** The backstop acts this long after the budget: test-slot's own stop (at most 6 s) comes first, and its started file is in whole seconds. */
const BACKSTOP_MS = 10_000;
/** A pause record touched within this time means the test is paused now (test-slot touches it at least every 5 s). */
const PAUSE_FRESH_MS = 15_000;
const MAX_REPORT = 64 * 1024 * 1024;
const MAX_SOURCE = 1024 * 1024;
/** At the deadline: SIGTERM, then SIGKILL for the test's process group, then for the slot tool itself. */
const KILL_AFTER_MS = 6000;
const GIVE_UP_AFTER_MS = 2000;
const EXIT = { none: 0, ok: 0, missing: 1, "cannot-check": 3 };
const PREFIX = { passed: "passed", failed: "FAILED", "not-run": "NOT RUN", "no-slot": "NO SLOT", timeout: "TIMEOUT", "no-proof": "CANNOT CHECK" };
const GRADLE_INIT = fileURLToPath(new URL("./risky-reports.gradle", import.meta.url));

export function deadlineOf(value) {
  const text = String(value ?? "").trim();
  if (!text) return { seconds: DEFAULT_SEC };
  if (/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= MAX_SEC) return { seconds: Number(text) };
  return { seconds: DEFAULT_SEC, note: `FACTORY_RISKY_CHECK_SEC is not a whole number from 1 to ${MAX_SEC}: using ${DEFAULT_SEC} s` };
}

export function waitBudgetOf(value) {
  const text = String(value ?? "").trim();
  if (!text) return { seconds: DEFAULT_WAIT_SEC };
  if (/^\d+$/.test(text) && Number(text) <= MAX_WAIT_SEC) return { seconds: Number(text) };
  return { seconds: DEFAULT_WAIT_SEC, note: `FACTORY_RISKY_CHECK_WAIT_SEC is not a whole number from 0 to ${MAX_WAIT_SEC}: using ${DEFAULT_WAIT_SEC} s` };
}

/**
 * Whether the backstop must stop the test now. Before the started file exists the test waits for a slot (wait budget); after
 * it, only working time counts, and a fresh pause record means the load governor holds the test (nothing is counted).
 */
export function backstopLate({ nowMs, spawnAt, startedMs, pauseFresh, waitLeftMs, workLeftMs, marginMs }) {
  if (!startedMs) return nowMs - spawnAt > waitLeftMs + marginMs;
  if (pauseFresh) return false;
  return nowMs - startedMs > workLeftMs + marginMs;
}

/**
 * One look of the backstop. The pause is read before the start: test-slot publishes the new start before it closes the pause
 * record, so a pause that ended is seen in the start read that follows, never in a stale one.
 */
export function watchTick({ nowMs, spawnAt, readPauseFresh, readStartedMs, waitLeftMs, workLeftMs, marginMs }) {
  const pauseFresh = readPauseFresh();
  const startedMs = readStartedMs();
  return { startedMs, late: backstopLate({ nowMs, spawnAt, startedMs, pauseFresh, waitLeftMs, workLeftMs, marginMs }) };
}

/** The budgets left after a test used `used` (ms); never below zero. */
export function budgetsAfter({ waitLeftMs, workLeftMs }, { waitedMs, workedMs }) {
  return { waitLeftMs: Math.max(0, waitLeftMs - waitedMs), workLeftMs: Math.max(0, workLeftMs - workedMs) };
}

/** The reason of a `cannot-check`: counts and fixed words only, never empty. */
export function cannotCheckReason({ noSlot = 0, timeout = 0, noProof = 0, pending = 0, blocked = false, reportFailed = false, error = false } = {}) {
  const parts = [];
  if (noSlot) parts.push(`${noSlot} chain test(s) got no test slot within the wait`);
  if (timeout) parts.push(`${timeout} chain test(s) ran out of working time`);
  if (noProof) parts.push(`${noProof} chain test(s) have no proof`);
  if (pending) parts.push(`${pending} chain test(s) were not checked`);
  if (blocked) parts.push("the working-tree configuration blocks the check");
  if (reportFailed) parts.push("the report could not be written or read back");
  if (error) parts.push("the check stopped with an error");
  return parts.length ? parts.join("; ") : "the check could not finish";
}

/** The focused command with the runner's report flags; "" for a runner that is not known. */
export function reportCommand(runner, focused, target = "") {
  const dir = "$FACTORY_TEST_REPORT_DIR";
  const flags = {
    vitest: `--reporter=default --reporter=json --outputFile.json="${dir}/test-report.json"`,
    jest: `--json --outputFile="${dir}/test-report.json"`,
    pytest: `--junitxml="${dir}/junit.xml"`,
    maven: "-DdisableXmlReport=false",
    gradle: `--rerun-tasks --no-build-cache -I "$FACTORY_RISKY_GRADLE_INIT" -Dfactory.reportDir="${dir}"`,
    // -count=1: a cached result would be replayed into a fresh report.
    go: `-count=1 -json > "${dir}/go-test.jsonl"`,
  }[runner];
  if (!flags) return "";
  // Go: first the files the build includes under this environment (GOOS, build tags), then the run.
  // The target is one that focusedCommand has already checked.
  const list = runner === "go" ? `go list -f '{{range .TestGoFiles}}{{println .}}{{end}}{{range .XTestGoFiles}}{{println .}}{{end}}' '${target}' > "${dir}/go-files.txt" && ` : "";
  return `${list}${focused} ${flags}`;
}

/**
 * The folder where a Maven or Gradle run writes the JUnit reports of a test file: the file's own module, so a class of
 * the same name in another module never counts for it.
 */
export function javaReportDir(runner, file, dir) {
  const at = file.indexOf("/src/test/");
  const module = file.startsWith("src/test/") || at < 0 ? "" : file.slice(0, at);
  if (runner === "gradle") return join(dir, (module ? `:${module.replaceAll("/", ":")}:test` : ":test").replaceAll(":", "_"));
  return join(module || ".", "target", "surefire-reports");
}

/** Go source without comments and string or rune literals; line breaks stay. */
function goCode(text) {
  return String(text).replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*(?:`|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/g, (m) => m.replace(/[^\n]/g, " "));
}

/** The test functions a Go file declares. */
export function goTestsIn(text) {
  return [...goCode(text).matchAll(/^func[ \t]+(Test(?![a-z])\w*)\s*\(\s*\w+\s+\*testing\.T\s*(?:,\s*)?\)/gm)].map((m) => m[1]);
}

function read(path, max = MAX_REPORT) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > max) throw new Error("not a readable report");
  return readFileSync(path, "utf8");
}

const NO_REPORT = { report: false };
const found = (result) => ({ report: true, result });

/** failed beats passed beats skipped; no case of the target is "absent". */
function verdict(cases) {
  if (!cases.length) return found("absent");
  return found(cases.includes("failed") ? "failed" : cases.includes("passed") ? "passed" : "skipped");
}

function jsonProof(path, kind, target, root) {
  const report = JSON.parse(read(path));
  if (!fromJson(report, root)) return NO_REPORT;
  const mine = report.testResults.filter((s) => namesTarget(fileName(s.name, root), kind, target));
  // Only a case that says "passed" counts: an unknown or missing status is no proof.
  const cases = mine.flatMap((s) => [
    ...(s.status === "failed" ? ["failed"] : []),
    ...(Array.isArray(s.assertionResults) ? s.assertionResults : []).map((a) => (a?.status === "passed" || a?.status === "failed" ? a.status : "skipped")),
  ]);
  if (mine.length && !cases.length) return found("skipped");
  return verdict(cases);
}

function junitProof(paths, kind, target, root) {
  const texts = paths.map((p) => read(p));
  // A report that was cut off is not a report.
  if (!texts.every((t) => /(?:<\/testsuites?>|<testsuites?\b[^<>]*\/>)\s*(?:<!--[\s\S]*?-->\s*)*$/.test(t))) return NO_REPORT;
  const cases = [];
  // A failure that belongs to no test case (a suite that broke) still fails the file.
  if (fromJunit(texts, root).some((e) => e.result === "failed" && namesTarget(e.file, kind, target))) cases.push("failed");
  for (const suite of texts.flatMap((t) => suitesOf(t))) {
    for (const c of suite.cases) {
      const classname = attr(c.attrs, "classname");
      const name = attr(c.attrs, "file") || (kind === "python" && pythonFile(classname, root)) || classname || attr(suite.attrs, "file") || attr(suite.attrs, "name");
      if (name && namesTarget(fileName(name, root), kind, target)) cases.push(c.failed ? "failed" : c.skipped ? "skipped" : "passed");
    }
  }
  return verdict(cases);
}

function goProof(dir, file, root) {
  // Only a file the go tool builds under this run's environment counts (a build tag or GOOS can leave it out).
  if (!read(join(dir, "go-files.txt")).split("\n").includes(basename(file))) return found("absent");
  const declared = new Set(goTestsIn(read(join(root, file), MAX_SOURCE)));
  const events = [];
  for (const line of read(join(dir, "go-test.jsonl")).split("\n")) {
    try {
      const e = JSON.parse(line);
      if (typeof e?.Action === "string") events.push(e);
    } catch { /* build output between the events */ }
  }
  if (!events.length) return NO_REPORT;
  const results = { pass: "passed", fail: "failed", skip: "skipped" };
  return verdict(events.filter((e) => declared.has(e.Test) && Object.hasOwn(results, e.Action)).map((e) => results[e.Action]));
}

/** What the report of this run says about the target: { report: false } or { report: true, result }. */
export function proofOf({ runner, kind, target, file, dir, marker, root = "." }) {
  try {
    if (runner === "go") return goProof(dir, file, root);
    if (runner === "pytest") return junitProof([join(dir, "junit.xml")], kind, target, root);
    if (runner === "vitest" || runner === "jest") {
      const report = join(dir, "test-report.json");
      // The folder of the run is fresh; the marker also rules out a file that was put there earlier.
      if (lstatSync(report).mtimeMs < lstatSync(marker).mtimeMs) return NO_REPORT;
      return jsonProof(report, kind, target, root);
    }
    // Maven and Gradle: only the JUnit reports of the file's own module, written after the marker.
    const folder = javaReportDir(runner, file, dir);
    const since = lstatSync(marker).mtimeMs;
    const fresh = readdirSync(folder)
      .filter((n) => /^TEST-.*\.xml$/.test(n))
      .map((n) => join(folder, n))
      .filter((p) => lstatSync(p).mtimeMs >= since);
    return fresh.length ? junitProof(fresh, kind, target, root) : NO_REPORT;
  } catch {
    return NO_REPORT;
  }
}

/** Removes the reports of an earlier run of this class from the folder, so only this run's reports can be found. */
function clearOldReports(folder, target) {
  let names;
  try {
    names = readdirSync(folder);
  } catch {
    return; // no folder: nothing to remove
  }
  for (const name of names) {
    if (name === `TEST-${target}.xml` || (name.startsWith(`TEST-${target}$`) && name.endsWith(".xml"))) rmSync(join(folder, name), { force: true });
  }
}

/**
 * What test-slot prints when it waited and found no slot: the machine slot, a workspace slot or the machine slot of a
 * workspace-limited run. Any other exit 75 (a folder that cannot be used, a run that cannot be recorded) is no wait.
 */
const NO_FREE_SLOT = /^test-slot: no free (?:slot|machine slot|workspace \S+ slot) after \d+ s\b/;

/** True when a test only lacked a slot: some test is `no-slot`, and none is `no-proof` or `timeout`. */
export function waitsForSlot(tests) {
  const results = tests.map((t) => t.result);
  return results.includes("no-slot") && !results.includes("no-proof") && !results.includes("timeout");
}

/** The result of one run from how it ended and what its report says. */
export function classify({ error, status, signal, lastLine = "", late = false, queued = false, started = false, proof }) {
  const is = (result, detail) => ({ result, detail });
  // On a busy machine the deadline can pass before the slot tool ends its own wait: the test never started.
  if (late && queued) return is("no-slot", "no test slot came free");
  if (late) return is("timeout", "the deadline passed before the test finished");
  if (error) return is("no-proof", "the test run could not be started");
  if (signal) return is("timeout", "the test run was stopped");
  // The command's own output can say anything: only a command that never started can have had this line from test-slot.
  if (status === 75) return !started && NO_FREE_SLOT.test(lastLine) ? is("no-slot", "no test slot came free") : is("no-proof", "the test slot tool did not start the test");
  if (status === 124 && lastLine.startsWith("test-slot: stopped after")) return is("timeout", "the test was stopped at the deadline");
  if (status === 126 || status === 127) return is("no-proof", "the test command could not be run");
  if (status !== 0) return is("failed", `the test command ended with exit code ${status}`);
  if (!proof?.report) return is("no-proof", "no report of this run");
  if (proof.result === "absent") return is("not-run", "the report of this run does not show this test");
  if (proof.result === "skipped") return is("not-run", "no test case passed");
  if (proof.result === "failed") return is("failed", "the report shows a failed case");
  return is("passed", "the report of this run shows a passed case and no failed one");
}

const isFile = (path) => {
  try {
    return lstatSync(path).isFile(); // a link is not followed: its target may be anything
  } catch {
    return false;
  }
};

/** Stops the running test; set so that a signal to this tool also ends the tests. */
let current;
let interrupted = false;

/**
 * The start of the command in epoch ms, or 0 when it is not there yet. test-slot writes the milliseconds to `<file>.ms`;
 * the seconds file is read only when that is missing (an older test-slot), so the rounding is not counted then.
 */
export function startedAtOf(file) {
  for (const [path, scale] of [[`${file}.ms`, 1], [file, 1000]]) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (/^\d+$/.test(text)) return Number(text) * scale;
    } catch { /* not there: the next one */ }
  }
  return 0;
}

/** Whether a pause record of this test-slot process (<startMs>-<pid>-pause.wait) was touched lately. */
export function pausedNow(waitDir, pid, nowMs) {
  try {
    for (const name of readdirSync(waitDir)) {
      const m = /^\d+-(\d+)-pause\.wait$/.exec(name);
      if (m && Number(m[1]) === pid && nowMs - lstatSync(join(waitDir, name)).mtimeMs <= PAUSE_FRESH_MS) return true;
    }
  } catch { /* no folder to read: no pause is seen */ }
  return false;
}

/**
 * Runs the command in a strict test slot. The wait for a slot has its own limit (waitLeft s) and the working time its own
 * (workLeft s); time the load governor keeps the test paused counts for neither. Everything is stopped when a budget is used up.
 */
function inSlot({ slotsDir, command, dir, waitLeft, workLeft, log }) {
  const pgidFile = join(dir, "pgid");
  const startedFile = join(dir, "started");
  // Pauses are recorded only in a wait folder: the engine's if it set one, else one of this check.
  const waitDir = process.env.FACTORY_TEST_SLOT_WAIT_DIR || join(dir, "waits");
  const env = {
    ...process.env,
    FACTORY_TEST_SLOT_STRICT: "1",
    FACTORY_TEST_SLOT_KIND: "alone",
    FACTORY_TEST_SLOT_WAIT_SEC: String(waitLeft),
    FACTORY_TEST_SLOT_LIMIT_SEC: String(workLeft),
    FACTORY_TEST_SLOT_STARTED_FILE: startedFile,
    FACTORY_TEST_SLOT_WAIT_DIR: waitDir,
    FACTORY_TEST_SLOT_PGID_FILE: pgidFile,
    FACTORY_TEST_REPORT_DIR: dir,
    FACTORY_RISKY_GRADLE_INIT: GRADLE_INIT,
  };
  delete env.FACTORY_TEST_SLOT_AGENT;
  rmSync(pgidFile, { force: true }); // written again only when the command starts
  rmSync(startedFile, { force: true });
  try {
    mkdirSync(waitDir, { recursive: true });
  } catch { /* test-slot says so itself; no pause is seen */ }
  const tool = join(process.env.FACTORY_TOOLS || dirname(fileURLToPath(import.meta.url)), "test-slot");
  return new Promise((done) => {
    const child = spawn(tool, [slotsDir, "sh", "-c", command], { stdio: ["ignore", log, log], env });
    const timers = [];
    const killGroup = () => {
      try {
        const pgid = Number(readFileSync(pgidFile, "utf8").trim());
        if (pgid > 1) process.kill(-pgid, "SIGKILL");
      } catch { /* not started, or already gone */ }
    };
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.kill("SIGTERM"); // test-slot passes it to the test's process group
      timers.push(setTimeout(() => {
        killGroup();
        timers.push(setTimeout(() => child.kill("SIGKILL"), GIVE_UP_AFTER_MS));
      }, KILL_AFTER_MS));
    };
    let late = false;
    const spawnAt = Date.now();
    let firstStartMs = 0;
    let startedMs = 0;
    const look = () => {
      const at = startedAtOf(startedFile);
      if (at) {
        startedMs = at;
        firstStartMs ||= at;
      }
    };
    // A little after the budgets, so test-slot's own limits (which stop the whole process tree) can act first.
    const backstop = setInterval(() => {
      const tick = watchTick({
        nowMs: Date.now(),
        spawnAt,
        readPauseFresh: () => pausedNow(waitDir, child.pid, Date.now()),
        readStartedMs: () => startedAtOf(startedFile),
        waitLeftMs: waitLeft * 1000,
        workLeftMs: workLeft * 1000,
        marginMs: BACKSTOP_MS,
      });
      if (tick.startedMs) {
        startedMs = tick.startedMs;
        firstStartMs ||= tick.startedMs;
      }
      if (tick.late) {
        late = true;
        stop();
      }
    }, 1000);
    current = stop;
    const end = (result) => {
      clearInterval(backstop);
      timers.forEach(clearTimeout);
      current = undefined;
      // A test that ignored the signal must not stay behind.
      if (stopping) killGroup();
      look(); // a test that ended before the first tick is measured too
      const endMs = Date.now();
      const waitedMs = Math.max(0, (firstStartMs || endMs) - spawnAt);
      const workedMs = startedMs ? Math.max(0, endMs - startedMs) : 0;
      done({ ...result, late, started: existsSync(pgidFile), waitedMs, workedMs });
    };
    child.on("error", (error) => end({ error }));
    child.on("exit", (status, signal) => end({ status, signal }));
  });
}

/** Returns { out: { result, detail }, used: { waitedMs, workedMs } }; `used` never goes into the report. */
async function runTest({ file, index, runDir, slotsDir, cmd, packageJson, waitLeftMs, workLeftMs }) {
  const none = { waitedMs: 0, workedMs: 0 };
  const is = (result, detail) => ({ out: { result, detail }, used: none });
  const t = testTarget(file);
  if (!isFile(file)) return is("not-run", "the chain test file does not exist");
  if (!t) return is("no-proof", "not a test file by its name");
  const runner = testRunner(cmd, { packageJson });
  if (!runner || runner.kind !== t.kind) return is("no-proof", "the test command cannot run this test with a proof");
  const focused = focusedCommand(cmd, [{ target: t.target, test: "" }], { packageJson, exists: isFile });
  const command = focused && reportCommand(runner.name, focused, t.target);
  if (!command) return is("no-proof", "the test command cannot run this test alone");
  // Rounded down: the test may not use time after the budget.
  if (workLeftMs < 1000) return is("timeout", "the deadline passed before the test could start");
  const waitLeft = Math.max(0, Math.floor(waitLeftMs / 1000));
  const workLeft = Math.floor(workLeftMs / 1000);

  const dir = resolve(runDir, "risky-check", String(index));
  mkdirSync(dir, { recursive: true });
  if (runner.name === "maven" || runner.name === "gradle") clearOldReports(javaReportDir(runner.name, file, dir), t.target);
  const marker = join(dir, "marker");
  writeFileSync(marker, "");
  const logFile = join(dir, "output.log");
  const log = openSync(logFile, "w");
  let run;
  try {
    run = await inSlot({ slotsDir, command, dir, waitLeft, workLeft, log });
  } finally {
    closeSync(log);
  }
  let output = "";
  try {
    output = readFileSync(logFile, "utf8");
  } catch { /* no output to read */ }
  const lastLine = output.trimEnd().split("\n").at(-1) ?? "";
  // Only the slot tool can have written the output of a command that never started.
  const queued = !run.started && output.includes("waiting for a free slot");
  const proof = run.status === 0 ? proofOf({ runner: runner.name, kind: t.kind, target: t.target, file, dir, marker }) : undefined;
  const out = classify({ ...run, late: run.late, queued, lastLine, proof });
  const used = { waitedMs: run.waitedMs, workedMs: run.workedMs };
  if (out.result === "passed") return { out, used };
  return { out: { result: out.result, detail: `${out.detail} (output: risky-check/${index}/output.log)` }, used };
}

const escaped = (text) => JSON.stringify(String(text)).slice(1, -1);
// Written at once, so what was found stays when the step is stopped.
const say = (line) => void writeSync(1, `${line}\n`);

async function check(runDir, slotsDir, cmd) {
  const lib = await import(new URL("../dist/engine/risky-paths.js", import.meta.url).href);
  // A rerun starts clean: nothing of an earlier run may be read as a result of this one.
  let broken = false;
  for (const name of [lib.RISKY_REPORT_FILE, `${lib.RISKY_REPORT_FILE}.tmp`, "risky-check"]) {
    try {
      rmSync(join(runDir, name), { recursive: true, force: true });
    } catch {
      broken = true;
    }
  }
  const plan = lib.planRiskyCheck(process.cwd(), process.env);
  const report = lib.newRiskyReport(plan);
  const save = () => {
    try {
      lib.writeRiskyReport(runDir, report);
    } catch {
      if (!broken) say("risky: the report cannot be written");
      broken = true;
    }
  };
  for (const note of plan.notes) say(`risky: ${escaped(note)}`);
  for (const area of plan.touched) say(`risky: area ${area.name} — ${area.changed.length} changed file(s), for example ${escaped(area.changed[0])}`);
  // Without risky paths there is nothing to say but the result.
  const quiet = plan.status === "none" && !plan.touched.length;
  if (!quiet) save();

  const deadline = deadlineOf(process.env.FACTORY_RISKY_CHECK_SEC);
  if (deadline.note) say(deadline.note);
  const wait = waitBudgetOf(process.env.FACTORY_RISKY_CHECK_WAIT_SEC);
  if (wait.note) say(wait.note);
  // Two budgets: the wait for slots and the working time. Each test uses what it used of each.
  let workLeftMs = deadline.seconds * 1000;
  let waitLeftMs = wait.seconds * 1000;
  let packageJson = null;
  try {
    packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  } catch { /* not a Node project */ }
  for (const [index, test] of report.tests.entries()) {
    if (interrupted) break;
    let out;
    try {
      const ran = await runTest({ file: test.file, index, runDir, slotsDir, cmd, packageJson, waitLeftMs, workLeftMs });
      out = ran.out;
      ({ waitLeftMs, workLeftMs } = budgetsAfter({ waitLeftMs, workLeftMs }, ran.used));
    } catch (e) {
      out = { result: "no-proof", detail: `the check of this test stopped with an error (${e.code ?? "error"})` };
    }
    if (interrupted) break; // the test was cut off: it stays pending
    Object.assign(test, out);
    save();
    say(`${PREFIX[out.result]}  ${escaped(test.file)} — ${out.detail}`);
    // No slot came free for this test: the deadline is used up, so the others stay pending (they would only time out).
    if (out.result === "no-slot") break;
  }

  let status = plan.status === "cannot-check" || interrupted ? "cannot-check" : lib.riskyStatus(report);
  report.status = status;
  if (quiet) return { status, wait: false };
  save();
  const back = lib.readRiskyReport(runDir);
  const same = back && back.status === status && JSON.stringify(back.tests) === JSON.stringify(report.tests);
  let reportFailed = false;
  if (status === "ok" && (broken || !same)) {
    say("risky: the report cannot be written and read back");
    status = "cannot-check";
    reportFailed = true;
  }
  if (status === "cannot-check") {
    const count = (result) => report.tests.filter((t) => t.result === result).length;
    say(`risky: cannot check — ${cannotCheckReason({
      noSlot: count("no-slot"), timeout: count("timeout"), noProof: count("no-proof"), pending: count("pending"),
      blocked: Boolean(plan.blocked), reportFailed,
    })}`);
  }
  // Only a wait for a slot: the plan is sound, the run was not cut off, and the report was written and read back.
  const wait = status === "cannot-check" && plan.status === "check" && !plan.blocked && !interrupted && !broken && !!same && waitsForSlot(report.tests);
  return { status, wait };
}

async function main() {
  const [runDir, slotsDir, cmd, ...rest] = process.argv.slice(2);
  if (!runDir || !slotsDir || cmd === undefined || rest.length) {
    process.stderr.write("usage: risky-check.mjs <run-dir> <slots-dir> <test-cmd>\n");
    process.exitCode = 2;
    return;
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      interrupted = true;
      current?.();
    });
  }
  let status = "cannot-check";
  try {
    const result = await check(runDir, slotsDir, cmd.trim());
    status = result.status;
    if (result.wait) say("RISKY_WAIT: no test slot came free for a chain test — the check can run again later");
  } catch (e) {
    say(`risky: the check stopped with an error (${e.code ?? "error"}) — is the Foundry built?`);
    say(`risky: cannot check — ${cannotCheckReason({ error: true })}`);
  }
  say(`RISKY: ${status}`);
  process.exitCode = EXIT[status];
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) await main();
