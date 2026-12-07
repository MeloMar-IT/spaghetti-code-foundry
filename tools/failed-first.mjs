#!/usr/bin/env node
// After a fix, the test step first runs only the test files that failed last time.
//
//   failed-first.mjs record <marker-file> <run-dir> <exit-code>
//       After a test run. Exit code 0: removes <run-dir>/failed-tests.txt and exits 0. Else it names the failing tests
//       from the JUnit reports written after the marker (read in the working folder) and from <run-dir>/tests.log.
//       When any is named it writes the list and exits 0; when none is, the list stays as it is and it exits 1.
//   failed-first.mjs command <run-dir> <test-cmd>
//       Prints the test command that runs only the listed targets, or nothing (no list, a runner it does not know,
//       a command it cannot read safely, no usable target, or more than 50). Reads ./package.json. Exit 0.
//   Bad usage exits 2.
//
// One line of the list is "<target><TAB><test name>". The target is a test file, a Java class or a Go package. The test
// name can be empty (a test file that could not be loaded). Targets come from test output: each one is checked against a
// strict pattern for its runner and single-quoted before it is part of a command.
//
// With `oneWorker` (the load check, tools/load-check.mjs) the command also holds the runner to one worker: other worker
// settings are replaced. A package script with worker settings of its own gets no command: they cannot be replaced.
//
// A command that selects tests by path (`pytest tests/`, `vitest run src`) has those paths replaced by the failing
// targets: appending would still run everything under them. A flag whose meaning is not known, followed by a word,
// could take that word as its value or not, so such a command gets no focused run. The command is built by
// ./test-command.mjs.
import { appendFileSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reportFiles } from "./failing-tests.mjs";
import { onlyCommand } from "./test-command.mjs";

const LIST = "failed-tests.txt";
const MAX_TARGETS = 50;
const MAX_LINES = 500;

const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]);
const attr = (s, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(s);
  return m ? unxml(m[1] ?? m[2] ?? "") : undefined;
};

/** A test name without the ` - message` pytest puts after it. The name has at least one character. */
function withoutMessage(text) {
  const dash = /(?<!\s)\s+-\s/g;
  dash.lastIndex = 1;
  const found = dash.exec(text);
  return found ? text.slice(0, found.index) : text;
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((x) => {
    const key = `${x.target}\t${x.test}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

const JS_FILE = String.raw`[\w./@+-]+\.(?:[cm]?[jt]sx?|vue|svelte)`;
/** vitest `FAIL  file > suite > test` and `FAIL  file [ file ]`; jest `FAIL file (1.2 s)`. A project name may come first. */
export const JS_FAIL = new RegExp(String.raw`^\s*FAIL\s+(?:\|[^|]*\|\s+)?(${JS_FILE})(?:\s+>\s+(.+?)|\s+\[[^\]]*\]|\s+\([\d.]+\s*m?s\))?\s*$`);

/** The failing targets a test log names: vitest, jest, pytest, go, gradle and maven lines. */
export function targetsFromLog(text) {
  const out = [];
  let goTests = [];
  for (const line of String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)) {
    let m;
    if ((m = /^FAIL\t(\S+)\t[\d.]+s\b/.exec(line))) {
      for (const test of goTests) out.push({ target: m[1], test });
      goTests = [];
    } else if (/^ok\s+\S+/.test(line)) goTests = [];
    else if ((m = /^\s*--- FAIL:\s+(\S+)/.exec(line))) goTests.push(m[1]);
    else if ((m = JS_FAIL.exec(line))) out.push({ target: m[1], test: m[2] ?? "" });
    else if ((m = /^FAILED\s+([^\s:]+\.py)::([^]+)$/.exec(line))) out.push({ target: m[1], test: withoutMessage(m[2]) });
    else if ((m = /^((?:[\w$]+\.)*[A-Z][\w$]*)\s>\s(.+?)\sFAILED$/.exec(line))) out.push({ target: m[1], test: m[2] });
    else if ((m = /^\[ERROR\]\s+((?:[\w$]+\.)*[A-Z][\w$]*)\.([\w$]+)(?=[\s:([]|$)/.exec(line)) && m[2] !== "java") out.push({ target: m[1], test: m[2] });
  }
  return dedupe(out);
}

/** The failing targets of the JUnit reports newer than the marker: the `file` attribute, else the class name. */
export function targetsFromReports(marker, root = ".") {
  let since = 0;
  try {
    if (marker) since = statSync(marker).mtimeMs;
  } catch {
    since = 0;
  }
  const out = [];
  for (const f of reportFiles(root, since)) {
    let xml;
    try {
      xml = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const m of xml.matchAll(/<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const name = attr(m[1], "name");
      if (name === undefined || !/<(failure|error)\b/.test(m[2] ?? "")) continue;
      let target = attr(m[1], "file");
      if (target && isAbsolute(target)) {
        const rel = relative(resolve(root), target);
        if (rel && !rel.startsWith("..")) target = rel;
      }
      target = (target || attr(m[1], "classname") || "").replace(/^\.\//, "");
      if (target) out.push({ target, test: name });
    }
  }
  return dedupe(out);
}

export function readList(runDir) {
  let text;
  try {
    text = readFileSync(join(runDir, LIST), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter(Boolean).map((line) => {
    const [target, ...rest] = line.split("\t");
    return { target, test: rest.join(" ") };
  });
}

export function writeList(runDir, list) {
  const clean = (s) => String(s).replace(/[\t\r\n]+/g, " ");
  const lines = list.filter((x) => !/[\t\r\n]/.test(x.target)).slice(0, MAX_LINES).map((x) => `${x.target}\t${clean(x.test)}\n`);
  const tmp = join(runDir, `${LIST}.tmp`);
  writeFileSync(tmp, lines.join(""));
  renameSync(tmp, join(runDir, LIST));
}

/**
 * Notes the result of a test run. 0: the run passed (the list is gone) or its failing tests are listed. 1: it failed
 * and names no test (the list is unchanged). Reports and log are both read: the class name of a report is not always
 * something the runner can be given (pytest), and the log may name the file.
 */
export function record(marker, runDir, code, root = ".") {
  if (Number(code) === 0) {
    rmSync(join(runDir, LIST), { force: true });
    return 0;
  }
  let log = "";
  try {
    log = readFileSync(join(runDir, "tests.log"), "utf8");
  } catch {
    log = "";
  }
  // The log first: its targets are the ones the runner itself printed, so they stay when the list is cut.
  const list = dedupe([...targetsFromLog(log), ...targetsFromReports(marker, root)]);
  if (!list.length) return 1;
  writeList(runDir, list);
  // Kept for the whole run, also after a pass: the test selection always includes them (tools/affected-tests.mjs).
  appendFileSync(join(runDir, "failed-earlier.txt"), list.filter((x) => !/[\t\r\n]/.test(x.target)).slice(0, MAX_LINES).map((x) => `${x.target}\n`).join(""));
  return 0;
}

// ── the focused command ──

/**
 * The test command that runs only the failing targets; "" when there is no safe one. `oneWorker`: held to one worker.
 * `complete`: "" also when one of the targets cannot be selected (without it, that target is left out).
 */
export function focusedCommand(cmd, targets, { packageJson = null, exists = () => false, oneWorker = false, complete = false, pytestSpreads = false } = {}) {
  // skipBad keeps the rules this tool always had: bad targets are dropped, flags are read as before.
  return onlyCommand(cmd, targets, { packageJson, exists, max: MAX_TARGETS, maxChars: Infinity, skipBad: true, oneWorker, complete, pytestSpreads });
}

const PYTEST_CONFIG = ["pytest.ini", ".pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml"];
// A worker setting of pytest-xdist: -n, --numprocesses, --maxprocesses or --dist (a match only ever costs a fallback to -n 0).
const PY_SPREAD = /(?:^|[\s"'=])(?:-n(?=[\s=\d"']|$)|--numprocesses|--maxprocesses|--dist(?=[\s=]|$))/m;

/** Whether pytest's configuration in `root` or PYTEST_ADDOPTS may spread the tests over worker processes. */
export function pytestSpreads(root = ".", env = process.env) {
  const texts = [env.PYTEST_ADDOPTS ?? ""];
  for (const f of PYTEST_CONFIG) {
    try {
      texts.push(readFileSync(join(root, f), "utf8"));
    } catch {
      // no such file
    }
  }
  return texts.some((t) => PY_SPREAD.test(t));
}

export function readPackageJson() {
  try {
    return JSON.parse(readFileSync("package.json", "utf8"));
  } catch {
    return null;
  }
}

export const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "record" && args.length === 3 && /^\d+$/.test(args[2])) {
    process.exitCode = record(args[0], args[1], Number(args[2]));
  } else if (mode === "command" && args.length === 2) {
    const out = focusedCommand(args[1], readList(args[0]), { packageJson: readPackageJson(), exists: isFile });
    if (out) process.stdout.write(`${out}\n`);
  } else {
    process.stderr.write("usage: failed-first.mjs record <marker-file> <run-dir> <exit-code> | command <run-dir> <test-cmd>\n");
    process.exitCode = 2;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
