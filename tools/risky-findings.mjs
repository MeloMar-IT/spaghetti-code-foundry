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
// Exit 2 for bad usage. A problem with the file is printed and never stops the run (exit 0), except for bad usage.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "reliability-findings.json";
const FOLLOWUP = "reliability-followup.md";
const LOOP_STEPS = new Set(["reliability_review", "address_reliability", "fix_chain"]);
const LINE = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[(high|medium|low)\]/i;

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
    const clean = line.trim().replace(/^(?:[-*]\s+|\d+[.)]\s+)/, "").replace(/\s+/g, " ").slice(0, 600);
    out.push({ severity, scope, causedByFix, text: clean, blocking: severity === "high" && scope !== "untouched" });
  }
  return out;
}

// the closing bracket is optional in the pattern, so that one left open is read only once; such text stays as it is
const key = (f) => f.text.toLowerCase().replace(/\[[^\]]*(\]?)/g, (found, closed) => (closed ? " " : found)).replace(/[^a-z0-9]+/g, " ").trim();

function load(runDir) {
  try {
    const j = JSON.parse(readFileSync(join(runDir, FILE), "utf8"));
    if (j && Array.isArray(j.rounds)) return { reviews: Number(j.reviews) || 0, rounds: j.rounds, followup: j.followup };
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

function add(runDir, state, env) {
  const n = Number(env.FACTORY_RAN_RELIABILITY_REVIEW);
  if (!Number.isInteger(n) || n <= state.reviews) return false;
  state.rounds.push({ review: n, findings: parseFindings(env.FACTORY_OUT_RELIABILITY_REVIEW) });
  state.reviews = n;
  save(runDir, state);
  return true;
}

function ledger(state) {
  if (!state.rounds.length) return "";
  const lines = ["EARLIER FINDINGS OF THE RELIABILITY REVIEW (round 1 first):"];
  state.rounds.forEach((r, i) => {
    lines.push(`Round ${i + 1}:`);
    if (!r.findings.length) lines.push("- (no findings)");
    for (const f of r.findings) lines.push(`- ${f.text}${f.blocking ? "  <- blocks" : "  <- does not block"}`);
  });
  return lines.join("\n");
}

/** Which findings were fixed (they blocked, and the review approved later) and which go to a follow-up story. */
function split(state) {
  const fixed = new Map();
  const later = new Map();
  state.rounds.forEach((r, i) => {
    for (const f of r.findings) {
      const k = key(f);
      if (!k) continue;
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
    add(runDir, state, process.env);
    const text = ledger(state);
    if (text) console.log(text);
  } else {
    add(runDir, state, process.env);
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
}
