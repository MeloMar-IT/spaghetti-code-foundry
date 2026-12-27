#!/usr/bin/env node
// The dependency check of issue-gitflow's test steps: the dependencies a story adds, looked up with osv-scanner. The logic is
// dist/deps/*.js (build first); this file runs git and the scanner.
// Usage:
//   deps-new.mjs check <run-dir>   in the workspace: finds the packages that the manifests changed since the merge base with develop
//                                  (committed or not, also new files) declare, runs osv-scanner once, prints the findings.
//                                  Exit 0: passed, nothing to check, or osv-scanner is not installed (one line). Exit 3: findings or a
//                                  check that could not finish (it fails closed). Exit 2: bad usage. Another exit: the tool crashed.
// Files in <run-dir>: osv-scanner.toml (the scanner's trusted configuration: a file of the checkout is never used),
//   deps-new.json (the reasons of DEPENDENCY_KEPT lines and the last verdict). A save that fails is said in one line before the
//   summary line; the verdict and the exit code do not change, and an older deps-new.json stays as it was.
// Env: FACTORY_VAR_DEVELOP_BRANCH, FACTORY_VAR_DEPS_LICENCES_ALLOWED, FACTORY_VAR_DEPS_LICENCES_REFUSED (SPDX ids),
//      FACTORY_OSV_BIN (default osv-scanner), FACTORY_OUT_<STEP> of the coder's steps (DEPENDENCY_KEPT lines; never put into a command),
//      FACTORY_DEPS_GIT_MAX_BYTES, FACTORY_DEPS_MANIFEST_MAX_BYTES and FACTORY_DEPS_OSV_TIMEOUT_MS (limits, for tests).
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

const env = process.env;
const [cmd, runDir] = process.argv.slice(2);
if (cmd !== "check" || !runDir) {
  process.stderr.write("usage: deps-new.mjs check <run-dir>\n");
  process.exit(2);
}

// The compiled logic is loaded only when a dependency file changed: every test step of every story runs this tool, and most
// of them change none (loading it pulls in the redaction code, which is slow on a busy machine).
let A, N, O, E;
let OSV_TIMEOUT = 0;
let MANIFEST_MAX = 0;
const positive = (v, dflt) => (/^\d{1,12}$/.test(String(v ?? "")) && Number(v) > 0 ? Number(v) : dflt);
async function load() {
  try {
    A = await import(new URL("../dist/deps/added.js", import.meta.url).href);
    N = await import(new URL("../dist/deps/new-check.js", import.meta.url).href);
    O = await import(new URL("../dist/deps/osv.js", import.meta.url).href);
    E = await import(new URL("../dist/deps/ecosystems.js", import.meta.url).href);
  } catch (e) {
    process.stderr.write(`deps-new: could not load the check logic: ${String(e?.message || e).split("\n")[0]}\n`);
    process.exit(1);
  }
  OSV_TIMEOUT = positive(env.FACTORY_DEPS_OSV_TIMEOUT_MS, O.OSV_TIMEOUT_MS);
  MANIFEST_MAX = positive(env.FACTORY_DEPS_MANIFEST_MAX_BYTES, A.MANIFEST_MAX_BYTES);
}

// The names A.manifestKind (src/deps/added.ts) reads, for the quick look before the logic is loaded. Keep them in step.
const MANIFEST_NAMES = new Set([
  "package.json", "package-lock.json", "pom.xml", "gradle.lockfile", "build.gradle", "build.gradle.kts", "poetry.lock", "Pipfile.lock",
  "go.mod", "yarn.lock", "pnpm-lock.yaml",
]);
const maybeManifest = (path) => {
  const parts = path.split("/");
  const base = parts[parts.length - 1];
  return (MANIFEST_NAMES.has(base) || /^requirements[A-Za-z0-9_.-]{0,60}\.txt$/.test(base)) && !parts.slice(0, -1).some((s) => s === "node_modules" || s === "vendor");
};

const GIT_MAX = positive(env.FACTORY_DEPS_GIT_MAX_BYTES, 64 * 1024 * 1024);
const STATE_MAX = 4 * 1024 * 1024;

// The scanner sees no credential and none of the agents' answers (the FACTORY_OUT_ variables, and the copies of them under the short prefix).
const scannerEnv = () => {
  const out = E.depsToolEnv(env);
  for (const k of Object.keys(out)) if (/^(?:FACTORY|SCF)_OUT_/.test(k)) delete out[k];
  return out;
};

class Failure extends Error {}

function git(args, max = GIT_MAX) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: max, timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error?.code === "ENOBUFS") throw new Failure(`the output of git ${args[0]} is too large`);
  if (r.error || r.status !== 0) throw new Failure(`git ${args[0]} failed${r.stderr ? `: ${String(r.stderr).trim().split("\n")[0].slice(0, 100)}` : ""}`);
  return r.stdout;
}
const nul = (text) => text.split("\0").filter(Boolean);

/** Everything since the merge base with develop, committed or not, with the status of each file. */
function discover() {
  const base = env.FACTORY_VAR_DEVELOP_BRANCH || "develop";
  if (!/^[\w./-]+$/.test(base) || base.startsWith("-")) throw new Failure("no develop branch is set");
  if (git(["rev-parse", "--show-prefix"]).trim()) throw new Failure("the step does not run in the top folder");
  let from = "";
  for (const ref of [`origin/${base}`, base]) {
    try {
      from = git(["merge-base", ref, "HEAD"]).trim();
      break;
    } catch {
      // try the next name
    }
  }
  if (!from) throw new Failure(`the change since ${base} cannot be found`);
  const parts = nul(git(["diff", "--name-status", "--no-renames", "-z", from]));
  const files = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) files.set(parts[i + 1], parts[i][0]);
  for (const path of nul(git(["ls-files", "--others", "--exclude-standard", "-z"]))) if (!files.has(path)) files.set(path, "A");
  return { from, files };
}

/** The text of a changed file in the working tree: a plain file inside the checkout of at most the size cap. */
function readAfter(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    return e?.code === "ENOENT" ? {} : { problem: "it cannot be read" };
  }
  if (st.isSymbolicLink()) return { problem: "it is a symbolic link" };
  if (!st.isFile()) return { problem: "it is not a plain file" };
  if (st.size > MANIFEST_MAX) return { problem: "it is too large" };
  try {
    if (!realpathSync(path).startsWith(realpathSync(".") + sep)) return { problem: "it is outside the checkout" };
    return { after: readFileSync(path, "utf8") };
  } catch {
    return { problem: "it cannot be read" };
  }
}

function changesOf(found) {
  const out = [];
  for (const [path, status] of [...found.files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (!A.manifestKind(path)) continue;
    const change = { path };
    if (status !== "D") Object.assign(change, readAfter(path));
    if (status !== "A" && !change.problem) {
      try {
        change.before = git(["show", `${found.from}:${path}`], MANIFEST_MAX + 1);
      } catch {
        change.problem = "its old version cannot be read";
      }
    }
    out.push(change);
  }
  return out;
}

const atomic = (file, text) => {
  try {
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    try {
      unlinkSync(`${file}.tmp`);
    } catch {
      // best effort: the temporary file may not exist
    }
    throw e;
  }
};

/** The one line for a state file that could not be saved: only a filtered Node error code, never a path or the message. */
const stateSaveLine = (e) => {
  const code = String(e?.code ?? "");
  const what = /^[A-Z][A-Z0-9_]{0,19}$/.test(code) ? code : "a write error";
  return `Could not save the kept reasons in deps-new.json (${what}): new or updated kept reasons may need to be given again as DEPENDENCY_KEPT lines in the next check.`;
};

function readState(file) {
  try {
    if (lstatSync(file).size > STATE_MAX) return {};
    const j = JSON.parse(readFileSync(file, "utf8"));
    const kept = {};
    if (j && typeof j.kept === "object" && j.kept !== null && !Array.isArray(j.kept)) {
      for (const [k, v] of Object.entries(j.kept).slice(0, 1000)) if (typeof v === "string") kept[k] = v.slice(0, 200);
    }
    return kept;
  } catch {
    return {}; // a broken file loses the kept reasons, which only blocks more
  }
}

function finish(code, lines) {
  console.log(lines.join("\n"));
  process.exitCode = code;
}

async function main() {
  let found;
  let discoveryFailure = "";
  try {
    found = discover();
  } catch (e) {
    discoveryFailure = e instanceof Failure ? e.message : "git could not be run";
  }
  if (found && ![...found.files.entries()].some(([p, s]) => s !== "D" && maybeManifest(p))) return; // nothing to check: silent
  await load();

  // The scanner probe comes first: a missing scanner wins over every reason to block.
  const bin = env.FACTORY_OSV_BIN || "osv-scanner";
  const probe = spawnSync(bin, ["--version"], { encoding: "utf8", env: scannerEnv(), timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  if (probe.error?.code === "ENOENT") return finish(0, [N.OSV_MISSING_LINE]);

  if (!found) {
    return finish(N.DEPS_FINDINGS_EXIT, [
      `Could not check: the changed dependency files cannot be found (${discoveryFailure})`,
      "dependency check: FAILED — 0 open finding(s), 1 problem(s)",
    ]);
  }
  const root = realpathSync(".");
  const rules = N.parseLicenceRules(env.FACTORY_VAR_DEPS_LICENCES_ALLOWED, env.FACTORY_VAR_DEPS_LICENCES_REFUSED);
  const licences = N.licenceMode(rules);
  const config = join(runDir, "osv-scanner.toml");
  const stateFile = join(runDir, "deps-new.json");
  const { added, problems } = A.addedDeps(changesOf(found));
  if (added.length === 0 && problems.length === 0) return finish(0, ["dependency check: no new dependencies"]);

  atomic(config, "# The Foundry's own scanner configuration: no ignores and no overrides. A file of the checkout is not used.\n");
  const r = spawnSync(bin, ["--config", config, ...(licences ? O.OSV_LICENCE_ARGS : O.OSV_ALL_ARGS)], {
    encoding: "utf8", env: scannerEnv(), timeout: OSV_TIMEOUT, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const scan = O.osvPackagesFromRun({ stdout: r.stdout, stderr: r.stderr, status: r.status, error: r.error });
  if (!scan.installed) return finish(0, [N.OSV_MISSING_LINE]);

  const kept = new Map(Object.entries(readState(stateFile)));
  for (const [k, v] of N.parseKept(N.KEPT_OUTPUTS.map((n) => env[n])).entries()) kept.set(k, v);
  const result = N.judgeNewDeps({ added, problems, scan, licences, rules, kept, root });
  let saveNote = "";
  try {
    atomic(stateFile, JSON.stringify({
      version: 1,
      kept: Object.fromEntries([...kept.entries()].slice(0, 1000)),
      last: { blocked: result.blocked, problems: result.problems.slice(0, 50), findings: result.findings.slice(0, 50) },
    }));
  } catch (e) {
    // the state is only a memory of the kept reasons; the verdict stands without it, but the failure is said
    saveNote = stateSaveLine(e);
  }
  const text = N.newDepsText(result).split("\n");
  if (saveNote) text.splice(text.length - 1, 0, saveNote); // the summary stays the last line
  finish(result.blocked ? N.DEPS_FINDINGS_EXIT : 0, text);
}

try {
  await main();
} catch (e) {
  process.stderr.write(`deps-new: ${String(e?.message || e).split("\n")[0]}\n`);
  process.exitCode = 1;
}
