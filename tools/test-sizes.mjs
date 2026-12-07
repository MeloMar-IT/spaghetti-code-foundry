#!/usr/bin/env node
// Gives each test file a size (small, medium or large), so later steps can treat large files apart.
//
//   test-sizes.mjs <run-dir>
//       Sizes every file of <run-dir>/test-times.json, writes <run-dir>/test-sizes.json, and adds `size` per file and a
//       `sizes` total to test-times.json. The first of these decides a size: a "test-size:" comment in the first lines of
//       the file, the rules of FACTORY_VAR_TEST_SIZE_RULES, the file's times in earlier runs of the same repository,
//       else medium. What the file did (<run-dir>/test-activity.json, from tools/test-activity.mjs) raises a size that
//       comes from the times or the default: a process or git to at least medium, a port or many processes to large.
//
// FACTORY_VAR_TEST_SIZES=no turns it off; FACTORY_VAR_TEST_ACTIVITY=no ignores the activity. When sizes cannot be worked out, one "test-sizes:" line says why and nothing
// is changed. Exit 0 always (sizes never change a step's result); exit 2 on bad usage.
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readActivity } from "./test-activity.mjs";

export const SIZES = ["small", "medium", "large"];
/** A median time below this many seconds is small. */
export const SMALL_BELOW_SEC = 1;
/** A median time of this many seconds or more is large. */
export const LARGE_FROM_SEC = 10;
/** How many earlier reports of the repository the median is taken over. */
export const HISTORY_REPORTS = 10;
/** A file that started this many processes (git included) is large. */
export const MANY_PROCESSES = 20;

const HISTORY_RUNS = 5000;
const HISTORY_RUN_FILES = 500;
const RUN_JSON_BYTES = 16 * 1024 * 1024;
const REPORT_BYTES = 8 * 1024 * 1024;
const OWN_REPORT_BYTES = 64 * 1024 * 1024;
const MARKER_BYTES = 8 * 1024;
const MARKER_LINES = 30;
const SUB_FOLDERS = 100;
const MARKER = /^\s*(?:\/\/+|\/\*+|\*|#+|<!--)\s*test-size:\s*(small|medium|large)\b/i;
const NOT_A_REPORT = "not a test-times report";

const round = (n) => Math.round(n * 1000) / 1000;
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isSeconds = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
/** Why something failed, without any file or report text. */
const reason = (e) => (typeof e?.code === "string" ? e.code : e?.message === NOT_A_REPORT ? NOT_A_REPORT : "error");

/** The same glob rules as src/release/build.ts: `**`, `*` and `?`. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** One `<glob> <size>` per line or between `;`. `bad` holds the numbers (from 1) of the parts that are no rule. */
export function parseRules(text) {
  const rules = [];
  const bad = [];
  String(text ?? "").split(/[\n;]/).forEach((line, i) => {
    const rule = line.trim();
    if (!rule || rule.startsWith("#")) return;
    const m = /^(.*\S)\s+(small|medium|large)$/i.exec(rule);
    if (!m) return void bad.push(i + 1);
    const glob = m[1].replace(/^\.\//, "");
    rules.push({ glob, re: globToRegExp(glob), size: m[2].toLowerCase() });
  });
  return { rules, bad };
}

/** The size a comment in the first lines asks for; undefined without one. */
export function markerSize(text) {
  for (const line of String(text).split("\n", MARKER_LINES)) {
    const m = MARKER.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return undefined;
}

/** `path` (relative to `root`) when it is a regular file whose real path is inside the root. */
function fileInside(root, path) {
  try {
    const base = realpathSync(root);
    const real = realpathSync(join(base, path));
    const rel = relative(base, real);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The root and its first-level folders: where a Java or Kotlin project may keep its sources. */
function projectFolders(root) {
  try {
    const subs = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "build")
      .map((e) => `${e.name}/`)
      .sort();
    return ["", ...subs.slice(0, SUB_FOLDERS)];
  } catch {
    return [""];
  }
}

/** The source file of a report entry: the file itself, or the Java or Kotlin file of a class name. */
export function sourceFileOf(name, root, folders = () => projectFolders(root)) {
  if (isAbsolute(name) || name.split(/[\\/]/).includes("..")) return undefined;
  if (fileInside(root, name)) return name;
  const cls = name.replace(/\$.*$/, "");
  // A class of the default package has no dot: `FooTest` is src/test/java/FooTest.java.
  if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(cls)) return undefined;
  const path = cls.replaceAll(".", "/");
  for (const base of folders()) {
    for (const [lang, ext] of [["java", "java"], ["kotlin", "kt"]]) {
      const file = `${base}src/test/${lang}/${path}.${ext}`;
      if (fileInside(root, file)) return file;
    }
  }
  return undefined;
}

function head(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(MARKER_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, MARKER_BYTES, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The JSON of a plain file up to `max` bytes. A link or a larger file is not read. */
function readJson(path, max) {
  const s = lstatSync(path);
  if (!s.isFile() || s.size > max) throw new Error(NOT_A_REPORT);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw e instanceof SyntaxError ? new Error(NOT_A_REPORT) : e;
  }
}

/** The files of a test-times.json (version 1). */
function reportOf(path, max) {
  const data = readJson(path, max);
  if (!isObject(data) || data.version !== 1 || !Array.isArray(data.files) || !data.files.every((f) => isObject(f) && typeof f.file === "string")) {
    throw new Error(NOT_A_REPORT);
  }
  return data;
}

const keyOf = (githubRepo, repoId) => {
  if (typeof githubRepo === "string" && githubRepo) return githubRepo.toLowerCase();
  return typeof repoId === "string" && repoId ? `local:${repoId.toLowerCase()}` : undefined;
};

/** The repository of this run: the monitor's rule (testTimeKeyOf in src/monitor/test-times.ts). */
export function repoKeyOf(env, runDir) {
  const own = keyOf(env.FACTORY_VAR_GITHUB_REPO, env.FACTORY_VAR_REPO_ID);
  if (own) return own;
  try {
    const vars = readJson(join(runDir, "run.json"), RUN_JSON_BYTES)?.vars;
    return keyOf(vars?.github_repo, vars?.repo_id);
  } catch {
    return undefined;
  }
}

/** The entries of a folder; a folder that is not there has none. A folder that may not be listed throws. */
function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

/** `<data>/runs` and every `<data>/workspaces/<id>/runs`. Links are not followed. */
export function runsFoldersOf(runDir) {
  let data = dirname(dirname(resolve(runDir)));
  if (basename(dirname(data)) === "workspaces") data = dirname(dirname(data));
  const workspaces = join(data, "workspaces");
  const folders = [join(data, "runs"), ...list(workspaces).filter((e) => e.isDirectory()).map((e) => join(workspaces, e.name, "runs"))];
  return folders.filter((dir) => {
    try {
      return lstatSync(dir).isDirectory();
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  });
}

/**
 * The times of the newest earlier reports of the repository, newest first. Never throws. A report or run.json that
 * cannot be read is counted and left out. `error` says that the runs themselves could not be listed.
 */
export function readHistory(runDir, repoKey, { max = HISTORY_REPORTS } = {}) {
  const reports = [];
  let unreadable = 0;
  if (!repoKey) return { reports, unreadable };
  const runs = new Map();
  try {
    for (const folder of runsFoldersOf(runDir)) {
      for (const e of list(folder)) if (e.isDirectory() && !runs.has(e.name)) runs.set(e.name, join(folder, e.name));
    }
  } catch (e) {
    return { reports, unreadable, error: reason(e) };
  }
  runs.delete(basename(resolve(runDir)));
  let read = 0;
  for (const id of [...runs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).reverse().slice(0, HISTORY_RUNS)) {
    if (reports.length >= max || read >= HISTORY_RUN_FILES) break;
    const dir = runs.get(id);
    const file = join(dir, "test-times.json");
    try {
      lstatSync(file);
    } catch {
      continue;
    }
    read++;
    try {
      const vars = readJson(join(dir, "run.json"), RUN_JSON_BYTES)?.vars;
      if (keyOf(vars?.github_repo, vars?.repo_id) !== repoKey) continue;
      const times = reportOf(file, REPORT_BYTES).files.filter((f) => f.result !== "skipped" && isSeconds(f.time));
      reports.push(new Map(times.map((f) => [f.file, f.time])));
    } catch {
      unreadable++;
    }
  }
  return { reports, unreadable };
}

/** The size of a file by its median time in the reports; undefined when none of them has it. */
export function detect(file, reports) {
  const times = reports.flatMap((r) => (r.has(file) ? [r.get(file)] : [])).sort((a, b) => a - b);
  if (!times.length) return undefined;
  const mid = times.length >> 1;
  const median = round(times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2);
  const size = median < SMALL_BELOW_SEC ? "small" : median >= LARGE_FROM_SEC ? "large" : "medium";
  return { size, median, samples: times.length };
}

/** The lowest size a file's recorded activity allows: a process or git is medium, a port or many processes large. */
export function activitySize(a) {
  if (!a) return undefined;
  if (a.listen > 0 || a.processes >= MANY_PROCESSES) return "large";
  if (a.processes > 0 || a.git > 0) return "medium";
  return undefined;
}

/**
 * The size and its source for each entry: a marker, else the first rule that matches, else the earlier times. What the
 * file did (`activity`, by file name) only raises a size that comes from the times or the default, never lowers it.
 */
export function assignSizes(entries, { root, rules, reports, activity = new Map() }) {
  let found;
  const folders = () => (found ??= projectFolders(root));
  return entries.map(({ file }) => {
    const source = sourceFileOf(file, root, folders);
    const marked = source && markerSize(head(fileInside(root, source) ?? ""));
    if (marked) return { file, size: marked, source: "marker" };
    const rule = rules.find((r) => r.re.test(file) || (source !== undefined && r.re.test(source)));
    if (rule) return { file, size: rule.size, source: "config" };
    const detected = detect(file, reports);
    const base = detected ? { file, size: detected.size, source: "detected", median: detected.median, samples: detected.samples } : { file, size: "medium", source: "detected", samples: 0 };
    const seen = activity.get(file) ?? (source !== undefined ? activity.get(source) : undefined);
    if (!seen) return base;
    const floor = activitySize(seen);
    const raised = floor && SIZES.indexOf(floor) > SIZES.indexOf(base.size);
    return { ...base, ...(raised ? { size: floor, source: "activity" } : {}), activity: { processes: seen.processes, git: seen.git, listen: seen.listen } };
  });
}

/** Files, tests and time per size; every size is there. */
export function sizeTotals(entries) {
  const totals = Object.fromEntries(SIZES.map((s) => [s, { files: 0, tests: 0, time: 0 }]));
  for (const e of entries) {
    const t = totals[e.size];
    t.files++;
    t.tests += isSeconds(e.tests) ? e.tests : 0;
    t.time = round(t.time + (isSeconds(e.time) ? e.time : 0));
  }
  return totals;
}

const DISK = { writeFileSync, renameSync, rmSync };
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Writes both files or neither: both are staged first, and the first one is taken back when the second fails. */
function publish(sizesFile, sizes, timesFile, times, disk) {
  const staged = [`${sizesFile}.tmp`, `${timesFile}.tmp`];
  let before;
  try {
    before = readFileSync(sizesFile);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  try {
    disk.writeFileSync(staged[0], sizes);
    disk.writeFileSync(staged[1], times);
    disk.renameSync(staged[0], sizesFile);
    try {
      disk.renameSync(staged[1], timesFile);
    } catch (e) {
      if (before === undefined) disk.rmSync(sizesFile, { force: true });
      else disk.writeFileSync(sizesFile, before);
      throw e;
    }
  } finally {
    for (const tmp of staged) {
      try {
        disk.rmSync(tmp, { force: true });
      } catch { /* nothing more to do */ }
    }
  }
}

/** Sizes the files of <run-dir>/test-times.json. Never throws; `note` is the one line to show. `disk` is for tests. */
export function keepSizes(runDir, { root = ".", env = process.env, disk = DISK } = {}) {
  try {
    const setting = String(env.FACTORY_VAR_TEST_SIZES ?? "").trim().toLowerCase();
    if (setting === "no") return { written: false };
    const notes = [];
    if (setting && setting !== "yes") notes.push("test_sizes is not yes or no, so yes is used");
    const timesFile = join(runDir, "test-times.json");
    let times;
    try {
      times = reportOf(timesFile, OWN_REPORT_BYTES);
    } catch (e) {
      return { written: false, note: e.code === "ENOENT" ? "no sizes: there is no test-times.json" : `no sizes: test-times.json could not be read (${reason(e)})` };
    }
    const { rules, bad } = parseRules(env.FACTORY_VAR_TEST_SIZE_RULES);
    if (bad.length) notes.push(`test_size_rules: ignored the rules that are not "<glob> <size>" (number ${bad.slice(0, 10).join(", ")})`);
    const history = readHistory(runDir, repoKeyOf(env, runDir));
    if (history.error) return { written: false, note: `no sizes: earlier runs could not be read (${history.error})` };
    let activity = new Map();
    if (String(env.FACTORY_VAR_TEST_ACTIVITY ?? "").trim().toLowerCase() !== "no") {
      const read = readActivity(runDir);
      if (read.files) activity = read.files;
      else if (read.error) notes.push(`test activity could not be read (${read.error}), so sizes come from the times only`);
    }
    const files = assignSizes(times.files, { root, rules, reports: history.reports, activity });
    const sized = times.files.map((f, i) => ({ ...f, size: files[i].size }));
    const sizes = sizeTotals(sized);
    const own = {
      version: 1,
      at: new Date().toISOString(),
      limits: { smallBelow: SMALL_BELOW_SEC, largeFrom: LARGE_FROM_SEC },
      history: { reports: history.reports.length, unreadable: history.unreadable },
      activity: { files: activity.size },
      files,
      sizes,
    };
    publish(join(runDir, "test-sizes.json"), json(own), timesFile, json({ ...times, files: sized, sizes }), disk);
    return { written: true, ...(notes.length ? { note: notes.join("; ") } : {}) };
  } catch (e) {
    return { written: false, note: `no sizes: they could not be worked out (${reason(e)})` };
  }
}

function main() {
  const [runDir, ...rest] = process.argv.slice(2);
  if (!runDir || rest.length) {
    process.stderr.write("usage: test-sizes.mjs <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  const { note } = keepSizes(runDir);
  if (note) process.stdout.write(`test-sizes: ${note}\n`);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
