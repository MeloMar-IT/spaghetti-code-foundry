#!/usr/bin/env node
// What the reliability review of a story found, over all its rounds. Run in a flow step; nothing here reads the network.
//
//   risky-findings.mjs record <run-dir>
//       Adds the findings of the newest review (FACTORY_OUT_RELIABILITY_REVIEW) to reliability-findings.json, once per review
//       (FACTORY_RAN_RELIABILITY_REVIEW says which one it is). Prints the findings of all rounds so far: the next round's prompt
//       holds this text.
//   risky-findings.mjs settle <run-dir>
//       The review approved: records the newest review, prints which findings were fixed and which become a follow-up story,
//       and (when there is one to make) writes reliability-followup.md: the title on line 1, the story text after it.
//   risky-findings.mjs made <run-dir> <address>
//       The follow-up story was made: keeps its address, so there is one follow-up per run.
// A finding is a line that starts with [high], [medium] or [low]; [untouched] after it says the code is not part of the
// behaviour the change adds or changes; [caused by fix] says the fix of an earlier round made it. Only a [high] finding of
// the changed behaviour blocks (see BLOCKING in scripts/build-flows.mjs, which routes on the same rule).
// Every finding has a stable id (F1, F2, …). A later round keeps it when the line holds `(F<n>)` of a known id, or when the words
// are the same; the `(F<n>)` is left out of the stored text. `record` and `settle` also read the coder's last answer
// (FACTORY_OUT_ADDRESS_RELIABILITY): each `DISAGREE F<n>: <reason>` line of a known id is kept on the round it answered.
// A line with [reason wrong] or [question] after its tags is kept as a finding with `reply`; it blocks like any other.
// Exit 2 for bad usage. A problem with the file is printed and never stops the run (exit 0), except for bad usage.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "reliability-findings.json";
const FOLLOWUP = "reliability-followup.md";
const LOOP_STEPS = new Set(["reliability_review", "address_reliability", "fix_chain"]);
const LINE = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[(high|medium|low)\]/i;
const REF = /\(F([1-9]\d{0,3})\)/;
const REF_GLOBAL = /\s*\(F[1-9]\d{0,3}\)/g;
const DISAGREE = /^\s*(?:[-*]\s+)?(?:\*\*)?DISAGREE F([1-9]\d{0,3})(?:\*\*)?:\s*(\S.*)$/;

/** The findings of one review text. */
function parseFindings(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = LINE.exec(line);
    if (!m) continue;
    const severity = m[1].toLowerCase();
    const rest = line.slice(m[0].length);
    const scope = /\[(?:untouched|not changed|unchanged)\]/.test(rest) ? "untouched" : "changed";
    const causedByFix = /\[caused by (?:the )?fix\]/.test(rest);
    const refMatch = REF.exec(line);
    const reply = /\[reason wrong\]/.test(rest) ? "reason wrong" : /\[question\]/.test(rest) ? "question" : undefined;
    const clean = line.trim().replace(/^(?:[-*]\s+|\d+[.)]\s+)/, "").replace(REF_GLOBAL, "").replace(/\s+/g, " ").slice(0, 600);
    const f = { severity, scope, causedByFix, text: clean, blocking: severity === "high" && scope !== "untouched" };
    if (reply) f.reply = reply;
    if (refMatch) f.ref = `F${refMatch[1]}`;
    out.push(f);
  }
  return out;
}

const VALID_ID = /^F[1-9]\d{0,3}$/;
const idNumber = (id) => Number(id.slice(1));

/** Gives every finding a stable id (F1, F2, …): its own, the one it names with (F<n>) if known, the one of the same words, or a new one. */
function assignIds(rounds) {
  let next = 1;
  for (const r of rounds) {
    for (const f of Array.isArray(r?.findings) ? r.findings : []) {
      if (typeof f?.id === "string" && VALID_ID.test(f.id)) next = Math.max(next, idNumber(f.id) + 1);
    }
  }
  const seen = new Set();
  const byKey = new Map();
  for (const r of Array.isArray(rounds) ? rounds : []) {
    if (!r || !Array.isArray(r.findings)) continue;
    const here = new Map();
    for (const f of r.findings) {
      if (!f || typeof f.text !== "string") continue;
      // exact text: key() drops bracketed parts, so `items[0]` and `items[1]` would be one finding
      const k = f.text;
      if (typeof f.id !== "string" || !VALID_ID.test(f.id)) {
        if (typeof f.ref === "string" && seen.has(f.ref)) f.id = f.ref;
        else if (k && byKey.has(k)) f.id = byKey.get(k);
        else if (k && here.has(k)) f.id = here.get(k);
        else f.id = `F${next++}`;
      }
      delete f.ref;
      seen.add(f.id);
      if (k) {
        here.set(k, f.id);
        if (!byKey.has(k)) byKey.set(k, f.id);
      }
    }
  }
}

// the closing bracket is optional in the pattern, so that one left open is read only once; such text stays as it is
const key = (f) => f.text.toLowerCase().replace(/\[[^\]]*(\]?)/g, (found, closed) => (closed ? " " : found)).replace(/[^a-z0-9]+/g, " ").trim();

function load(runDir) {
  try {
    const j = JSON.parse(readFileSync(join(runDir, FILE), "utf8"));
    if (j && Array.isArray(j.rounds)) {
      assignIds(j.rounds);
      return { reviews: Number(j.reviews) || 0, rounds: j.rounds, followup: j.followup };
    }
  } catch {
    /* none yet, or not readable: start again */
  }
  return { reviews: 0, rounds: [] };
}

function save(runDir, state) {
  const file = join(runDir, FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/** Adds the newest review as a round. Returns true when the state changed (the caller saves). */
function add(state, env) {
  const n = Number(env.FACTORY_RAN_RELIABILITY_REVIEW);
  if (!Number.isInteger(n) || n <= state.reviews) return false;
  state.rounds.push({ review: n, findings: parseFindings(env.FACTORY_OUT_RELIABILITY_REVIEW) });
  state.reviews = n;
  assignIds(state.rounds);
  return true;
}

/** The `DISAGREE F<n>: <reason>` lines of the coder's answer: known ids only, the first line of each id. */
function parseDisagree(text, known) {
  const out = [];
  const done = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = DISAGREE.exec(line);
    if (!m) continue;
    const id = `F${m[1]}`;
    if (!known.has(id) || done.has(id)) continue;
    done.add(id);
    out.push({ id, reason: m[2].replace(/\s+/g, " ").trim().slice(0, 300) });
  }
  return out;
}

/** Keeps the coder's answer to the newest review, once. Returns true when the state changed. */
function answer(state, env) {
  // The coder's answer is the one of address_reliability (a recheck loop) or of fix_findings (the one fix pass), whichever ran later.
  const fromRecheck = Number(env.FACTORY_RAN_ADDRESS_RELIABILITY) || 0;
  const fromList = Number(env.FACTORY_RAN_FIX_FINDINGS) || 0;
  const n = Math.max(fromRecheck, fromList) || Number.NaN;
  const said = fromList > fromRecheck ? env.FACTORY_OUT_FIX_FINDINGS : env.FACTORY_OUT_ADDRESS_RELIABILITY;
  const last = state.rounds.at(-1);
  if (!last || !Number.isInteger(n) || n <= Number(last.review) || last.answered !== undefined) return false;
  const known = new Set();
  for (const r of state.rounds) for (const f of Array.isArray(r.findings) ? r.findings : []) if (f?.id) known.add(f.id);
  last.answered = n;
  last.disagree = parseDisagree(said, known);
  return true;
}

function ledger(state) {
  if (!state.rounds.length) return "";
  const lines = ["EARLIER FINDINGS OF THE RELIABILITY REVIEW (round 1 first):"];
  state.rounds.forEach((r, i) => {
    lines.push(`Round ${i + 1}:`);
    if (!r.findings.length) lines.push("- (no findings)");
    for (const f of r.findings) lines.push(`- ${f.id}: ${f.text}${f.blocking ? "  <- blocks" : "  <- does not block"}`);
  });
  const disagreed = [];
  state.rounds.forEach((r, i) => {
    for (const d of Array.isArray(r.disagree) ? r.disagree : []) disagreed.push(`- ${d.id} (after round ${i + 1}): ${d.reason}`);
  });
  if (disagreed.length) lines.push("", "THE CODER DISAGREES WITH (it did not fix these, and says why):", ...disagreed);
  return lines.join("\n");
}

/** Which findings were fixed (they blocked, and the review approved later) and which go to a follow-up story. */
function split(state) {
  const fixed = new Map();
  const later = new Map();
  state.rounds.forEach((r, i) => {
    for (const f of r.findings) {
      const k = f.id ?? key(f);
      if (!key(f)) continue;
      (f.blocking ? fixed : later).set(k, { ...f, round: i + 1 });
    }
  });
  for (const k of fixed.keys()) later.delete(k);
  return { fixed: [...fixed.values()], followUp: [...later.values()] };
}

function loopCost(runDir) {
  try {
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    let total = 0;
    let seen = false;
    for (const h of Array.isArray(run.history) ? run.history : []) {
      if (!LOOP_STEPS.has(h?.id) || typeof h.costUsd !== "number") continue;
      total += h.costUsd + (typeof h.earlierCostUsd === "number" ? h.earlierCostUsd : 0);
      seen = true;
    }
    return seen ? total : undefined;
  } catch {
    return undefined;
  }
}

const render = (f) => `- **${f.severity}**, ${f.scope === "untouched" ? "code the change did not touch" : "changed behaviour"}${f.causedByFix ? ", caused by a fix" : ""} (round ${f.round}): ${f.text.replace(/^\[[^\]]*\]\s*(?:\[[^\]]*\]\s*)*/, "")}`;

function followupText(state, env) {
  const { followUp } = split(state);
  if (!followUp.length) return undefined;
  const issue = /^[1-9]\d{0,14}$/.test(env.FACTORY_VAR_ISSUE ?? "") ? ` of #${env.FACTORY_VAR_ISSUE}` : "";
  return [
    `Follow-up: findings of the reliability review${issue}`,
    `The reliability review of the story${issue} found these points. They did not block the story (they are not a high finding in the`,
    "behaviour the change adds or changes), so they were not fixed there. Check each one, and fix what is real.",
    "",
    ...followUp.map(render),
  ].join("\n");
}

const [command, runDir, arg, ...rest] = process.argv.slice(2);
if (!["record", "settle", "made"].includes(command) || !runDir || rest.length || (command === "made") !== (arg !== undefined)) {
  process.stderr.write("usage: risky-findings.mjs record <run-dir> | settle <run-dir> | made <run-dir> <address>\n");
  process.exit(2);
}
try {
  const state = load(runDir);
  if (command === "made") {
    state.followup = arg;
    save(runDir, state);
    rmSync(join(runDir, FOLLOWUP), { force: true });
  } else if (command === "record") {
    if ([answer(state, process.env), add(state, process.env)].some(Boolean)) save(runDir, state);
    const text = ledger(state);
    if (text) console.log(text);
  } else {
    if ([answer(state, process.env), add(state, process.env)].some(Boolean)) save(runDir, state);
    const { fixed, followUp } = split(state);
    if (state.rounds.length) {
      const cost = loopCost(runDir);
      console.log(
        `RELIABILITY_FINDINGS: ${fixed.length} fixed, ${followUp.length} to a follow-up story, ${state.rounds.length} review round(s)` +
          (cost === undefined ? "" : `, the review loop cost $${cost.toFixed(2)}`),
      );
      if (state.followup) console.log(`FOLLOW_UP_STORY: ${state.followup}`);
      else {
        const text = followupText(state, process.env);
        if (text) writeFileSync(join(runDir, FOLLOWUP), text + "\n");
        else if (existsSync(join(runDir, FOLLOWUP))) rmSync(join(runDir, FOLLOWUP), { force: true });
      }
    }
  }
} catch (e) {
  console.log(`reliability findings: not recorded (${e instanceof Error ? e.message : "error"})`);
  // record stops the story's pass: the findings list must not go on without the ledger (#1755). settle keeps its old exit.
  if (command === "record") process.exitCode = 1;
}
