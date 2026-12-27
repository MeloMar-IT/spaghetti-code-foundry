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
//   github-ci.mjs asked <run-dir>    Exit 0 when github-tests.json is for the commit that is checked out (any answer, also none).
//                                    Used by a batch search (tools/develop-batch.mjs): GitHub answers are also kept per commit, in
//                                    <run-dir>/github-answers/<sha>.json, so a commit that was answered is not sent again in the run.
//
// repo-access: remote for run (verdict only reads the file, so a test step needs no sign-in).
// The engine runs `run` before a test step that has `github_tests: true` (see the engine's githubTestsBefore). The test step itself
// runs the repository's own code and never gets the token; it reads only the file this tool wrote.
// A batch search (<run-dir>/batch.json) is checked before every try, also the second one: over a limit (tools/batch-limits.mjs)
// nothing is sent, no result is written, and the flag batch-github-helper is. Each try is written to
// <run-dir>/batch-github-tries.jsonl before the push, so every full run counts towards the limits.
// Whenever GitHub cannot answer (not a GitHub repository, no workflow that starts on a ci/ branch, no sign-in, a network error,
// a dirty tree, github_tests: no) the file says so and the tests run here, as before. One network error is not that: every call
// is tried again.
// Env: FACTORY_VAR_GITHUB_TESTS (no turns it off), FACTORY_VAR_TEST_CMD, GITHUB_TESTS_WAIT_SEC (longest wait, 1800),
//      GITHUB_TESTS_POLL_MS (30000), GITHUB_TESTS_START_SEC (how long a run may take to start, 300),
//      GITHUB_TESTS_BUDGET_SEC (the whole check: both tries; may only lower BUDGET_SEC, 2900).
// One deadline covers everything: the clean-up of earlier branches, both tries, the retries and the waits. After it comes
// CLEANUP_SEC for removing the branches and reading the failure report. All of it ends inside the one-hour life of the App token.
// A ci/ branch is written to <run-dir>/github-ci-branches/ before it is pushed, and removed from there only when the deletion is
// confirmed: a branch that a killed helper left behind is removed by the next run.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { batchStop, noteGithubTry, writeHelperFlag } from "./batch-limits.mjs";
import { fromLog } from "./failing-tests.mjs";

export const RESULT_FILE = "github-tests.json";
/** The longest the whole check may take, in seconds; after it come CLEANUP_SEC. Keep in step with GITHUB_HELPER_TIMEOUT_SEC in the engine. */
export const BUDGET_SEC = 2900;
export const CLEANUP_SEC = 300;
export const BRANCHES_DIR = "github-ci-branches";
/** The answers of GitHub, one file per commit (a batch search asks for several commits in one run). */
export const ANSWERS_DIR = "github-answers";
/** The longest a helper runs (the engine stops its step at GITHUB_HELPER_TIMEOUT_SEC). An older record cannot belong to a running helper, even when its process id is in use again. */
export const HELPER_LIFE_SEC = 3500;
const RECONCILE_SEC = 120;
const CALL_MS = 120_000;
const TRIES = 5;
const MAX_LOST = 10;
const TAIL_LINES = 150;
const GOOD = new Set(["success", "skipped", "neutral"]);
const BRANCH_NAME = /^ci\/scf-[0-9a-f]{12}-\d+$/;

const num = (v, d) => (/^\d+$/.test(v ?? "") ? Number(v) : d);
const say = (line) => console.log(`github tests: ${line}`);
/** GitHub cannot answer: the tests run here. */
export class NoAnswer extends Error {}

/** `left` is the time that is left in ms: a call never runs past it (but at least one second). */
function call(run, command, args, env, cwd, left = CALL_MS) {
  const r = run(command, args, { encoding: "utf8", env, cwd, timeout: Math.max(1000, Math.min(CALL_MS, left)), maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new NoAnswer(`${command} ${args[0]} failed: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
  return String(r.stdout).trim();
}

/** A call that stops at the deadline `until` (a time in ms; the end of the budget when not given). */
/** Runs a command that must end by `until` (a time in ms; the end of the budget by default). It is not started after that, and it is cut to the time left. */
function runBefore(o, command, args, until = o.end ?? Number.POSITIVE_INFINITY) {
  const left = until - o.now();
  if (left <= 0) throw new NoAnswer(`${command} ${args[0]} not run: no time left`);
  return o.run(command, args, { encoding: "utf8", env: o.env, cwd: o.cwd, timeout: Math.max(1000, Math.min(CALL_MS, left)), maxBuffer: 64 * 1024 * 1024 });
}

/** The text of a command that must end by `until`, or a NoAnswer. */
function callBefore(o, command, args, until = o.end ?? Number.POSITIVE_INFINITY) {
  const r = runBefore(o, command, args, until);
  if (r.status !== 0) throw new NoAnswer(`${command} ${args[0]} failed: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
  return String(r.stdout).trim();
}

/** A call over the network, tried again: one lost connection must not move all the tests onto this computer. No sleep passes `until`. */
async function again(o, step, until = o.end ?? Number.POSITIVE_INFINITY, tries = TRIES) {
  for (let n = 1; ; n++) {
    try {
      return step();
    } catch (e) {
      const pause = num(o.env.GITHUB_TESTS_POLL_MS, 30_000);
      if (!(e instanceof NoAnswer) || n >= tries || o.now() + pause > until) throw e;
      say(`${e.message}. Trying again (${n + 1} of ${tries}).`);
      await o.sleep(pause);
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
export function pushWorkflows(o, sha) {
  const files = callBefore(o, "git", ["ls-tree", "--name-only", `${sha}:.github/workflows`]).split("\n").filter((n) => /\.ya?ml$/.test(n));
  return files.flatMap((file) => {
    const r = runBefore(o, "git", ["show", `${sha}:.github/workflows/${file}`]);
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
  const list = JSON.parse(callBefore(o, "gh", ["api", query])).workflow_runs;
  return list.filter((r) => r.head_sha === sha && r.event === "push");
}

/** The runs of the commit on the branch, once every expected workflow has one, all are complete and the list is the same twice in a row. */
async function waitForRuns(o, branch, sha, wanted) {
  const { env } = o;
  const start = o.now();
  const startMs = num(env.GITHUB_TESTS_START_SEC, 300) * 1000;
  let lost = 0;
  let before = "";
  // The wait ends at the earlier of the longest wait and the end of the budget.
  const limit = Math.min(start + num(env.GITHUB_TESTS_WAIT_SEC, 1800) * 1000, o.end ?? Number.POSITIVE_INFINITY);
  while (o.now() < limit) {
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
    await o.sleep(Math.min(num(env.GITHUB_TESTS_POLL_MS, 30_000), Math.max(0, limit - o.now())));
  }
  throw new NoAnswer("GitHub did not finish in time");
}

/** The columns `gh run view --log-failed` puts before a line: job, step, and a time. */
const LOG_PREFIX = /^[^\t]*\t[^\t]*\t(\d{4}-[\d-]+T[\d:.]+Z )?/;
const ANSI = /\u001b\[[\d;]*[A-Za-z]/g;
const NAMED_MAX = 20;
const NAMED_ALL = 40;
const MESSAGE_CHARS = 160;
const MAX_LINE_CHARS = 600;

/** The failed log by job, in GitHub's order, without the columns and colour codes. A line without a tab belongs to the job before it. */
export function jobLogs(text) {
  const jobs = [];
  if (!String(text).trim()) return jobs;
  let current;
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\r$/, "");
    const tab = line.indexOf("\t");
    if (tab >= 0) {
      const name = line.slice(0, tab);
      current = jobs.find((j) => j.name === name);
      if (!current) {
        current = { name, lines: [] };
        jobs.push(current);
      }
    } else if (!current) {
      current = { name: "", lines: [] };
      jobs.push(current);
    }
    // The log is untrusted text: a line is cut before any pattern reads it, so the work stays bounded.
    current.lines.push(line.replace(LOG_PREFIX, "").replace(ANSI, "").slice(0, MAX_LINE_CHARS));
  }
  return jobs;
}

/** How many tail lines each job gets of `total`: the short ones whole, the long ones share what is left. In the order of `lengths`. */
export function tailShares(lengths, total) {
  const shares = lengths.map(() => 0);
  const order = lengths.map((len, i) => [len, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let left = Math.max(0, total);
  let jobsLeft = order.length;
  for (const [len, i] of order) {
    const n = Math.min(len, Math.floor(left / jobsLeft));
    shares[i] = n;
    left -= n;
    jobsLeft--;
  }
  return shares;
}

/**
 * The tail of a failed log, job by job: jobs that name no failing test (a gate job) first, then the jobs that do. The failing
 * tests are read from each job's whole log. `named` holds only the jobs with failing tests.
 */
export function failedLogLines(text, total = TAIL_LINES) {
  const jobs = jobLogs(text).map((j) => {
    const all = fromLog(j.lines.join("\n"));
    return { ...j, tests: all.slice(0, NAMED_MAX), more: Math.max(0, all.length - NAMED_MAX) };
  });
  const ordered = [...jobs.filter((j) => !j.tests.length), ...jobs.filter((j) => j.tests.length)];
  const shares = tailShares(ordered.map((j) => j.lines.length), total);
  const tail = [];
  ordered.forEach((j, i) => {
    const n = shares[i] ?? 0;
    const cut = n < j.lines.length ? ` (the last ${n} of ${j.lines.length} lines)` : "";
    tail.push(`${j.name ? `  log of job "${j.name}":` : "  log:"}${cut}`);
    if (n > 0) tail.push(...j.lines.slice(-n));
  });
  return { tail, named: jobs.filter((j) => j.tests.length).map((j) => ({ job: j.name, tests: j.tests.map(({ test, message }) => ({ test, message })), more: j.more })) };
}

/** A named test as lines that `fromLog` reads back as the same key: a key that ends in "]" only survives as a FAILED line. */
function namedLines(t) {
  const message = String(t.message ?? "").slice(0, MESSAGE_CHARS);
  if (t.test.endsWith("]")) return [`FAILED  ${t.test}${message ? ` - ${message}` : ""}`];
  return [`  FAIL  ${t.test}`, ...(message ? [`    ${message}`] : [])];
}

/**
 * What failed, as text for the fixer: the failed jobs and steps (only the API is needed), then the tail of the failed log when it can be read.
 * The report ends with the failing tests that the logs name. No `gh` call starts after `until` (a time in ms by `now`): the runs that are left are named only.
 */
export function failureReport(run, env, cwd, runs, until = Number.POSITIVE_INFINITY, now = Date.now) {
  const out = [];
  const named = [];
  for (const r of runs.filter((x) => !GOOD.has(x.conclusion))) {
    out.push(`Workflow "${r.name}" ended as ${r.conclusion || r.status}: ${r.url}`);
    if (now() >= until) {
      out.push("  (not read: no time left)");
      continue;
    }
    try {
      const jobs = JSON.parse(call(run, "gh", ["run", "view", String(r.id), "--json", "jobs"], env, cwd, until - now())).jobs ?? [];
      for (const j of jobs.filter((x) => !GOOD.has(x.conclusion))) {
        const steps = (j.steps ?? []).filter((s) => !GOOD.has(s.conclusion)).map((s) => s.name);
        out.push(`  job "${j.name}" ${j.conclusion || j.status}${steps.length ? `: ${steps.join(", ")}` : ""}`);
      }
    } catch {
      /* the names are a help, not the answer */
    }
    if (now() >= until) {
      out.push("  (not read: no time left)");
      continue;
    }
    try {
      const log = failedLogLines(call(run, "gh", ["run", "view", String(r.id), "--log-failed"], env, cwd, until - now()));
      out.push(...log.tail);
      for (const n of log.named) named.push({ workflow: r.name, ...n });
    } catch {
      out.push("  (the log of the failed run could not be read from here)");
    }
  }
  if (named.length) {
    out.push("tests named on GitHub:");
    let shown = 0;
    // Every failing test counts, also those cut at NAMED_MAX per job.
    const all = named.reduce((sum, j) => sum + j.tests.length + j.more, 0);
    for (const j of named) {
      const tests = j.tests.slice(0, Math.max(0, NAMED_ALL - shown));
      if (!tests.length) break;
      out.push(`  workflow "${j.workflow}" job "${j.job}":`);
      for (const t of tests) out.push(...namedLines(t));
      shown += tests.length;
    }
    if (all > shown) out.push(`  (${all - shown} more named tests not shown)`);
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

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const isAnswer = (r) => r?.status === "passed" || r?.status === "failed";

/**
 * The answer GitHub gave for this commit earlier in this run (passed or failed), kept per commit: github-tests.json holds only the
 * latest one. The file name is built from a checked commit id, and an entry counts only when its own sha is the same.
 * Like github-tests.json it saves a test run; it is not a security boundary.
 */
export function readAnswer(dir, sha) {
  if (typeof sha !== "string" || !COMMIT.test(sha)) return undefined;
  try {
    const r = JSON.parse(readFileSync(join(dir, ANSWERS_DIR, `${sha}.json`), "utf8"));
    return r?.sha === sha && isAnswer(r) ? r : undefined;
  } catch {
    return undefined;
  }
}

/** The answer for the commit: the latest file when it is for that commit, else the kept one. */
export function answerFor(dir, sha) {
  const r = readResult(dir);
  return r && r.sha === sha && isAnswer(r) ? r : readAnswer(dir, sha);
}

function writeResult(dir, result) {
  const file = join(dir, RESULT_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(result));
  renameSync(`${file}.tmp`, file);
  if (isAnswer(result) && COMMIT.test(String(result.sha))) {
    const kept = join(dir, ANSWERS_DIR, `${result.sha}.json`);
    mkdirSync(join(dir, ANSWERS_DIR), { recursive: true });
    writeFileSync(`${kept}.tmp`, JSON.stringify(result));
    renameSync(`${kept}.tmp`, kept);
  }
}

const recordFile = (o, branch) => join(o.dir, BRANCHES_DIR, `${branch.replaceAll("/", "_")}.json`);

/** Writes down the branch before it is pushed: a helper that is killed after the push leaves this record for the next run. */
export function remember(o, branch) {
  if (!o.dir) return;
  try {
    const file = recordFile(o, branch);
    mkdirSync(join(o.dir, BRANCHES_DIR), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ branch, pid: o.pid ?? process.pid, host: o.host ?? hostname(), at: new Date(o.now()).toISOString() }));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    // Without the record a branch could be left behind for good: nothing is pushed.
    throw new NoAnswer(`the branch ${branch} could not be written down: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Removes the record, after the deletion is confirmed. */
function forget(o, branch) {
  if (o.dir) rmSync(recordFile(o, branch), { force: true });
}

/** One deletion on GitHub. Done when git says so, or when the branch is not there (any more). The text of git is read in English. */
function deleteBranch(o, branch, until) {
  const left = until - o.now();
  if (left <= 0) throw new NoAnswer(`the deletion of ${branch} not run: no time left`);
  const r = o.run("git", ["push", "--quiet", "origin", "--delete", branch], {
    encoding: "utf8", env: { ...o.env, LC_ALL: "C" }, cwd: o.cwd, timeout: Math.max(1000, Math.min(CALL_MS, left)), maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status === 0 || /remote ref does not exist/i.test(String(r.stderr ?? ""))) return;
  throw new NoAnswer(`git push failed: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
}
export { deleteBranch };

/** Deletes the branch, tried again until `until`. True when the deletion is confirmed. */
async function removeBranch(o, branch, until = o.hardEnd ?? o.end ?? Number.POSITIVE_INFINITY, tries = TRIES) {
  try {
    await again(o, () => deleteBranch(o, branch, until), until, tries);
    return true;
  } catch {
    say(`the branch ${branch} could not be removed`);
    return false;
  }
}

/** Is a process with this id running? A process of another user counts as running. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * Removes the branches that an earlier helper left behind. A record is old when it was written in another container (each step has
 * its own) or by a process that is gone. The records are in a folder that the agent can write: only a branch name of this tool is ever
 * pushed, and a record that is read but is not valid is removed. A record that cannot be read is kept for the next run.
 * Returns the branches that were removed.
 */
export async function cleanLeftBranches(o, dir) {
  const folder = join(dir, BRANCHES_DIR);
  let names;
  try {
    names = readdirSync(folder).filter((n) => n.endsWith(".json")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
  const until = Math.min(o.now() + RECONCILE_SEC * 1000, o.end ?? Number.POSITIVE_INFINITY);
  const alive = o.alive ?? isAlive;
  const host = o.host ?? hostname();
  const removed = [];
  for (const name of names) {
    const file = join(folder, name);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      say(`the record ${name} could not be read (${e instanceof Error ? e.message : String(e)}): kept`);
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      rec = undefined;
    }
    const branch = typeof rec?.branch === "string" && BRANCH_NAME.test(rec.branch) ? rec.branch : undefined;
    if (!branch) {
      rmSync(file, { force: true });
      continue;
    }
    // Live only in this container, while its process runs and the record is not older than a helper can live. A record without a valid time is stale.
    const age = o.now() - Date.parse(rec.at);
    if (rec.host === host && alive(rec.pid) && age <= HELPER_LIFE_SEC * 1000) continue;
    if (o.now() >= until) break;
    if (await removeBranch(o, branch, until, 1)) {
      rmSync(file, { force: true });
      removed.push(branch);
      say(`removed the branch ${branch} that an earlier try left behind`);
    }
  }
  return removed;
}

/** The batch search is over a limit: no new test run may start (checked before every try, also the second one). */
export class BatchStop extends Error {}

/** Throws BatchStop when a batch search of this run is over a limit. Nothing is sent after that. */
function checkBatch(o) {
  if (!o.dir) return;
  const why = batchStop(o.dir, o.now());
  if (why) throw new BatchStop(why);
}

/** Writes the try to the ledger of the batch search (before the push, so a try that gets no answer still counts). */
function noteBatchTry(o, sha) {
  if (!o.dir || !existsSync(join(o.dir, "batch.json"))) return;
  try {
    noteGithubTry(o.dir, sha, o.now());
  } catch (e) {
    throw new NoAnswer(`the GitHub try could not be written down: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** One try on GitHub for the commit: the runs, or a NoAnswer. The branch is removed at the end (also when the push failed: it may have arrived). */
async function tryOnce(o, sha, wanted) {
  const branch = `ci/scf-${sha.slice(0, 12)}-${o.now()}`;
  noteBatchTry(o, sha);
  remember(o, branch);
  try {
    await again(o, () => callBefore(o, "git", ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`]));
    say(`sent ${sha.slice(0, 8)} to ${branch}`);
    return await waitForRuns(o, branch, sha, wanted);
  } finally {
    if (await removeBranch(o, branch)) forget(o, branch);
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
    const url = callBefore(o, "git", ["remote", "get-url", "origin"]);
    if (!isGithubUrl(url)) return none("the repository is not on github.com");
    if (callBefore(o, "git", ["status", "--porcelain", "--untracked-files=no"])) return none("there are changes that are not committed");
    sha = callBefore(o, "git", ["rev-parse", "HEAD"]);
    wanted = pushWorkflows(o, sha);
    if (!wanted.length) return none("no workflow of the repository starts on a push to a ci/ branch");
  } catch (e) {
    if (e instanceof NoAnswer) return none(e.message.includes("ls-tree failed") ? "the repository has no GitHub Actions workflows" : e.message);
    throw e;
  }
  try {
    checkBatch(o);
    let runs = await tryOnce(o, sha, wanted);
    // One failed answer is asked again: a test can fail by chance on a busy machine.
    if (runs.some((r) => !GOOD.has(r.conclusion))) {
      // The second try needs time to start: the whole check must end inside the budget.
      if (o.end !== undefined && o.end - o.now() < num(env.GITHUB_TESTS_START_SEC, 300) * 1000) return none("no time left to send the commit to GitHub a second time");
      checkBatch(o);
      say("a run failed: sending the commit once more (a test can fail by chance)");
      runs = await tryOnce(o, sha, wanted);
    }
    const failed = runs.some((r) => !GOOD.has(r.conclusion));
    return { status: failed ? "failed" : "passed", runs, ...(failed ? { report: failureReport(run, env, cwd, runs, o.hardEnd, o.now) } : {}) };
  } catch (e) {
    if (e instanceof NoAnswer) return none(e.message);
    throw e;
  }
}

/** `run`: asks GitHub unless the commit already has an answer, and writes the file. */
export async function runCommand(input, dir) {
  // One deadline for everything below; the clean-up of the branches and the report may run until hardEnd.
  const start = input.now();
  const budgetSec = Math.min(BUDGET_SEC, num(input.env.GITHUB_TESTS_BUDGET_SEC, BUDGET_SEC));
  const o = { ...input, dir, start, end: start + budgetSec * 1000, hardEnd: start + (budgetSec + CLEANUP_SEC) * 1000 };
  try {
    await cleanLeftBranches(o, dir);
  } catch (e) {
    say(`branches of an earlier try could not be removed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let sha = "";
  try {
    sha = callBefore(o, "git", ["rev-parse", "HEAD"]);
  } catch {
    /* no commit: ask() says so */
  }
  let known = readResult(dir);
  // The kept answer is for a commit the latest file has moved on from; a latest file for this very commit decides itself.
  if (sha && !(known && known.sha === sha)) {
    const kept = readAnswer(dir, sha);
    if (kept && !asksItself(o)) {
      writeResult(dir, kept);
      known = kept;
    }
  }
  if (known && known.sha === sha && sha && known.status !== "none" && !asksItself(o)) {
    say(`the answer for ${sha.slice(0, 8)} is known: ${known.status}`);
    return known;
  }
  let result;
  try {
    result = await ask(o);
  } catch (e) {
    if (e instanceof BatchStop) {
      // No result file: the commit is still unanswered, and test_develop ends the batch before it tests anything else.
      // The flag only tells the flow that GitHub is in use for this batch (it is not an answer).
      try {
        writeHelperFlag(dir);
      } catch {
        // the flow then tests here; it never marks code as tested by this
      }
      say(`not sent to GitHub — the batch search must stop before another test run (${e.message}); test_develop ends the batch`);
      return { status: "skipped", reason: e.message };
    }
    result = { status: "none", reason: `GitHub could not be asked: ${e instanceof Error ? e.message : String(e)}` };
  }
  result = { ...result, sha, at: new Date(o.now()).toISOString() };
  writeResult(dir, result);
  say(result.status === "none" ? `no answer (${result.reason}); the tests run on this computer` : `GitHub says ${result.status} for ${sha.slice(0, 8)}`);
  return result;
}

/** `verdict`: the exit code and the text for the test step. */
export function verdictCommand(o, dir) {
  let r = readResult(dir);
  let head = "";
  try {
    head = call(o.run, "git", ["rev-parse", "HEAD"], o.env, o.cwd);
  } catch {
    /* no commit: no answer */
  }
  if (head && (!r || r.sha !== head)) r = readAnswer(dir, head);
  if (!r || r.sha !== head || !head) return { code: 2, text: "" };
  if (r.status === "passed") return { code: 0, text: `github tests: passed on GitHub for ${head.slice(0, 8)} (${(r.runs ?? []).map((x) => `${x.name}: ${x.conclusion}`).join(", ")}) — not run here` };
  // Every kind of line break becomes "\n": the test step prefixes each line, and no part of the log may start a line of its own.
  if (r.status === "failed") return { code: 1, text: `github tests: failed on GitHub for ${head.slice(0, 8)} (the tests ran there twice)\ngithub tests: a test that passes on this computer can still fail on GitHub's machines (another system, a clean checkout); the tests named at the end of this report failed there.\n${String(r.report ?? "").replace(/\r\n|[\r\u2028\u2029]/g, "\n")}` };
  return { code: 2, text: `github tests: no answer from GitHub (${r.reason ?? "unknown"}) — the tests run here` };
}

/** The commit that is checked out, or "". */
function headOf(o) {
  try {
    return call(o.run, "git", ["rev-parse", "HEAD"], o.env, o.cwd);
  } catch {
    return "";
  }
}

/** `asked`: true when github-tests.json is for the commit that is checked out, whatever the answer was (also "none"). */
export function askedCommand(o, dir) {
  const r = readResult(dir);
  const head = headOf(o);
  return Boolean(head && r && r.sha === head);
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [mode, dir, flag] = process.argv.slice(2);
  if (!["run", "verdict", "asked"].includes(mode) || !dir || !existsSync(dir)) {
    console.error("usage: github-ci.mjs run|verdict|asked <run-dir> [--handoff]");
    process.exit(2);
  }
  const o = { run: spawnSync, env: process.env, cwd: process.cwd(), now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), handoff: flag === "--handoff" };
  if (mode === "asked") {
    process.exitCode = askedCommand(o, dir) ? 0 : 1;
  } else if (mode === "run") {
    await runCommand(o, dir);
  } else {
    const v = verdictCommand(o, dir);
    if (v.text) console.log(v.text);
    process.exitCode = v.code;
  }
}
