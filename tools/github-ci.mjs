#!/usr/bin/env node
// The tests of a repository on GitHub's machines instead of this computer (the repository's own GitHub Actions).
//
//   github-ci.mjs run <run-dir>      TRUSTED step (repo_access): sends the committed code to a ci/ branch, waits for the workflows
//                                    that start on it, and writes <run-dir>/github-tests.json. Always exits 0: no answer is not an error.
//                                    A test command that names github-tests asks GitHub itself, so it gets no answer here, unless
//   github-ci.mjs run <run-dir> --handoff
//                                    says that the test step hands the answer to that command (GITHUB_TESTS_RESULT).
//   github-ci.mjs verdict <run-dir>  Run by the test step, which holds no sign-in. Reads the file for the commit that is checked out.
//                                    Exit 0 passed on GitHub, 1 failed on GitHub (the report is on stdout), 2 no answer: run the tests here.
//
// repo-access: remote for run (verdict only reads the file, so a test step needs no sign-in).
// The engine runs `run` before a test step that has `github_tests: true` (see the engine's githubTestsBefore). The test step itself
// runs the repository's own code and never gets the token; it reads only the file this tool wrote.
// Whenever GitHub cannot answer (not a GitHub repository, no workflow that starts on a ci/ branch, no sign-in, a network error,
// a dirty tree, github_tests: no) the file says so and the tests run here, as before. One network error is not that: every call
// is tried again.
// Env: FACTORY_VAR_GITHUB_TESTS (no turns it off), FACTORY_VAR_TEST_CMD, GITHUB_TESTS_WAIT_SEC (longest wait, 1800),
//      GITHUB_TESTS_POLL_MS (30000), GITHUB_TESTS_START_SEC (how long a run may take to start, 300).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const RESULT_FILE = "github-tests.json";
const TRIES = 5;
const MAX_LOST = 10;
const TAIL_LINES = 150;
const GOOD = new Set(["success", "skipped", "neutral"]);

const num = (v, d) => (/^\d+$/.test(v ?? "") ? Number(v) : d);
const say = (line) => console.log(`github tests: ${line}`);
/** GitHub cannot answer: the tests run here. */
export class NoAnswer extends Error {}

function call(run, command, args, env, cwd) {
  const r = run(command, args, { encoding: "utf8", env, cwd, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new NoAnswer(`${command} ${args[0]} failed: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
  return String(r.stdout).trim();
}

/** A call over the network, tried again: one lost connection must not move all the tests onto this computer. */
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

/** Is this the address of a repository on github.com? */
export const isGithubUrl = (url) => /^(https:\/\/([^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[^/\s]+\/[^/\s]+$/i.test(url.trim());

/** Does the workflow file start on a push to a ci/ branch? Reads the text only: no YAML parser, so it errs towards "no". */
export function startsOnCiPush(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const on = lines.findIndex((l) => /^(on|"on"|'on')\s*:/.test(l));
  if (on < 0) return false;
  const first = lines[on].replace(/^[^:]*:/, "").split("#")[0].trim();
  // `on: push`, `on: [push, pull_request]`
  if (first) return /(^|[\s[,])push([\s\],]|$)/.test(first);
  const block = [];
  for (const l of lines.slice(on + 1)) {
    if (/^\S/.test(l) && !l.startsWith("#")) break;
    block.push(l);
  }
  const i = block.findIndex((l) => /^\s+push\s*:/.test(l) || /^\s+-\s*push\s*$/.test(l));
  if (i < 0) return false;
  if (/^\s+-\s*push\s*$/.test(block[i])) return true;
  const indent = block[i].search(/\S/);
  const body = [];
  for (const l of block.slice(i + 1)) {
    if (l.trim() && !l.trim().startsWith("#") && l.search(/\S/) <= indent) break;
    body.push(l);
  }
  const rest = block[i].replace(/^\s+push\s*:/, "").trim();
  if (rest && !rest.startsWith("#") && !/^(\{\}|null|~)$/.test(rest)) return rest.includes("branches") ? matchesCi(rest) : true;
  const text2 = body.join("\n");
  // A filter on tags only, or on paths only, is not decided here: paths are applied by GitHub, and a run that never starts is "no answer".
  if (!/^\s+branches(-ignore)?\s*:/m.test(text2)) return !/^\s+tags\s*:/m.test(text2) || /^\s+branches/m.test(text2);
  if (/^\s+branches-ignore\s*:/m.test(text2)) return !/ci\/?\*{0,2}|\*\*/.test(listAfter(text2, "branches-ignore"));
  return matchesCi(listAfter(text2, "branches"));
}

function listAfter(text, key) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => new RegExp(`^\\s+${key}\\s*:`).test(l));
  if (i < 0) return "";
  const inline = lines[i].replace(/^[^:]*:/, "").trim();
  if (inline) return inline;
  const indent = lines[i].search(/\S/);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    out.push(l);
  }
  return out.join(" ");
}

/** A branch filter that lets `ci/x` in: `ci/**`, `ci/*`, `**`, or `*` is not enough (it does not cross a slash). */
function matchesCi(list) {
  return /(["'\s[,-])(ci\/\*{1,2}|\*\*|ci\/\*\*\/\*)(["'\s\],]|$)/.test(` ${list} `);
}

/** The paths of the workflows of the commit that start on a push to a ci/ branch: [] when there is none. */
export function pushWorkflows(run, env, cwd, sha) {
  const files = call(run, "git", ["ls-tree", "--name-only", `${sha}:.github/workflows`], env, cwd).split("\n").filter((n) => /\.ya?ml$/.test(n));
  return files.flatMap((file) => {
    const r = run("git", ["show", `${sha}:.github/workflows/${file}`], { encoding: "utf8", env, cwd, maxBuffer: 4 * 1024 * 1024 });
    // A workflow that cannot be read may be one that has to run: then GitHub cannot answer.
    if (r.status !== 0) throw new NoAnswer(`the workflow ${file} could not be read`);
    return startsOnCiPush(String(r.stdout)) ? [`.github/workflows/${file}`] : [];
  });
}

const runLine = (r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion ?? "", url: r.html_url ?? "" });

/**
 * The runs that the push of the commit to the branch started. The API, not `gh run list`: only it names the workflow file of a
 * run. Names are not unique, and a run of another event (`create`) is not the push.
 */
function pushRuns(o, branch, sha) {
  const query = `repos/{owner}/{repo}/actions/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&event=push&per_page=100`;
  const list = JSON.parse(call(o.run, "gh", ["api", query], o.env, o.cwd)).workflow_runs;
  return list.filter((r) => r.head_sha === sha && r.event === "push");
}

/** The runs of the commit on the branch, once every expected workflow has one, all are complete and the list is the same twice in a row. */
async function waitForRuns(o, branch, sha, wanted) {
  const { env } = o;
  const start = o.now();
  const startMs = num(env.GITHUB_TESTS_START_SEC, 300) * 1000;
  let lost = 0;
  let before = "";
  while (o.now() - start < num(env.GITHUB_TESTS_WAIT_SEC, 1800) * 1000) {
    try {
      const mine = pushRuns(o, branch, sha);
      lost = 0;
      if (!mine.length && o.now() - start > startMs) throw new NoAnswer("no workflow started on GitHub for the commit");
      const complete = mine.length > 0 && mine.every((r) => r.status === "completed");
      // A path may carry "@<ref>".
      const ran = new Set(mine.map((r) => String(r.path).split("@")[0]));
      const missing = wanted.filter((path) => !ran.has(path));
      // A part of the workflows is no answer: a pass must cover all of them.
      if (complete && missing.length && o.now() - start > startMs) throw new NoAnswer(`no workflow started on GitHub for: ${missing.join(", ")}`);
      const done = complete && !missing.length;
      const now = JSON.stringify(mine.map((r) => [r.id, r.status, r.conclusion]).sort());
      if (done && now === before) return mine.map(runLine);
      before = done ? now : "";
      say(mine.length ? `waiting for ${mine.filter((r) => r.status !== "completed").length || "a last check of the"} run(s)` : "waiting for the runs to start");
    } catch (e) {
      const answered = e instanceof NoAnswer && e.message.startsWith("no workflow started");
      if (answered || ++lost >= MAX_LOST) throw e instanceof NoAnswer ? e : new NoAnswer(`GitHub's answer could not be read: ${e.message}`);
      say(`${e.message}. Asking again.`);
    }
    await o.sleep(num(env.GITHUB_TESTS_POLL_MS, 30_000));
  }
  throw new NoAnswer("GitHub did not finish in time");
}

/** What failed, as text for the fixer: the failed jobs and steps (only the API is needed), then the tail of the failed log when it can be read. */
export function failureReport(run, env, cwd, runs) {
  const out = [];
  for (const r of runs.filter((x) => !GOOD.has(x.conclusion))) {
    out.push(`Workflow "${r.name}" ended as ${r.conclusion || r.status}: ${r.url}`);
    try {
      const jobs = JSON.parse(call(run, "gh", ["run", "view", String(r.id), "--json", "jobs"], env, cwd)).jobs ?? [];
      for (const j of jobs.filter((x) => !GOOD.has(x.conclusion))) {
        const steps = (j.steps ?? []).filter((s) => !GOOD.has(s.conclusion)).map((s) => s.name);
        out.push(`  job "${j.name}" ${j.conclusion || j.status}${steps.length ? `: ${steps.join(", ")}` : ""}`);
      }
    } catch {
      /* the names are a help, not the answer */
    }
    try {
      const log = call(run, "gh", ["run", "view", String(r.id), "--log-failed"], env, cwd).split("\n");
      out.push(...log.slice(-TAIL_LINES).map((l) => l.replace(/^[^\t]*\t[^\t]*\t(\d{4}-[\d-]+T[\d:.]+Z )?/, "")));
    } catch {
      out.push("  (the log of the failed run could not be read from here)");
    }
  }
  return out.join("\n");
}

function readResult(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, RESULT_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

function writeResult(dir, result) {
  const file = join(dir, RESULT_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(result));
  renameSync(`${file}.tmp`, file);
}

/** One try on GitHub for the commit: the runs, or a NoAnswer. The branch is removed at the end. */
async function tryOnce(o, sha, wanted) {
  const { run, env, cwd } = o;
  const branch = `ci/scf-${sha.slice(0, 12)}-${o.now()}`;
  await again(o, () => call(run, "git", ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`], env, cwd));
  say(`sent ${sha.slice(0, 8)} to ${branch}`);
  try {
    return await waitForRuns(o, branch, sha, wanted);
  } finally {
    await again(o, () => call(run, "git", ["push", "--quiet", "origin", "--delete", branch], env, cwd)).catch(() => say(`the branch ${branch} could not be removed`));
  }
}

/** A test command that uses GitHub itself, and a step that does not hand it an answer: nothing is asked here. */
const asksItself = (o) => !o.handoff && /github-tests/.test(o.env.FACTORY_VAR_TEST_CMD ?? "");

/** The answer of GitHub for the commit that is checked out: { status: "passed" | "failed" | "none", ... }. */
export async function ask(o) {
  const { run, env, cwd } = o;
  const none = (reason) => ({ status: "none", reason });
  if (/^(no|off|false)$/i.test(env.FACTORY_VAR_GITHUB_TESTS ?? "")) return none("turned off (github_tests)");
  // A repository with a test command of its own that already uses GitHub (the Foundry's scripts/github-tests.mjs) decides for itself.
  if (asksItself(o)) return none("the test command sends the code to GitHub itself");
  let sha;
  let wanted;
  try {
    const url = call(run, "git", ["remote", "get-url", "origin"], env, cwd);
    if (!isGithubUrl(url)) return none("the repository is not on github.com");
    if (call(run, "git", ["status", "--porcelain", "--untracked-files=no"], env, cwd)) return none("there are changes that are not committed");
    sha = call(run, "git", ["rev-parse", "HEAD"], env, cwd);
    wanted = pushWorkflows(run, env, cwd, sha);
    if (!wanted.length) return none("no workflow of the repository starts on a push to a ci/ branch");
  } catch (e) {
    if (e instanceof NoAnswer) return none(e.message.includes("ls-tree") ? "the repository has no GitHub Actions workflows" : e.message);
    throw e;
  }
  try {
    let runs = await tryOnce(o, sha, wanted);
    // One failed answer is asked again: a test can fail by chance on a busy machine.
    if (runs.some((r) => !GOOD.has(r.conclusion))) {
      say("a run failed: sending the commit once more (a test can fail by chance)");
      const second = await tryOnce(o, sha, wanted);
      runs = second;
    }
    const failed = runs.some((r) => !GOOD.has(r.conclusion));
    return { status: failed ? "failed" : "passed", runs, ...(failed ? { report: failureReport(run, env, cwd, runs) } : {}) };
  } catch (e) {
    if (e instanceof NoAnswer) return none(e.message);
    throw e;
  }
}

/** `run`: asks GitHub unless the commit already has an answer, and writes the file. */
export async function runCommand(o, dir) {
  let sha = "";
  try {
    sha = call(o.run, "git", ["rev-parse", "HEAD"], o.env, o.cwd);
  } catch {
    /* no commit: ask() says so */
  }
  const known = readResult(dir);
  if (known && known.sha === sha && sha && known.status !== "none" && !asksItself(o)) {
    say(`the answer for ${sha.slice(0, 8)} is known: ${known.status}`);
    return known;
  }
  let result;
  try {
    result = await ask(o);
  } catch (e) {
    result = { status: "none", reason: `GitHub could not be asked: ${e instanceof Error ? e.message : String(e)}` };
  }
  result = { ...result, sha, at: new Date(o.now()).toISOString() };
  writeResult(dir, result);
  say(result.status === "none" ? `no answer (${result.reason}); the tests run on this computer` : `GitHub says ${result.status} for ${sha.slice(0, 8)}`);
  return result;
}

/** `verdict`: the exit code and the text for the test step. */
export function verdictCommand(o, dir) {
  const r = readResult(dir);
  let head = "";
  try {
    head = call(o.run, "git", ["rev-parse", "HEAD"], o.env, o.cwd);
  } catch {
    /* no commit: no answer */
  }
  if (!r || r.sha !== head || !head) return { code: 2, text: "" };
  if (r.status === "passed") return { code: 0, text: `github tests: passed on GitHub for ${head.slice(0, 8)} (${(r.runs ?? []).map((x) => `${x.name}: ${x.conclusion}`).join(", ")}) — not run here` };
  // Every kind of line break becomes "\n": the test step prefixes each line, and no part of the log may start a line of its own.
  if (r.status === "failed") return { code: 1, text: `github tests: failed on GitHub for ${head.slice(0, 8)} (the tests ran there twice)\n${String(r.report ?? "").replace(/\r\n|[\r\u2028\u2029]/g, "\n")}` };
  return { code: 2, text: `github tests: no answer from GitHub (${r.reason ?? "unknown"}) — the tests run here` };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [mode, dir, flag] = process.argv.slice(2);
  if (!["run", "verdict"].includes(mode) || !dir || !existsSync(dir)) {
    console.error("usage: github-ci.mjs run|verdict <run-dir> [--handoff]");
    process.exit(2);
  }
  const o = { run: spawnSync, env: process.env, cwd: process.cwd(), now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), handoff: flag === "--handoff" };
  if (mode === "run") {
    await runCommand(o, dir);
  } else {
    const v = verdictCommand(o, dir);
    if (v.text) console.log(v.text);
    process.exitCode = v.code;
  }
}
