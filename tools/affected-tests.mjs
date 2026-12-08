#!/usr/bin/env node
// Picks the test files a change affects (`quick_test_cmd: auto`, #1000), for the steps before the develop merge. The full
// suite still runs on the merged develop (test_develop), so a test this misses cannot reach develop.
//
//   affected-tests.mjs select <run-dir> <test-cmd> <out-file>
//       Run in the top folder of the repository. Prints what it picked and why. Writes the command that runs only the
//       picked tests to <out-file>; the file stays away when the full suite must run. The choice is added to
//       <run-dir>/affected-tests.json (part of the run's evidence). Exit 0; 2 for bad usage.
//       Env: FACTORY_VAR_DEVELOP_BRANCH (the change is everything since the merge base with it).
//   affected-tests.mjs vitest-list <file>…     prints {"all":[…],"related":[…],"coverage":bool} (used by `select`)
//
// Selectors: vitest (its own `related` rules), jest (`--findRelatedTests`), pytest (a file-to-test map from the imports).
// Gradle runs its full command: its own up-to-date checks skip the test tasks with no change. Any other runner too.
// In doubt the full suite runs: see `DOUBT` below, a change to more than 20% of the files, a file no rule knows.
// Files that are not code have a map in .claude-factory/config.yaml:
//   affected_tests:
//     enabled: true
//     map:
//       - files: [flows/*.yaml]                 # changed files (globs)
//         tests: ["tests/{name}*.test.ts"]      # test files to run; {name} is the changed file's name without ending
//         mentions: true                        # also the test files that name the changed file
// An entry with `tests: []` and no `mentions` says that no test reads these files.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { jsRunnerCall, onlyCommand, testRunner } from "./test-command.mjs";

export const RECORD_FILE = "affected-tests.json";
export const EARLIER_FILE = "failed-earlier.txt";
const MAX_SHARE = 0.2;
const MAX_SHOWN = 20;
const MAX_RECORDS = 50;
const CONFIG = ".claude-factory/config.yaml";

const JS_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const TEST_FILE = {
  js: /(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/,
  py: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/,
};
/** A change to one of these can change any test: the full suite runs. */
const DOUBT = [
  [/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|(?:requirements|constraints)[^/]*\.txt)$/, "the lock file"],
  [/(?:^|\/)(?:package\.json|pyproject\.toml|setup\.py|setup\.cfg|\.npmrc|\.nvmrc|\.env[^/]*)$/, "the project setup"],
  [/(?:^|\/)(?:(?:vite|vitest|jest|babel)(?:\.[\w-]+)*\.(?:config|workspace)(?:\.[\w-]+)*|[tj]sconfig[^/]*\.json|\.babelrc[^/]*|\.swcrc|pytest\.ini|\.pytest\.ini|tox\.ini)$/, "the test configuration"],
  [/(?:^|\/)conftest\.py$|(?:^|\/)(?:global[-_.]?setup|setup[-_.]?tests?|(?:jest|vitest|test)[-_.]setup|setup)(?:[-_][\w-]+)?(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?)$/i, "a test setup file"],
  [/(?:^|\/)(?:tests?|__tests__|spec|testing|test-utils|__mocks__|__fixtures__|fixtures)\//, "a test helper"],
];
const DOCS = /(?:\.(?:md|mdx|rst|adoc)|(?:^|\/)(?:LICENSE|NOTICE|\.gitignore|\.editorconfig))$/;

export function globRegex(glob) {
  const body = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (t) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[t] ?? `\\${t}`);
  return new RegExp(`^${body}$`);
}

/** The `affected_tests` section: { enabled, map }, or { error }. */
export function readConfig(section) {
  if (section === undefined || section === null) return { enabled: true, map: [] };
  if (section === false || section === "no" || section === "off") return { enabled: false, map: [] };
  if (typeof section !== "object" || Array.isArray(section)) return { error: "affected_tests is not a list of settings" };
  const enabled = ![false, "no", "off"].includes(section.enabled);
  const map = section.map ?? [];
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!Array.isArray(map) || !map.every((e) => e && strings(e.files) && strings(e.tests ?? []))) return { error: "affected_tests.map needs entries with `files` and `tests` lists" };
  return { enabled, map: map.map((e) => ({ files: e.files, tests: e.tests ?? [], mentions: e.mentions === true })) };
}

// ── pytest: which files import which ──

/** The dotted names a Python file imports; relative ones are resolved against its folder. */
export function pyImports(file, text) {
  const out = [];
  const add = (name) => {
    const parts = name.split(".").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("."));
  };
  const names = (list) => list.replace(/#.*/g, "").split(",").map((n) => n.trim().split(/(?<!\s)\s+as\s+/)[0]).filter((n) => /^[\w.]+$/.test(n));
  for (const m of text.matchAll(/^[ \t]*from[ \t]+(?=[.\w])(\.*)((?:\w[\w.]*)?)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm)) {
    let from = m[2];
    if (m[1]) {
      const dir = file.split("/").slice(0, -1);
      const base = dir.slice(0, Math.max(0, dir.length - (m[1].length - 1)));
      from = [...base, from].filter(Boolean).join(".");
    }
    add(from);
    for (const n of names(m[3].replace(/[()]/g, ""))) add(from ? `${from}.${n}` : n);
  }
  for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#;]+)/gm)) for (const n of names(m[1])) add(n);
  return out;
}

/** For each changed Python file: itself and every file that imports it, directly or not. */
export function pyImporters(files, read) {
  const byName = new Map();
  for (const f of files) {
    const parts = f.replace(/\.py$/, "").replace(/\/__init__$/, "").split("/");
    // every ending of the path: `src/pkg/mod.py` is imported as `pkg.mod`
    for (let i = 0; i < parts.length; i++) {
      const name = parts.slice(i).join(".");
      byName.set(name, [...(byName.get(name) ?? []), f]);
    }
  }
  const importers = new Map();
  for (const f of files) {
    for (const name of pyImports(f, read(f) ?? "")) {
      for (const target of byName.get(name) ?? []) {
        if (!importers.has(target)) importers.set(target, new Set());
        importers.get(target).add(f);
      }
    }
  }
  return (start) => {
    const seen = new Set([start]);
    for (const f of seen) for (const next of importers.get(f) ?? []) seen.add(next);
    return [...seen];
  };
}

// ── the choice ──

/**
 * Which test files to run. `changed`: [{ path, deleted }]; `total`: the number of tracked files; `kind`: "js" or "py";
 * `list(code)` returns { all, related } (it may throw); `earlier`: the targets that failed earlier in this run.
 * Returns { full: reason } or { picked, all, why }.
 */
export function chooseTests({ changed, total, kind, config, list, earlier = [], read = () => "" }) {
  const full = (reason) => ({ full: reason });
  if (!changed.length) return full("no changed file was found");
  if (changed.length > total * MAX_SHARE) return full(`the change touches more than 20% of the files (${changed.length} of ${total})`);
  const testFile = TEST_FILE[kind];
  const code = kind === "py" ? /\.py$/ : JS_CODE;
  const sources = [];
  const mapped = [];
  const tests = [];
  for (const { path, deleted } of changed) {
    if (testFile.test(path)) {
      if (!deleted) tests.push(path);
      continue;
    }
    if (path === CONFIG) return full(`the test configuration changed (${path})`);
    const doubt = DOUBT.find(([re]) => re.test(path));
    if (doubt) return full(`${doubt[1]} changed (${path})`);
    const entries = config.map.filter((e) => e.files.some((g) => globRegex(g).test(path)));
    if (entries.length) mapped.push({ path, entries });
    else if (DOCS.test(path)) continue;
    else if (!code.test(path)) return full(`no rule says which tests read ${path} (add it to affected_tests.map in ${CONFIG})`);
    else if (deleted) return full(`a code file was removed (${path})`);
    else sources.push(path);
  }

  const { all, related, coverage } = list(sources);
  if (coverage) return full("coverage is on, and part of the tests would miss its limits");
  const known = new Set(all);
  const picked = new Map();
  const pick = (file, why) => known.has(file) && !picked.has(file) && picked.set(file, why);

  for (const t of earlier) {
    // a report may name a Python test by its module, not by its file
    const dotted = t.split(".");
    const names = [t, ...(kind === "py" && !t.includes("/") ? [`${dotted.join("/")}.py`, `${dotted.slice(0, -1).join("/")}.py`] : [])];
    const file = names.find((n) => known.has(n));
    if (file) pick(file, "failed earlier in this run");
    else if (!/^[\w./@+-]+\.(?:py|[cm]?[jt]sx?|vue|svelte)$/.test(t)) return full(`a test that failed earlier cannot be named as a file (${t.slice(0, 120)})`);
    else if (changed.some((c) => c.path === t && c.deleted)) continue;
    else return full(`a test file that failed earlier is not in the suite (${t.slice(0, 120)})`);
  }
  for (const t of tests) pick(t, "new or changed test");

  for (const { path, entries } of mapped) {
    const name = basename(path).replace(/(?<=.)\.[^.]*$/, "");
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const e of entries) {
      if (!e.tests.length && !e.mentions) continue;
      const res = e.tests.map((g) => globRegex(g.replaceAll("{name}", name)));
      const mention = new RegExp(`(?:[/"'\`])${safe}(?![\\w-])`);
      const found = all.filter((f) => res.some((re) => re.test(f)) || (e.mentions && mention.test(read(f) ?? "")));
      if (!found.length) return full(`the map names no test for ${path}`);
      for (const f of found) pick(f, `reads ${path}`);
    }
  }

  if (kind === "py" && sources.length) {
    const reach = pyImporters([...new Set(related)], read);
    for (const s of sources) {
      const files = reach(s);
      const setup = files.find((f) => /(?:^|\/)conftest\.py$/.test(f));
      if (setup) return full(`${setup} uses ${s}`);
      const hit = files.filter((f) => known.has(f));
      if (!hit.length) return full(`no test imports ${s}`);
      for (const f of hit) pick(f, `imports ${s}`);
    }
  } else for (const f of related) pick(f, "uses a changed file");

  if (!picked.size) return full("no test is linked to the change");
  if (picked.size === known.size) return full("every test is affected");
  return { picked: [...picked.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), all: all.length, why: picked };
}

// ── the repository ──

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}
const nul = (text) => text.split("\0").filter(Boolean);

/** Everything since the merge base with `base`, committed or not. */
export function changedFiles(base, cwd = ".") {
  if (!/^[\w./-]+$/.test(base) || base.startsWith("-")) throw new Error("no develop branch is set");
  if (git(["rev-parse", "--show-prefix"], cwd).trim()) throw new Error("the step does not run in the top folder");
  let from;
  for (const ref of [`origin/${base}`, base]) {
    try {
      from = git(["merge-base", ref, "HEAD"], cwd).trim();
      break;
    } catch {
      // try the next name
    }
  }
  if (!from) throw new Error(`the change since ${base} cannot be found`);
  const parts = nul(git(["diff", "--name-status", "--no-renames", "-z", from], cwd));
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ path: parts[i + 1], deleted: parts[i] === "D" });
  for (const path of nul(git(["ls-files", "--others", "--exclude-standard", "-z"], cwd))) out.push({ path, deleted: false });
  return out;
}

const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The test files of the suite and those related to `sources`, as the runner itself sees them. */
function listFor(runner, call, sources, files, run = spawnSync) {
  const root = realpathSync(".");
  const rel = (p) => relative(root, p).split(sep).join("/");
  const out = (command, args) => {
    const r = run(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000, env: { ...process.env, FACTORY_IN_TEST_SLOT: "1" } });
    if (r.status !== 0) throw new Error(`${runner} could not list the tests`);
    return r.stdout;
  };
  if (runner === "pytest") {
    const py = files.filter((f) => f.endsWith(".py") && existsSync(f));
    return { all: py.filter((f) => TEST_FILE.py.test(f)), related: py };
  }
  if (runner === "vitest") {
    const text = out(process.execPath, [fileURLToPath(import.meta.url), "vitest-list", ...sources]);
    return JSON.parse(text.trim().split("\n").pop());
  }
  const jest = (extra) => out("npx", ["--no-install", "jest", ...call.kept, "--listTests", ...extra]).split("\n").filter((l) => l.startsWith("/")).map(rel);
  return { all: jest([]), related: sources.length ? jest(["--findRelatedTests", ...sources.map((s) => resolve(root, s))]) : [] };
}

async function vitestList(sources) {
  const root = realpathSync(".");
  const entry = createRequire(join(root, "package.json")).resolve("vitest/node");
  const { createVitest } = await import(pathToFileURL(entry).href);
  const vitest = await createVitest("test", { watch: false, run: true, passWithNoTests: true, related: sources.map((s) => resolve(root, s)) });
  try {
    const names = (specs) => [...new Set(specs.map((s) => relative(root, s.moduleId).split(sep).join("/")))];
    const all = names(await vitest.globTestSpecifications());
    const related = sources.length ? names(await vitest.getRelevantTestSpecifications()) : [];
    process.stdout.write(`\n${JSON.stringify({ all, related, coverage: vitest.config.coverage?.enabled === true })}\n`);
  } finally {
    await vitest.close();
  }
}

const SCOPING = /^(?:-c|--config|-r|--root|--rootDir|--dir|--project|--selectProjects|--coverage|-t|--testNamePattern)(?:=|$)/;

/** The command for the picked tests, or the reason there is none. Returns { command, picked, all, why } or { full }. */
export async function select(testCmd, { base, runDir, list = listFor } = {}) {
  let packageJson = null;
  try {
    packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  } catch {
    // not a JavaScript project
  }
  const runner = testRunner(testCmd, { packageJson })?.name;
  if (runner === "gradle") return { full: "Gradle's own up-to-date checks decide which test tasks run" };
  if (!["vitest", "jest", "pytest"].includes(runner)) return { full: "there is no test selection for this test command (vitest, jest and pytest have one)" };

  let section;
  const text = readText(CONFIG);
  if (text !== undefined) {
    try {
      const { parse } = await import("yaml");
      section = parse(text)?.affected_tests;
    } catch {
      return { full: `${CONFIG} cannot be read` };
    }
  }
  const config = readConfig(section);
  if (config.error) return { full: config.error };
  if (!config.enabled) return { full: `affected_tests is off in ${CONFIG}` };

  const call = runner === "pytest" ? undefined : jsRunnerCall(testCmd, { packageJson });
  if (call?.kept.some((a) => SCOPING.test(a))) return { full: "the test command has its own settings that the selection cannot follow" };
  if (runner === "jest" && (packageJson?.jest?.collectCoverage || packageJson?.jest?.coverageThreshold)) return { full: "coverage is on, and part of the tests would miss its limits" };

  const changed = changedFiles(base ?? "");
  const files = nul(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  const earlier = [...new Set((readText(join(runDir, EARLIER_FILE)) ?? "").split("\n").filter(Boolean))];
  const res = chooseTests({ changed, total: files.length, kind: runner === "pytest" ? "py" : "js", config, earlier, read: readText, list: (sources) => list(runner, call, sources, files) });
  if (res.full) return res;
  let command = onlyCommand(testCmd, res.picked, { packageJson, exists: existsSync });
  // jest reads a plain argument as a pattern; with this flag it is a file
  if (runner === "jest" && !command.includes("--runTestsByPath")) command = command.replace(/ ('[\w./@+-]+')/, " --runTestsByPath $1");
  if (!command) return { full: "the test command cannot be limited to the picked tests" };
  // The targets hold no shell signs (test-command.mjs checks each one), and the other tools read an unquoted command.
  return { ...res, command: command.replace(/'([\w./@+-]+)'/g, "$1") };
}

function summary(res) {
  const whys = [...res.why.values()];
  const count = (test) => whys.filter((w) => test(w)).length;
  const parts = [
    [count((w) => w === "uses a changed file" || w.startsWith("imports ")), "use changed code"],
    [count((w) => w === "new or changed test"), "new or changed"],
    [count((w) => w === "failed earlier in this run"), "failed earlier"],
    [count((w) => w.startsWith("reads ")), "from the map"],
  ].filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
  const lines = [`affected tests: ${res.picked.length} of ${res.all} test files picked (${parts.join(", ")})`];
  for (const f of res.picked.slice(0, MAX_SHOWN)) lines.push(`  ${f} — ${res.why.get(f)}`);
  if (res.picked.length > MAX_SHOWN) lines.push(`  … and ${res.picked.length - MAX_SHOWN} more (all in ${RECORD_FILE})`);
  return lines;
}

export function recordChoice(runDir, res, at = new Date().toISOString()) {
  let records = [];
  try {
    const old = JSON.parse(readFileSync(join(runDir, RECORD_FILE), "utf8"));
    if (Array.isArray(old?.selections)) records = old.selections;
  } catch {
    // the first one
  }
  records.push(res.full ? { at, full: res.full } : { at, command: res.command, total: res.all, picked: res.picked.map((f) => ({ file: f, why: res.why.get(f) })) });
  writeFileSync(join(runDir, RECORD_FILE), `${JSON.stringify({ version: 1, selections: records.slice(-MAX_RECORDS) }, null, 2)}\n`);
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "vitest-list") return vitestList(args);
  if (mode !== "select" || args.length !== 3) {
    process.stderr.write("usage: affected-tests.mjs select <run-dir> <test-cmd> <out-file>\n");
    process.exitCode = 2;
    return;
  }
  const [runDir, testCmd, outFile] = args;
  let res;
  try {
    res = await select(testCmd, { base: process.env.FACTORY_VAR_DEVELOP_BRANCH, runDir });
  } catch (e) {
    res = { full: `the selection could not run: ${String(e.message).slice(0, 200)}` };
  }
  console.log(res.full ? `affected tests: the full suite runs — ${res.full}` : summary(res).join("\n"));
  try {
    recordChoice(runDir, res);
  } catch {
    console.log("affected tests: the choice could not be recorded");
  }
  if (res.command) writeFileSync(outFile, res.command);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) await main();
