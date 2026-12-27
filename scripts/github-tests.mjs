#!/usr/bin/env node
// The Foundry's own full test run, done on GitHub's machines instead of this computer. Use it as the test command:
//   npm run build && node scripts/github-tests.mjs
// It sends the committed code to a ci/ branch, waits for the "Tests" workflow, and then runs on this computer only the
// tests that GitHub cannot run (they need macOS). Whenever GitHub cannot give an answer, `npm test` runs here instead.
// One network error is not that: every call to GitHub is tried again before the script gives up.
// A test that fails on GitHub (Linux) is run once more here: this computer's result counts.
// In a flow that runs it without a test slot (test_slots 0), only the tests on this computer take a slot, so a run that
// tests on GitHub waits for nobody. A flow that already holds a slot never asks for a second one.
// Exit code: 0 the tests passed, 1 they failed.
// A step that holds no sign-in (the release check) gets GitHub's answer from a trusted step and hands it over with
// GITHUB_TESTS_RESULT, the path of github-tests.json (tools/github-ci.mjs). Then nothing is pushed: passed runs only the
// tests GitHub cannot run, failed prints the report, and no answer (or another commit, or no readable file) runs `npm test`.
// Env: FACTORY_TEST_REPORT_DIR (the times of all test files go to test-report.json there; GitHub's failures go to
//      .test-reports/junit-github.xml in the work folder), GITHUB_TESTS=off (run here),
//      GITHUB_TESTS_WAIT_SEC (longest wait for GitHub; 1800), GITHUB_TESTS_POLL_MS (30000).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Test files with tests that are skipped on Linux. tests/github-tests.test.ts checks that the list is complete. */
export const MAC_TESTS = [
  "agent-sandbox", "ai-account-steps", "os-sandbox-agent-run", "os-sandbox-run", "reference-repos", "scheduler-workspaces", "security-learn-sandbox-run", "skill-effect-agent",
  "skill-evaluate-agent", "slot-wait-flow", "test-slot", "workspace-sandbox-run", "workspace-skills-run",
].map((n) => `tests/${n}.test.ts`);

/** More failing files than this is not a matter of Linux: they are not tried again here. */
const MAX_AGAIN = 10;
const START_SEC = 300;
/** How often a push or a download is tried, and how many status checks in a row may fail. */
const TRIES = 5;
const MAX_LOST = 10;

const num = (v, d) => (/^\d+$/.test(v ?? "") ? Number(v) : d);
const say = (line) => console.log(`github tests: ${line}`);
/** GitHub cannot answer: the tests run here. */
class NoAnswer extends Error {}

function call(run, command, args, env) {
  const r = run(command, args, { encoding: "utf8", env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new NoAnswer(`${command} ${args[0]} failed: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
  return String(r.stdout).trim();
}

/** A call that goes over the network: tried again, because one lost connection must not move all the tests here. */
async function again(o, step) {
  for (let n = 1; ; n++) {
    try {
      return step();
    } catch (e) {
      if (!(e instanceof NoAnswer) || n === TRIES) throw e;
      say(`${e.message}. Trying again (${n + 1} of ${TRIES}).`);
      await o.sleep(num(o.env.GITHUB_TESTS_POLL_MS, 30_000));
    }
  }
}

/** The committed code only: an uncommitted file may hold anything, and the repository on GitHub is public. */
function commitToSend(run, env) {
  if (call(run, "git", ["status", "--porcelain"], env)) throw new NoAnswer("there are changes that are not committed");
  // A changed workflow would run with the new rules on GitHub. Such a change is tested here and reviewed first.
  if (call(run, "git", ["diff", "--name-only", "origin/develop", "HEAD", "--", ".github"], env)) throw new NoAnswer("the change touches .github");
  return call(run, "git", ["rev-parse", "HEAD"], env);
}

async function waitForRun(run, branch, sha, env, o) {
  const start = o.now();
  let id;
  let lost = 0;
  while (o.now() - start < num(env.GITHUB_TESTS_WAIT_SEC, 1800) * 1000) {
    try {
      const list = JSON.parse(call(run, "gh", ["run", "list", "--branch", branch, "--limit", "10", "--json", "databaseId,headSha,workflowName,status,conclusion"], env));
      const found = list.find((r) => r.headSha === sha && r.workflowName === "Tests");
      lost = 0;
      if (found?.status === "completed") return found;
      id = found?.databaseId;
      if (!id && o.now() - start > START_SEC * 1000) throw new NoAnswer("no test run started on GitHub");
      say(id ? `waiting for run ${id}` : "waiting for the run to start");
    } catch (e) {
      // That no run started is GitHub's answer, not a lost call.
      const answered = e instanceof NoAnswer && e.message === "no test run started on GitHub";
      if (answered || ++lost >= MAX_LOST) throw e instanceof NoAnswer ? e : new NoAnswer(`GitHub's answer could not be read: ${e.message}`);
      say(`${e.message}. Asking again.`);
    }
    await o.sleep(num(env.GITHUB_TESTS_POLL_MS, 30_000));
  }
  throw new NoAnswer("GitHub did not finish in time");
}

/** The reports of the parts as one, with the file names of this computer. */
export function mergeReports(reports, root) {
  const testResults = reports.flatMap((r) => r.testResults).map((f) => ({ ...f, name: join(root, "tests", f.name.split("/tests/").slice(1).join("/tests/")) }));
  const sum = (k) => reports.reduce((n, r) => n + (r[k] ?? 0), 0);
  return {
    startTime: Math.min(...reports.map((r) => r.startTime)),
    numTotalTests: sum("numTotalTests"), numPassedTests: sum("numPassedTests"), numFailedTests: sum("numFailedTests"), numPendingTests: sum("numPendingTests"),
    success: reports.every((r) => r.success), testResults,
  };
}

function failures(report, root) {
  const out = [];
  for (const f of report.testResults) {
    const file = f.name.slice(root.length + 1);
    const failed = f.assertionResults.filter((a) => a.status === "failed");
    for (const a of failed) out.push({ file, name: [...a.ancestorTitles, a.title].join(" > "), message: a.failureMessages?.[0] ?? "" });
    if (!failed.length && f.status === "failed") out.push({ file, name: "", message: f.message ?? "" });
  }
  return out;
}

/** GitHub's answer as a JUnit file for the readers of the Foundry (tools/baseline-tests), in the work folder. */
export const GITHUB_JUNIT = ".test-reports/junit-github.xml";

const escapeXml = (s) =>
  String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The test files that run again on this computer: only on macOS, and only when few files failed. */
export function filesHere(failed, platform) {
  const again = [...new Set(failed.map((f) => f.file))];
  if (platform !== "darwin" || again.length > MAX_AGAIN) return [];
  return [...new Set([...again, ...MAC_TESTS])];
}

/** The JUnit XML of a merged report, with the test names of vitest's own JUnit reporter. Files in `skip` are left out. */
export function junitReport(report, root, skip = []) {
  const suites = [];
  for (const f of report.testResults) {
    const file = f.name.slice(root.length + 1);
    if (skip.includes(file)) continue;
    const cases = f.assertionResults.map((a) => ({ name: [...(a.ancestorTitles ?? []), a.title].join(" > "), status: a.status, message: a.failureMessages?.[0] ?? "", time: (a.duration ?? 0) / 1000 }));
    if (!cases.some((c) => c.status === "failed") && f.status === "failed") cases.push({ name: file, status: "failed", message: f.message ?? "", time: 0 });
    const lines = (c) => c.message.split("\n");
    const body = cases.map((c) => {
      let inner = "";
      if (c.status === "failed") {
        const text = lines(c);
        inner = `<failure message="${escapeXml((text[0] ?? "").slice(0, 500))}">${escapeXml(text.slice(0, 20).join("\n"))}</failure>`;
      } else if (c.status !== "passed") inner = "<skipped/>";
      return `    <testcase classname="${escapeXml(file)}" name="${escapeXml(c.name)}" time="${c.time}">${inner}</testcase>`;
    });
    const count = (s) => cases.filter((c) => c.status === s).length;
    const skipped = cases.filter((c) => c.status !== "failed" && c.status !== "passed").length;
    suites.push(`  <testsuite name="${escapeXml(file)}" tests="${cases.length}" failures="${count("failed")}" errors="0" skipped="${skipped}" time="0">\n${body.join("\n")}\n  </testsuite>`);
  }
  return `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests">\n${suites.join("\n")}\n</testsuites>\n`;
}

/** Written through a temporary name that no reader matches, then renamed: a reader never sees half a file. */
function writeJunit(report, root, skip) {
  const dir = join(root, ".test-reports");
  const tmp = join(dir, ".junit-github.tmp");
  try {
    mkdirSync(dir, { recursive: false });
  } catch (e) {
    if (e?.code !== "EEXIST") return;
  }
  try {
    writeFileSync(tmp, junitReport(report, root, skip));
    renameSync(tmp, join(root, GITHUB_JUNIT));
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch { /* an extra: the result stands */ }
  }
}

function download(run, id, parts, env, root) {
  const dir = mkdtempSync(join(tmpdir(), "github-tests-"));
  try {
    call(run, "gh", ["run", "download", String(id), "--dir", dir], env);
    const reports = readdirSync(dir).map((n) => JSON.parse(readFileSync(join(dir, n, "test-report.json"), "utf8")));
    if (reports.length !== parts) throw new NoAnswer(`only ${reports.length} of ${parts} parts sent a report`);
    return mergeReports(reports, root);
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    throw new NoAnswer(`the reports could not be read: ${e.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The test files to run here after GitHub's answer; throws NoAnswer when there is none. */
export async function onGitHub(o) {
  const { run, env, root } = o;
  if (env.GITHUB_TESTS === "off") throw new NoAnswer("turned off (GITHUB_TESTS=off)");
  const sha = commitToSend(run, env);
  const branch = `ci/${sha.slice(0, 12)}-${o.now()}`;
  await again(o, () => call(run, "git", ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`], env));
  say(`sent ${sha.slice(0, 8)} to ${branch}`);
  try {
    const done = await waitForRun(run, branch, sha, env, o);
    const report = await again(o, () => download(run, done.databaseId, o.parts, env, root));
    if (env.FACTORY_TEST_REPORT_DIR) writeFileSync(join(env.FACTORY_TEST_REPORT_DIR, "test-report.json"), JSON.stringify(report));
    const failed = failures(report, root);
    if (env.FACTORY_TEST_REPORT_DIR) writeJunit(report, root, filesHere(failed, o.platform));
    say(`GitHub ran ${report.numTotalTests} tests in run ${done.databaseId}: ${failed.length ? `${failed.length} failed` : "none failed"}`);
    // A run that failed without a failing test (the build, a process left behind, GitHub itself) is no answer.
    if (done.conclusion !== "success" && !failed.length) throw new NoAnswer(`the run ended as ${done.conclusion} without a failing test`);
    return failed;
  } finally {
    await again(o, () => call(run, "git", ["push", "--quiet", "origin", "--delete", branch], env)).catch(() => say(`the branch ${branch} could not be removed`));
  }
}

/** The command with a test slot of its own, when the flow runs this script without one. */
export function inSlot(command, args, env) {
  const asIs = { command, args, env };
  if (env.FACTORY_VAR_TEST_SLOTS !== "0" || !env.FACTORY_TOOLS || !env.FACTORY_TEST_REPORT_DIR) return asIs;
  // The slots folder is in the data folder, above the run's folder.
  let dir = env.FACTORY_TEST_REPORT_DIR;
  while (!existsSync(join(dir, "test-slots"))) {
    if (dirname(dir) === dir) return asIs;
    dir = dirname(dir);
  }
  // The flow's own limit and start time are for the whole step, not for this part of it; the step is niced already.
  const { FACTORY_TEST_SLOT_LIMIT_SEC: _limit, FACTORY_TEST_SLOT_STARTED_FILE: _started, ...rest } = env;
  return {
    command: process.execPath,
    args: [join(env.FACTORY_TOOLS, "test-slot"), join(dir, "test-slots"), command, ...args],
    env: { ...rest, FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_NICE: "0" },
  };
}

/** The answer that was handed over for the commit that is checked out; undefined when none was handed over. */
function givenAnswer(o) {
  const file = o.env.GITHUB_TESTS_RESULT;
  if (!file || o.env.GITHUB_TESTS === "off") return undefined;
  try {
    const r = JSON.parse(readFileSync(file, "utf8"));
    if ((r.status === "passed" || r.status === "failed") && r.sha === call(o.run, "git", ["rev-parse", "HEAD"], o.env)) return r;
  } catch {
    /* no readable file or no commit: no answer */
  }
  return { status: "none" };
}

export async function main(o) {
  const local = (command, args, env = o.env) => {
    // The tests run here never see the answer: a test of this script would take it for its own.
    const { GITHUB_TESTS_RESULT: _given, ...own } = env;
    const c = inSlot(command, args, own);
    return o.run(c.command, c.args, { stdio: "inherit", env: c.env }).status === 0 ? 0 : 1;
  };
  const given = givenAnswer(o);
  if (given?.status === "failed") {
    say("failed on GitHub");
    // tools/github-ci.mjs already bounds the report: the end of it names the failing tests.
    console.log(String(given.report ?? ""));
    return 1;
  }
  let failed = [];
  try {
    if (given?.status === "none") throw new NoAnswer("no answer from GitHub");
    if (!given) failed = await onGitHub(o);
  } catch (e) {
    if (!(e instanceof NoAnswer)) throw e;
    say(`${e.message}. Running all the tests on this computer.`);
    return local("npm", ["test"]);
  }
  for (const f of failed) console.log(` FAIL  ${f.file}${f.name ? ` > ${f.name}` : ""}\n${f.message.split("\n").slice(0, 8).join("\n")}`);
  const again = [...new Set(failed.map((f) => f.file))];
  if (again.length > MAX_AGAIN) return 1;
  if (again.length) say(`running ${again.length} failing file(s) again on this computer`);
  const files = filesHere(failed, o.platform);
  // Without macOS there is nothing GitHub could not run; a failure there stays a failure.
  if (o.platform !== "darwin" && again.length) return 1;
  if (!files.length) return 0;
  say(`running ${files.length} test files on this computer`);
  // These few files must not write their report over the one of the whole suite: they get a folder of their own.
  const { FACTORY_TEST_REPORT_DIR: whole, ...rest } = o.env;
  let scratch;
  if (whole) {
    try {
      scratch = (o.makeDir ?? mkdtempSync)(join(tmpdir(), "github-tests-here-"));
    } catch {
      scratch = undefined; // the run goes on without a report
    }
  }
  try {
    return local("npx", ["vitest", "run", ...files], scratch ? { ...rest, FACTORY_TEST_REPORT_DIR: scratch } : rest);
  } finally {
    if (scratch) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch { /* the result stands */ }
    }
  }
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await main({
    run: spawnSync, env: process.env, root: process.cwd(), platform: process.platform, parts: 8, now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
}
