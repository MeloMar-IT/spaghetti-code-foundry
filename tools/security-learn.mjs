#!/usr/bin/env node
// The git and file work of the security rules learned from repeated scanner findings (#1719). The decisions are in dist/security-learn.js.
// A host tool: it reads and writes the store <data folder>/security-rules.json, which a container does not have. No remote access:
// the flow's shell steps fetch, push and open the pull request.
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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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
  if (!isHost()) return "host steps needed";
  if (sec.securityBranch(runId) === undefined) return "the run id cannot be a branch name";
  return undefined;
}
const skipped = () => {
  const why = refusal();
  if (why) learnSay(`skip — ${why}`);
  return why !== undefined;
};
const storeProblem = (why) => learnSay(`nothing — the store of the counted rules ${why === "locked" ? "is in use" : why === "broken" ? "cannot be read; it is left alone" : "cannot be written"}`);

function runStatus(folder) {
  try {
    return String(JSON.parse(read(join(folder, "run.json")))?.status ?? "");
  } catch {
    return "";
  }
}

/** Every run of the runs folder, in name order (the names begin with the time), except the ones ingested and this run. No run is left out. */
function* runEntries(ingested) {
  const runsDir = dirname(runDir);
  let names = [];
  try {
    names = readdirSync(runsDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return;
  }
  for (const name of names) {
    if (name === basename(runDir) || ingested.has(name)) continue;
    const folder = join(runsDir, name);
    const status = runStatus(folder);
    // the findings of a run that is still going are read by a later release
    yield { runId: name, status, findings: sec.isFinishedStatus(status) ? read(join(folder, "security-learn", sec.FINDINGS_FILE)) : "" };
  }
}

/** The runs to count, read before the store lock is taken: the lock is held only while the store is written. */
function collectEntries() {
  const s = sec.readStoreFile(storeFile());
  return [...runEntries(new Set(s === "broken" ? [] : s.ingested))];
}

function ingest() {
  if (skipped()) return;
  const entries = collectEntries();
  const r = sec.updateStoreFile(storeFile(), (s) => {
    const x = sec.ingestEntries(s, entries, now());
    return { store: x.store, result: x.counted };
  });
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

const update = (change) => sec.updateStoreFile(storeFile(), (s) => ({ store: change(s), result: undefined }));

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
    update((s) => sec.releaseClaims(s, repo(), runId));
    return learnSay("nothing — there is no answer of Claude");
  }
  if (w.dropped.length > 0) update((s) => sec.recordTries(s, repo(), runId, w.dropped));
  if (w.items.length === 0) return say(`SECURITY LEARN: nothing — no line passed the checks\n${w.notes.join("\n")}`.trimEnd());
  handOver(`SECURITY LEARN: check — ${w.items.length} lines`, w.notes, sec.checkData(w.items));
}

function firstVisit() {
  const base = ok("rev-parse", "--verify", "-q", `refs/remotes/origin/${develop()}^{commit}`) ? git("rev-parse", `refs/remotes/origin/${develop()}`) : "";
  const file = instructionsAt(base);
  if (file.why) return learnSay(`nothing — ${file.why}`);
  const section = sectionOf(file.content);
  if (section.why) return learnSay(`nothing — ${section.why}`);
  const threshold = sec.learnThreshold(env.FACTORY_VAR_SECURITY_LEARN_STORIES);
  const entries = collectEntries();
  const r = sec.updateStoreFile(storeFile(), (s) => {
    const c = sec.claimDue(sec.ingestEntries(s, entries, now()).store, repo(), threshold, section.keys, runId, now());
    return { store: c.store, result: c.claimed };
  });
  if (!r.ok) return storeProblem(r.why);
  if (r.result.length === 0) return learnSay(`nothing — no rule was seen in ${threshold} stories yet`);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, sec.CANDIDATES_FILE), sec.candidatesContent(runId, repo(), r.result), { mode: 0o600 });
  handOver(`SECURITY LEARN: write — ${r.result.length} rules`, [], sec.writeData(r.result));
}

function list() {
  if (skipped()) return;
  const s = sec.readStoreFile(storeFile());
  if (s === "broken") return storeProblem("broken");
  const branches = sec.pendingBranches(s, repo());
  if (branches.length === 0) return learnSay("nothing — no proposal waits");
  const keys = Object.entries(s.repos[repo()]?.rules ?? {}).filter(([, r]) => r.branch !== undefined && (r.state === "claimed" || r.state === "pushed")).map(([k]) => k);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "pr.md"), `${sec.prText(keys, runId)}\n`, { mode: 0o600 });
  for (const b of branches) say(`SECURITY BRANCH: ${b}`);
}

function settle() {
  if (skipped()) return;
  if (!BRANCH_FORM.test(a1 ?? "") || (a2 !== "0" && a2 !== "1")) throw new Error("the branch or the answer of the remote is not plain");
  const url = /^https:\/\/[\w./#?=&%-]{1,280}$/.test(a3 ?? "") ? a3 : undefined;
  const r = sec.updateStoreFile(storeFile(), (s) => {
    const x = sec.reconcileBranch(s, repo(), a1, { branchExists: a2 === "1", prUrl: url }, Date.now());
    return { store: x.store, result: x.action };
  });
  if (!r.ok) return storeProblem(r.why);
  learnSay(`${r.result} — ${a1}${url ? ` ${url}` : ""}`);
}

function mark() {
  if (skipped()) return;
  const branch = sec.securityBranch(runId);
  const r =
    a1 === "pushed"
      ? update((s) => sec.setPushed(s, repo(), runId))
      : a1 === "done" && /^https:\/\/[\w./#?=&%-]{1,280}$/.test(a2 ?? "")
        ? update((s) => sec.setDone(s, repo(), branch, a2))
        : undefined;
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
  const give = (keys) => update((s) => (a.fresh ? sec.recordTries(s, repo(), runId, keys) : sec.releaseClaims(s, repo(), runId, keys)));
  if (refusedKeys.length > 0) give(refusedKeys);
  if (!w.fresh || a.accepted.length === 0) {
    update((s) => sec.releaseClaims(s, repo(), runId));
    learnSay("nothing — no line was approved");
    return notes.forEach((l) => say(l));
  }
  const base = git("rev-parse", a1);
  const file = instructionsAt(base);
  const section = file.why ? file : sectionOf(file.content);
  if (section.why) {
    update((s) => sec.releaseClaims(s, repo(), runId));
    return learnSay(`nothing — ${section.why}`);
  }
  // the lines that are still this run's claims and not in the section on the fresh base
  let still = [];
  const r = sec.updateStoreFile(storeFile(), (s) => {
    const mine = new Set(Object.entries(s.repos[repo()]?.rules ?? {}).filter(([, x]) => x.state === "claimed" && x.run === runId).map(([k]) => k));
    still = a.accepted.filter((x) => mine.has(x.rule.key) && !section.keys.has(x.rule.key));
    return { store: sec.releaseClaims(s, repo(), runId, a.accepted.filter((x) => !still.includes(x)).map((x) => x.rule.key)), result: undefined };
  });
  if (!r.ok) return storeProblem(r.why);
  const lines = still.map((x) => ({ key: x.rule.key, text: x.line, stories: x.rule.stories }));
  const doc = sec.withSecurityRules(file.content, lines);
  if (doc.doc === undefined || doc.added.length === 0) {
    update((s) => sec.releaseClaims(s, repo(), runId));
    return learnSay("nothing — no line could be added to the section");
  }
  try {
    const sha = commitFile(base, file.name, file.mode, doc.doc);
    const keys = doc.added;
    update((s) => sec.releaseClaims(s, repo(), runId, still.map((x) => x.rule.key).filter((k) => !keys.includes(k))));
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "pr.md"), `${sec.prText(keys, runId)}\n`, { mode: 0o600 });
    say(`SECURITY COMMIT: ${sha} ${branch}`);
    learnSay(`ready — ${keys.length} lines`);
    notes.forEach((l) => say(l));
  } catch (e) {
    update((s) => sec.releaseClaims(s, repo(), runId));
    throw e;
  }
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
