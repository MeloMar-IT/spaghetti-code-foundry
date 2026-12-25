#!/usr/bin/env node
// The git and file work of the rules learned from repeated review findings (#1756). The decisions are in dist/review-learn.js.
// A host tool: it reads the run folders of <data folder>/runs, which a container does not have. No remote access: the flow's shell steps
// fetch, push and open the pull request.
// Usage, in the checkout:  review-learn skip <run-dir>                    (prints the "REVIEW LEARN: skip" line when this run does nothing)
//                          review-learn choose <run-dir>                  (drops and due kinds; data for Claude, then for Codex)
//                          review-learn commit <run-dir> <base-ref>       (one commit on <base-ref>: the approved lines, the dropped rules)
//                          review-learn settled <run-dir> <branch>        (settled when the proposal's marker is in develop, else open)
//                          review-learn mark <run-dir>                    (after the push: records the dropped rules of this run)
// A handled problem exits 0 with a "REVIEW LEARN: …" line; exit 1 is an error. The checkout, its index and its refs are never changed.
// repo-access: none
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const env = process.env;
const [command, dirArg, a1] = process.argv.slice(2);
const say = (s) => process.stdout.write(`${s}\n`);
const learnSay = (s) => say(`REVIEW LEARN: ${s}`);
if (!command || !dirArg) {
  process.stderr.write("review-learn: usage: review-learn <skip|choose|commit> <run-dir> [...]\n");
  process.exit(1);
}
const rev = await import(new URL("../dist/review-learn.js", import.meta.url).href);
const sec = await import(new URL("../dist/security-learn.js", import.meta.url).href);
const learn = await import(new URL("../dist/sonar-learn.js", import.meta.url).href);
const runDir = resolve(dirArg);
const workDir = join(runDir, rev.WORK_DIR);
const runId = env.FACTORY_RUN_ID ?? "";
const BASE_REF = /^refs\/review-learn\/base$/;
const DAY = 86_400_000;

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
const read = (file) => {
  try {
    const st = lstatSync(file);
    return st.isFile() && st.size <= 4 * 1024 * 1024 ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};
const runsDir = () => dirname(runDir);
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
function recentRuns(from) {
  let names = [];
  try {
    names = readdirSync(runsDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => n !== basename(runDir) && (dayOfName(n) === 0 || dayOfName(n) >= from - DAY))
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

/** The finished runs of this repository of the last 30 days, with their findings files. No run of the window is left out, up to ENTRIES_MAX. */
function collectEntries(now) {
  const key = repo();
  const entries = [];
  for (const name of recentRuns(now - rev.WINDOW_DAYS * DAY)) {
    if (entries.length >= rev.ENTRIES_MAX) break;
    const folder = join(runsDir(), name);
    const info = rev.parseRunInfo(read(join(folder, "run.json")), name);
    if (!info || info.repo !== key || !sec.isFinishedStatus(info.status)) continue;
    entries.push({ ...info, findings: read(join(folder, "findings.json")) });
  }
  return entries;
}

/** The records of the runs of the last 90 days. */
function collectRecords(now) {
  const out = [];
  for (const name of recentRuns(now - rev.NOT_HELPING_DAYS * DAY)) {
    const r = rev.parseRecord(read(join(runsDir(), name, rev.WORK_DIR, rev.RECORD_FILE)));
    if (r) out.push(r);
  }
  return out;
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

function writeRecord(record) {
  mkdirSync(workDir, { recursive: true });
  const file = join(workDir, rev.RECORD_FILE);
  const tmp = `${file}.tmp`;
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
  const entries = collectEntries(now);
  const key = repo();
  const drops = rev.notHelping(section.rules, effectiveDates(section.rules, base, file.name), entries, key, now);
  const paused = rev.pausedKinds(collectRecords(now), key, now);
  const due = rev.dueKinds(rev.countKinds(entries, key, now - rev.WINDOW_DAYS * DAY, now), threshold(), new Set(section.rules.map((r) => r.rule)), paused);
  if (due.length === 0 && drops.length === 0) return learnSay(`nothing — no kind of review finding was seen in ${threshold()} stories yet`);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, rev.CANDIDATES_FILE), rev.candidatesContent({ run: runId, repo: key, since: new Date(now).toISOString().slice(0, 10), due, drops }), { mode: 0o600 });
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
  // a drop is applied only to the rule that was judged: same text on the fresh base, and still 14 days on develop
  const same = section.rules.filter((r) => c.drops.some((d) => d.kind === r.rule && d.text === r.text));
  const dates = effectiveDates(same, base, file.name);
  const removed = same.filter((r) => Date.now() - Date.parse(dates.get(r.text) ?? "") >= rev.DROP_AFTER_DAYS * DAY).map((r) => r.rule);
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
function mark() {
  const pending = rev.parseRecord(read(join(workDir, rev.PENDING_FILE)));
  if (!pending) return;
  const old = rev.parseRecord(read(join(workDir, rev.RECORD_FILE)));
  writeRecord({ repo: pending.repo, at: pending.at, dropped: [...(old?.dropped ?? []), ...pending.dropped], tried: [...(old?.tried ?? []), ...pending.tried] });
  rmSync(join(workDir, rev.PENDING_FILE), { force: true });
}

const commands = { skip, choose, commit, settled: () => settled(a1 ?? ""), mark };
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
