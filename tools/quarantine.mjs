#!/usr/bin/env node
// Tests that fail only on load are quarantined, with a cap. Used by the test steps, next to tools/load-check.mjs.
//
//   quarantine.mjs note <run-dir>      The run alone passed: counts one load failure for each test of load-failures.json.
//                                      A test counted in 3 runs in a row is quarantined.
//   quarantine.mjs real <run-dir>      The tests failed alone too: their count starts again.
//   quarantine.mjs clean <run-dir>     The whole suite passed at once: the counts of earlier runs start again.
//   quarantine.mjs check <run-dir> <test-cmd>
//       Exit 0 when every failure of the run is a quarantined test with a repair story, so the step may go on once they
//       pass alone. Else exit 1.
//   quarantine.mjs show <run-dir>      Prints the quarantined tests among the failures.
//
// State: <run-dir>/../../quarantine.json (src/quarantine.ts files the repair story and ends a quarantine).
// Env: FACTORY_VAR_QUARANTINE_MAX (quarantined tests per repository at once; unset or 0 = off),
// FACTORY_VAR_QUARANTINE_PROTECTED (words; a test whose path holds one is never quarantined; empty = the default),
// FACTORY_VAR_GITHUB_REPO, FACTORY_RUN_ID. Every message starts with "quarantine: ". Nothing here fails a step by itself.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNS_NEEDED = 3;
export const DAYS = 14;
export const DEFAULT_PROTECTED = "security, auth, login, signin, sign-in, sign_in, password, permission, deliver, merge";
const FAILURES = "load-failures.json";
const KEPT_RUNS = 10;
const DAY_MS = 86_400_000;

export const stateFile = (runDir) => join(runDir, "..", "..", "quarantine.json");

// ── names ──

const JAVA_CLASS = /^(?:[\w$]+\.)*[A-Z][\w$]*$/;

/** One test, however the report or the log writes it. */
export function testKey(target, test) {
  const file = JAVA_CLASS.test(target) ? target.split(".").at(-1) : target;
  let name = String(test).replace(/(?<!\s)\s+[>›]\s+/g, " ").replace(/\(\)$/, "").trim();
  if (file.endsWith(".py")) name = name.split("::").at(-1);
  return `${file}\t${name}`;
}

/** The failing tests, one per key, with every way their file was named. A failure without a test name has no key. */
export function byTest(failures) {
  const out = new Map();
  let unnamed = false;
  for (const f of failures) {
    if (!f.target || !f.test) {
      unnamed = true;
      continue;
    }
    const key = testKey(f.target, f.test);
    const have = out.get(key) ?? { target: f.target, test: f.test, targets: [] };
    if (!have.targets.includes(f.target)) have.targets.push(f.target);
    out.set(key, have);
  }
  return { tests: out, unnamed };
}

export function protectedWord(targets, setting) {
  const words = (String(setting ?? "").trim() || DEFAULT_PROTECTED).split(/[,\n]/).map((w) => w.trim().toLowerCase()).filter(Boolean);
  return words.find((w) => targets.some((t) => t.toLowerCase().includes(w)));
}

const label = (t) => `${t.target} > ${t.test}`.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);

// ── the state ──

export function readState(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { version: 1, repos: {} };
    throw e;
  }
  const s = JSON.parse(text);
  if (s?.version !== 1 || !s.repos || typeof s.repos !== "object") throw new Error("the quarantine file cannot be read");
  return s;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Changes the state under a lock (src/quarantine.ts takes the same one). */
export function changeState(file, change) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== "EEXIST" || i >= 200) throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmdirSync(lock);
      } catch { /* gone by now */ }
      pause(25);
    }
  }
  try {
    const state = readState(file);
    const result = change(state);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    return result;
  } finally {
    rmdirSync(lock);
  }
}

const quarantined = (e, now) => !!e.since && Date.parse(e.until) > now;

/** The tests of one repository, without the quarantines that are over (their counts start again). */
function testsOf(state, repo, now) {
  const tests = ((state.repos[repo] ??= { tests: {} }).tests ??= {});
  for (const [key, e] of Object.entries(tests)) if (e.since && !quarantined(e, now)) delete tests[key];
  return tests;
}

// ── what happened in a run ──

/** Counts one load failure for each test; returns the lines to print. */
export function note(tests, failing, { run, now, max, words }) {
  const lines = [];
  for (const [key, t] of failing) {
    const e = (tests[key] ??= { target: t.target, test: t.test, targets: [], runs: [] });
    if (e.since) continue;
    e.targets = [...new Set([...e.targets, ...t.targets])];
    if (!e.runs.some((r) => r.run === run)) e.runs = [...e.runs, { run, at: new Date(now).toISOString() }].slice(-KEPT_RUNS);
    if (e.runs.length < RUNS_NEEDED) continue;
    const word = protectedWord(e.targets, words);
    if (word) lines.push(`${label(e)} failed on load in ${e.runs.length} runs, but its path is protected (${word}) — never quarantined`);
    else if (Object.values(tests).filter((x) => x.since).length >= max) lines.push(`${label(e)} is not quarantined: ${max} tests are quarantined already (quarantine_max)`);
    else {
      e.since = new Date(now).toISOString();
      e.until = new Date(now + DAYS * DAY_MS).toISOString();
      lines.push(`${label(e)} failed on load and passed alone in ${RUNS_NEEDED} runs in a row — quarantined for at most ${DAYS} days, from when its repair story is filed`);
    }
  }
  return lines;
}

/** The quarantined entries of the failing tests: only those within the cap, not protected, with a repair story. */
export function excused(tests, failing, { max, words }) {
  const allowed = Object.entries(tests).filter(([, e]) => e.since && e.issue).sort(([, a], [, b]) => a.since.localeCompare(b.since)).slice(0, max);
  const map = new Map(allowed);
  return [...failing].flatMap(([key, t]) => {
    const e = map.get(key);
    return e && !protectedWord([...t.targets, ...e.targets], words) ? [e] : [];
  });
}

const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** Why the failed run may have left tests out, so it cannot count as run; "" when nothing says so. */
export function cutShort(log, cmd, { packageJson = "", gradleSettings = "" } = {}) {
  if (/^test-silence: /m.test(log)) return "the tests were stopped for silence";
  if (/^test-slot: (?:stopped after |.*— not running)/m.test(log)) return "a part of the tests was stopped or did not run";
  if (/^test lanes: the large lane did not run/m.test(log)) return "the large tests did not run";
  if (/^\[(?:INFO|ERROR)\].*\.\.\s*SKIPPED\s*$/m.test(log)) return "Maven skipped modules";
  if (/(?:^|\s)(?:--bail|--maxfail|--exitfirst|--failfast|-failfast|-x)(?=[\s=]|$)/.test(`${cmd}\n${packageJson}`)) return "the test command stops at the first failure";
  if (/(?:^|[\s/])gradlew?(?:\s|$)/.test(cmd) && !/--continue\b/.test(cmd) && /^[^\S\r\n\u2028\u2029]*include\b/m.test(gradleSettings)) return "Gradle may stop before other projects ran (add --continue to the test command)";
  return "";
}

const scripts = () => {
  try {
    return Object.values(JSON.parse(readFileSync("package.json", "utf8")).scripts ?? {}).join("\n");
  } catch {
    return "";
  }
};

// ── command line ──

const say = (text) => process.stdout.write(`quarantine: ${text}\n`);

function main() {
  const [mode, runDir, cmd] = process.argv.slice(2);
  if (!["note", "real", "clean", "check", "show"].includes(mode) || !runDir || (mode === "check") !== (cmd !== undefined)) {
    process.stderr.write("usage: quarantine.mjs note|real|clean|show <run-dir> | check <run-dir> <test-cmd>\n");
    process.exitCode = 2;
    return;
  }
  const max = /^\d+$/.test(process.env.FACTORY_VAR_QUARANTINE_MAX ?? "") ? Number(process.env.FACTORY_VAR_QUARANTINE_MAX) : 0;
  const repo = (process.env.FACTORY_VAR_GITHUB_REPO ?? "").toLowerCase();
  const run = process.env.FACTORY_RUN_ID ?? "";
  if (!max || !repo || !run) {
    if (mode === "check") process.exitCode = 1;
    return;
  }
  const file = stateFile(runDir);
  const words = process.env.FACTORY_VAR_QUARANTINE_PROTECTED;
  const now = Date.now();
  if (mode === "clean") {
    if (!Object.values(readState(file).repos[repo]?.tests ?? {}).some((e) => !e.since)) return;
    changeState(file, (s) => {
      const tests = testsOf(s, repo, now);
      for (const [key, e] of Object.entries(tests)) if (!e.since && !e.runs.some((r) => r.run === run)) delete tests[key];
    });
    return;
  }
  const { tests: failing, unnamed } = byTest(JSON.parse(readFileSync(join(runDir, FAILURES), "utf8")));
  if (mode === "note") {
    for (const line of changeState(file, (s) => note(testsOf(s, repo, now), failing, { run, now, max, words }))) say(line);
  } else if (mode === "real") {
    changeState(file, (s) => {
      const tests = testsOf(s, repo, now);
      for (const key of failing.keys()) if (!tests[key]?.since) delete tests[key];
    });
  } else {
    const tests = testsOf(readState(file), repo, now);
    const found = excused(tests, failing, { max, words });
    if (mode === "show") {
      for (const e of found) say(`${label(e)} failed by a timeout and passed alone — quarantined until ${e.until.slice(0, 10)} (repair story #${e.issue}), it does not block this step`);
      return;
    }
    process.exitCode = 1;
    if (unnamed || !failing.size || found.length !== failing.size) return;
    const why = cutShort(read(join(runDir, "tests.log")), cmd, { packageJson: scripts(), gradleSettings: read("settings.gradle") || read("settings.gradle.kts") });
    if (why) say(`not applied — ${why}`);
    else process.exitCode = 0;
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
    main();
  } catch (e) {
    process.stderr.write(`quarantine: could not run (${e.code ?? "a file cannot be read"})\n`);
    process.exitCode = 1;
  }
}
