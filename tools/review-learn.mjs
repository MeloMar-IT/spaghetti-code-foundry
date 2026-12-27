#!/usr/bin/env node
// The git and file work of the rules learned from repeated review findings (#1756). The decisions are in dist/review-learn.js.
// A host tool: it reads the run folders of <data folder>/runs, which a container does not have. No remote access: the flow's shell steps
// fetch, push and open the pull request.
// Usage, in the checkout:  review-learn skip <run-dir>                    (prints the "REVIEW LEARN: skip" line when this run does nothing)
//                          review-learn choose <run-dir>                  (drops and due kinds; data for Claude, then for Codex)
//                          review-learn commit <run-dir> <base-ref>       (one commit on <base-ref>: the approved lines, the dropped rules)
//                          review-learn settled <run-dir> <branch>        (settled when the proposal's marker is in develop, else open)
//                          review-learn mark <run-dir>                    (after the push: records the dropped rules of this run; safe to repeat)
//                          review-learn scan <run-dir>                    (reads review-learn/remote-proposals.txt; prints the unsettled branches to look up now)
//                          review-learn visit <run-dir> <branch> [settled]  (saves the progress of the scan)
// A handled problem exits 0 with a "REVIEW LEARN: …" line; exit 1 is an error. The checkout, its index and its refs are never changed.
// repo-access: none
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const env = process.env;
const [command, dirArg, a1, a2] = process.argv.slice(2);
const say = (s) => process.stdout.write(`${s}\n`);
const learnSay = (s) => say(`REVIEW LEARN: ${s}`);
if (!command || !dirArg) {
  process.stderr.write("review-learn: usage: review-learn <skip|choose|commit> <run-dir> [...]\n");
  process.exit(1);
}
const rev = await import(new URL("../dist/review-learn.js", import.meta.url).href);
const sec = await import(new URL("../dist/security-learn.js", import.meta.url).href);
const learn = await import(new URL("../dist/sonar-learn.js", import.meta.url).href);
const sb = await import(new URL("../dist/send-back-rules.js", import.meta.url).href);
const runDir = resolve(dirArg);
const workDir = join(runDir, rev.WORK_DIR);
const runId = env.FACTORY_RUN_ID ?? "";
const BASE_REF = /^refs\/review-learn\/base$/;
const DAY = 86_400_000;
/** The commit messages of a branch that can hold a proposal marker. */
const MARKER_LOG = ["log", "--fixed-strings", "--grep=review-rules", "--format=%B"];
/** The limit of each git process of the scan, of which there are three at most. */
const SCAN_GIT_MS = 60_000;

// no hook of the checkout runs: agent-written code may have added one
const run = (extraEnv, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: { ...env, ...extraEnv } });
const gitRaw = (...args) => run({}, ...args);
const git = (...args) => gitRaw(...args).trim();
const ok = (...args) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};
const num = (name) => Number.parseInt(env[name] ?? "", 10) || 0;
const runsDir = () => dirname(runDir);
const FILE_MAX = 4 * 1024 * 1024;
/** A file as the messages name it: <run folder>/<file> below the runs folder, never a host path. */
const label = (file) => (file.startsWith(`${runsDir()}/`) ? file.slice(runsDir().length + 1) : basename(file));
/**
 * The text of a file; undefined when it is not there. An error when it is there and cannot be read: not a plain file, over 4 MiB, a folder
 * above it that is not a folder (ENOTDIR), any other read error.
 */
function readStrict(file) {
  let st;
  let text;
  try {
    st = lstatSync(file);
    if (st.isFile() && st.size <= FILE_MAX) text = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw new Error(`${label(file)} cannot be read (${String(e?.code ?? "error")})`, { cause: e });
  }
  if (text === undefined) throw new Error(`${label(file)} is ${st.isFile() ? "over 4 MiB" : "not a plain file"}`);
  return text;
}
/** The text of a file, "" when it is not there (normal). One that cannot be read is "" too and adds a line to `problems`. */
function readOptional(file, problems) {
  try {
    return readStrict(file) ?? "";
  } catch (e) {
    problems.push(e.message);
    return "";
  }
}
/** Reads that decide nothing for the other runs: a problem is ignored, as an empty file is. */
const read = (file) => readOptional(file, []);
const isHost = () => basename(runsDir()) === "runs" && existsSync(dirname(runsDir()));
const repo = () => sec.repoKey(env.FACTORY_VAR_GITHUB_REPO);
const develop = () => (/^[\w./-]{1,100}$/.test(env.FACTORY_VAR_DEVELOP_BRANCH ?? "") ? env.FACTORY_VAR_DEVELOP_BRANCH : "develop");
const threshold = () => rev.reviewThreshold(env.FACTORY_VAR_REVIEW_LEARN_STORIES);

/** Why this run does nothing, or undefined. */
function refusal() {
  if (threshold() === 0) return "review_learn_stories is 0";
  if (env.FACTORY_NO_PUSH) return "pushing is off at this autonomy level";
  if ((env.FACTORY_VAR_GITHUB_REPO ?? "").startsWith("local:")) return "a local project has no pull request";
  if (!isHost()) return "host steps needed";
  if (rev.proposalBranch(runId) === undefined) return "the run id cannot be a branch name";
  return undefined;
}
const skipped = () => {
  const why = refusal();
  if (why) learnSay(`skip — ${why}`);
  return why !== undefined;
};

/** The day a run folder name begins with (the names begin with the UTC time), in ms; 0 when the name has no day. */
function dayOfName(name) {
  const m = /^(\d{4})(\d{2})(\d{2})-/.exec(name);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : 0;
}

/** The names of the run folders that may be newer than `from`, newest first. */
function recentRuns(from, problems) {
  let names = [];
  try {
    // a stray plain file (.DS_Store) is not a run
    names = readdirSync(runsDir(), { withFileTypes: true }).filter((e) => !e.isFile()).map((e) => e.name);
  } catch (e) {
    problems.push(`the runs folder cannot be read (${String(e?.code ?? "error")})`);
    return [];
  }
  return names
    .filter((n) => n !== basename(runDir) && (dayOfName(n) === 0 || dayOfName(n) >= from - DAY))
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

/** The finished runs of this repository of the last 30 days, with their findings files. No run of the window is left out, up to ENTRIES_MAX. */
function collectEntries(now, problems) {
  const key = repo();
  const entries = [];
  for (const name of recentRuns(now - rev.WINDOW_DAYS * DAY, problems)) {
    if (entries.length >= rev.ENTRIES_MAX) break;
    const folder = join(runsDir(), name);
    const info = rev.parseRunInfo(readOptional(join(folder, "run.json"), problems), name);
    if (!info || info.repo !== key || !sec.isFinishedStatus(info.status)) continue;
    entries.push({ ...info, findings: readOptional(join(folder, "findings.json"), problems) });
  }
  return entries;
}

/**
 * The records of the runs of the last 90 days. The pending record of a run counts once its proposal is in develop (`markers`): a run that
 * stopped between its push and `mark` still pauses the kinds it dropped.
 */
function collectRecords(now, problems, markers) {
  const out = [];
  for (const name of recentRuns(now - rev.NOT_HELPING_DAYS * DAY, problems)) {
    const dir = join(runsDir(), name, rev.WORK_DIR);
    const r = rev.parseRecord(readOptional(join(dir, rev.RECORD_FILE), problems));
    if (r) out.push(r);
    if (markers.has(name)) {
      const text = readOptional(join(dir, rev.PENDING_FILE), problems);
      const p = rev.parseRecord(text);
      if (p) out.push(p);
      else if (text) problems.push(`${label(join(dir, rev.PENDING_FILE))} is not a record`);
    }
  }
  return out;
}

/** The run ids whose proposal marker is in the history of develop. Throws when the history cannot be read. */
function markersOnDevelop() {
  return rev.proposalMarkers(gitRaw(...MARKER_LOG, `refs/remotes/origin/${develop()}`));
}

/** The instruction file at a commit, with its mode; `why` when it cannot be trusted. */
function instructionsAt(commit) {
  const file = learn.instructionsAt(commit, (args) => gitRaw(...args));
  if (!file) return { why: "the instruction file cannot be read" };
  const mode = file.content === "" ? "100644" : git("ls-tree", commit, "--", file.name).split(" ")[0];
  return { ...file, mode };
}

function sectionOf(content) {
  const section = learn.parseRulesSection(content, rev.REVIEW_FORM);
  if (section.state === "broken") return { why: `the review section cannot be read (${section.why})` };
  return { rules: section.state === "ok" ? section.rules : [] };
}

/**
 * When each rule line first reached develop: the commit on develop's first-parent line that added exactly that line. A merge commit
 * counts as the change, so the day of the merge is the day, not the day the proposal commit was made. A line history does not show is left out.
 */
function effectiveDates(rules, ref, name) {
  const out = new Map();
  for (const r of rules) {
    try {
      const line = rev.REVIEW_FORM.format(r);
      // the commits that added or removed the line, oldest first; the clock starts where the current uninterrupted presence began
      let since;
      for (const entry of gitRaw("log", "--first-parent", "--reverse", `-S${line}`, "--format=%H %cI", ref, "--", name).split("\n").filter(Boolean)) {
        const [sha, date] = entry.split(" ");
        let present = false;
        try {
          present = gitRaw("show", `${sha}:${name}`).includes(line);
        } catch {
          // the file is not in that commit: the line is not there
        }
        if (!present) since = undefined;
        else since ??= date;
      }
      if (since) out.set(r.text, since);
    } catch {
      // no history for this line: the rule is not judged
    }
  }
  return out;
}

// ── rule proposals of the server (#1760), see src/send-back-rules.ts ──

const sendBackDir = () => join(dirname(runsDir()), sb.RULES_DIR);
function writeShared(name, value) {
  mkdirSync(sendBackDir(), { recursive: true });
  const file = join(sendBackDir(), name);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, sb.ruleFileContent(value), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The ids of the proposals that ask a rule for this repository; none when the request cannot be read. */
const askedIds = (key) => (sb.parseRequest(read(join(sendBackDir(), sb.REQUEST_FILE))) ?? []).filter((p) => p.repos.includes(key)).map((p) => p.id);

/**
 * Every rule line that was added to the section on develop since `from`, also one that was removed again, with the day it was added.
 * Read from history, so a record that could not be written at an earlier visit loses nothing. `whole` is false when a part of the
 * history cannot be read.
 */
function addedSince(ref, from) {
  const added = [];
  try {
    let whole = git("rev-parse", "--is-shallow-repository") === "false";
    const rulesAt = (commit) => {
      const file = instructionsAt(commit);
      const section = file.why ? file : sectionOf(file.content);
      if (section.why) whole = false;
      return section.rules;
    };
    const key = (r) => `${r.rule}|${r.text}`;
    const log = gitRaw("log", "--first-parent", "--reverse", `--since=${new Date(from).toISOString()}`, "--format=%H %cI", ref, "--", "CLAUDE.md", "AGENTS.md");
    let before;
    for (const entry of log.split("\n").filter(Boolean)) {
      const [sha, date] = entry.split(" ");
      before ??= new Set((ok("rev-parse", "--verify", "-q", `${sha}^`) ? (rulesAt(git("rev-parse", `${sha}^`)) ?? []) : []).map(key));
      const rules = rulesAt(sha);
      if (!rules) continue;
      for (const r of rules) if (!before.has(key(r))) added.push({ kind: r.rule, ref: sb.ruleRef(r.text), at: date });
      before = new Set(rules.map(key));
    }
    return { added, whole };
  } catch {
    return { added, whole: false };
  }
}

/** The history a request can be about: from the day of its oldest proposal (the id ends with it), with a margin. */
const askedSince = (ids) => Math.min(...ids.map((id) => Date.parse(id.slice(-10)))) - 2 * DAY;

/**
 * What this visit saw for the server: the requests, and the rules on develop with the day each reached it. Rules of earlier visits
 * stay. Best effort: a failed write must not stop the learning (the server then waits). An earlier file that cannot be read is left as it is.
 */
function writeSeen(rules, dates, key, asked, now, ref) {
  try {
    let before;
    try {
      before = sb.parseSeen(readFileSync(join(sendBackDir(), sb.seenFile(key)), "utf8"));
      if (!before) return;
    } catch (e) {
      if (e.code !== "ENOENT") return;
    }
    const found = rules.flatMap((r) => (dates.has(r.text) ? [{ kind: r.rule, ref: sb.ruleRef(r.text), at: dates.get(r.text) }] : []));
    const history = asked.length > 0 ? addedSince(ref, askedSince(asked)) : { added: [], whole: true };
    const whole = history.whole && found.length === rules.length;
    writeShared(sb.seenFile(key), { repo: key, at: new Date(now).toISOString(), asked, whole, rules: sb.mergeRules(before?.rules ?? [], [...history.added, ...found]) });
  } catch {
    // the learning goes on without the record
  }
}

function readCandidates() {
  const c = rev.parseCandidates(read(join(workDir, rev.CANDIDATES_FILE)));
  return c && c.run === runId && c.repo === repo() ? c : undefined;
}

/** Claude's lines for the kinds: the ones that pass the code checks, and the kinds that do not. */
function written(due) {
  const fresh = learn.freshAnswer(num("FACTORY_RAN_REVIEW_LEARN_WRITE"), 0, env.FACTORY_FAILED_REVIEW_LEARN_WRITE === "1", env.FACTORY_AGENT_OF_REVIEW_LEARN_WRITE ?? "", "Claude");
  const lines = fresh ? learn.parseWritten(env.FACTORY_OUT_REVIEW_LEARN_WRITE ?? "", due.length) : new Map();
  const items = [];
  const failed = [];
  const notes = [];
  due.forEach((d, i) => {
    const line = lines.get(i + 1);
    const check = line === undefined ? { ok: false, why: "Claude wrote no line" } : rev.checkReviewLine(line, d.samples);
    if (check.ok) items.push({ due: d, line: check.text });
    else {
      failed.push(d.kind);
      notes.push(`not proposed ${d.kind}: ${check.why}`);
    }
  });
  return { fresh, items, failed, notes };
}

/** Codex's answer, fail-closed. */
function approved(items) {
  const fresh = learn.freshAnswer(num("FACTORY_RAN_REVIEW_LEARN_CHECK"), num("FACTORY_RAN_REVIEW_LEARN"), env.FACTORY_FAILED_REVIEW_LEARN_CHECK === "1", env.FACTORY_AGENT_OF_REVIEW_LEARN_CHECK ?? "", "Codex");
  return { fresh, ...learn.approvedLines(items, { fresh, text: env.FACTORY_OUT_REVIEW_LEARN_CHECK ?? "" }) };
}

const dropLines = (drops) => drops.map((d) => rev.dropLine(d));

function handOver(head, notes, drops, data) {
  const lines = [head, ...dropLines(drops), ...notes, ...data];
  if (lines.join("\n").length <= learn.OUTPUT_MAX) return lines.forEach((l) => say(l));
  learnSay("nothing — the data is too large to hand over; no rule is proposed");
}

function writeRecord(record, dir = workDir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, rev.RECORD_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, rev.recordContent(record), { mode: 0o600 });
  renameSync(tmp, file);
}
const record = (dropped, tried) => writeRecord({ repo: repo(), at: new Date().toISOString(), dropped, tried });

/**
 * Whether a proposal is in develop: its marker is in the history of develop (a merge or a squash merge keeps the commit message).
 * A closed proposal that was not merged is not in it, so its branch keeps blocking until the owner deletes it. Once in, it stays in.
 */
function settled(branch) {
  const dev = `refs/remotes/origin/${develop()}`;
  const marker = rev.markerText(branch.slice(rev.PROPOSAL_PREFIX.length));
  const found = ok("rev-parse", "--verify", "-q", dev) ? git("log", "-1", "--fixed-strings", `--grep=${marker}`, "--format=%H", dev) : "";
  learnSay(`${found ? "settled" : "open"} — ${branch}`);
}

function skip() {
  skipped();
}

function choose() {
  if (skipped()) return;
  const second = num("FACTORY_RAN_REVIEW_LEARN_WRITE") > num("FACTORY_RAN_REVIEW_LEARN");
  return second ? secondVisit() : firstVisit();
}

function firstVisit() {
  const now = Date.now();
  const ref = `refs/remotes/origin/${develop()}`;
  const base = ok("rev-parse", "--verify", "-q", `${ref}^{commit}`) ? git("rev-parse", ref) : "";
  const file = instructionsAt(base);
  if (file.why) return learnSay(`nothing — ${file.why}`);
  const section = sectionOf(file.content);
  if (section.why) return learnSay(`nothing — ${section.why}`);
  const problems = [];
  const entries = collectEntries(now, problems);
  const key = repo();
  const dates = effectiveDates(section.rules, base, file.name);
  const ids = askedIds(key);
  writeSeen(section.rules, dates, key, ids, now, base);
  let markers = new Set();
  try {
    markers = markersOnDevelop();
  } catch {
    problems.push("the history of develop cannot be read for the proposal markers");
  }
  const records = collectRecords(now, problems, markers);
  // counts that are not complete decide nothing: a missed story would hide a kind, a missed record would propose a paused kind again
  if (problems.length > 0) return learnSay(`nothing — the counts are not complete: ${problems.length} files could not be read (first: ${problems[0]}); the next daily run tries again`);
  const drops = rev.notHelping(section.rules, dates, entries, key, now);
  const paused = rev.pausedKinds(records, key, now);
  const counts = rev.countKinds(entries, key, now - rev.WINDOW_DAYS * DAY, now);
  const have = new Set(section.rules.map((r) => r.rule));
  const due = rev.dueKinds(counts, threshold(), have, paused);
  // a rule proposal of the server asks for the top kind that has no rule yet, also below the threshold
  const top = ids.length > 0 ? rev.dueKinds(counts, 1, have, paused)[0] : undefined;
  if (top && !due.some((d) => d.kind === top.kind)) due.unshift(top);
  if (due.length > rev.DUE_MAX) due.length = rev.DUE_MAX;
  if (due.length === 0 && drops.length === 0) return learnSay(`nothing — no kind of review finding was seen in ${threshold()} stories yet`);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, rev.CANDIDATES_FILE), rev.candidatesContent({ run: runId, repo: key, since: new Date(now).toISOString().slice(0, 10), due, drops, ...(top ? { asked: { ids, kind: top.kind } } : {}) }), { mode: 0o600 });
  if (due.length === 0) return handOver(`REVIEW LEARN: commit — ${drops.length} drops`, [], drops, []);
  handOver(`REVIEW LEARN: write — ${due.length} kinds`, [], drops, rev.writeData(due));
}

function secondVisit() {
  const c = readCandidates();
  if (c === undefined) return learnSay("nothing — the kinds of this run are not known");
  const w = written(c.due);
  if (!w.fresh) {
    if (c.drops.length > 0) return handOver(`REVIEW LEARN: commit — ${c.drops.length} drops`, ["Claude gave no answer: no new rule is proposed"], c.drops, []);
    return learnSay("nothing — there is no answer of Claude");
  }
  if (w.items.length === 0) {
    if (c.drops.length > 0) return handOver(`REVIEW LEARN: commit — ${c.drops.length} drops`, w.notes, c.drops, []);
    record([], w.failed);
    return say(`REVIEW LEARN: nothing — no line passed the checks\n${w.notes.join("\n")}`.trimEnd());
  }
  handOver(`REVIEW LEARN: check — ${w.items.length} lines`, w.notes, c.drops, rev.checkData(w.items));
}

function identity() {
  const set = (name) => ok("config", "--get", name);
  return [...(set("user.name") ? [] : ["-c", "user.name=Spaghetti Code Foundry"]), ...(set("user.email") ? [] : ["-c", "user.email=foundry@users.noreply.invalid"])];
}

/** One commit on `base` with the instruction file changed, made with a temporary index: the index and the refs of the checkout stay as they are. */
function commitFile(base, name, mode, text, message) {
  const index = join(workDir, `index.${randomBytes(6).toString("hex")}`);
  mkdirSync(workDir, { recursive: true });
  const withIndex = (...args) => run({ GIT_INDEX_FILE: index }, ...args);
  try {
    withIndex("read-tree", base);
    const sha = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8", env: { ...env, GIT_INDEX_FILE: index } }).trim();
    withIndex("update-index", "--add", "--cacheinfo", `${mode},${sha},${name}`);
    const tree = withIndex("write-tree").trim();
    return withIndex(...identity(), "commit-tree", tree, "-p", base, "-m", message).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

function commit() {
  if (skipped()) return;
  const branch = rev.proposalBranch(runId);
  if (!BASE_REF.test(a1 ?? "")) throw new Error("the base is not a private ref");
  if (!ok("rev-parse", "--verify", "-q", `${a1}^{commit}`)) return learnSay("nothing — the base is not there");
  const c = readCandidates();
  if (c === undefined) return learnSay("nothing — the kinds of this run are not known");
  const w = c.due.length > 0 ? written(c.due) : { fresh: true, items: [], failed: [], notes: [] };
  const a = w.items.length > 0 ? approved(w.items) : { fresh: true, accepted: [], refused: [] };
  const refusedKinds = a.refused.map((x) => x.due.kind);
  const notes = [...w.notes, ...refusedKinds.map((k) => `not proposed ${k}: ${a.fresh ? "Codex did not approve the line" : "Codex did not check the line (the step failed, was signed out or was not Codex)"}`)];
  // a kind that Claude or Codex did not get through is not tried again for 30 days; nothing is counted when an answer is missing
  const tried = [...(w.fresh ? w.failed : []), ...(a.fresh ? refusedKinds : [])];
  const nothing = (why) => {
    record([], tried);
    learnSay(`nothing — ${why}`);
    notes.forEach((l) => say(l));
  };
  if (a.accepted.length === 0 && c.drops.length === 0) return nothing("no line was approved");
  const base = git("rev-parse", a1);
  const file = instructionsAt(base);
  const section = file.why ? file : sectionOf(file.content);
  if (section.why) return learnSay(`nothing — ${section.why}`);
  const have = new Set(section.rules.map((r) => r.rule));
  // a drop is applied only to the rule that was judged: same kind, text and count on the fresh base, on develop since the same day, still 14 days
  const same = section.rules.filter((r) => c.drops.some((d) => d.kind === r.rule && d.text === r.text));
  const dates = effectiveDates(same, base, file.name);
  const removed = [];
  for (const d of c.drops) {
    const r = section.rules.find((x) => x.rule === d.kind);
    if (r && rev.stillJudged(d, r, dates.get(r.text), Date.now())) removed.push(d.kind);
    else notes.push(`not removed ${d.kind}: the rule changed on develop after it was judged`);
  }
  const fresh = a.accepted.filter((x) => !have.has(x.due.kind));
  const changes = fresh.map((x) => ({ rule: x.due.kind, add: x.due.stories, text: x.line, since: c.since }));
  const size = learn.learnSize(env.FACTORY_VAR_REVIEW_LEARN_SIZE);
  const doc = learn.sectionWithRules(file.content, changes, size, rev.REVIEW_FORM, removed);
  if (doc.doc === undefined || doc.doc === file.content) return nothing("no line could be added to the section");
  const after = learn.parseRulesSection(doc.doc, rev.REVIEW_FORM);
  const kept = new Set(after.state === "ok" ? after.rules.map((r) => r.rule) : []);
  const pushedOut = section.rules.map((r) => r.rule).filter((k) => !removed.includes(k) && !kept.has(k));
  const added = fresh.filter((x) => doc.added.includes(x.due.kind)).map((x) => ({ kind: x.due.kind, stories: x.due.stories }));
  const drops = c.drops.filter((d) => removed.includes(d.kind));
  const text = rev.prText(added, drops, runId);
  const sha = commitFile(base, file.name, file.mode, doc.doc, `${rev.COMMIT_SUBJECT}\n\n${text}`);
  // the server measures a rule proposal from this very line (#1760). A failed write stops here, so no line goes out that it cannot know
  const answer = fresh.find((x) => x.due.kind === c.asked?.kind && doc.added.includes(x.due.kind));
  if (answer) for (const id of c.asked.ids) writeShared(sb.submittedFile(id, runId), { id, repo: repo(), kind: answer.due.kind, ref: sb.ruleRef(answer.line) });
  // the refusals are final now; the dropped rules wait for the push (`mark`), so a failed push leaves no drop behind
  record([], tried);
  writeFileSync(join(workDir, rev.PENDING_FILE), rev.recordContent({ repo: repo(), at: new Date().toISOString(), dropped: removed, tried: [] }), { mode: 0o600 });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "pr.md"), `${text}\n`, { mode: 0o600 });
  say(`REVIEW COMMIT: ${sha} ${branch}`);
  learnSay(`ready — ${added.length} lines, ${removed.length} removed`);
  dropLines(drops).forEach((l) => say(l));
  doc.dropped.forEach((k) => say(`REVIEW LEARN: not kept — ${k} (the section is full)`));
  pushedOut.forEach((k) => say(`REVIEW LEARN: pushed out — ${k} (the section is full)`));
  notes.forEach((l) => say(l));
}

/** After the push is confirmed: the rules the proposal dropped are recorded as dropped (90 days), once. */
function mark(dir = workDir) {
  const pendingFile = join(dir, rev.PENDING_FILE);
  const recordFile = join(dir, rev.RECORD_FILE);
  const pendingText = readStrict(pendingFile);
  if (pendingText === undefined) return;
  const pending = rev.parseRecord(pendingText);
  if (!pending) throw new Error(`${label(pendingFile)} is not a record; it is kept`);
  // an old record that is there but cannot be read is never overwritten: the pending record stays for the next try
  const oldText = readStrict(recordFile);
  const old = oldText === undefined ? undefined : rev.parseRecord(oldText);
  if (oldText !== undefined && !old) throw new Error(`${label(recordFile)} is not a record; it is kept`);
  const merge = (a, b) => [...new Set([...(a ?? []), ...b])];
  writeRecord({ repo: pending.repo, at: pending.at, dropped: merge(old?.dropped, pending.dropped), tried: merge(old?.tried, pending.tried) }, dir);
  // the record is written first: a stop before this line only repeats the merge
  rmSync(pendingFile, { force: true });
}

// ── the scan of the proposal branches ──

function remoteProposals() {
  const text = readStrict(join(workDir, rev.REMOTE_LIST_FILE));
  if (text === undefined) throw new Error("the list of proposal branches is not there");
  return rev.parseRemoteProposals(text);
}

/** The saved progress for the branches on the remote. A file that cannot be read is kept and stops the scan. */
function scanState(list) {
  const name = sb.scanFile(repo());
  const text = readStrict(join(sendBackDir(), name));
  const old = text === undefined ? undefined : rev.parseScanState(text);
  if (text !== undefined && !old) throw new Error(`${sb.RULES_DIR}/${name} cannot be read; it is kept`);
  return rev.currentScanState(old, repo(), develop(), list);
}
const saveScan = (state) => writeShared(sb.scanFile(repo()), state);

/**
 * The branches that local history shows in develop: by their marker, or because the tip is here already and in develop. Nothing is fetched,
 * and the number of git processes is the same for any number of branches. A pass that fails or takes too long settles nothing: the
 * branches are then looked up one by one.
 */
function settledLocally(list) {
  if (list.length === 0) return [];
  const dev = `refs/remotes/origin/${develop()}`;
  const bulk = (input, ...args) =>
    execFileSync("git", args, { input, encoding: "utf8", timeout: SCAN_GIT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"], env: { ...env, GIT_NO_LAZY_FETCH: "1" } });
  let markers = new Set();
  try {
    markers = rev.proposalMarkers(bulk("", ...MARKER_LOG, dev));
  } catch {
    // no branch is settled by its marker
  }
  const inDevelop = new Set();
  try {
    const here = bulk(list.map((p) => `${p.sha}\n`).join(""), "cat-file", "--batch-check=%(objectname) %(objecttype)")
      .split("\n")
      .filter((l) => l.endsWith(" commit"))
      .map((l) => l.split(" ")[0]);
    if (here.length > 0) {
      const outside = new Set(bulk(`${here.join("\n")}\n^${dev}\n`, "rev-list", "--stdin").split("\n"));
      for (const sha of here) if (!outside.has(sha)) inDevelop.add(sha);
    }
  } catch {
    // no branch is settled by its tip
  }
  return list.filter((p) => markers.has(p.branch.slice(rev.PROPOSAL_PREFIX.length)) || inDevelop.has(p.sha));
}

/**
 * The proposal branches to look up in this run. The shell step writes `git ls-remote` to remote-proposals.txt. A branch on the remote
 * confirms the push of its run, so a pending record that run left is finished here, before the branch can be merged and deleted.
 * Prints the batch, and how many unsettled branches are left out of it.
 */
function scan() {
  const list = remoteProposals();
  for (const p of list) mark(join(runsDir(), p.branch.slice(rev.PROPOSAL_PREFIX.length), rev.WORK_DIR));
  const before = scanState(list);
  const open = new Set(before.branches.filter((b) => b.settled === undefined).map((b) => b.branch));
  const state = rev.withSettled(before, settledLocally(list.filter((p) => open.has(p.branch))));
  if (list.length > 0) saveScan(state);
  const batch = rev.scanBatch(state);
  batch.forEach((b) => say(`REVIEW SCAN: ${b}`));
  const more = state.branches.filter((b) => b.settled === undefined).length - batch.length;
  if (more > 0) say(`REVIEW SCAN MORE: ${more}`);
}

/** Saves the progress of the scan: the branch is looked up now, or (`settled`) it was found in develop. */
function visit(branch, result) {
  const list = remoteProposals();
  const found = list.filter((p) => p.branch === branch);
  if (found.length === 0) throw new Error("the branch is not in the list of proposal branches");
  const state = scanState(list);
  saveScan(result === "settled" ? rev.withSettled(state, found) : rev.withVisit(state, branch));
}

const commands = { skip, choose, commit, settled: () => settled(a1 ?? ""), mark: () => mark(), scan, visit: () => visit(a1 ?? "", a2) };
if (!Object.hasOwn(commands, command)) {
  process.stderr.write("review-learn: unknown command\n");
  process.exit(1);
}
try {
  commands[command]();
} catch (e) {
  learnSay(`error — ${String(e?.stderr || e?.message || "failed").replace(/\s+/g, " ").trim().slice(0, 300)}`);
  process.exitCode = 1;
}
