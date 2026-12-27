#!/usr/bin/env node
// What the reliability review of a story found, over all its rounds. Run in a flow step; only `reread` (permission) and `pass-over` call the story tool.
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
//   risky-findings.mjs pass-over <run-dir>  the owner chose B: files one follow-up issue per open finding of the question's snapshot (each
//       once: found again by its marker, among open and closed issues, authored by the story tool's login; an incomplete list refuses) and
//       posts one note naming them. Prints `FOLLOW_UP_ISSUE: F<n> <url>`. Any failure is exit 1; a retry does only what is missing.
// The fix rounds (tools/reliability-rounds.mjs) are counted in `fixRounds` by `record` (not with RF_NO_ROUND=1). With RF_OWNER_ASK=1 (set by the reliability_question
// step of a flow saved after #1896) `gate` asks the owner a rounds question (kind "rounds": A one more round, B follow-up issues, C stop)
// when the rounds are used up and the review still blocks; `reread` prints `NEXT: risky_round | reliability_pass_over | stop_story`.
//   risky-findings.mjs follow-up <run-dir>  makes the run's one follow-up story from reliability-followup.md (the story ends with a run marker, so
//       a story an earlier try made is found again, not made twice) and prints `FOLLOW_UP_STORY: <url>`. Any failure is exit 1; the file stays.
//       `made` is kept for flows saved before #1898 (story create, then made).
// Every command reads the file strictly (#1898): only a missing file is an empty record; an unreadable or malformed one is never read as
// empty and never overwritten. Exit 2 for bad usage. For settle and made, that problem is printed and never stops the run (exit 0). A settle that fails after the ledger
// loaded exits 1, and the flow then makes no follow-up story (#1830). The commands record, gate, posted, comment, asked, reread,
// pass-over and follow-up exit 1, because they decide what is asked, posted and filed.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTO_DEFAULTS_MARK, applyChoice, askAgain, cleanFixRounds, isRoundsId, countRound, fixRoundsOf, grantAfterDispute, makeFollowUpStory, mayWrite, openFindings, passOver, readChoice,
  roundsComment, roundsQuestion, roundsUsedUp,
} from "./reliability-rounds.mjs";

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

const QID = /^r[1-9]\d{0,8}(?:-rounds(?:-[2-9]\d{0,2})?|(?:-F[1-9]\d{0,3})+)$/;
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
  if (q.kind === "rounds") {
    // The rounds question (#1896): its findings are a snapshot of the open ones; an empty snapshot is allowed (the review left no finding line).
    if (!isRoundsId(q.id, q.review) || typeof q.person !== "boolean" || !Array.isArray(q.findings)) return undefined;
    const open = [];
    for (const f of q.findings) {
      if (!f || !isId(f.id) || !isText(f.text) || !["high", "medium", "low"].includes(f.severity) || typeof f.blocking !== "boolean") return undefined;
      open.push({ id: f.id, severity: f.severity, text: f.text, blocking: f.blocking });
    }
    return { id: q.id, kind: "rounds", review: q.review, findings: open, posted: q.posted, person: q.person };
  }
  if (q.kind !== undefined || /-rounds/.test(q.id)) return undefined;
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
 * The stored state, read strictly by every command (#1898): only a missing file starts again; an unreadable or malformed one
 * throws, so what was asked, what is pending and what was made is never forgotten or overwritten.
 */
function load(runDir) {
  const bad = (what) => new Error(`${FILE} is not usable (${what}); it is kept as it is`);
  let j;
  try {
    j = JSON.parse(readFileSync(join(runDir, FILE), "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT") return { reviews: 0, rounds: [] };
    throw bad(e instanceof SyntaxError ? "not valid JSON" : "cannot be read");
  }
  if (!j || !Array.isArray(j.rounds)) throw bad("no rounds");
  if (j.followup !== undefined && (typeof j.followup !== "string" || !j.followup)) throw bad("followup is malformed");
  if (j.reviews !== undefined && typeof j.reviews !== "number") throw bad("reviews is malformed");
  assignIds(j.rounds);
  const state = { reviews: Number(j.reviews) || 0, rounds: j.rounds, followup: j.followup };
  // Control state: a malformed fixRounds is never dropped, not even by the lenient commands (they fail with it and keep the file).
  if (j.fixRounds !== undefined) state.fixRounds = cleanFixRounds(j.fixRounds);
  if (j.question !== undefined) {
    const q = cleanQuestion(j.question);
    if (q) state.question = q;
    else throw bad("the question is malformed");
  }
  if (j.asked !== undefined) {
    if (Array.isArray(j.asked) && j.asked.every(isId)) state.asked = [...new Set(j.asked)];
    else throw bad("asked is malformed");
  }
  if (j.answered !== undefined) {
    const a = cleanAnswered(j.answered);
    if (a) state.answered = a;
    else throw bad("answered is malformed");
  }
  if (hasControl(j)) {
    try {
      guardFromOlder(runDir); // best effort: covers a record saved before the guard existed; a read never fails because of it
    } catch {
      // the guard is only a protection
    }
  }
  return state;
}

// Every older version saves through `${FILE}.tmp`; a folder there makes its save fail (EISDIR), so it cannot drop the owner's state (#1839).
const LEGACY_TMP = `${FILE}.tmp`;
const CONTROL_KEYS = ["question", "asked", "answered", "fixRounds"];
const hasControl = (o) => CONTROL_KEYS.some((k) => o[k] !== undefined);

/** Makes the folder that stops older versions from writing the record. A file an older writer left there is removed first. */
function guardFromOlder(runDir) {
  const g = join(runDir, LEGACY_TMP);
  try {
    if (!lstatSync(g).isDirectory()) rmSync(g, { force: true });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  mkdirSync(g, { recursive: true });
  // A file inside, so a backup (which keeps files, not empty folders) restores the guard with the record.
  writeFileSync(join(g, "keep"), "Stops older versions from overwriting reliability-findings.json (#1839).\n");
}

function save(runDir, state) {
  const file = join(runDir, FILE);
  if (hasControl(state)) guardFromOlder(runDir);
  writeFileSync(`${file}.new`, JSON.stringify(state, null, 2) + "\n");
  renameSync(`${file}.new`, file);
}

/** True when the environment names a review the ledger has not recorded yet. */
function isNewReview(state, env) {
  const n = Number(env.FACTORY_RAN_RELIABILITY_REVIEW);
  return Number.isInteger(n) && n > state.reviews;
}

/** Adds the newest review as a round. Returns true when the state changed (the caller saves). */
function add(state, env) {
  const n = Number(env.FACTORY_RAN_RELIABILITY_REVIEW);
  if (!isNewReview(state, env)) return false;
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
  // Each finding id is judged by its newest round (#1830): a high finding that a later round repeats as medium is not fixed.
  const latest = new Map();
  state.rounds.forEach((r, i) => {
    for (const f of r.findings) {
      if (!key(f)) continue;
      latest.set(f.id ?? key(f), { ...f, round: i + 1 });
    }
  });
  // What the owner passed over (B) was neither fixed nor is it left for the follow-up story: it has its own issue.
  const passed = new Set((state.fixRounds?.passed ?? []).map((f) => f.id));
  const kept = [...latest.values()].filter((f) => !passed.has(f.id));
  return { fixed: kept.filter((f) => f.blocking), followUp: kept.filter((f) => !f.blocking) };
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
  if (q.kind === "rounds") return [roundsComment(q, env, SAFE_TEXT), `<!-- claude-factory run=${env.FACTORY_RUN_ID} -->`, markerLine(q.id)].join("\n");
  // The first line (FACTORY_FIRST_QUESTIONS) is put in front by the step that posts it (tests/helpers/comment-scan.ts checks that).
  const lines = [];
  lines.push("🤖 **Spaghetti Code Foundry** — the reliability review keeps reporting a problem that the coder does not want to fix. Which is right?", "");
  lines.push(q.findings.map((f, i) => questionBlock(f, i + 1)).join("\n"));
  if (env.FACTORY_NEXT_QUESTIONS) lines.push(`_${env.FACTORY_NEXT_QUESTIONS}_`, "");
  lines.push(`<!-- claude-factory run=${env.FACTORY_RUN_ID} -->`, markerLine(q.id));
  return lines.join("\n");
}

const indent = (t) => t.split("\n").map((l) => `  ${l}`).join("\n");

function answersText(state) {
  const out = [];
  for (const a of state.answered ?? []) {
    out.push(`THE OWNER'S ANSWER TO THE RELIABILITY QUESTION ${a.id} (\`/defaults\` takes the recommendation, A — fix it):`);
    for (const f of a.findings) out.push(`${f.id}: ${f.text}`);
    // Every answer line is indented: text of the owner or the reviewer never starts a line with `NEXT:` (the flow routes on those lines).
    out.push("The answer (A means fix it, B means keep the code as it is):", indent(a.answer.trim() || "(no text)"), "");
  }
  return out.join("\n").trimEnd();
}

// The story tool is the only way to GitHub: it is started with an argument list (never a shell), the text goes through stdin.
const STORY = join(dirname(fileURLToPath(import.meta.url)), "story");
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
function storyCall(args, input, timeout = 120_000) {
  return execFileSync(process.execPath, [STORY, ...args], {
    encoding: "utf8", input, timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}
/**
 * The id of the newest comment the Foundry's own account wrote on the issue (viewerDidAuthor), from its address. The issue's comment
 * JSON of gh names an author by `login` only: an app "name" and a person "name" look the same there, so that login is never used.
 * Throws when there is no such comment.
 */
function ownCommentId(view) {
  const ids = (Array.isArray(view?.comments) ? view.comments : [])
    .filter((c) => c && c.viewerDidAuthor === true)
    .map((c) => /#issuecomment-([1-9]\d{0,18})$/.exec(String(c.url ?? ""))?.[1])
    .filter(Boolean);
  if (!ids.length) throw new Error("the login of the story tool is not known: gh has no user and the issue has no comment of the Foundry");
  return ids.at(-1);
}
/** Does this login have write, maintain or admin permission? Throws when GitHub cannot say (the question stays open). */
const canWrite = (login) => LOGIN.test(login) && mayWrite(storyCall(["permission", login]));

/**
 * The issues of the repository, open and closed, read whole by the story tool (all pages; it fails rather than list a part).
 * Every record is checked before it is used.
 */
function listAllIssues(repo) {
  const list = JSON.parse(storyCall(["open-stories", "--state", "all"]));
  if (!Array.isArray(list)) throw new Error("the issue list is not a list");
  const issues = list.map((i) => {
    const author = typeof i?.author?.login === "string" ? i.author.login : undefined;
    if (!i || !Number.isSafeInteger(i.number) || i.number < 1 || typeof i.body !== "string" || typeof i.state !== "string") throw new Error("an issue of the list is not valid");
    const url = typeof i.url === "string" && /^\S{1,300}$/.test(i.url) ? i.url : `${repo}#${i.number}`;
    return { number: i.number, url, body: i.body, state: i.state, author };
  });
  return { issues, complete: true };
}

/** The login the story tool acts as (undefined for a local project: nobody else writes there). */
function storyLogin(local) {
  if (local) return undefined;
  let login;
  try {
    login = storyCall(["login"]).trim();
  } catch {
    // A token of a GitHub App installation has no user (`gh api user` is refused): the account that wrote the Foundry's own
    // comment on this issue is the account that files the issues. It is read from that one comment: there the login has the same
    // form as in the issue list ("name[bot]" for an app).
    login = storyCall(["comment-author", ownCommentId(JSON.parse(storyCall(["comments-labels"])))]).trim();
  }
  if (!LOGIN.test(login.replace(/\[bot\]$/, ""))) throw new Error("the login of the story tool is not valid");
  return login;
}

// A follow-up story gets the watcher's trigger label (FACTORY_VAR_TRIGGER_LABEL), so it is picked up like any story.
// `--timeout-sec` makes the story tool stop `gh` and every process it started (the whole process group) at that limit. It is well below the
// outer limit of the call (+ 30 s), so a creation reported as failed cannot still make an issue later and a retry cannot make a duplicate.
const CREATE_TIMEOUT_SEC = 90;
export const followUpCreateArgs = (title, label, timeoutSec = CREATE_TIMEOUT_SEC) =>
  ["create", "--title", title, ...(label ? ["--label", label] : []), "--timeout-sec", String(timeoutSec)];
export function createStory({ title, body }, timeoutSec = CREATE_TIMEOUT_SEC) {
  return storyCall(followUpCreateArgs(title, process.env.FACTORY_VAR_TRIGGER_LABEL, timeoutSec), body, (timeoutSec + 30) * 1000);
}

/**
 * Publishes only a text that settle wrote for the stored ledger (#1960): a script saved before #1830 runs `follow-up` even after a failed
 * `settle`, which must not publish an old text. Throws when the ledger is behind the environment or the text is not what the ledger produces.
 */
function checkPending(state, text, env) {
  if (isNewReview(state, env)) {
    throw new Error(`the newest review (${Number(env.FACTORY_RAN_RELIABILITY_REVIEW)}) is not recorded in ${FILE}: settle did not finish, so no follow-up story is made`);
  }
  const expected = followupText(state, env);
  if (expected === undefined || text !== `${expected}\n`) {
    throw new Error(`${FOLLOWUP} does not match the findings in ${FILE}: settle did not finish, so no follow-up story is made from it`);
  }
}

/**
 * `follow-up`: the run's one follow-up story, from reliability-followup.md. A story an earlier try made is found again by its marker.
 * The text is published only when it matches the current ledger (#1960). Any failure: exit 1, the pending file stays.
 */
function followUpCommand(dir) {
  const state = load(dir);
  const pendingFile = join(dir, FOLLOWUP);
  if (state.followup) {
    rmSync(pendingFile, { force: true });
    return;
  }
  let text;
  try {
    text = readFileSync(pendingFile, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  if (!text.trim()) return;
  checkPending(state, text, process.env);
  if (!runIdOk()) throw new Error("FACTORY_RUN_ID is not set");
  const nl = text.indexOf("\n");
  const title = (nl < 0 ? text : text.slice(0, nl)).trim();
  if (!title) throw new Error("the follow-up text has no title");
  const body = nl < 0 ? "" : text.slice(nl + 1);
  const repo = process.env.FACTORY_VAR_GITHUB_REPO ?? "";
  const local = repo.startsWith("local:");
  const url = makeFollowUpStory(state, { title, body }, {
    login: () => storyLogin(local), list: () => listAllIssues(repo), create: (story) => createStory(story), save: () => save(dir, state),
  }, { runId: process.env.FACTORY_RUN_ID });
  rmSync(pendingFile, { force: true });
  console.log(`FOLLOW_UP_STORY: ${url}`);
}

/** `pass-over`: one follow-up issue per finding the owner passed over, and one note on the story's issue. Any failure: exit 1. */
function passOverCommand(dir) {
  const state = load(dir);
  const env = process.env;
  if (!runIdOk()) throw new Error("FACTORY_RUN_ID is not set");
  const repo = env.FACTORY_VAR_GITHUB_REPO ?? "";
  const local = repo.startsWith("local:");
  const io = {
    login: () => storyLogin(local),
    list: () => listAllIssues(repo),
    create: (story) => createStory(story),
    comments: () => {
      const view = JSON.parse(storyCall(["comments-labels"]));
      if (!view || !Array.isArray(view.comments)) throw new Error("the comments of the issue could not be read");
      return view.comments.filter((c) => c && typeof c.body === "string");
    },
    note: (text) => {
      storyCall(["comment"], text);
    },
    save: () => save(dir, state),
  };
  const { lines } = passOver(state, io, { issue: env.FACTORY_VAR_ISSUE, runId: env.FACTORY_RUN_ID, safeText: SAFE_TEXT, first: env.FACTORY_FIRST_INFO ?? "" });
  for (const l of lines) console.log(l);
}

/** gate, posted, comment, asked, reread: they decide what is asked and posted, so every failure is exit 1. */
function stateful(command, dir) {
  const state = load(dir);
  const q = state.question;
  if (command === "gate") {
    if (q) {
      console.log(`QUESTION: ask ${q.id}`);
      if (q.person) console.log("QUESTION_FOR: person");
      return;
    }
    const answered = answer(state, process.env);
    const added = add(state, process.env);
    let changed = answered || added;
    const n = Number(process.env.FACTORY_RAN_RELIABILITY_REVIEW);
    const fr = state.fixRounds;
    if (fr?.replay) {
      // A new review ends the replay of the last answer. The same review again (a resume from reliability_question) asks again.
      if (!added && fr.replay.review === n) askAgain(state, n);
      else delete fr.replay;
      changed = true;
    }
    const list = toAsk(state, process.env);
    const last = state.rounds.at(-1);
    if (!list.length && process.env.RF_OWNER_ASK === "1" && last && Number(last.review) === n && roundsUsedUp(state) && !fixRoundsOf(state).askedFor.includes(n)) {
      // The fix rounds are used up and the review still blocks: ask the owner (A one more round, B go on with follow-ups, C stop).
      state.question = roundsQuestion(state, n, openFindings(state, split));
      save(dir, state); // before anything is posted; a failure stops the step
      console.log(`QUESTION: ask ${state.question.id}`);
      if (state.question.person) console.log("QUESTION_FOR: person");
      return;
    }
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
      const replay = state.fixRounds?.replay;
      if (replay) console.log(`RELIABILITY_ROUNDS: ${replay.choice}\nNEXT: ${replay.next}`);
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
    // A rounds question is about the rounds, not about a disputed finding: it does not use up the dispute question of its findings.
    if (q.kind !== "rounds") state.asked = [...new Set([...(state.asked ?? []), ...q.findings.map((f) => f.id)])].sort((a, b) => idNumber(a) - idNumber(b));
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
    const given = view.comments.slice(at + 1).filter(isAnswer);
    const reply = given
      .map((c) => c.body.trim())
      .filter(Boolean)
      .join("\n\n");
    if (!reply) throw new Error("there is no answer on the issue yet: the question stays open");
    if (reply.length > MAX_ANSWER_TOTAL) throw new Error(`the answer is longer than ${MAX_ANSWER_TOTAL} characters: it is not kept, and the question stays open`);
    if (q.kind === "rounds") {
      // A, B or C (or /defaults, which is A). B and C only from a login with write access. The decision is saved with the question's removal.
      const answers = given.map((c) => ({ body: c.body.trim(), login: typeof c.author?.login === "string" ? c.author.login : undefined, own: c.viewerDidAuthor === true }));
      const choice = readChoice(answers, { person: q.person, permission: canWrite });
      if (!choice) throw new Error("there is no clear answer (A, B, C or /defaults) from someone who may give it yet: the question stays open");
      applyChoice(state, q, choice);
      delete state.question;
      save(dir, state);
      rmSync(join(dir, MARKER_FILE), { force: true });
      const text = answersText(state);
      if (text) console.log(text);
      console.log(`RELIABILITY_ROUNDS: ${choice.choice}\nNEXT: ${state.fixRounds.replay.next}`);
      return;
    }
    // A disputed-finding answer grants fix rounds (paid work) and reaches the coder: only a login with write access may give it, or the
    // watcher's own auto-defaults comment (written by the Foundry's account). Other replies are left out; none left keeps the question open.
    const allowed = given.filter((c) => {
      if (c.body.includes(AUTO_DEFAULTS_MARK)) return c.viewerDidAuthor === true;
      const login = c.author?.login;
      return typeof login === "string" && login !== "" && canWrite(login);
    });
    const allowedReply = allowed.map((c) => c.body.trim()).filter(Boolean).join("\n\n");
    if (!allowedReply) throw new Error("there is no answer from someone who may give it yet: the question stays open");
    state.answered = [...(state.answered ?? []), { id: q.id, findings: q.findings.map((f) => ({ id: f.id, text: f.text })), answer: allowedReply }];
    grantAfterDispute(state);
    delete state.question;
    save(dir, state);
    rmSync(join(dir, MARKER_FILE), { force: true });
    console.log(answersText(state));
  }
}

const STATEFUL = ["gate", "posted", "comment", "asked", "reread"];
const reason = (e) => (e instanceof Error ? e.message : "error");

/** Settles the review once the ledger has loaded: the findings are split, and the follow-up text is written when there is one. */
function settleState(runDir, state) {
  if ([answer(state, process.env), add(state, process.env)].some(Boolean)) save(runDir, state);
  const { fixed, followUp } = split(state);
  if (!state.rounds.length) return;
  const cost = loopCost(runDir);
  const passed = state.fixRounds?.passed ?? [];
  console.log(
    `RELIABILITY_FINDINGS: ${fixed.length} fixed, ${followUp.length} to a follow-up story, ${state.rounds.length} review round(s)` +
      (passed.length ? `, ${passed.length} passed over by the owner` : "") +
      (cost === undefined ? "" : `, the review loop cost $${cost.toFixed(2)}`),
  );
  for (const f of passed) console.log(`PASSED_OVER: ${f.id} ${state.fixRounds.filed[f.id] ?? "(no issue filed)"}`);
  if (state.followup) console.log(`FOLLOW_UP_STORY: ${state.followup}`);
  else {
    const text = followupText(state, process.env);
    if (text) writeAtomic(join(runDir, FOLLOWUP), text + "\n"); // whole or not at all: a half-written text is never made a story
    else if (existsSync(join(runDir, FOLLOWUP))) rmSync(join(runDir, FOLLOWUP), { force: true });
  }
}

/**
 * settle. A ledger that cannot be loaded keeps its state and exits 0, as before (#1755). A failure after that removes the pending
 * text and exits 1: the flow runs follow-up only after a settle that exits 0, so no follow-up story is made from an older text (#1830).
 */
function settleCommand(runDir) {
  let state;
  try {
    state = load(runDir);
  } catch (e) {
    console.log(`reliability findings: not recorded (${reason(e)})`);
    return;
  }
  try {
    settleState(runDir, state);
  } catch (e) {
    try {
      rmSync(join(runDir, FOLLOWUP), { force: true });
    } catch {
      /* the first error is reported */
    }
    console.log(`reliability findings: not recorded (${reason(e)})`);
    process.exitCode = 1;
  }
}

/** Runs one command of the tool. The exit code is set on process.exitCode (2 for a usage error). */
export function runCommand(command, runDir, arg, rest = []) {
  if (![...STATEFUL, "record", "settle", "made", "pass-over", "follow-up"].includes(command) || !runDir || rest.length || (command === "made") !== (arg !== undefined)) {
    process.stderr.write("usage: risky-findings.mjs record|settle|gate|posted|comment|asked|reread|pass-over|follow-up <run-dir> | made <run-dir> <address>\n");
    process.exitCode = 2;
    return;
  }
  if (command === "pass-over") {
    try {
      passOverCommand(runDir);
    } catch (e) {
      process.stderr.write(`reliability findings: ${reason(e)}\n`);
      process.exitCode = 1;
    }
  } else if (command === "follow-up") {
    try {
      followUpCommand(runDir);
    } catch (e) {
      process.stderr.write(`reliability findings: the follow-up story could not be made (${reason(e)}); the points are in reliability-findings.json\n`);
      process.exitCode = 1;
    }
  } else if (command === "record") {
    // Counts the fix round and keeps the findings. The round count is control state: a file that cannot be read or written fails the step.
    try {
      const state = load(runDir);
      const changed = [answer(state, process.env), add(state, process.env), process.env.RF_NO_ROUND !== "1" && countRound(state, process.env)].some(Boolean);
      if (changed) save(runDir, state);
      const text = ledger(state);
      if (text) console.log(text);
    } catch (e) {
      console.log(`reliability findings: not recorded (${reason(e)})`);
      process.exitCode = 1;
    }
  } else if (STATEFUL.includes(command)) {
    try {
      stateful(command, runDir);
    } catch (e) {
      process.stderr.write(`reliability findings: ${reason(e)}\n`);
      process.exitCode = 1;
    }
  } else if (command === "settle") {
    settleCommand(runDir);
  } else {
    try {
      const state = load(runDir);
      state.followup = arg;
      save(runDir, state);
      rmSync(join(runDir, FOLLOWUP), { force: true });
    } catch (e) {
      console.log(`reliability findings: not recorded (${reason(e)})`);
    }
  }
}

// Runs as the command line only when this file is the entry point (the tests import runCommand). realpath: the tools folder may be a link.
const isEntry = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  const [command, runDir, arg, ...rest] = process.argv.slice(2);
  runCommand(command, runDir, arg, rest);
}
