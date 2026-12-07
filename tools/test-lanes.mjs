#!/usr/bin/env node
// Runs the full test suite of a test step in lanes: the large test files in a lane of their own, after the others.
//
//   test-lanes.mjs <run-dir> <slots-dir> <test-cmd>
//       Runs <test-cmd> like `test-env silence test-slot <slots-dir> sh -c <test-cmd>` (the output goes to stdout, the exit
//       code is the result). When FACTORY_TEST_SLOT_KIND is "full" and the earlier times of the repository name large test
//       files, the suite runs as two lanes, one after the other:
//         main   all files but the large ones, no machine test slot (the workspace limit and nice still apply);
//         large  only the large files, under a slot of <slots-dir>/large (FACTORY_VAR_LARGE_TEST_SLOTS at once, default 1).
//       Each lane has a time limit (FACTORY_TEST_SLOT_LIMIT_SEC) worked out from the per-size limits. The result is the first
//       exit code that is not 0. The reports of the lanes (FACTORY_TEST_REPORT_DIR/test-lanes/<lane>/) are merged into
//       FACTORY_TEST_REPORT_DIR/test-report.json, and the JUnit reports of the first lane are kept next to the second lane's
//       (renamed X.xml -> X-lane-main.xml), so every reader of the reports sees both lanes.
//
// Without lanes (any other kind of run, or one of the reasons printed in one "test lanes: …" line) the command runs exactly
// as before. Lanes never stop a story by themselves; a problem with reports never changes an exit code.
// Env: FACTORY_VAR_TEST_LANES (yes|no, default yes), FACTORY_VAR_LARGE_TEST_SLOTS (default 1, 0 = no limit),
//      FACTORY_VAR_TEST_LIMIT_SMALL_SEC / _MEDIUM_SEC / _LARGE_SEC (seconds per file; defaults 60, 300, 900; 0 = no limit).
// Exit 2 on bad usage.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assignSizes, parseRules, readHistory, repoKeyOf } from "./test-sizes.mjs";
import { exceptCommand, onlyCommand, testRunner } from "./test-command.mjs";

export const LIMIT_DEFAULTS = { small: 60, medium: 300, large: 900 };
const MAX_SECONDS = 86400;
const MAX_LARGE_SLOTS = 64;
const REPORT_BYTES = 64 * 1024 * 1024;
const PACKAGE_BYTES = 1024 * 1024;
const WALK_ENTRIES = 50000;
const WALK_DEPTH = 8;
const SKIP_DIRS = new Set(["node_modules", ".git", ".gradle"]);
const JUNIT_NAME = /^TEST-.*\.xml$|^junit.*\.xml$/;
const JSON_REPORT = /^(test|vitest|jest)[-_.]?(report|results?)\.json$/i; // the same names tools/test-times.mjs reads
// vitest and jest print this when no file matches; in the main lane it means only the large files exist.
const NO_TEST_FILES = /No test files found/;
/** How long the output of a finished lane may still arrive when a leftover process holds the pipe open. */
const PIPE_GRACE_MS = 2000;
const HANG = /^test-silence: stopped — /;
// What the inner test-slot of the large lane says when it did not run the command for lack of a slot.
const NO_LARGE_SLOT = /^test-slot: (no free slot after \d+ s and FACTORY_TEST_SLOT_STRICT is set|the slots folder cannot be used \(.*\) and FACTORY_TEST_SLOT_STRICT is set) — not running/;

const reasonOf = (e) => (typeof e?.code === "string" ? e.code : "error");

/** A whole number from min to max in an env value; anything else gives the default and a note. */
function whole(env, name, label, fallback, max, notes) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const text = String(raw).trim();
  const n = Number(text);
  if (/^\d+$/.test(text) && Number.isSafeInteger(n) && n <= max) return n;
  notes.push(`${label} is not a whole number from 0 to ${max} — using ${fallback}`);
  return fallback;
}

/** The settings of the lanes. */
export function laneSettings(env) {
  const notes = [];
  const text = String(env.FACTORY_VAR_TEST_LANES ?? "").trim().toLowerCase();
  if (text && text !== "yes" && text !== "no") notes.push("test_lanes is not yes or no — using yes");
  return {
    on: text !== "no",
    largeSlots: whole(env, "FACTORY_VAR_LARGE_TEST_SLOTS", "large_test_slots", 1, MAX_LARGE_SLOTS, notes),
    limits: {
      small: whole(env, "FACTORY_VAR_TEST_LIMIT_SMALL_SEC", "test_limit_small_sec", LIMIT_DEFAULTS.small, MAX_SECONDS, notes),
      medium: whole(env, "FACTORY_VAR_TEST_LIMIT_MEDIUM_SEC", "test_limit_medium_sec", LIMIT_DEFAULTS.medium, MAX_SECONDS, notes),
      large: whole(env, "FACTORY_VAR_TEST_LIMIT_LARGE_SEC", "test_limit_large_sec", LIMIT_DEFAULTS.large, MAX_SECONDS, notes),
    },
    notes,
  };
}

const isFile = (root, file) => {
  if (typeof file !== "string" || !file || isAbsolute(file) || file.split("/").includes("..")) return false;
  try {
    return lstatSync(resolve(root, file)).isFile();
  } catch {
    return false;
  }
};

function readPackage(root) {
  try {
    const file = join(root, "package.json");
    if (statSync(file).size > PACKAGE_BYTES) return null;
    const json = JSON.parse(readFileSync(file, "utf8"));
    return json && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

const CONFIGS = ["js", "ts", "mjs", "cjs", "json"].map((x) => `jest.config.${x}`);

/** The limit of a lane: the sum of the per-file limits; one size without a limit (0) means no limit for the lane. */
function sum(parts) {
  return parts.some(([limit]) => limit === 0) ? 0 : parts.reduce((all, [limit, files]) => all + limit * files, 0);
}

/**
 * The lanes of a full run, or `{ fallback }` with the reason the suite runs in one go. Never throws.
 * Lane `main` is always planned (new files run there), even when every known file is large.
 * ASSUMED: a lane's limit is the sum of its files' limits; FACTORY_TEST_SLOT_LIMIT_SEC stops the whole lane.
 */
export function planLanes({ cmd, env, runDir, root = "." }) {
  try {
    const settings = laneSettings(env);
    if (!settings.on) return { fallback: "off (test_lanes is no)" };
    if (String(env.FACTORY_VAR_TEST_SIZES ?? "").trim().toLowerCase() === "no") return { fallback: "off (test_sizes is no)" };
    if (env.FACTORY_TEST_SLOT_STRICT === "1" || env.FACTORY_TEST_SLOT_TRACK_FILE || env.FACTORY_TEST_SLOT_STARTED_FILE) return { fallback: "not used in a daily check" };
    if (!env.FACTORY_TEST_REPORT_DIR) return { fallback: "no report folder (FACTORY_TEST_REPORT_DIR)" };
    const packageJson = readPackage(root);
    const runner = testRunner(cmd, { packageJson });
    if (!runner || (runner.name !== "vitest" && runner.name !== "jest")) return { fallback: `the test runner (${runner?.name ?? "unknown"}) is not vitest or jest` };
    const history = readHistory(runDir, repoKeyOf(env, runDir));
    if (history.error) return { fallback: `earlier test times could not be read (${history.error})` };
    const names = new Set();
    for (const report of history.reports) for (const file of report.keys()) if (isFile(root, file)) names.add(file);
    if (!names.size) return { fallback: "no earlier test times are known" };
    const { rules } = parseRules(env.FACTORY_VAR_TEST_SIZE_RULES);
    const sized = assignSizes([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((file) => ({ file })), { root, rules, reports: history.reports });
    const large = sized.filter((e) => e.size === "large").map((e) => e.file);
    const rest = sized.filter((e) => e.size !== "large");
    if (!large.length) return { fallback: "no large test file is known" };
    const exists = (t) => isFile(root, t);
    const configFiles = CONFIGS.filter((f) => isFile(root, f));
    const only = onlyCommand(cmd, large, { packageJson, exists, configFiles });
    if (!only) return { fallback: "no command for the large files only" };
    // The main lane always runs: files that were never timed are not in `large`, so only the command that leaves the large
    // files out can run them. When nothing is left for it, the runner's "no test files" exit is accepted (see runLanes).
    const except = exceptCommand(cmd, large, { packageJson, exists, configFiles });
    if (!except) return { fallback: "no command for all but the large files" };
    const small = rest.filter((e) => e.size === "small").length;
    const lanes = [
      { name: "main", files: rest.length, command: except, limitSec: sum([[settings.limits.small, small], [settings.limits.medium, rest.length - small + 1]]) },
      { name: "large", files: large.length, command: only, limitSec: sum([[settings.limits.large, large.length]]) },
    ];
    return { lanes, largeSlots: settings.largeSlots, notes: settings.notes };
  } catch (e) {
    return { fallback: `an error in the lane tool (${reasonOf(e)})` };
  }
}

/**
 * How a lane runs: the program, its arguments and the changes to the environment (a null value removes the variable).
 * `largeSlots` 0 runs the large lane without a large slot.
 */
export function laneSpawn(lane, { toolsDir, slotsDir, reportDir, largeSlots, execPath = process.execPath }) {
  const silence = [execPath, join(toolsDir, "test-env"), "silence", join(toolsDir, "test-slot")];
  const laneReports = join(reportDir, "test-lanes", lane.name);
  const limit = lane.limitSec > 0 ? String(lane.limitSec) : null;
  if (lane.name === "main") {
    return {
      argv: [...silence, slotsDir, "sh", "-c", lane.command],
      env: { FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_REPORT_DIR: laneReports, FACTORY_TEST_SLOT_LIMIT_SEC: limit },
    };
  }
  // The outer test-slot only takes the workspace slot; the inner one waits for the large slot (strict: never beyond the
  // limit) and starts the time limit after its wait. The run is counted once (kind full) by the first lane.
  const inner = ["env", `FACTORY_VAR_TEST_SLOTS=${largeSlots}`, "FACTORY_TEST_NICE=0", "FACTORY_WORKSPACE=", "FACTORY_TEST_SLOT_STRICT=1"];
  if (limit) inner.push(`FACTORY_TEST_SLOT_LIMIT_SEC=${limit}`);
  inner.push(join(toolsDir, "test-slot"), join(slotsDir, "large"));
  return {
    argv: [...silence, slotsDir, ...inner, "sh", "-c", lane.command],
    env: { FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_REPORT_DIR: laneReports, FACTORY_TEST_SLOT_KIND: null, FACTORY_TEST_SLOT_LIMIT_SEC: null },
  };
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** One report from the reports of the lanes: the results joined, the counts added up, `success` only when all are. */
export function mergeReports(reports) {
  if (!reports.length || !reports.every((r) => isObject(r) && Array.isArray(r.testResults))) throw new Error("not a test report");
  const out = { ...reports[0], testResults: [] };
  for (const r of reports) {
    out.testResults.push(...r.testResults);
    if (r === reports[0]) continue;
    for (const [key, value] of Object.entries(r)) {
      if (key.startsWith("num") && typeof value === "number" && typeof out[key] === "number") out[key] += value;
      else if (key === "startTime" && typeof value === "number" && typeof out[key] === "number") out[key] = Math.min(out[key], value);
    }
  }
  out.success = reports.every((r) => r.success !== false);
  return out;
}

/** The line to print last when a lane ended with a hang line. */
export function hangLine(lastLine) {
  return typeof lastLine === "string" && HANG.test(lastLine) ? lastLine : undefined;
}

/**
 * Renames the JUnit reports a lane wrote after the marker (X.xml to X-lane-<lane>.xml), so the next lane does not overwrite
 * them; the readers look for TEST-*.xml and junit*.xml and find both. Returns how many were renamed.
 */
export function keepJunit(root, markerFile, lane, { disk = { renameSync } } = {}) {
  let kept = 0;
  for (const path of newReports(root, markerFile, JUNIT_NAME)) {
    try {
      disk.renameSync(path, join(dirname(path), `${basename(path).slice(0, -4)}-lane-${lane}.xml`));
      kept++;
    } catch { /* a report that cannot be renamed is read where it is */ }
  }
  return kept;
}

/**
 * A runner that writes its JSON report to a fixed path in the working folder ignores FACTORY_TEST_REPORT_DIR. Its report
 * is moved to the lane's folder (test-lanes/<lane>/test-report.json) before the next lane can overwrite it, unless the lane
 * already has its own report there. Only a file that holds a test report is moved. Returns 1 when one was moved.
 */
export function keepJsonReport(root, markerFile, lane, reportDir, { disk = { renameSync } } = {}) {
  const target = join(reportDir, "test-lanes", lane, "test-report.json");
  if (existsSync(target)) return 0;
  for (const path of newReports(root, markerFile, JSON_REPORT)) {
    try {
      if (statSync(path).size > REPORT_BYTES || !Array.isArray(JSON.parse(readFileSync(path, "utf8"))?.testResults)) continue;
      disk.renameSync(path, target);
      return 1;
    } catch { /* not a report, or it cannot be read: left where it is */ }
  }
  return 0;
}

/** The files of the working folder (below it, not in node_modules and the like) that match `name` and were written after the marker. */
function newReports(root, markerFile, name) {
  let since;
  try {
    since = statSync(markerFile).mtimeMs;
  } catch {
    return [];
  }
  const out = [];
  let seen = 0;
  const stack = [[resolve(root), 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > WALK_ENTRIES) return out;
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && depth < WALK_DEPTH) stack.push([path, depth + 1]);
      } else if (e.isFile() && name.test(e.name) && !/-lane-[a-z]+\.(xml|json)$/.test(e.name)) {
        try {
          if (statSync(path).mtimeMs >= since) out.push(path);
        } catch { /* gone meanwhile */ }
      }
    }
  }
  return out;
}

/**
 * Merges the lane reports into <reportDir>/test-report.json (a temporary file, then a rename). Returns the notes to print;
 * it never throws. Nothing is written when a lane that ran has no usable report: the readers then use the other reports
 * (JUnit, the newest JSON report) rather than the times of one lane only.
 */
export function mergeLaneReports(reportDir, laneNames, { disk = { writeFileSync, renameSync, rmSync } } = {}) {
  const notes = [];
  const reports = [];
  for (const name of laneNames) {
    const file = join(reportDir, "test-lanes", name, "test-report.json");
    try {
      if (statSync(file).size > REPORT_BYTES) throw new Error("too big");
      reports.push(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      notes.push(`test lanes: the ${name} lane wrote no usable report — the test times come from the other reports`);
    }
  }
  if (notes.length || !reports.length) return notes;
  const target = join(reportDir, "test-report.json");
  const tmp = `${target}.tmp`;
  try {
    disk.writeFileSync(tmp, `${JSON.stringify(mergeReports(reports))}\n`);
    disk.renameSync(tmp, target);
  } catch (e) {
    notes.push(`test lanes: the reports of the lanes could not be merged (${reasonOf(e)}) — the test times come from the other reports`);
  } finally {
    try {
      disk.rmSync(tmp, { force: true });
    } catch { /* nothing more to do */ }
  }
  return notes;
}

const describeLane = (lane, largeSlots) => {
  const limit = lane.limitSec > 0 ? `${lane.limitSec} s` : "none";
  return lane.name === "main"
    ? `test lanes: small and medium files (${lane.files} known) — no machine test slot, limit ${limit}`
    : `test lanes: large files (${lane.files}) — large lane, ${largeSlots > 0 ? `at most ${largeSlots} at once` : "no limit on how many at once"}, limit ${limit}`;
};

/**
 * Runs the lanes one after the other. `spawnLane(lane, largeSlots)` returns { code, lastLine, noLargeSlot }. The exit code is
 * the first one that is not 0. A lane after a failed one still runs; the large lane does not run after a hang. A lane that
 * cannot start counts as failed; when the first lane cannot start, nothing ran and an error with `notStarted` is thrown.
 */
export async function runLanes(plan, { spawnLane, write, between = () => {}, finish = () => [], stopped = () => 0 }) {
  let result = 0;
  let hang;
  const ran = [];
  for (const [i, lane] of plan.lanes.entries()) {
    const stop = stopped(); // a signal (the exit code it stands for) ends the lanes that have not started
    if (stop) {
      write("test lanes: stopped before every lane ran");
      result ||= stop;
      break;
    }
    if (lane.name === "large" && hang) {
      write("test lanes: the large lane did not run — the other lane hung");
      result ||= 1;
      continue;
    }
    write(describeLane(lane, plan.largeSlots));
    write(`$ ${lane.command}`);
    let slots = plan.largeSlots;
    let res;
    try {
      res = await spawnLane(lane, slots);
      if (lane.name === "large" && slots > 0 && res.code === 75 && res.noLargeSlot) {
        write("test lanes: no large-lane slot came free — the large files run without one");
        slots = 0;
        res = await spawnLane(lane, slots);
      }
    } catch (e) {
      if (i === 0) throw Object.assign(new Error("the first lane did not start", { cause: e }), { notStarted: true });
      write(`test lanes: the ${lane.name} lane could not start (${reasonOf(e)}) — part of the suite did not run`);
      result ||= 1;
      continue;
    }
    ran.push(lane.name);
    if (lane.name === "main" && res.noTests && res.code !== 0) {
      // the runner found no file outside the large ones: nothing was left to run in this lane
      write("test lanes: no test files are left for the main lane — only the large files ran");
      res = { ...res, code: 0 };
    }
    result ||= res.code;
    hang = hangLine(res.lastLine) ?? hang;
    try {
      between(lane, i === plan.lanes.length - 1); // keeps this lane's reports apart before the next lane can overwrite them
    } catch (e) {
      write(`test lanes: the reports of the ${lane.name} lane could not be kept apart (${reasonOf(e)})`);
    }
  }
  try {
    for (const note of finish(ran)) write(note);
  } catch (e) {
    write(`test lanes: the reports could not be merged (${reasonOf(e)})`);
  }
  if (hang) write(hang); // the last line of the log, where test-env check looks for it
  return result;
}

/** Runs a child; its output goes to stdout. Resolves { code, lastLine, noLargeSlot }; rejects when it cannot be started. */
function runChild(argv, extraEnv, signals) {
  return new Promise((resolveChild, reject) => {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === null) delete env[k];
      else env[k] = v;
    }
    const child = spawn(argv[0], argv.slice(1), { env, stdio: ["inherit", "pipe", "pipe"] });
    signals.current = child;
    let lastLine = "";
    let noLargeSlot = false;
    let noTests = false;
    let pending = "";
    const scan = (text) => {
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) lastLine = line;
        if (NO_LARGE_SLOT.test(line)) noLargeSlot = true;
        if (NO_TEST_FILES.test(line)) noTests = true;
      }
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        process.stdout.write(chunk);
        scan(chunk.toString("utf8"));
      });
      stream.on("error", () => {});
    }
    child.on("error", reject);
    // The lane ends when its process ends. The output pipes close with it, unless a process the tests left running still
    // holds them (a daemon, a background server): before lanes the output went straight to a file, so such a process
    // never kept the step waiting. After a short grace for the last output, the pipes are let go.
    let timer;
    let done = false;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signals.current = null;
      scan("\n");
      child.stdout.destroy();
      child.stderr.destroy();
      resolveChild({ code: code ?? 128 + (constants.signals[signal] ?? 0), lastLine, noLargeSlot, noTests });
    };
    child.on("exit", (code, signal) => {
      timer = setTimeout(() => finish(code, signal), PIPE_GRACE_MS);
    });
    child.on("close", finish);
  });
}

async function main() {
  const [runDir, slotsDir, cmd, ...extra] = process.argv.slice(2);
  if (!runDir || !slotsDir || !cmd || extra.length) {
    process.stderr.write("usage: test-lanes.mjs <run-dir> <slots-dir> <test-cmd>\n");
    process.exitCode = 2;
    return;
  }
  const toolsDir = dirname(fileURLToPath(import.meta.url));
  const write = (line) => process.stdout.write(`${line}\n`);
  const signals = { current: null, got: null };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      signals.got = sig;
      signals.current?.kill(sig);
    });
  }
  // Today's run: the whole command in one test-slot.
  const plainArgv = [process.execPath, join(toolsDir, "test-env"), "silence", join(toolsDir, "test-slot"), slotsDir, "sh", "-c", cmd];
  const plain = async () => {
    process.exitCode = (await runChild(plainArgv, {}, signals)).code;
  };
  if (process.env.FACTORY_TEST_SLOT_KIND !== "full") return plain();
  const plan = planLanes({ cmd, env: process.env, runDir });
  if (plan.fallback) {
    write(`test lanes: ${plan.fallback} — the full suite runs in one go`);
    return plain();
  }
  const reportDir = process.env.FACTORY_TEST_REPORT_DIR;
  try {
    // A report of an earlier attempt never stands for this one.
    rmSync(join(reportDir, "test-lanes"), { recursive: true, force: true });
    rmSync(join(reportDir, "test-report.json"), { force: true });
    for (const lane of plan.lanes) mkdirSync(join(reportDir, "test-lanes", lane.name), { recursive: true });
  } catch (e) {
    write(`test lanes: the report folder could not be prepared (${reasonOf(e)}) — the full suite runs in one go`);
    return plain();
  }
  for (const note of plan.notes) write(`test lanes: ${note}`);
  try {
    process.exitCode = await runLanes(plan, {
      write,
      stopped: () => (signals.got ? 128 + (constants.signals[signals.got] ?? 0) : 0),
      spawnLane: (lane, largeSlots) => {
        const spec = laneSpawn(lane, { toolsDir, slotsDir, reportDir, largeSlots });
        return runChild(spec.argv, spec.env, signals);
      },
      between: (lane, last) => {
        const marker = join(runDir, "tests.marker");
        if (!last) keepJunit(".", marker, lane.name); // the last lane's JUnit files stay where the readers expect them
        keepJsonReport(".", marker, lane.name, reportDir); // every lane's JSON report is merged, so every lane's is moved
      },
      finish: (ran) => mergeLaneReports(reportDir, ran),
    });
  } catch (e) {
    if (!e?.notStarted) throw e;
    write("test lanes: the first lane did not start — the full suite runs in one go");
    return plain();
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) {
  main().catch((e) => {
    process.stderr.write(`test-lanes: ${e?.message ?? "error"}\n`);
    process.exitCode = 1;
  });
}
