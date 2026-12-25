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
//   risky-findings.mjs gate <run-dir>
//       Records the newest review like `record`, then decides whether the owner is asked. A blocking finding of the newest round is
//       asked when the coder disagreed with it in an earlier round, it was not asked before, and it is not [reason wrong] after only
//       one disagreement. The question is written to the file (key `question`, posted:false) before anything is posted.
//       Prints `QUESTION: ask <qid>` or `QUESTION: none`.
//   risky-findings.mjs posted <run-dir>     (stdin: gh's JSON with comments)
//       Exit 0 when a comment the Foundry wrote ends with the marker line of the pending question, 1 when none does, 2 for bad input.
//   risky-findings.mjs comment <run-dir>    prints the comment of the pending question, without its first line (the step adds
//       FACTORY_FIRST_QUESTIONS in front); exit 2 when there is none.
//   risky-findings.mjs asked <run-dir>      the comment is on the issue: the question is marked posted, its ids are kept in `asked`,
//       then the marker file reliability-asked is written. Safe to run twice.
//   risky-findings.mjs reread <run-dir>     (stdin: gh's JSON with comments) keeps the owner's answer in `answered` (the comments after the
//       question's own that are not the Foundry's other comments, whole, and the watcher's own /defaults; none: the question stays
//       open; over 60000 characters it is refused), closes the question, removes
//       reliability-asked and prints every answer so far. A failure leaves the question open. Safe to run twice.
// Exit 2 for bad usage. For record, settle and made, a problem with the file is printed and never stops the run (exit 0). The commands
// gate, posted, comment, asked and reread exit 1 when the file cannot be read or written (an unreadable or malformed record is never
// read as an empty one), because they decide what is asked and posted.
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

const QID = /^r[1-9]\d{0,8}(?:-F[1-9]\d{0,3})+$/;
const MARKER_FILE = "reliability-asked";
// The owner's answer is kept whole: an answer longer than this is refused (the question stays open), never cut.
const MAX_ANSWER_TOTAL = 60000;
// The question blocks of one comment. A finding that does not fit waits for the next question (it is not marked asked).
const MAX_QUESTIONS_TEXT = 40000;
const isId = (x) => typeof x === "string" && VALID_ID.test(x);
const isText = (x) => typeof x === "string";

/** The pending question as stored, or undefined when it is malformed. */
function cleanQuestion(q) {
  if (!q || typeof q !== "object" || !QID.test(q.id ?? "") || !Number.isInteger(q.review) || typeof q.posted !== "boolean") return undefined;
  if (!Array.isArray(q.findings) || !q.findings.length) return undefined;
  const findings = [];
  for (const f of q.findings) {
    if (!f || !isId(f.id) || !isText(f.text) || !Array.isArray(f.reasons)) return undefined;
    const reasons = [];
    for (const r of f.reasons) {
      if (!r || !Number.isInteger(r.round) || !isText(r.reason)) return undefined;
      reasons.push({ round: r.round, reason: r.reason });
    }
    findings.push({ id: f.id, text: f.text, reasons });
  }
  return { id: q.id, review: q.review, findings, posted: q.posted };
}

/** The answered questions as stored, or undefined when malformed. */
function cleanAnswered(list) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const a of list) {
    if (!a || !QID.test(a.id ?? "") || !isText(a.answer) || !Array.isArray(a.findings)) return undefined;
    const findings = [];
    for (const f of a.findings) {
      if (!f || !isId(f.id) || !isText(f.text)) return undefined;
      findings.push({ id: f.id, text: f.text });
    }
    out.push({ id: a.id, findings, answer: a.answer });
  }
  return out;
}

/**
 * The stored state. Lenient (record, settle, made): a missing or unreadable file starts again, a malformed new field is dropped.
 * Strict (gate, posted, comment, asked, reread): only a missing file starts again; an unreadable or malformed one throws, so what
 * was asked and what is pending is never forgotten.
 */
function load(runDir, strict = false) {
  const bad = (what) => new Error(`${FILE} is not usable (${what}); it is kept as it is`);
  let j;
  try {
    j = JSON.parse(readFileSync(join(runDir, FILE), "utf8"));
  } catch (e) {
    if (strict && e?.code !== "ENOENT") throw bad(e instanceof SyntaxError ? "not valid JSON" : "cannot be read");
    return { reviews: 0, rounds: [] };
  }
  if (!j || !Array.isArray(j.rounds)) {
    if (strict) throw bad("no rounds");
    return { reviews: 0, rounds: [] };
  }
  assignIds(j.rounds);
  const state = { reviews: Number(j.reviews) || 0, rounds: j.rounds, followup: j.followup };
  if (j.question !== undefined) {
    const q = cleanQuestion(j.question);
    if (q) state.question = q;
    else if (strict) throw bad("the question is malformed");
  }
  if (j.asked !== undefined) {
    if (Array.isArray(j.asked) && j.asked.every(isId)) state.asked = [...new Set(j.asked)];
    else if (strict) throw bad("asked is malformed");
  }
  if (j.answered !== undefined) {
    const a = cleanAnswered(j.answered);
    if (a) state.answered = a;
    else if (strict) throw bad("answered is malformed");
  }
  return state;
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

// The hidden marks of the Foundry's comments (`<!-- claude-factory run=… -->`), and of the watcher's own `/defaults` (src/queue/watcher.ts).
const FOUNDRY_MARK = /<!--\s*(?:claude-factory|spaghetti-code-foundry)\b/;
const AUTO_DEFAULTS_MARK = "<!-- spaghetti-code-foundry auto-defaults -->";
const SAFE_TEXT = (t) => String(t ?? "").replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
const markerLine = (qid) => `<!-- claude-factory run=${process.env.FACTORY_RUN_ID} reliability=${qid} -->`;
const runIdOk = () => /^[\w-]+$/.test(process.env.FACTORY_RUN_ID ?? "");
/** The last non-empty line of a comment, trimmed. */
const lastLine = (body) => body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);

/** Writes a small file through a temporary file and a rename. */
function writeAtomic(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** The findings of the newest round that are asked now (see `gate` above). */
function toAsk(state, env) {
  const last = state.rounds.at(-1);
  const n = Number(env.FACTORY_RAN_RELIABILITY_REVIEW);
  if (!last || !Number.isInteger(n) || Number(last.review) !== n) return [];
  const out = [];
  for (const f of last.findings) {
    if (!f.blocking || !f.id || (state.asked ?? []).includes(f.id)) continue;
    const reasons = [];
    state.rounds.slice(0, -1).forEach((r, i) => {
      const d = (Array.isArray(r.disagree) ? r.disagree : []).find((x) => x.id === f.id);
      if (d) reasons.push({ round: i + 1, reason: String(d.reason).slice(0, 300) });
    });
    if (!reasons.length || (f.reply === "reason wrong" && reasons.length === 1)) continue;
    out.push({ id: f.id, text: f.text.slice(0, 600), reasons });
  }
  out.sort((a, b) => idNumber(a.id) - idNumber(b.id));
  // The findings that fit in one comment, in order; the rest are asked by a later question.
  const fit = [];
  let size = 0;
  for (const f of out) {
    const len = questionBlock(f, fit.length + 1).length;
    if (fit.length && size + len > MAX_QUESTIONS_TEXT) break;
    size += len;
    fit.push(f);
  }
  return fit;
}

/** The question block of one finding, numbered n. It is never cut: toAsk keeps the whole batch within MAX_QUESTIONS_TEXT. */
function questionBlock(f, n) {
  const out = [`**Q${n}. Fix ${f.id}, or keep the code as it is?**`, "", "**Kind:** technical", ""];
  out.push(`The reliability review says (${f.id}): ${SAFE_TEXT(f.text)}`, "");
  for (const r of f.reasons) out.push(`The coder disagrees (after review round ${r.round}): ${SAFE_TEXT(r.reason)}`, "");
  out.push(`- **A — fix it:** the coder fixes ${f.id}, and the review checks it again.`);
  out.push(`- **B — keep it:** the code stays as it is, and the review leaves ${f.id} out.`, "");
  out.push("**Recommendation:** A — fix it: a high finding is not dropped without a person saying so.", "");
  return out.join("\n");
}

function questionComment(q) {
  const env = process.env;
  // The first line (FACTORY_FIRST_QUESTIONS) is put in front by the step that posts it (tests/helpers/comment-scan.ts checks that).
  const lines = [];
  lines.push("🤖 **Spaghetti Code Foundry** — the reliability review keeps reporting a problem that the coder does not want to fix. Which is right?", "");
  lines.push(q.findings.map((f, i) => questionBlock(f, i + 1)).join("\n"));
  if (env.FACTORY_NEXT_QUESTIONS) lines.push(`_${env.FACTORY_NEXT_QUESTIONS}_`, "");
  lines.push(`<!-- claude-factory run=${env.FACTORY_RUN_ID} -->`, markerLine(q.id));
  return lines.join("\n");
}

function answersText(state) {
  const out = [];
  for (const a of state.answered ?? []) {
    out.push(`THE OWNER'S ANSWER TO THE RELIABILITY QUESTION ${a.id} (\`/defaults\` takes the recommendation, A — fix it):`);
    for (const f of a.findings) out.push(`${f.id}: ${f.text}`);
    out.push("The answer (A means fix it, B means keep the code as it is):", a.answer.trim() || "(no text)", "");
  }
  return out.join("\n").trimEnd();
}

/** gate, posted, comment, asked, reread: they decide what is asked and posted, so every failure is exit 1. */
function stateful(command, dir) {
  const state = load(dir, true);
  const q = state.question;
  if (command === "gate") {
    if (q) {
      console.log(`QUESTION: ask ${q.id}`);
      return;
    }
    const changed = [answer(state, process.env), add(state, process.env)].some(Boolean);
    const list = toAsk(state, process.env);
    if (!list.length) {
      if (changed) {
        try {
          save(dir, state);
        } catch (e) {
          console.log(`reliability findings: not recorded (${e instanceof Error ? e.message : "error"})`);
        }
      }
      console.log("QUESTION: none");
      return;
    }
    const review = state.rounds.at(-1).review;
    const id = `r${review}-${list.map((f) => f.id).join("-")}`;
    state.question = { id, review, findings: list, posted: false };
    save(dir, state); // before anything is posted; a failure stops the step
    console.log(`QUESTION: ask ${id}`);
    return;
  }
  if (!q) {
    if (command === "reread") {
      // replay after an interruption: the question is closed already, only the marker may be left
      rmSync(join(dir, MARKER_FILE), { force: true });
      const text = answersText(state);
      if (text) console.log(text);
      return;
    }
    process.stderr.write("there is no pending question\n");
    process.exit(command === "asked" ? 1 : 2);
  }
  if (command === "comment") {
    if (!runIdOk()) {
      process.stderr.write("FACTORY_RUN_ID is not set\n");
      process.exit(2);
    }
    console.log(questionComment(q));
  } else if (command === "posted") {
    let view;
    try {
      view = JSON.parse(readFileSync(0, "utf8"));
    } catch {
      process.stderr.write("the comments are not valid JSON\n");
      process.exit(2);
    }
    if (!runIdOk() || !view || !Array.isArray(view.comments)) {
      process.stderr.write("no comments, or FACTORY_RUN_ID is not set\n");
      process.exit(2);
    }
    const want = markerLine(q.id);
    const found = view.comments.some((c) => {
      if (!c || c.viewerDidAuthor !== true || typeof c.body !== "string") return false;
      return c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) === want;
    });
    process.exit(found ? 0 : 1);
  } else if (command === "asked") {
    state.question = { ...q, posted: true };
    state.asked = [...new Set([...(state.asked ?? []), ...q.findings.map((f) => f.id)])].sort((a, b) => idNumber(a) - idNumber(b));
    save(dir, state);
    writeAtomic(join(dir, MARKER_FILE), `${q.id}\n`);
  } else {
    // reread: the answer is kept first, then the question is closed, then the marker goes
    if (!q.posted) {
      process.stderr.write("the question was never posted, so there is no answer to read\n");
      process.exit(1);
    }
    // The answer is every comment after the question's own that the Foundry did not write, read whole (no cut before the check).
    // Anything that fails here throws before the record changes, so the question stays open.
    if (!runIdOk()) throw new Error("FACTORY_RUN_ID is not set");
    let view;
    try {
      view = JSON.parse(readFileSync(0, "utf8"));
    } catch {
      throw new Error("the comments of the issue are not valid JSON");
    }
    if (!view || !Array.isArray(view.comments)) throw new Error("the comments of the issue could not be read");
    const mark = markerLine(q.id);
    const at = view.comments.findIndex((c) => c && c.viewerDidAuthor === true && typeof c.body === "string" && lastLine(c.body) === mark);
    if (at < 0) throw new Error("the question's comment is not on the issue");
    // A comment of the Foundry carries a marker comment. The watcher's own `/defaults` (auto_defaults) is written by the same account
    // but is an answer; so is a person who uses the account of the run. Only the Foundry's other comments are left out.
    const isAnswer = (c) => {
      if (!c || typeof c.body !== "string") return false;
      if (c.body.includes(AUTO_DEFAULTS_MARK)) return true;
      return !FOUNDRY_MARK.test(c.body);
    };
    const reply = view.comments
      .slice(at + 1)
      .filter(isAnswer)
      .map((c) => c.body.trim())
      .filter(Boolean)
      .join("\n\n");
    if (!reply) throw new Error("there is no answer on the issue yet: the question stays open");
    if (reply.length > MAX_ANSWER_TOTAL) throw new Error(`the answer is longer than ${MAX_ANSWER_TOTAL} characters: it is not kept, and the question stays open`);
    state.answered = [...(state.answered ?? []), { id: q.id, findings: q.findings.map((f) => ({ id: f.id, text: f.text })), answer: reply }];
    delete state.question;
    save(dir, state);
    rmSync(join(dir, MARKER_FILE), { force: true });
    console.log(answersText(state));
  }
}

const [command, runDir, arg, ...rest] = process.argv.slice(2);
const STATEFUL = ["gate", "posted", "comment", "asked", "reread"];
if (![...STATEFUL, "record", "settle", "made"].includes(command) || !runDir || rest.length || (command === "made") !== (arg !== undefined)) {
  process.stderr.write("usage: risky-findings.mjs record|settle|gate|posted|comment|asked|reread <run-dir> | made <run-dir> <address>\n");
  process.exit(2);
}
if (STATEFUL.includes(command)) {
  try {
    stateful(command, runDir);
  } catch (e) {
    process.stderr.write(`reliability findings: ${e instanceof Error ? e.message : "error"}\n`);
    process.exitCode = 1;
  }
} else try {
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
