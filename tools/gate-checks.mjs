#!/usr/bin/env node
// The gate checks of a story, as commands for the coder (issue-gitflow, #1754).
//
//   gate-checks.mjs list <run-dir>
//       The `gate_checks` step: reads the settings of the story from the environment (the test command as its selector, so
//       `auto` is resolved again at each check), writes <run-dir>/gate-checks.json and
//       prints the list of checks (a command each, and the checks "checked by the gate only", each with its reason).
//   gate-checks.mjs agent <guard|static|budget|all>
//       What `factory-check` (tools/agent-bin) runs. The settings come from the file FACTORY_GATE_CHECKS_FILE names. Each
//       check gives the verdict of its gate: guard runs tools/change-guard.sh (the script of the guard steps), static maps the
//       exit codes as the static check of the test steps does, budget runs tools/test-budget.mjs (the step test_budget_N).
//       static and budget run only in a test slot (strict): when none comes free, or there is no slots folder, they say
//       "not run" and the gate runs them after the coder.
//   Exit codes of `agent`: 0 passed, 1 failed, 2 no or unreadable settings, 3 not run (no slot, or not measured).
//
// No gate reads gate-checks.json: it only steers the coder's own checks. It is read as untrusted input (the agent may edit it).
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = dirname(fileURLToPath(import.meta.url));
const MAX_SETTINGS_BYTES = 64 * 1024;
const FIELDS = ["testCmdSelector", "staticCheckCmd", "forbiddenPaths", "docsRequired", "budgetSec", "testSlots", "developBranch", "githubRepo"];
const DEFAULT_WAIT_SEC = 300;

/** What the gate checks that the coder cannot run, and why (each line of the list). */
export const GATE_ONLY = [
  ["size gate", "it reads the SIZE line of the plan and looks up the permission for a size exception, which the coder cannot run"],
  ["chain tests of risky areas (risky_check)", "the flow keeps the authoritative verdict and its proof in the run folder; a run of your own would not be the gate's verdict"],
  ["required docs (final_guard)", "the docs step writes them after you"],
  ["security gate", "it only decides whether a security review runs"],
];

/**
 * The settings of the coder's checks, read from a file the agent could have edited: an absolute path to a regular file of
 * 64 KB at most, JSON with string fields. Throws an Error with a plain message.
 */
export function readSettings(file) {
  if (typeof file !== "string" || !file) throw new Error("FACTORY_GATE_CHECKS_FILE is not set: there is no list of gate checks for this step");
  if (!isAbsolute(file)) throw new Error("FACTORY_GATE_CHECKS_FILE is not an absolute path");
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new Error(`the settings file ${file} does not exist (the gate_checks step did not run)`);
  }
  if (!st.isFile()) throw new Error(`the settings file ${file} is not a regular file`);
  if (st.size > MAX_SETTINGS_BYTES) throw new Error(`the settings file ${file} is larger than ${MAX_SETTINGS_BYTES} bytes`);
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`the settings file ${file} is not valid JSON`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`the settings file ${file} is not a JSON object`);
  const out = {};
  for (const name of FIELDS) {
    const v = data[name];
    if (v !== undefined && typeof v !== "string") throw new Error(`the settings file ${file}: "${name}" is not a string`);
    out[name] = v ?? "";
  }
  return out;
}

/** The first executable `git` on the path, outside the read-only wrapper folder of the run (<runDir>/image-bin). */
export function realGit(path, runDir) {
  const skip = resolve(runDir, "image-bin");
  for (const dir of String(path ?? "").split(delimiter)) {
    if (!dir) continue;
    const abs = resolve(dir);
    if (abs === skip || abs.startsWith(skip + "/")) continue;
    const file = join(abs, "git");
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** The command of the static check, from the stored selector, as the test steps pick it. `detect` gives the command of `auto`. */
export function resolveStatic(selector, detect = () => detectCommand("check")) {
  const sc = selector ?? "";
  if (sc === "" || sc === "off" || sc === "no" || sc === "none") return { cmd: "", note: "static checks: off (static_check_cmd is empty or off)" };
  if (sc === "auto") {
    const cmd = detect();
    return cmd ? { cmd, note: "" } : { cmd: "", note: "static checks: none found for this project (set static_check_cmd to turn them on)" };
  }
  return { cmd: sc, note: "" };
}

/**
 * The test command, from the stored selector (test_cmd: empty or `auto` finds one, as the test steps do). It is resolved at
 * each check, not at list time, so a change to the project's test setup between the list and the check is seen.
 */
export function resolveTest(selector, detect = () => detectCommand("test")) {
  const v = (selector ?? "").trim();
  return v === "" || v === "auto" ? detect() : v;
}

/** What tools/detect-commands prints for a kind (test, check), run in the working folder; "" when none. */
function detectCommand(kind) {
  try {
    return execFileSync(join(TOOLS, "detect-commands"), [kind], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] }).replace(/\n+$/, "");
  } catch {
    return "";
  }
}

/** The verdict of the static check from the exit code of its test slot run: the lines of the test steps' static check, or "not run". */
export function staticVerdict(code, started, gitRefused, waitSec = DEFAULT_WAIT_SEC) {
  if (code === 75 && !started) return { line: `static checks: not run — no test slot came free within ${waitSec} s; the gate runs them after you`, exit: 3, tail: 0 };
  if (code !== 0 && gitRefused) return { line: "static checks: not run — the check needs a git command that is refused in this session; the gate runs it after you", exit: 3, tail: 0 };
  if (code === 0) return { line: "static checks passed", exit: 0, tail: 0 };
  if (code === 126 || code === 127) return { line: `static checks could not run (exit ${code}) — skipped`, exit: 0, tail: 20 };
  return { line: `static checks FAILED (exit ${code}) — the tests of this loop did not run`, exit: 1, tail: 150 };
}

/** 1: a file is OVER the budget without a reason; 3: something was not measured; else 0. A failure beats "not measured". */
export function budgetVerdict(output, measured) {
  const lines = String(output).split("\n");
  if (lines.some((l) => l.startsWith("OVER") && l.includes("no test-budget: reason in the file"))) return 1;
  if (!measured || lines.some((l) => l.includes("  not measured: ") || l.includes("check stopped with an error"))) return 3;
  return 0;
}

/** The exit code of several checks together: a failure beats "not run", which beats a pass. */
export const aggregate = (codes) => (codes.includes(1) ? 1 : codes.includes(3) ? 3 : 0);

const say = (text) => process.stdout.write(`${text}\n`);
const tailOf = (file, n) => {
  try {
    return readFileSync(file, "utf8").replace(/\n+$/, "").split("\n").slice(-n).join("\n");
  } catch {
    return "";
  }
};

function waitSec() {
  const v = process.env.FACTORY_AGENT_TEST_WAIT_SEC ?? "";
  return /^\d{1,6}$/.test(v) ? Number.parseInt(v, 10) : DEFAULT_WAIT_SEC;
}

// ── list ──
function list(runDir) {
  const env = process.env;
  const settings = {
    version: 1,
    testCmdSelector: env.FACTORY_VAR_TEST_CMD ?? "",
    staticCheckCmd: env.FACTORY_VAR_STATIC_CHECK_CMD ?? "",
    forbiddenPaths: env.FACTORY_VAR_FORBIDDEN_PATHS ?? "",
    docsRequired: env.FACTORY_VAR_DOCS_REQUIRED ?? "",
    budgetSec: env.FACTORY_VAR_TEST_FILE_BUDGET_SEC ?? "",
    testSlots: env.FACTORY_VAR_TEST_SLOTS ?? "",
    developBranch: env.FACTORY_VAR_DEVELOP_BRANCH ?? "",
    githubRepo: env.FACTORY_VAR_GITHUB_REPO ?? "",
  };
  const file = join(runDir, "gate-checks.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  const off = existsSync(join(runDir, "static-check-off"));
  const staticNow = off ? { cmd: "", note: "static checks: off for this story" } : resolveStatic(settings.staticCheckCmd);
  const budget = settings.budgetSec.trim() === "0" ? "time budget: off (test_file_budget_sec is 0)" : `time budget: each new or changed test file runs alone, ${settings.budgetSec.trim() || "20"} s at most`;
  const slots = settings.testSlots.trim() ? ` (at most ${settings.testSlots.trim()} test runs at once)` : "";
  const out = [
    "Gate checks of this story (run each once after your last change):",
    `  factory-check guard   change rules: something changed, no forbidden path${settings.forbiddenPaths ? ` (${settings.forbiddenPaths.trim().split(/\s+/).join(", ")})` : ""}, no skipped, disabled or removed tests`,
    `  factory-check static  ${staticNow.cmd ? `static checks: ${staticNow.cmd}` : staticNow.note}`,
    `  ${resolveTest(settings.testCmdSelector) || "(no test command found)"}   the tests (a test run waits for a test slot${slots})`,
    `  factory-check budget  ${budget}`,
    "  factory-check all     guard, static and budget in one go",
    "Test runs and static checks wait for a test slot. A check that says \"not run\" is run by the gate after you: go on.",
    "Checked by the gate only (you cannot run these):",
    ...GATE_ONLY.map(([name, why]) => `  - ${name}: ${why}`),
  ];
  say(out.join("\n"));
}

// ── agent checks ──
function slotsDir() {
  const dir = process.env.FACTORY_TEST_SLOTS_DIR ?? "";
  return dir && existsSync(dir) ? dir : "";
}

/** Total size of the refusal logs of the read-only wrappers: it grows when a git or gh call was refused. */
function refusalSize(runDir) {
  let sum = 0;
  try {
    for (const d of readdirSync(join(runDir, "image-log"))) {
      try {
        sum += statSync(join(runDir, "image-log", d, "refused.log")).size;
      } catch { /* none here */ }
    }
  } catch { /* no wrapper folder */ }
  return sum;
}

function checkGuard(settings, runDir) {
  const git = realGit(process.env.PATH, runDir);
  if (!git) {
    say("guard: not run — no git found");
    return 3;
  }
  const work = join(runDir, "gate-checks");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const index = join(work, `guard-index.${process.pid}`);
  try {
    // The guard marks new files (git add -N): that goes into a copy of the index, never into the real one.
    const path = execFileSync(git, ["rev-parse", "--path-format=absolute", "--git-path", "index"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (existsSync(path)) copyFileSync(path, index);
    const r = spawnSync("sh", [join(TOOLS, "change-guard.sh")], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_INDEX_FILE: index, FACTORY_GIT: git, FACTORY_VAR_FORBIDDEN_PATHS: settings.forbiddenPaths },
    });
    process.stdout.write(r.stdout ?? "");
    // change-guard.sh exits 2 when git could not show the whole change: not run, never a pass
    return r.status === 0 || r.status === 1 ? r.status : 3;
  } catch (e) {
    say(`guard: not run — ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
    return 3;
  } finally {
    rmSync(index, { force: true });
  }
}

function checkStatic(settings, runDir) {
  const off = join(runDir, "static-check-off");
  if (existsSync(off)) {
    say(`static checks: off for this story — ${readFileSync(off, "utf8").replace(/\n+$/, "")}`);
    return 0;
  }
  const picked = resolveStatic(settings.staticCheckCmd);
  if (!picked.cmd) {
    say(picked.note);
    return 0;
  }
  const dir = slotsDir();
  if (!dir) {
    say("static checks: not run — no test slot folder; the gate runs them after you");
    return 3;
  }
  const work = join(runDir, "gate-checks");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const log = join(work, "static.log");
  const started = join(work, "static.started");
  rmSync(started, { force: true });
  say(`static checks: $ ${picked.cmd}`);
  const before = refusalSize(runDir);
  const fd = openSync(log, "w");
  let r;
  try {
    // the command is one argument of sh, never part of a line built here
    r = spawnSync(process.execPath, [join(TOOLS, "test-slot"), dir, "/bin/sh", "-c", picked.cmd], {
      stdio: ["ignore", fd, fd],
      env: slotEnv(settings, { FACTORY_TEST_SLOT_STARTED_FILE: started }),
    });
  } finally {
    closeSync(fd);
  }
  const code = r.error ? 127 : (r.status ?? 1);
  const v = staticVerdict(code, existsSync(started), refusalSize(runDir) > before, waitSec());
  if (v.tail) say(tailOf(log, v.tail));
  say(v.line);
  return v.exit;
}

/** The environment of a run in a test slot: strict (never without a slot), the story's slot count, and no real git handle. */
function slotEnv(settings, extra) {
  const { FACTORY_GIT: _git, ...rest } = process.env;
  return {
    ...rest,
    FACTORY_TEST_SLOT_STRICT: "1",
    FACTORY_TEST_SLOT_WAIT_SEC: String(waitSec()),
    ...(settings.testSlots ? { FACTORY_VAR_TEST_SLOTS: settings.testSlots } : {}),
    ...extra,
  };
}

function checkBudget(settings, runDir) {
  const dir = slotsDir();
  if (!dir) {
    say("time budget: not run — no test slot folder; the gate runs it after you");
    return 3;
  }
  const git = realGit(process.env.PATH, runDir);
  const work = join(runDir, "gate-checks", "budget");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  // The command is resolved now, as test_budget_N does: a change to the test setup since the list was made is seen.
  const r = spawnSync(process.execPath, [join(TOOLS, "test-budget.mjs"), work, dir, resolveTest(settings.testCmdSelector)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: slotEnv(settings, {
      FACTORY_TOOLS: TOOLS,
      FACTORY_VAR_PROPOSE_TESTING_DOC: "no",
      FACTORY_VAR_TEST_FILE_BUDGET_SEC: settings.budgetSec,
      FACTORY_VAR_GITHUB_REPO: settings.githubRepo,
      FACTORY_VAR_DEVELOP_BRANCH: settings.developBranch,
      FACTORY_TEST_SLOT_MAX_WAIT_SEC: String(waitSec()),
      ...(git ? { FACTORY_GIT: git } : {}),
    }),
  });
  const output = r.stdout ?? "";
  process.stdout.write(output);
  const measured = !r.error && r.status === 0;
  if (!measured) say("time budget: not run — the check stopped with an error");
  const code = budgetVerdict(output, measured);
  if (code === 3 && measured) say("time budget: not fully measured — the gate runs it after you");
  return code;
}

function agent(what) {
  let settings;
  const file = process.env.FACTORY_GATE_CHECKS_FILE;
  try {
    settings = readSettings(file);
  } catch (e) {
    process.stderr.write(`factory-check: ${e instanceof Error ? e.message : "cannot read the settings"}\n`);
    return 2;
  }
  const runDir = dirname(file);
  // A folder that cannot be written (not granted to a sandboxed session, a full disk) makes a check "not run", never a crash.
  const safely = (name, run) => {
    try {
      return run(settings, runDir);
    } catch (e) {
      say(`${name}: not run — cannot use the scratch folder ${join(runDir, "gate-checks")} (${(e && e.code) || "error"}); the gate runs it after you`);
      return 3;
    }
  };
  switch (what) {
    case "guard": return safely("guard", checkGuard);
    case "static": return safely("static checks", checkStatic);
    case "budget": return safely("time budget", checkBudget);
    case "all": {
      const codes = [];
      for (const [name, label, run] of [["guard", "guard", checkGuard], ["static", "static checks", checkStatic], ["budget", "time budget", checkBudget]]) {
        say(`--- ${name} ---`);
        codes.push(safely(label, run));
      }
      return aggregate(codes);
    }
    default:
      process.stderr.write("usage: factory-check guard|static|budget|all\n");
      return 2;
  }
}

function main() {
  const [mode, arg, ...rest] = process.argv.slice(2);
  if (mode === "list" && arg && !rest.length) {
    list(arg);
    return 0;
  }
  if (mode === "agent" && arg && !rest.length) return agent(arg);
  process.stderr.write("usage: gate-checks.mjs list <run-dir> | agent <guard|static|budget|all>\n");
  return 2;
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) process.exitCode = main();
