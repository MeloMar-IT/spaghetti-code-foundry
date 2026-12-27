#!/usr/bin/env node
// Standing decisions for style findings (#1758). Run in the shell steps of issue-gitflow; the list of accepted rules comes only from
// $FACTORY_STANDING_DECISIONS (the server's own list, `{rule, until, at, active}`), never from the log.
//
//   standing-decisions.mjs static <run-dir>
//       After a failed static check (<run-dir>/static.log, the command's output). Exit 0: every error of the log belongs to an active
//       accepted rule and every other line is a known wrapper or summary line; <run-dir>/static-accepted.json is updated.
//       Exit 3: not accepted, and a decision that has ended is in the failure. Exit 1: not accepted. Exit 2: usage. Exit 4: the decisions
//       could not be looked at (log unreadable, record not written); the flow keeps the static checks on then.
//       $FACTORY_STATIC_NOACCEPT=1: never accepts (an npm script or a chain), but still finds an ended decision (exit 3).
//       $FACTORY_STATIC_CMD is the command that ran: one with a line break is never accepted (the shell step has refused a chain already).
//   standing-decisions.mjs followups <run-dir>
//       Files one follow-up story per accepted rule (marker `<!-- claude-factory standing-decision rule=… decision=… -->`), retries the
//       ones that failed (the repository's queue, at most 3 attempts in all runs) and writes standing-accepted.md for the report.
//       A run without accepted rules still works off an existing queue (and then never fails its step). A filed or given-up follow-up is
//       kept in `<queue>.done`; the marker is searched in every story, open and closed.
// The log is untrusted text: it is read line by line with token splits, capped, never run and never copied anywhere. Only catalogue rule
// ids and relative `file:line` places leave this tool. Everything fails closed.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const ACCEPTED_FILE = "static-accepted.json";
export const REPORT_FILE = "standing-accepted.md";
const MAX_LOG = 4 * 1024 * 1024;
const MAX_LINES = 20000;
const MAX_LINE = 2000;
const MAX_PLACES = 20;
const MAX_ATTEMPTS = 3;
const EXIT_UNCHECKED = 4;
const RULE_RE = /^(?:eslint|python):[@a-z0-9][a-z0-9@/._-]{0,99}$/i;
const TIME_RE = /^[0-9TZ:.+-]{10,40}$/;
const TOKEN_RE = /^[@a-z0-9][a-z0-9@/._-]*$/i;
const CODE_RE = /^[A-Z]{1,4}[0-9]{1,4}$/;
const SAFE_PATH = /[^A-Za-z0-9_./@+-]/;

export const dayOf = (iso) => String(iso).slice(0, 10);
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const digits = (s) => s !== "" && [...s].every((c) => c >= "0" && c <= "9");
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The decisions of the run: `{ active, ended }`, each a Map rule → { until, at }. Bad text means no decisions. */
export function activeDecisions(envText, now = Date.now()) {
  const out = { active: new Map(), ended: new Map() };
  let list;
  try {
    list = JSON.parse(envText || "[]");
  } catch {
    return out;
  }
  if (!Array.isArray(list)) return out;
  for (const d of list.slice(0, 100)) {
    if (!isObject(d) || typeof d.rule !== "string" || typeof d.until !== "string" || typeof d.at !== "string") continue;
    if (!RULE_RE.test(d.rule) || d.rule.includes("--") || !TIME_RE.test(d.at)) continue;
    const t = Date.parse(d.until);
    if (!Number.isFinite(t)) continue;
    (d.active === true && t > now ? out.active : out.ended).set(d.rule, { until: d.until, at: d.at });
  }
  return out;
}

/** An ESLint "stylish" error or warning line, or a flake8/ruff `path:line:col: CODE message` line. */
function problemOf(line) {
  if (line.startsWith("  ")) {
    const parts = line.trim().split(/ {2,}/);
    const loc = (parts[0] ?? "").split(":");
    if (parts.length >= 3 && loc.length === 2 && digits(loc[0]) && digits(loc[1]) && (parts[1] === "error" || parts[1] === "warning")) {
      const last = parts.length >= 4 ? (parts.at(-1) ?? "") : "";
      return { kind: "eslint", severity: parts[1], line: Number.parseInt(loc[0], 10), rule: TOKEN_RE.test(last) ? last : "" };
    }
  }
  const sp = line.indexOf(" ");
  if (sp > 0 && line[sp - 1] === ":") {
    const seg = line.slice(0, sp - 1).split(":");
    const code = line.slice(sp + 1).split(" ", 1)[0] ?? "";
    if (seg.length >= 3 && digits(seg.at(-1) ?? "") && digits(seg.at(-2) ?? "") && CODE_RE.test(code)) {
      return { kind: "python", severity: "error", file: seg.slice(0, -2).join(":"), line: Number.parseInt(seg.at(-2), 10), rule: code };
    }
  }
  return undefined;
}

const NPM_REST = ["Lifecycle script", "code ELIFECYCLE", "errno ", "Exit status ", "Failed at the ", "This is probably not a problem with npm", "A complete log of this run", "command failed", "command sh -c "];

/** The narrow set of wrapper and summary lines that may stand around the problems; any other line is unknown. */
function knownLine(line) {
  const t = line.trim();
  if (t === "" || digits(t) || line.startsWith("> ")) return true;
  for (const prefix of ["npm ERR! ", "npm error "]) {
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    const words = rest.split(" ");
    return rest.trim() === "" || NPM_REST.some((p) => rest.startsWith(p)) || (words[0].includes("@") && (words[1] ?? "").endsWith(":"));
  }
  if (t.startsWith("ELIFECYCLE ") && t.includes("Command failed with exit code")) return true;
  if (line.startsWith("error Command failed with exit code ") && line.endsWith(".") && digits(line.slice(36, -1))) return true;
  if (line.startsWith("info Visit https://yarnpkg.com/") || line.startsWith("yarn run v") || line.startsWith("$ ")) return true;
  if (t.startsWith("✖ ") && t.includes(" problem")) return true;
  if (t.includes("potentially fixable with the") && t.includes("--fix")) return true;
  if (line.startsWith("Found ") && (line.endsWith(" error.") || line.endsWith(" errors.")) && digits(line.slice(6, line.lastIndexOf(" ")))) return true;
  if (line.startsWith("[*] ") && line.includes("fixable with the")) return true;
  return t === "No fixes available";
}

/** A whole line that is one path with a file name and an extension (an ESLint file header). `Error.` or `Aborted` is not one. */
function looksLikePath(line) {
  if (line.length > 500 || SAFE_PATH.test(line)) return false;
  const name = line.slice(line.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1);
  return dot > 0 && ext.length >= 1 && ext.length <= 8 && ext !== "";
}

/** A path inside the working folder, relative, with safe characters only; else undefined. */
function relativePlace(file, workdir) {
  if (!file || file.length > 500) return undefined;
  const r = isAbsolute(file) ? relative(workdir, file) : file.replace(/^\.\//, "");
  if (!r || r.length > 300 || isAbsolute(r) || SAFE_PATH.test(r) || r.split("/").includes("..")) return undefined;
  return r;
}

/**
 * What a static.log says. `accepted` only when it holds at least one error, every error belongs to an active rule and no line is unknown.
 * `onlyEnded`: a decision that has ended is in the failure (whatever else is in it).
 */
export function staticVerdict(logText, decisions, workdir) {
  // `incomplete`: a limit (log size, line count, line length) stopped the reading, so an ended decision may be in the part not read.
  const out = { accepted: false, onlyEnded: false, incomplete: false, rules: [], places: [], unknown: 0, other: 0, ended: [] };
  const text = String(logText ?? "");
  const lines = text.length > MAX_LOG ? [] : text.split("\n");
  if (text.length > MAX_LOG || lines.length > MAX_LINES) {
    out.unknown = 1;
    out.incomplete = true;
    return out;
  }
  const counts = new Map();
  const ended = new Set();
  let problems = 0;
  let file = "";
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length > MAX_LINE) {
      out.unknown++;
      out.incomplete = true;
      continue;
    }
    const p = problemOf(line);
    // A warning counts like an error: `--max-warnings 0` makes it a failure, and ESLint then leaves out its own "too many warnings" line
    // when errors exist, so a warning of a rule that is not accepted (a security rule, say) must not ride along with an accepted style error.
    if (p) {
      problems++;
      const rule = `${p.kind === "python" ? "python" : "eslint"}:${p.rule}`;
      if (decisions.active.has(rule)) {
        counts.set(rule, (counts.get(rule) ?? 0) + 1);
        const where = relativePlace(p.kind === "python" ? p.file : file, workdir);
        if (where && out.places.length < MAX_PLACES) out.places.push({ file: where, line: p.line, rule });
      } else if (decisions.ended.has(rule)) ended.add(rule);
      else out.other++;
      continue;
    }
    if (knownLine(line)) continue;
    // an ESLint file header: one token that looks like a path
    if (looksLikePath(line)) {
      file = line;
      continue;
    }
    out.unknown++;
  }
  out.ended = [...ended].sort(byText);
  out.rules = [...counts].sort((a, b) => byText(a[0], b[0])).map(([rule, count]) => ({ rule, count, until: decisions.active.get(rule).until, at: decisions.active.get(rule).at }));
  out.accepted = problems > 0 && out.unknown === 0 && out.other === 0 && out.ended.length === 0;
  // An ended decision anywhere in the failure keeps the static checks on (the baseline does not switch them off), even in a mixed failure.
  out.onlyEnded = out.ended.length > 0;
  return out;
}

const validAccepted = (d) =>
  isObject(d) && d.version === 1 && Array.isArray(d.rules) && Array.isArray(d.places) && d.places.length <= MAX_PLACES && d.rules.length <= 50 &&
  d.rules.every((r) => isObject(r) && typeof r.rule === "string" && RULE_RE.test(r.rule) && Number.isInteger(r.count) && typeof r.until === "string" && typeof r.at === "string") &&
  d.places.every((p) => isObject(p) && typeof p.file === "string" && Number.isInteger(p.line) && typeof p.rule === "string");

function readJson(runDir, name, valid) {
  let text;
  try {
    text = readFileSync(join(runDir, name), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw new Error(`${name} cannot be read`, { cause: e });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${name} is not valid JSON`, { cause: e });
  }
  if (!valid(data)) throw new Error(`${name} has an unexpected shape`);
  return data;
}

function writeFileAtomic(path, text) {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the original error is the one to report */
    }
    throw e;
  }
}

/** The accepted rules of the run so far: undefined when there are none. Throws when the file cannot be read or has an unexpected shape. */
export const readAccepted = (runDir) => readJson(runDir, ACCEPTED_FILE, validAccepted);

/** Adds a verdict to the file (the earlier static runs of the run stay). Throws on failure; the earlier file stays. */
export function writeAccepted(runDir, verdict) {
  const old = readAccepted(runDir) ?? { version: 1, rules: [], places: [] };
  const rules = new Map(old.rules.map((r) => [r.rule, r]));
  for (const r of verdict.rules) {
    const had = rules.get(r.rule);
    rules.set(r.rule, { rule: r.rule, count: Math.max(had?.count ?? 0, r.count), until: r.until, at: r.at });
  }
  const seen = new Set(old.places.map((p) => `${p.file}:${p.line}:${p.rule}`));
  const places = [...old.places];
  for (const p of verdict.places) {
    if (places.length < MAX_PLACES && !seen.has(`${p.file}:${p.line}:${p.rule}`)) places.push(p);
  }
  const data = { version: 1, rules: [...rules.values()].sort((a, b) => byText(a.rule, b.rule)), places };
  writeFileAtomic(join(runDir, ACCEPTED_FILE), JSON.stringify(data, null, 2) + "\n");
  return data;
}

/** The marker of a follow-up story: the decision's `at`, so a renewal of a decision is not a new decision. */
export const markerOf = (rule, at) => `<!-- claude-factory standing-decision rule=${rule} decision=${at} -->`;
export const titleOf = (rule, until) => `Style: fix the ${rule} findings (accepted until ${dayOf(until)})`;

function bodyOf(rule, entry, places) {
  const run = /^[A-Za-z0-9._-]{1,64}$/.test(entry.runId ?? "") ? entry.runId : "";
  const story = /^[1-9][0-9]{0,9}$/.test(entry.issue ?? "") ? entry.issue : "";
  return [
    `The owner accepted the static-check findings of \`${rule}\` without a fix, by a standing decision that ends on ${dayOf(entry.until)}.`,
    "After that day these findings block every story again, so fix them before then.",
    "",
    `- Rule: \`${rule}\``,
    `- Decision made: ${entry.at}`,
    `- Decision ends: ${dayOf(entry.until)}`,
    ...(run ? [`- Run: ${run}`] : []),
    ...(story ? [`- Story: #${story}`] : []),
    ...(places.length ? ["- Places (at most 20):", ...places.map((p) => `  - \`${p.file}:${p.line}\``)] : []),
    "",
    markerOf(rule, entry.at),
    "",
  ].join("\n");
}

const failText = (e) => (e?.killed || e?.signal ? "timed out" : Number.isInteger(e?.status) ? `exit ${e.status}` : "failed");

/**
 * One follow-up story per accepted rule and decision. `deps.openStories()` returns the JSON of the newest stories (open and closed),
 * `deps.create(title, body)` the address of a new one; both throw on failure. A failure keeps the entry in
 * the repository's queue (at most MAX_ATTEMPTS attempts, across runs) and never stops the caller. Returns the lines to print.
 */
export function fileFollowUps(opts, deps) {
  const repo = String(opts.env.FACTORY_VAR_GITHUB_REPO ?? "").toLowerCase();
  const file = queueFile(opts.queueDir || opts.runDir, repo);
  // One run at a time per repository, from the first read of the queue to the last write: two runs never replace each other's entries
  // or file the same story twice. A run that cannot get the lock throws; its decisions stay in its own static-accepted.json.
  return withQueueLock(file, opts.lock, () => fileLocked(opts, deps, file));
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const RELEASED = "released";

/**
 * Runs `fn()` holding the lock of a queue file: a folder next to it with one file per holder, named 1, 2, 3 … The highest number is the
 * lock. It is free when its holder wrote "released" in it or the holder's process is gone, and it is taken by creating the next number.
 * A number is created once only (a hard link fails when the name exists) and no lock file is ever removed or renamed by another run, so
 * two waiters cannot both win and a live holder cannot be displaced, however old the view of a waiter is. Waits at most `waitMs`, then
 * throws.
 */
export function withQueueLock(file, opt, fn) {
  const waitMs = opt?.waitMs ?? 180_000;
  const folder = `${file}.lock`;
  mkdirSync(folder, { recursive: true });
  // Written first and linked into place, so a lock file never exists without its holder's `pid:token`.
  const staged = join(folder, `${randomUUID()}.tmp`);
  writeFileSync(staged, `${process.pid}:${randomUUID()}`);
  const start = Date.now();
  let held = "";
  try {
    while (!held) {
      const last = readdirSync(folder).reduce((max, name) => (digits(name) ? Math.max(max, Number(name)) : max), 0);
      if (last === 0 || isFree(readFileSync(join(folder, String(last)), "utf8"))) {
        opt?.beforeClaim?.(last); // a test pauses a waiter here: after it saw a free lock, before it claims it
        const next = join(folder, String(last + 1));
        try {
          linkSync(staged, next);
          held = next;
          continue;
        } catch (e) {
          if (e?.code !== "EEXIST") throw e; // another run has this number: wait for it
        }
      }
      if (Date.now() - start > waitMs) throw new Error("the queue of follow-ups is busy");
      sleepMs(100);
    }
  } finally {
    rmSync(staged, { force: true });
  }
  try {
    return fn();
  } finally {
    try {
      writeFileAtomic(held, RELEASED); // this run's own file
    } catch {
      /* not released: it is free when this process ends */
    }
  }
}

/** A lock file that no live process holds: released, or its `pid:token` names a process that is gone. */
function isFree(text) {
  const pid = Number.parseInt(text.split(":")[0] ?? "", 10);
  return !(pid > 0) || !processAlive(pid);
}

/** Is there a process with this id? (A process of another user counts as alive.) */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
}

/** The issue number at the end of an address (`…/issues/12` of GitHub, `path#12` of the local store), or 0. */
export function numberOf(text) {
  const last = String(text).trim().split("\n").at(-1) ?? "";
  const n = last.split(/[/#]/).at(-1) ?? "";
  return digits(n) && n.length <= 15 && Number(n) > 0 ? Number(n) : 0;
}

function fileLocked({ rules, places = [], env, runDir, now }, deps, file) {
  const queued = readQueue(file);
  // What was filed or given up is kept in a file of its own (`<queue>.done`): a writer of an older version rewrites or deletes only
  // the queue, so it cannot erase these records.
  const doneBy = new Map(pruneDone(readDone(file), now ?? Date.now()).map((d) => [`${d.rule}|${d.at}`, d]));
  // The queue holds what earlier runs of this repository could not file; this run's decisions are added (their places are this run's).
  const work = new Map(queued.map((e) => [`${e.rule}|${e.at}`, e]));
  const here = new Set();
  for (const r of rules) {
    const key = `${r.rule}|${r.at}`;
    here.add(key);
    const attempts = work.get(key)?.attempts ?? 0;
    work.set(key, { rule: r.rule, at: r.at, until: r.until, attempts, places: places.filter((p) => p.rule === r.rule), runId: env.FACTORY_RUN_ID ?? "", issue: env.FACTORY_VAR_ISSUE ?? "" });
    const had = doneBy.get(key);
    if (had && Date.parse(r.until) > Date.parse(had.until)) doneBy.set(key, { ...had, until: r.until }); // a renewal keeps `at`
  }
  const lines = [];
  const report = [];
  // What is still to do. It is saved before the first call to GitHub, and again after every entry: an entry leaves it only when it is
  // filed, found or given up, so a crash or a failed write loses nothing. A failed save throws (nothing then claims the entries are queued).
  // A record is written to `done` before the entry leaves the queue; an entry in both is dropped from the queue by the next run.
  const pending = new Map([...work].filter(([key]) => !doneBy.has(key)));
  const save = () => {
    writeDone(file, [...doneBy.values()]);
    writeQueue(file, [...pending.values()]);
  };
  save();
  // The marker is searched in every story, once per run and only when an entry needs it.
  let stories;
  let lookupFailed = "";
  let searched = false;
  const search = () => {
    if (searched) return;
    searched = true;
    try {
      stories = JSON.parse(deps.openStories());
      if (!Array.isArray(stories)) throw new Error("not a list");
    } catch (e) {
      stories = undefined;
      lookupFailed = failText(e);
    }
  };
  for (const [key, entry] of work) {
    const until = dayOf(entry.until);
    const mine = here.has(key);
    const row = (text) => { if (mine) report.push(`- \`${entry.rule}\`, accepted until ${until}: ${text}`); };
    const record = doneBy.get(key);
    if (record) {
      if (record.outcome === "filed") {
        lines.push(`standing decision ${entry.rule}: follow-up story ${record.number ? `#${record.number} exists` : "exists"}`);
        row(record.number ? `follow-up story #${record.number}` : "follow-up story filed");
      } else {
        lines.push(`standing decision ${entry.rule}: follow-up story not filed — gave up after ${MAX_ATTEMPTS} attempts`);
        row("follow-up story not filed (gave up after 3 attempts)");
      }
      continue;
    }
    const finish = (outcome, number) => {
      doneBy.set(key, { rule: entry.rule, at: entry.at, until: entry.until, outcome, attempts: entry.attempts, ...(number ? { number } : {}) });
      pending.delete(key);
      save();
    };
    search();
    const found = stories?.find((s) => isObject(s) && typeof s.body === "string" && s.body.includes(markerOf(entry.rule, entry.at)));
    const foundNumber = found && Number.isSafeInteger(found.number) && found.number > 0 ? found.number : 0;
    if (foundNumber) {
      finish("filed", foundNumber);
      lines.push(`standing decision ${entry.rule}: follow-up story #${foundNumber} exists`);
      row(`follow-up story #${foundNumber}`);
      continue;
    }
    // the limit holds for a lookup that failed, too
    if (entry.attempts >= MAX_ATTEMPTS) {
      finish("gave-up");
      lines.push(`standing decision ${entry.rule}: follow-up story not filed — gave up after ${MAX_ATTEMPTS} attempts`);
      row("follow-up story not filed (gave up after 3 attempts)");
      continue;
    }
    // The attempt is saved before the call: a crash or a failed save after it cannot give more than three tries.
    const tried = { ...entry, attempts: entry.attempts + 1 };
    pending.set(key, tried);
    save();
    let why = lookupFailed ? `the stories could not be listed (${lookupFailed})` : "";
    let created = false;
    let address = "";
    // Only the call to GitHub is inside the try: a failed save below throws out of the run (the attempt stays queued).
    if (!why) {
      try {
        address = String(deps.create(titleOf(entry.rule, entry.until), bodyOf(entry.rule, entry, entry.places)));
        created = true;
      } catch (e) {
        why = `the story could not be filed (${failText(e)})`;
      }
    }
    if (created) {
      const n = numberOf(address);
      if (n) {
        entry.attempts = tried.attempts;
        finish("filed", n);
      }
      // without a number the entry stays queued: the next run finds the story by its marker
      lines.push(`standing decision ${entry.rule}: follow-up story ${n ? `#${n}` : "filed"}`);
      row(`follow-up story ${n ? `#${n}` : "filed"}`);
      continue;
    }
    lines.push(`standing decision ${entry.rule}: follow-up story pending — ${why}`);
    row("follow-up story pending");
  }
  if (rules.length) writeFileAtomic(join(runDir, REPORT_FILE), ["### Accepted by a standing decision", "", ...report, ""].join("\n"));
  return lines;
}

const DONE_KEEP_MS = 30 * 86_400_000;
const MAX_DONE = 200;

const DoneEntry = (d) =>
  isObject(d) && typeof d.rule === "string" && RULE_RE.test(d.rule) && typeof d.at === "string" && typeof d.until === "string" &&
  (d.outcome === "filed" || d.outcome === "gave-up") && Number.isInteger(d.attempts) && d.attempts >= 0 &&
  (d.number === undefined || (d.outcome === "filed" && Number.isSafeInteger(d.number) && d.number > 0));

const byUntilDesc = (a, b) => Date.parse(b.until) - Date.parse(a.until) || byText(a.rule, b.rule);

/**
 * Forgets old records. A `filed` record is dropped 30 days after its decision ended (at most 200 are kept; a story that is not
 * remembered is found again by its marker). A `gave-up` record is never dropped: nothing in GitHub says that a follow-up was given up,
 * and a renewal of the decision keeps its `at`, so dropping it would restart the attempts. One record per decision keeps this small.
 */
export function pruneDone(done, now) {
  const filed = done.filter((d) => d.outcome === "filed" && Date.parse(d.until) + DONE_KEEP_MS >= now).sort(byUntilDesc).slice(0, MAX_DONE);
  const gaveUp = done.filter((d) => d.outcome === "gave-up");
  return [...filed, ...gaveUp];
}

/** The records of what was filed or given up (`<queue>.done`). A broken file throws. */
export function readDone(file) {
  let text;
  try {
    text = readFileSync(`${file}.done`, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw new Error("the records of follow-ups cannot be read", { cause: e });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("the records of follow-ups are not valid JSON", { cause: e });
  }
  if (!isObject(data) || data.version !== 1 || !Array.isArray(data.done) || !data.done.every(DoneEntry)) {
    throw new Error("the records of follow-ups have an unexpected shape");
  }
  return data.done;
}

function writeDone(file, entries) {
  if (entries.length) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(`${file}.done`, JSON.stringify({ version: 1, done: entries }, null, 2) + "\n");
  } else rmSync(`${file}.done`, { force: true });
}

/** The queue of one repository: a file in the shared folder of the runs (FACTORY_STANDING_QUEUE), named by a hash of the repository. */
export function queueFile(queueDir, repo) {
  return join(queueDir, `standing-followups-${createHash("sha256").update(repo || "none").digest("hex").slice(0, 32)}.json`);
}

const QueueEntry = (d) =>
  isObject(d) && typeof d.rule === "string" && RULE_RE.test(d.rule) && typeof d.at === "string" && typeof d.until === "string" &&
  Number.isInteger(d.attempts) && d.attempts >= 0 && Array.isArray(d.places) && d.places.length <= MAX_PLACES &&
  d.places.every((p) => isObject(p) && typeof p.file === "string" && Number.isInteger(p.line) && typeof p.rule === "string");

/** The queued follow-ups of a repository. A broken queue throws: nothing is filed from it blindly. */
export function readQueue(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw new Error("the queue of follow-ups cannot be read", { cause: e });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("the queue of follow-ups is not valid JSON", { cause: e });
  }
  if (!isObject(data) || data.version !== 1 || !Array.isArray(data.pending) || !data.pending.every(QueueEntry)) {
    throw new Error("the queue of follow-ups has an unexpected shape");
  }
  return data.pending;
}

function writeQueue(file, entries) {
  if (entries.length) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify({ version: 1, pending: entries }, null, 2) + "\n");
  } else rmSync(file, { force: true });
}

const TOOLS = dirname(fileURLToPath(import.meta.url));
const CREATE_TIMEOUT_SEC = 60;
const PAGE_TIMEOUT_SEC = 30;
const CREATE_MS = 75_000;
const LIST_MS = 120_000;
const story = (args, input, timeout) =>
  execFileSync(process.execPath, [join(TOOLS, "story"), ...args], { encoding: "utf8", input, timeout, maxBuffer: 64 * 1024 * 1024, env: process.env, stdio: ["pipe", "pipe", "ignore"] });

/** Every story, open and closed (all pages, or the call fails as a whole); each page has its own time limit. */
export const listArgs = () => ["open-stories", "--state", "all", "--timeout-sec", String(PAGE_TIMEOUT_SEC)];
/** `story create`: gh is stopped (with its children) after CREATE_TIMEOUT_SEC, inside the outer limit of the call. */
export const createArgs = (title, label) => ["create", "--title", title, ...(label ? ["--label", label] : []), "--timeout-sec", String(CREATE_TIMEOUT_SEC)];

function runStatic(runDir) {
  const decisions = activeDecisions(process.env.FACTORY_STANDING_DECISIONS ?? "");
  if (!decisions.active.size && !decisions.ended.size) return 1;
  // A command with a line break, or one the flow marks (an npm script, a chain), is never accepted; an ended decision in it is still found.
  const noAccept = process.env.FACTORY_STATIC_NOACCEPT === "1" || /[\n\r]/.test(process.env.FACTORY_STATIC_CMD ?? "");
  let log;
  try {
    const file = join(runDir, "static.log");
    // Exit 4: the decisions could not be looked at; the flow keeps the static checks on then.
    if (statSync(file).size > MAX_LOG) return EXIT_UNCHECKED;
    log = readFileSync(file, "utf8");
  } catch {
    return EXIT_UNCHECKED;
  }
  const v = staticVerdict(log, decisions, process.cwd());
  // A limit stopped the reading: an ended decision may be in the rest, so the checks stay on (the same exit as an unreadable log).
  if (v.incomplete) return EXIT_UNCHECKED;
  if (v.accepted && !noAccept) {
    try {
      writeAccepted(runDir, v);
    } catch {
      console.log("standing decisions: the accepted findings could not be recorded — the static failure stays");
      return EXIT_UNCHECKED;
    }
    console.log(`static checks: accepted by a standing decision — ${v.rules.map((r) => `${r.rule} (${r.count}) until ${dayOf(r.until)}`).join(", ")}; the follow-up story is filed at the end of the run`);
    return 0;
  }
  if (v.onlyEnded) {
    console.log(`static checks: the standing decision for ${v.ended.map((r) => `${r} (ended ${dayOf(decisions.ended.get(r).until)})`).join(", ")} has ended — its findings block again`);
    return 3;
  }
  return 1;
}

function runFollowups(runDir) {
  const accepted = readAccepted(runDir);
  const rules = accepted?.rules ?? [];
  // FACTORY_STANDING_QUEUE: the shared folder of the runs; a run without it keeps its queue in its own folder.
  const queueDir = process.env.FACTORY_STANDING_QUEUE || runDir;
  // A run without accepted rules still works off the repository's queue, but only when there is one: no lock, no call otherwise.
  if (!rules.length && !existsSync(queueFile(queueDir, String(process.env.FACTORY_VAR_GITHUB_REPO ?? "").toLowerCase()))) return 0;
  // A follow-up story gets the watcher's trigger label, so it is picked up like any story.
  const label = process.env.FACTORY_VAR_TRIGGER_LABEL;
  const deps = {
    openStories: () => story(listArgs(), undefined, LIST_MS),
    create: (title, body) => story(createArgs(title, label), body, CREATE_MS),
  };
  const opts = { rules, places: accepted?.places ?? [], env: process.env, runDir, queueDir };
  let lines;
  if (rules.length) lines = fileFollowUps(opts, deps);
  else {
    // nothing of this run is at stake: a busy or broken queue does not fail its step
    try {
      lines = fileFollowUps(opts, deps);
    } catch (e) {
      console.log(`standing decisions: the queue of follow-ups was not looked at (${e?.code ?? e?.message ?? "error"}) — a later run tries again`);
      return 0;
    }
  }
  for (const l of lines) console.log(l);
  return 0;
}

function main() {
  const [command, runDir, ...rest] = process.argv.slice(2);
  if (!["static", "followups"].includes(command) || !runDir || rest.length) {
    process.stderr.write("usage: standing-decisions.mjs static <run-dir> | followups <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  try {
    process.exitCode = command === "static" ? runStatic(runDir) : runFollowups(runDir);
  } catch (e) {
    console.log(`standing decisions: ${command} stopped (${e?.code ?? e?.message ?? "error"})`);
    process.exitCode = command === "static" ? EXIT_UNCHECKED : 1;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
