#!/usr/bin/env node
// The git and file work of the security rules learned from repeated scanner findings (#1719). The decisions are in dist/security-learn.js.
// A host tool: it reads and writes the store <data folder>/security-rules.json, which a container does not have. No remote access:
// the flow's shell steps fetch, push and open the pull request.
// A sandboxed run (a team's, or a user's under the OS sandbox) cannot open the runs folders or the store (#1987). There the engine gives
// the step a request folder (FACTORY_SECURITY_LEARN_REQUESTS): every store operation is one request file, and the engine does the work on
// its own workspace's store and writes the answer. The request names no path and no run. Without the variable the tool works on the files.
// Usage, in the checkout:  security-learn ingest <run-dir>                      (counts the findings files of the finished runs)
//                          security-learn choose <run-dir>                      (claims the due rules; data for Claude, then for Codex)
//                          security-learn list <run-dir>                        (the branches of rules that are claimed or pushed)
//                          security-learn settle <run-dir> <branch> <0|1> [url] (the facts of the remote for one branch)
//                          security-learn commit <run-dir> <base-ref>           (one commit on <base-ref> with the approved lines)
//                          security-learn mark <run-dir> pushed|done [url]      (the state of this run's rules)
// A handled problem exits 0 with a "SECURITY LEARN: …" line; exit 1 is an error. The checkout, its index and its refs are never changed.
// repo-access: none
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const env = process.env;
const [command, dirArg, a1, a2, a3] = process.argv.slice(2);
const say = (s) => process.stdout.write(`${s}\n`);
const learnSay = (s) => say(`SECURITY LEARN: ${s}`);
if (!command || !dirArg) {
  process.stderr.write("security-learn: usage: security-learn <ingest|choose|list|settle|commit|mark> <run-dir> [...]\n");
  process.exit(1);
}
const sec = await import(new URL("../dist/security-learn.js", import.meta.url).href);
const learn = await import(new URL("../dist/sonar-learn.js", import.meta.url).href);
const runDir = resolve(dirArg);
const workDir = join(runDir, "security-learn");
const runId = env.FACTORY_RUN_ID ?? "";
const BASE_REF = /^refs\/security-learn\/base$/;
const BRANCH_FORM = /^security-rules\/[\w.-]{1,60}$/;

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
// the engine's request folder, only for a security-learning step of a sandboxed run
const channel = isAbsolute(env.FACTORY_SECURITY_LEARN_REQUESTS ?? "") ? env.FACTORY_SECURITY_LEARN_REQUESTS : undefined;
const num = (name) => Number.parseInt(env[name] ?? "", 10) || 0;
const read = (file) => {
  try {
    const st = lstatSync(file);
    return st.isFile() && st.size <= 4 * 1024 * 1024 ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};
const dataDir = () => dirname(dirname(runDir));
const storeFile = () => join(dataDir(), sec.STORE_FILE);
const isHost = () => basename(dirname(runDir)) === "runs" && existsSync(dataDir());
const repo = () => sec.repoKey(env.FACTORY_VAR_GITHUB_REPO);
const now = () => new Date().toISOString();
const develop = () => (/^[\w./-]{1,100}$/.test(env.FACTORY_VAR_DEVELOP_BRANCH ?? "") ? env.FACTORY_VAR_DEVELOP_BRANCH : "develop");

/** Why this run does nothing, or undefined. */
function refusal() {
  if (sec.learnThreshold(env.FACTORY_VAR_SECURITY_LEARN_STORIES) === 0) return "security_learn_stories is 0";
  if (env.FACTORY_NO_PUSH) return "pushing is off at this autonomy level";
  if ((env.FACTORY_VAR_GITHUB_REPO ?? "").startsWith("local:")) return "a local project has no pull request";
  if (!channel && !isHost()) return "host steps needed";
  if (sec.securityBranch(runId) === undefined) return "the run id cannot be a branch name";
  return undefined;
}
const skipped = () => {
  const why = refusal();
  if (why) learnSay(`skip — ${why}`);
  return why !== undefined;
};
const storeProblem = (why) => learnSay(`nothing — the store of the counted rules ${why === "locked" || why === "timeout" ? "is in use" : why === "broken" ? "cannot be read; it is left alone" : "cannot be written"}`);

function runStatus(folder) {
  try {
    return String(JSON.parse(read(join(folder, "run.json")))?.status ?? "");
  } catch {
    return "";
  }
}

/**
 * Every run of the runs folder, in name order (the names begin with the time), except this run. No run is left out, also the ones that
 * were counted: a resumed run has a new findings text, and `ingestEntries` decides from the revision of the text.
 */
function* runEntries() {
  const runsDir = dirname(runDir);
  let names = [];
  try {
    names = readdirSync(runsDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return;
  }
  for (const name of names) {
    if (name === basename(runDir)) continue;
    const folder = join(runsDir, name);
    const status = runStatus(folder);
    // the findings of a run that is still going are read by a later release
    yield { runId: name, status, findings: sec.isFinishedStatus(status) ? read(join(folder, "security-learn", sec.FINDINGS_FILE)) : "" };
  }
}

/** The runs to count, read before the store lock is taken: the lock is held only while the store is written. */
function collectEntries() {
  return [...runEntries()];
}

const ASK_MS = 120_000;
const ASK_POLL_MS = 100;
const wait = (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const isDue = (v) => Array.isArray(v) && v.every((x) => x && typeof x.key === "string" && typeof x.stories === "number" && isStrings(x.samples));
const isSettled = (v) => ["done", "open-pr", "release", "keep"].includes(v?.action) && isStrings(v?.keys);

/** One request to the engine: a request file, written whole and renamed into place, and the answer file, polled for at most ASK_MS. */
function ask(request, valid) {
  const id = randomBytes(8).toString("hex");
  const tmp = join(channel, `.${id}.tmp`);
  writeFileSync(tmp, JSON.stringify(request), { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(channel, `${id}.req.json`));
  const res = join(channel, `${id}.res.json`);
  const deadline = Date.now() + ASK_MS;
  while (Date.now() < deadline) {
    const text = read(res);
    if (text !== "") {
      rmSync(res, { force: true });
      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new Error("the engine's answer cannot be read");
      }
      if (answer?.outcome !== "done" || typeof answer.output !== "string") throw new Error(`the engine refused the request: ${String(answer?.output ?? "no reason").slice(0, 120)}`);
      let store;
      try {
        store = JSON.parse(answer.output);
      } catch {
        throw new Error("the engine's answer cannot be read");
      }
      if (store?.ok === false && typeof store.why === "string") return { ok: false, why: store.why };
      if (store?.ok === true && valid(store.result)) return { ok: true, result: store.result };
      throw new Error("the engine's answer is not what was asked");
    }
    wait(ASK_POLL_MS);
  }
  throw new Error("the engine did not answer in time");
}

// ── the store work: on the files (a host run), or through the engine (a sandboxed run, #1987) ──
const update = (change) => sec.updateStoreFile(storeFile(), (s) => ({ store: change(s), result: undefined }));
const readOnly = (get) => {
  const s = sec.readStoreFile(storeFile());
  return s === "broken" ? { ok: false, why: "broken" } : { ok: true, result: get(s) };
};
const hostTx = {
  ingest() {
    const entries = collectEntries();
    return sec.updateStoreFile(storeFile(), (s) => {
      const x = sec.ingestEntries(s, entries, now());
      return { store: x.store, result: x.counted };
    });
  },
  /** Counts the finished runs and claims the due rules in one store change. */
  claim(sectionKeys, threshold) {
    const entries = collectEntries();
    return sec.updateStoreFile(storeFile(), (s) => {
      const c = sec.claimDue(sec.ingestEntries(s, entries, now()).store, repo(), threshold, sectionKeys, runId, now());
      return { store: c.store, result: c.claimed };
    });
  },
  release: () => update((s) => sec.releaseClaims(s, repo(), runId)),
  tries: (keys) => update((s) => sec.recordTries(s, repo(), runId, keys)),
  /** The one checked store change that settles the claims; its result is the committed keys that were lost. */
  finish: (o) =>
    sec.updateStoreFile(storeFile(), (s) => {
      const x = sec.finishClaims(s, repo(), runId, o);
      return { store: x.store, result: x.lost };
    }),
  ownClaims: () => readOnly((s) => sec.ownClaims(s, repo(), runId)),
  pending: () => readOnly((s) => sec.pendingBranches(s, repo())),
  settle: (branch, exists, url) =>
    sec.updateStoreFile(storeFile(), (s) => {
      const x = sec.reconcileBranch(s, repo(), branch, { branchExists: exists, prUrl: url }, Date.now());
      return { store: x.store, result: { action: x.action, keys: x.action === "open-pr" ? sec.branchKeys(x.store, repo(), branch) : [] } };
    }),
  pushed: () => update((s) => sec.setPushed(s, repo(), runId)),
  done: (url) => update((s) => sec.setDone(s, repo(), sec.securityBranch(runId), url)),
};
const channelTx = {
  ingest() {
    const r = ask({ op: "ingest" }, (v) => typeof v?.counted === "number");
    return r.ok ? { ok: true, result: r.result.counted } : r;
  },
  // only the keys of the right form can name a rule of the store, so the others are left out of the request
  claim: (sectionKeys) => ask({ op: "claim", section: [...sectionKeys].filter((k) => sec.isSecurityKey(k)) }, isDue),
  release: () => ask({ op: "release" }, () => true),
  tries: (keys) => ask({ op: "tries", keys }, () => true),
  finish: (o) => ask({ op: "finish", dropped: [...o.dropped], refused: [...o.refused], refusedCounts: o.refusedCounts, committed: [...o.committed] }, isStrings),
  ownClaims: () => ask({ op: "own-claims" }, isStrings),
  pending: () => ask({ op: "list" }, isStrings),
  // the engine answers "keep" for any branch but this run's own: a foreign branch is settled by a host run only (#1987)
  settle: (branch, exists, url) => ask({ op: "settle", branch, exists, ...(url ? { pr: url } : {}) }, isSettled),
  pushed: () => ask({ op: "pushed" }, () => true),
  done: (url) => ask({ op: "done", pr: url }, () => true),
};
const tx = channel ? channelTx : hostTx;

function ingest() {
  if (skipped()) return;
  const r = tx.ingest();
  if (!r.ok) return storeProblem(r.why);
  learnSay(`counted — ${r.result} new rule counts`);
}

/** The instruction file at a commit, with its mode; `why` when it cannot be trusted. */
function instructionsAt(commit) {
  const file = learn.instructionsAt(commit, (args) => gitRaw(...args));
  if (!file) return { why: "the instruction file cannot be read" };
  const mode = file.content === "" ? "100644" : git("ls-tree", commit, "--", file.name).split(" ")[0];
  return { ...file, mode };
}

function sectionOf(content) {
  const section = sec.parseSecuritySection(content);
  if (section.state === "broken") return { why: `the security section cannot be read (${section.why})` };
  if (section.state === "ok" && section.rules.length >= sec.SECTION_MAX) return { why: "the security section is full" };
  return { keys: new Set(section.state === "ok" ? section.rules.map((r) => r.key) : []) };
}

function readCandidates() {
  const c = sec.parseCandidates(read(join(workDir, sec.CANDIDATES_FILE)));
  return c && c.run === runId && c.repo === repo() ? c.rules : undefined;
}

/** Claude's lines for the claimed rules: the ones that pass the code checks, and the keys that do not. */
function written(rules) {
  const fresh = learn.freshAnswer(num("FACTORY_RAN_SECURITY_LEARN_WRITE"), 0, env.FACTORY_FAILED_SECURITY_LEARN_WRITE === "1", env.FACTORY_AGENT_OF_SECURITY_LEARN_WRITE ?? "", "Claude");
  const lines = fresh ? learn.parseWritten(env.FACTORY_OUT_SECURITY_LEARN_WRITE ?? "", rules.length) : new Map();
  const items = [];
  const dropped = [];
  const notes = [];
  rules.forEach((rule, i) => {
    const line = lines.get(i + 1);
    const check = line === undefined ? { ok: false, why: "Claude wrote no line" } : sec.checkSecurityLine(line, rule.samples);
    if (check.ok) items.push({ rule, line: check.text });
    else {
      dropped.push(rule.key);
      notes.push(`not proposed ${rule.key}: ${check.why}`);
    }
  });
  return { fresh, items, dropped, notes };
}

/** Codex's answer, fail-closed. */
function approved(items) {
  const fresh = learn.freshAnswer(num("FACTORY_RAN_SECURITY_LEARN_CHECK"), num("FACTORY_RAN_SECURITY_LEARN"), env.FACTORY_FAILED_SECURITY_LEARN_CHECK === "1", env.FACTORY_AGENT_OF_SECURITY_LEARN_CHECK ?? "", "Codex");
  return { fresh, ...learn.approvedLines(items, { fresh, text: env.FACTORY_OUT_SECURITY_LEARN_CHECK ?? "" }) };
}

const WHY = { locked: "in use", broken: "cannot be read", write: "cannot be written" };
/** A line that no route of the step matches: the problem is told, the release goes on. */
const updateNote = (why) => `SECURITY LEARN: note — the store of the counted rules could not be updated (${WHY[why] ?? "unknown"}); the claims are settled later`;

/** What happened to the claims of this `commit` visit (see `finishClaims`). */
const outcome = (w, a, committed) => ({ dropped: w.fresh ? w.dropped : [], refused: a.refused.map((x) => x.rule.key), refusedCounts: a.fresh, committed });
/** The one checked store change that settles the claims; its result is the committed keys that were lost. */
const finish = (w, a, committed) => tx.finish(outcome(w, a, committed));
/** The end of a visit without any surviving line: the tries of the dropped lines and the release of the run's claims, in one checked change. */
const finishDropped = (w) => tx.finish({ dropped: w.dropped, refused: [], refusedCounts: false, committed: [] });
/** Gives up the claims of this run, best effort; the note is `undefined` when it worked. */
const releaseAll = () => {
  const r = tx.release();
  return r.ok ? undefined : updateNote(r.why);
};
function handOver(head, notes, data) {
  const lines = [head, ...notes, ...data];
  if (lines.join("\n").length <= learn.OUTPUT_MAX) return lines.forEach((l) => say(l));
  learnSay("nothing — the data is too large to hand over; no rule is proposed");
}

function choose() {
  if (skipped()) return;
  const second = num("FACTORY_RAN_SECURITY_LEARN_WRITE") > num("FACTORY_RAN_SECURITY_LEARN");
  if (!second) return firstVisit();
  const rules = readCandidates();
  if (rules === undefined) return learnSay("nothing — the rules of this run are not known");
  const w = written(rules);
  if (!w.fresh) {
    const r = tx.release();
    learnSay("nothing — there is no answer of Claude");
    if (!r.ok) say(updateNote(r.why));
    return;
  }
  if (w.items.length === 0) {
    // this is the last step of the visit: its one checked store change records the tries and settles every claim of the run
    const r = finishDropped(w);
    if (!r.ok) w.notes.push(updateNote(r.why));
    return say(`SECURITY LEARN: nothing — no line passed the checks\n${w.notes.join("\n")}`.trimEnd());
  }
  if (w.dropped.length > 0) {
    const r = tx.tries(w.dropped);
    // the final store change of `commit` records the tries again, so a failed save is only told here
    if (!r.ok) w.notes.push(updateNote(r.why));
  }
  handOver(`SECURITY LEARN: check — ${w.items.length} lines`, w.notes, sec.checkData(w.items));
}

function firstVisit() {
  const base = ok("rev-parse", "--verify", "-q", `refs/remotes/origin/${develop()}^{commit}`) ? git("rev-parse", `refs/remotes/origin/${develop()}`) : "";
  const file = instructionsAt(base);
  if (file.why) return learnSay(`nothing — ${file.why}`);
  const section = sectionOf(file.content);
  if (section.why) return learnSay(`nothing — ${section.why}`);
  const threshold = sec.learnThreshold(env.FACTORY_VAR_SECURITY_LEARN_STORIES);
  const r = tx.claim(section.keys, threshold);
  if (!r.ok) return storeProblem(r.why);
  if (r.result.length === 0) return learnSay(`nothing — no rule was seen in ${threshold} stories yet`);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, sec.CANDIDATES_FILE), sec.candidatesContent(runId, repo(), r.result), { mode: 0o600 });
  handOver(`SECURITY LEARN: write — ${r.result.length} rules`, [], sec.writeData(r.result));
}

function list() {
  if (skipped()) return;
  const p = tx.pending();
  if (!p.ok) return storeProblem(p.why);
  const branches = p.result;
  if (branches.length === 0) return learnSay("nothing — no proposal waits");
  // the text of each pull request is written by `settle`, from the keys of its own branch
  for (const b of branches) say(`SECURITY BRANCH: ${b}`);
}

function settle() {
  if (skipped()) return;
  if (!BRANCH_FORM.test(a1 ?? "") || (a2 !== "0" && a2 !== "1")) throw new Error("the branch or the answer of the remote is not plain");
  const url = sec.PR_URL_FORM.test(a3 ?? "") ? a3 : undefined;
  const r = tx.settle(a1, a2 === "1", url);
  if (!r.ok) return storeProblem(r.why);
  const { action, keys } = r.result;
  if (action === "open-pr") {
    // this branch's own pull request text: the run id is the part of the branch name after the slash (BRANCH_FORM was checked)
    try {
      mkdirSync(workDir, { recursive: true });
      rmSync(join(workDir, "pr.md"), { force: true });
      writeFileSync(join(workDir, "pr.md"), `${sec.prText(keys, a1.slice(a1.indexOf("/") + 1))}\n`, { mode: 0o600 });
    } catch {
      return learnSay(`${a1} — the text of the pull request could not be written; the next daily run tries again`);
    }
  }
  learnSay(`${action} — ${a1}${url ? ` ${url}` : ""}`);
}

function mark() {
  if (skipped()) return;
  const branch = sec.securityBranch(runId);
  const r = a1 === "pushed" ? tx.pushed() : a1 === "done" && sec.PR_URL_FORM.test(a2 ?? "") ? tx.done(a2) : undefined;
  if (!r) throw new Error("mark: pushed, or done with an address");
  if (!r.ok) return storeProblem(r.why);
  learnSay(`${a1} — ${branch}`);
}

function identity() {
  const set = (name) => ok("config", "--get", name);
  return [...(set("user.name") ? [] : ["-c", "user.name=Spaghetti Code Foundry"]), ...(set("user.email") ? [] : ["-c", "user.email=foundry@users.noreply.invalid"])];
}

/** One commit on `base` with the instruction file changed, made with a temporary index: the index and the refs of the checkout stay as they are. */
function commitFile(base, name, mode, text) {
  const index = join(workDir, `index.${randomBytes(6).toString("hex")}`);
  mkdirSync(workDir, { recursive: true });
  const withIndex = (...args) => run({ GIT_INDEX_FILE: index }, ...args);
  try {
    withIndex("read-tree", base);
    const sha = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8", env: { ...env, GIT_INDEX_FILE: index } }).trim();
    withIndex("update-index", "--add", "--cacheinfo", `${mode},${sha},${name}`);
    const tree = withIndex("write-tree").trim();
    return withIndex(...identity(), "commit-tree", tree, "-p", base, "-m", sec.COMMIT_SUBJECT).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

function commit() {
  if (skipped()) return;
  const branch = sec.securityBranch(runId);
  if (!BASE_REF.test(a1 ?? "")) throw new Error("the base is not a private ref");
  if (!ok("rev-parse", "--verify", "-q", `${a1}^{commit}`)) return learnSay("nothing — the base is not there");
  const rules = readCandidates();
  if (rules === undefined) return learnSay("nothing — the rules of this run are not known");
  const w = written(rules);
  const a = approved(w.items);
  const refusedKeys = a.refused.map((x) => x.rule.key);
  const notes = [...w.notes, ...refusedKeys.map((k) => `not proposed ${k}: ${a.fresh ? "Codex did not approve the line" : "Codex did not check the line (the step failed, was signed out or was not Codex)"}`)];
  // every way out settles the claims with one checked store change; nothing is committed on these ways
  const stop = (why, withNotes) => {
    const r = finish(w, a, []);
    learnSay(`nothing — ${why}`);
    if (withNotes) notes.forEach((l) => say(l));
    if (!r.ok) say(updateNote(r.why));
  };
  if (!w.fresh || a.accepted.length === 0) return stop("no line was approved", true);
  const base = git("rev-parse", a1);
  const file = instructionsAt(base);
  const section = file.why ? file : sectionOf(file.content);
  if (section.why) return stop(section.why, false);
  // the lines that are still this run's claims and not in the section on the fresh base (read without the lock; the final change checks it)
  const snap = tx.ownClaims();
  if (!snap.ok) {
    finish(w, a, []);
    return storeProblem(snap.why);
  }
  const mine = new Set(snap.result);
  const still = a.accepted.filter((x) => mine.has(x.rule.key) && !section.keys.has(x.rule.key));
  const lines = still.map((x) => ({ key: x.rule.key, text: x.line, stories: x.rule.stories }));
  const doc = sec.withSecurityRules(file.content, lines);
  if (doc.doc === undefined || doc.added.length === 0) return stop("no line could be added to the section", false);
  const keys = doc.added;
  let sha;
  try {
    sha = commitFile(base, file.name, file.mode, doc.doc);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "pr.md"), `${sec.prText(keys, runId)}\n`, { mode: 0o600 });
  } catch (e) {
    const note = releaseAll();
    if (note) say(note);
    throw e;
  }
  // the commit is made: now the one final store change. SECURITY COMMIT is told only when it worked and every committed key is still ours.
  const r = finish(w, a, keys);
  if (!r.ok) {
    const note = releaseAll();
    storeProblem(r.why);
    if (note) say(note);
    return;
  }
  if (r.result.length > 0) return learnSay(`nothing — ${r.result.length} rules were no longer claimed by this run; nothing is pushed`);
  say(`SECURITY COMMIT: ${sha} ${branch}`);
  learnSay(`ready — ${keys.length} lines`);
  notes.forEach((l) => say(l));
}

const commands = { ingest, choose, list, settle, commit, mark };
if (!Object.hasOwn(commands, command)) {
  process.stderr.write("security-learn: unknown command\n");
  process.exit(1);
}
try {
  commands[command]();
} catch (e) {
  learnSay(`error — ${String(e?.stderr || e?.message || "failed").replace(/\s+/g, " ").trim().slice(0, 300)}`);
  process.exitCode = 1;
}
