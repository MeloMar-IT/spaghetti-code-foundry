#!/usr/bin/env node
// The security review of a story (#1718): when it runs, what its rounds found, and what is left open. Run in the steps of
// blocks/security-review.yaml; nothing here reads the network. Everything is kept in <run-dir>/security-review.json.
//
//   security-review.mjs gate <run-dir>
//       Run in the top folder of the repository. Decides if the review runs: yes when the plan's "## Security" section names a
//       risk, or a file changed since the story base starts with a prefix of `security_paths` in .claude-factory/config.yaml
//       (the union of the config at the base, at HEAD and in the working tree), or the paths cannot be checked.
//       The last line is `SECURITY: review — <why>` or `SECURITY: skip — <why>`.
//   security-review.mjs record <run-dir>
//       Adds the newest review (FACTORY_OUT_SECURITY_REVIEW, FACTORY_RAN_SECURITY_REVIEW says which one) once, prints the findings
//       of all rounds, and ends with `NEXT: address_security`, or `NEXT: settle` after MAX_ROUNDS reviews or on any error.
//   security-review.mjs settle <run-dir>
//       Says how the review ended (skipped, approved, not approved, result missing) and writes security-review.md (for the
//       issue report) and security-open.txt (lines for the commit message), or removes them.
// Review output, plan text and the config are untrusted: only fixed texts, the fixed risk labels and safe path prefixes are
// printed, and file names are escaped onto one line. Nothing here fails a step: any problem is printed, and the exit code is 0
// (2 for bad usage).
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlanSecurity } from "./plan-security.mjs";

export const MAX_ROUNDS = 3;
/** Lines `Security finding (open …)` in the commit message. */
export const OPEN_LIMIT = 20;
/** Findings kept per round. */
export const REPORT_LIMIT = 200;
const STATE = "security-review.json";
const REPORT = "security-review.md";
const OPEN = "security-open.txt";
const MAX_PATHS = 100;
const MAX_FILE = 16 * 1024 * 1024;
const MARKER = /^<!-- (?:claude-factory|spaghetti-code-foundry) run=[\w-]+ plan -->$/;
// Copied from tools/risky-findings.mjs: a finding is a line that starts with [high], [medium] or [low].
const LINE = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[(high|medium|low)\]/i;
const NO_VERDICT = "review gave no clear verdict";
const CONFIG = ".claude-factory/config.yaml";

const escaped = (text) => JSON.stringify(String(text)).slice(1, -1);

/** The `security_paths` prefixes of a parsed config; [] without a document or the key. Throws Error with fixed texts. */
export function parseSecurityPaths(doc, isSafe) {
  if (doc === null || doc === undefined) return [];
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error("(file) is not a list of settings");
  if (!Object.hasOwn(doc, "security_paths")) return [];
  const list = doc.security_paths;
  if (!Array.isArray(list)) throw new Error("security_paths is not a list of paths");
  if (list.length > MAX_PATHS) throw new Error("security_paths is too long");
  list.forEach((p, i) => {
    if (typeof p !== "string" || p.length > 200 || !isSafe(p)) throw new Error(`security_paths[${i}] is not a safe path`);
  });
  return [...new Set(list)];
}

/**
 * The text of a regular file of at most MAX_FILE bytes: { text }, { absent: true } when there is no such file, or
 * { broken: true } when it is there but cannot be read (a link, a folder, too big, an error).
 */
function readRegular(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE) return { broken: true };
    return { text: readFileSync(path, "utf8") };
  } catch (e) {
    return e?.code === "ENOENT" ? { absent: true } : { broken: true };
  }
}

/**
 * The plan text: the risk_gate output, else the newest plan comment of the Foundry in the run's issue files.
 * { text } when there is a plan, {} when there is none, { broken: true } when the files are there but cannot be checked
 * (the review then runs: a plan that cannot be read is never taken for a plan without a risk).
 */
export function planText(runDir, env) {
  const given = env.FACTORY_OUT_RISK_GATE;
  if (typeof given === "string" && given.trim()) return { text: given };
  const comments = readRegular(join(runDir, "issue-comments.jsonl"));
  if (comments.absent) return {};
  const idsFile = readRegular(join(runDir, "issue-foundry-comments.json"));
  if (comments.broken || idsFile.broken) return { broken: true };
  // no list of the Foundry's own comments: none of them is a plan of the Foundry
  if (idsFile.absent) return {};
  let ids;
  try {
    const v = JSON.parse(idsFile.text);
    if (!Array.isArray(v)) return { broken: true };
    if (!v.every((x) => Number.isSafeInteger(x))) return { broken: true };
    ids = new Set(v);
  } catch {
    return { broken: true };
  }
  let found;
  for (const line of comments.text.split("\n")) {
    if (!line.trim()) continue;
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      return { broken: true };
    }
    if (!c || typeof c !== "object" || typeof c.id !== "number") return { broken: true };
    if (!ids.has(c.id)) continue;
    // a comment of the Foundry that has no text is a plan that cannot be read
    if (typeof c.body !== "string") return { broken: true };
    const last = c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
    if (last !== undefined && MARKER.test(last)) found = c.body;
  }
  return found === undefined ? {} : { text: found };
}

/** Whether a file is under one of the prefixes. */
const under = (file, prefix) => file.startsWith(prefix);

/** The security paths of the story: { status: none | untouched | touched | cannot-check, notes, touched: [{ prefix, files }] }. */
export async function checkSecurityPaths(cwd, env) {
  const notes = [];
  const cannot = (note) => ({ status: "cannot-check", notes: [...notes, note], touched: [] });
  let lib;
  let yaml;
  try {
    lib = await import("../dist/engine/risky-paths.js");
    yaml = await import("yaml");
  } catch {
    return cannot("the Foundry is not built, so the paths cannot be read");
  }
  const prefixesOf = (config, where) => {
    try {
      if ("error" in config) throw new Error(config.error);
      if (config.text === undefined) return [];
      let doc;
      try {
        doc = yaml.parse(config.text, { logLevel: "error" });
      } catch {
        throw new Error("(file) is not valid YAML");
      }
      return parseSecurityPaths(doc, (p) => lib.safePath(p, true));
    } catch (e) {
      notes.push(`${CONFIG} ${where}: ${e instanceof Error ? e.message : "cannot be read"}`);
      return undefined;
    }
  };
  const working = prefixesOf(lib.workingConfig(cwd), "in the working tree");
  const git = lib.riskyGit(cwd);
  const top = git(["rev-parse", "--show-prefix"]);
  if (top.status !== 0 || top.stdout.toString("utf8").trim()) return cannot("this folder is not the top of a git repository");
  const headRun = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (headRun.status !== 0) return cannot("HEAD cannot be read");
  const head = prefixesOf(lib.configAt(git, headRun.stdout.toString("utf8").trim()), "at HEAD");
  if (!head) return cannot("the config at HEAD is not valid");
  const base = lib.storyBase(git, env.FACTORY_VAR_DEVELOP_BRANCH);
  if (!base) {
    if (head.length || working?.length || !working) return cannot("no merge base with a develop, main or default branch");
    return { status: "none", notes: ["no merge base with a develop, main or default branch; no security paths are configured"], touched: [] };
  }
  const atBase = prefixesOf(lib.configAt(git, base), "at the story base");
  if (!atBase) return cannot("the config at the story base is not valid");
  const prefixes = [...new Set([...atBase, ...head, ...(working ?? [])])];
  if (!prefixes.length) return working ? { status: "none", notes, touched: [] } : cannot("the config in the working tree is not valid");
  const changed = lib.changedFiles(git, base);
  if (!changed) return cannot("the changed files cannot be read");
  const touched = prefixes.map((prefix) => ({ prefix, files: changed.filter((f) => under(f, prefix)) })).filter((t) => t.files.length > 0);
  if (touched.length) return { status: "touched", notes, touched };
  return working ? { status: "untouched", notes, touched: [] } : cannot("the config in the working tree is not valid");
}

const TOUCHED_LISTED = 10;

/** Whether the review runs, with the reasons (fixed texts only) and the one-line `why`. */
export function decide(plan, paths, planBroken = false) {
  const reasons = [];
  const triggers = [];
  if (planBroken) {
    reasons.push("the plan could not be read, so the review runs");
    triggers.push("the plan could not be read");
  } else if (!plan) reasons.push("no plan was found, so the plan names no risk");
  else if (plan.state === "risks") {
    const text = `the plan names security risks: ${plan.risks.join(", ")}`;
    reasons.push(text);
    triggers.push(text);
  } else if (plan.state === "none") reasons.push("the plan's security section says none");
  else if (plan.state === "empty") reasons.push("the plan's security section names no risk");
  else reasons.push("the plan has no security section");

  for (const note of paths.notes) reasons.push(`security paths: ${note}`);
  if (paths.status === "touched") {
    const shown = paths.touched.slice(0, TOUCHED_LISTED);
    const more = paths.touched.length - shown.length;
    reasons.push(
      `the change touches security paths: ${shown.map((t) => `${t.prefix} (${t.files.length} changed file(s), for example ${escaped(t.files[0])})`).join("; ")}${more > 0 ? ` and ${more} more` : ""}`,
    );
    triggers.push(`the change touches security paths: ${shown.map((t) => t.prefix).join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
  } else if (paths.status === "untouched") reasons.push("the change touches no path in security_paths");
  else if (paths.status === "none") reasons.push("the repository marks no security paths");
  else {
    reasons.push("the security paths could not be checked, so the review runs");
    triggers.push("the security paths could not be checked");
  }
  if (triggers.length) return { review: true, reasons, why: triggers.join("; ") };
  return { review: false, reasons, why: "the plan names no security risk and the change touches no security path" };
}

const blocks = (f) => f.severity === "high" || f.severity === "medium";
const tagsOf = (text) => text.replace(/^(?:\*\*)?(?:\[[^\]]*\] ?)+/, "");

/**
 * The findings of one review text: { severity, text }, each once. At most REPORT_LIMIT are kept, but a [high] or [medium]
 * finding is never left out (the limit only cuts [low] ones; `more` says how many). `blocking` is true when any finding of
 * the whole text, kept or not, is [high] or [medium].
 */
export function parseFindings(text) {
  const all = [];
  const seen = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = LINE.exec(line);
    if (!m) continue;
    const clean = line
      .trim()
      .replace(/^(?:[-*]\s+|\d+[.)]\s+)/, "")
      // control characters (written as escapes) and a comment opener never reach the report
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/g, " ")
      .replaceAll("<!--", "&lt;!--")
      .slice(0, 300);
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    all.push({ severity: m[1].toLowerCase(), text: clean });
  }
  const blocking = all.some(blocks);
  const room = Math.max(0, REPORT_LIMIT - all.filter(blocks).length);
  let lows = 0;
  let more = 0;
  const findings = all.filter((f) => {
    if (blocks(f)) return true;
    lows += 1;
    if (lows <= room) return true;
    more += 1;
    return false;
  });
  return { findings, more, blocking };
}

/** The last VERDICT line of a review text is APPROVE, and no finding blocks. */
function approves(text, blocking) {
  const last = String(text ?? "").split("\n").filter((l) => l.startsWith("VERDICT:")).at(-1);
  return last !== undefined && /^VERDICT: APPROVE\s*$/.test(last) && !blocking;
}

function load(runDir) {
  const j = JSON.parse(readFileSync(join(runDir, STATE), "utf8"));
  if (!j || typeof j !== "object" || j.version !== 1 || !Array.isArray(j.rounds) || !j.gate || typeof j.gate.review !== "boolean") throw new Error("the state is not valid");
  return { gate: j.gate, reviews: Number(j.reviews) || 0, rounds: j.rounds };
}

function save(runDir, state) {
  const file = join(runDir, STATE);
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, ...state }, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/** Adds the newest review once. */
function add(runDir, state, env) {
  const n = Number.parseInt(env.FACTORY_RAN_SECURITY_REVIEW ?? "", 10);
  if (!Number.isInteger(n) || n <= state.reviews) return;
  const text = env.FACTORY_OUT_SECURITY_REVIEW ?? "";
  const { findings, more, blocking } = parseFindings(text);
  state.rounds.push({ review: n, approved: approves(text, blocking), findings, more });
  state.reviews = n;
  save(runDir, state);
}

function ledger(state) {
  const lines = ["EARLIER FINDINGS OF THE SECURITY REVIEW (round 1 first):"];
  state.rounds.forEach((r, i) => {
    lines.push(`Round ${i + 1}:`);
    if (!r.findings.length) lines.push("- (no findings)");
    for (const f of r.findings) lines.push(`- ${f.text}`);
  });
  return lines.join("\n");
}

const issueOf = (env) => (/^[1-9]\d{0,14}$/.test(env.FACTORY_VAR_ISSUE ?? "") ? `, #${env.FACTORY_VAR_ISSUE}` : "");
const prefixOf = (env) => `Security finding (open${issueOf(env)}): `;

async function gate(runDir, env) {
  const say = console.log;
  const plan = planText(runDir, env);
  // The state of an earlier pass goes first: if the new state cannot be written, settle finds none and says so, and never
  // reads the old "skipped" or the old rounds as the result of this pass.
  rmSync(join(runDir, STATE), { force: true });
  let paths;
  try {
    paths = await checkSecurityPaths(process.cwd(), env);
  } catch {
    paths = { status: "cannot-check", notes: ["the check stopped with an error"], touched: [] };
  }
  const d = decide(plan.text === undefined ? undefined : parsePlanSecurity(plan.text), paths, plan.broken === true);
  rmSync(join(runDir, REPORT), { force: true });
  rmSync(join(runDir, OPEN), { force: true });
  // No fallback: a gate that cannot write its state throws, main ends with exit 1, and the step fails the run.
  save(runDir, { gate: { review: d.review, why: d.why, reasons: d.reasons }, reviews: 0, rounds: [] });
  for (const r of d.reasons) say(`security review: ${r}`);
  say(`SECURITY: ${d.review ? "review" : "skip"} \u2014 ${d.why}`);
}

function record(runDir, env) {
  try {
    const state = load(runDir);
    add(runDir, state, env);
    console.log(ledger(state));
    if (state.rounds.length >= MAX_ROUNDS) {
      console.log(`security review: ${MAX_ROUNDS} reviews are the most; the loop ends here`);
      console.log("NEXT: settle");
    } else console.log("NEXT: address_security");
  } catch (e) {
    console.log(`security review: the findings could not be recorded (${e?.code ?? "error"})`);
    console.log("NEXT: settle");
  }
}

function settle(runDir, env) {
  // Both files are written to temporary names first and renamed together. On any error neither stays (a report without its
  // commit lines, or the other way round, never ships), and the error goes up: settle then fails the step.
  const files = (report, open) => {
    const parts = [[REPORT, report], [OPEN, open]];
    const target = (name) => join(runDir, name);
    try {
      for (const [name, text] of parts) if (text !== undefined) writeFileSync(`${target(name)}.tmp`, text);
      for (const [name, text] of parts) if (text === undefined) rmSync(target(name), { force: true });
      for (const [name, text] of parts) if (text !== undefined) renameSync(`${target(name)}.tmp`, target(name));
    } catch (e) {
      for (const [name] of parts) {
        for (const path of [target(name), `${target(name)}.tmp`]) {
          try {
            rmSync(path, { force: true });
          } catch {
            /* nothing more can be done here; the step fails */
          }
        }
      }
      throw e;
    }
  };
  const lost = (why) => {
    console.log(`SECURITY_REVIEW: ${why}`);
    files(`### Security review\n\n- the security review result could not be recorded; see the run log\n`, `${prefixOf(env)}the security review result could not be recorded\n`);
  };
  let state;
  try {
    state = load(runDir);
    if (state.gate.review) add(runDir, state, env);
  } catch {
    return lost("the review result could not be read");
  }
  if (!state.gate.review) {
    files(undefined, undefined);
    return console.log(`SECURITY_REVIEW: skipped \u2014 ${state.gate.why}`);
  }
  const last = state.rounds.at(-1);
  if (!last) return lost("the review ran, but no review round was recorded");
  const n = state.rounds.length;
  const approved = last.approved === true;
  const found = last.findings;
  const entries = found.length || approved ? found : [{ severity: "", text: NO_VERDICT }];
  const why = Array.isArray(state.gate.reasons) ? state.gate.reasons.filter((r) => typeof r === "string").join("; ") : "";
  const render = (f) => `- **${f.severity || "unclear"}**: ${tagsOf(f.text)}`;
  const head = ["### Security review", "", `Why: ${why}.`, ""];
  const lines = [];
  if (approved && !found.length) lines.push(`- ${n} round(s); approved, nothing left open.`);
  else {
    lines.push(approved ? `Approved after ${n} round(s); these low findings are left open (not fixed in this story):` : `Not approved after ${n} round(s) (not fixed in this story):`);
    lines.push(...entries.map(render));
    if (last.more > 0) lines.push(`- … ${last.more} more finding(s) were left out of this list`);
  }
  const prefix = prefixOf(env);
  const commit = entries.map((f) => (f.severity ? `${prefix}[${f.severity}] ${tagsOf(f.text)}` : `${prefix}${f.text} after ${n} round(s)`));
  const shown = commit.slice(0, OPEN_LIMIT);
  if (commit.length > OPEN_LIMIT) shown.push(`\u2026 ${commit.length - OPEN_LIMIT} more \u2014 see the story report`);
  files([...head, ...lines].join("\n") + "\n", entries.length ? shown.join("\n") + "\n" : undefined);
  if (approved && !found.length) console.log(`SECURITY_REVIEW: approved after ${n} round(s), nothing left open`);
  else if (approved) console.log(`SECURITY_REVIEW: approved after ${n} round(s); ${found.length} low finding(s) left open \u2014 listed in the issue report and the commit message`);
  else console.log(`SECURITY_REVIEW: not approved after ${n} round(s); ${entries.length} finding(s) left open \u2014 listed in the issue report and the commit message`);
  for (const f of entries) console.log(`SECURITY_OPEN: ${f.text}`);
}

async function main() {
  const [command, runDir, ...rest] = process.argv.slice(2);
  if (!["gate", "record", "settle"].includes(command) || !runDir || rest.length) {
    process.stderr.write("usage: security-review.mjs gate <run-dir> | record <run-dir> | settle <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  try {
    if (command === "gate") await gate(runDir, process.env);
    else if (command === "record") record(runDir, process.env);
    else settle(runDir, process.env);
  } catch (e) {
    console.log(`security review: ${command} stopped with an error (${e?.code ?? "error"})`);
    if (command === "record") console.log("NEXT: settle");
    // The state or the result could not be kept: the story must not go on with an old state or a commit that lacks the findings.
    if (command === "gate" || command === "settle") process.exitCode = 1;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) await main();
