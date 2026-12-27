// The fix rounds of the reliability review and the question the owner gets when they are used up (#1896). A library for
// tools/risky-findings.mjs: it has no command line, reads no network and starts no process (the caller passes the input/output).
//
// The state lives in reliability-findings.json under `fixRounds`:
//   used      fix rounds counted so far (one per review or chain check that led to a round, see countRound)
//   granted   rounds allowed: 2 at the start, +1 for each A answer, `used + 2` after an answer to a disputed-finding question
//   keys      the reviews/checks already counted (a rerun of the step counts nothing twice)
//   auto      how many rounds questions the watcher's auto-defaults comment answered (at most AUTO_MAX; then a person is asked)
//   askedFor  the review numbers a rounds question was asked for (one question per review)
//   passed    the open findings the owner chose to pass over (B), `passedReview` the review of that question
//   filed     finding id -> address of its follow-up issue; notedFor: the reviews whose note is on the issue
//   replay    the decision of the last answer, kept until a new round starts: an interrupted reread prints it again
// A file without `fixRounds` is "2 rounds, none used".

export const FIX_ROUNDS = 2;
export const AUTO_MAX = 2;
export const AUTO_DEFAULTS_MARK = "<!-- spaghetti-code-foundry auto-defaults -->";

const FID = /^F[1-9]\d{0,3}$/;
const KEY = /^[rc][1-9]\d{0,8}$/;
const SEVERITIES = ["high", "medium", "low"];
const NEXTS = { A: "risky_round", B: "reliability_pass_over", C: "stop_story" };
const CHOICES = ["A", "B", "C"];
const WRITERS = new Set(["write", "maintain", "admin"]);
const isCount = (n) => Number.isInteger(n) && n >= 0 && n <= 1_000_000;
const idNumber = (id) => Number(id.slice(1));
const byId = (a, b) => idNumber(a.id) - idNumber(b.id);

/** The default: 2 rounds, none used. */
export function fixRoundsOf(state) {
  return state.fixRounds ?? { used: 0, granted: FIX_ROUNDS, keys: [], auto: 0, askedFor: [], passed: [], filed: {}, notedFor: [] };
}

function cleanFinding(f, bad) {
  if (!f || typeof f !== "object" || !FID.test(f.id ?? "") || !SEVERITIES.includes(f.severity) || typeof f.text !== "string" || typeof f.blocking !== "boolean") bad("a finding");
  return { id: f.id, severity: f.severity, text: f.text, blocking: f.blocking };
}

/** The stored `fixRounds`, checked field by field. Throws for any other shape: control state is never read leniently. */
export function cleanFixRounds(x) {
  const bad = (what) => {
    throw new Error(`fixRounds is malformed (${what})`);
  };
  if (!x || typeof x !== "object" || Array.isArray(x)) bad("not an object");
  if (!isCount(x.used) || !isCount(x.granted) || !isCount(x.auto)) bad("a count");
  if (!Array.isArray(x.keys) || !x.keys.every((k) => typeof k === "string" && KEY.test(k))) bad("keys");
  if (!Array.isArray(x.askedFor) || !x.askedFor.every((n) => Number.isInteger(n) && n >= 0)) bad("askedFor");
  if (!Array.isArray(x.passed)) bad("passed");
  const passed = x.passed.map((f) => cleanFinding(f, bad));
  if (!x.filed || typeof x.filed !== "object" || Array.isArray(x.filed)) bad("filed");
  const filed = {};
  for (const [id, url] of Object.entries(x.filed)) {
    if (!FID.test(id) || typeof url !== "string" || !/^\S{1,300}$/.test(url)) bad("filed");
    filed[id] = url;
  }
  const notedFor = x.notedFor ?? [];
  if (!Array.isArray(notedFor) || !notedFor.every((n) => Number.isInteger(n) && n >= 0)) bad("notedFor");
  const out = { used: x.used, granted: x.granted, keys: [...new Set(x.keys)], auto: x.auto, askedFor: [...new Set(x.askedFor)], passed, filed, notedFor: [...new Set(notedFor)] };
  if (x.passedReview !== undefined) {
    if (!Number.isInteger(x.passedReview) || x.passedReview < 0) bad("passedReview");
    out.passedReview = x.passedReview;
  }
  if (x.again !== undefined) {
    const a = x.again;
    if (!a || typeof a !== "object" || !Number.isInteger(a.review) || a.review < 0 || !Number.isInteger(a.count) || a.count < 1 || a.count > 99) bad("again");
    out.again = { review: a.review, count: a.count };
  }
  if (x.replay !== undefined) {
    const r = x.replay;
    if (!r || typeof r !== "object" || !CHOICES.includes(r.choice) || r.next !== NEXTS[r.choice] || !Number.isInteger(r.review) || r.review < 0) bad("replay");
    out.replay = { choice: r.choice, next: r.next, review: r.review };
  }
  return out;
}

/** The key of the round the env leads to: the review (`r<n>`) or the chain check (`c<n>`), as risky_round decides. */
function roundKey(env) {
  const review = Number(env.FACTORY_RAN_RELIABILITY_REVIEW ?? 0);
  const check = Number(env.FACTORY_RAN_RISKY_CHECK ?? 0);
  if (Number.isInteger(review) && review > 0 && review > (Number.isInteger(check) ? check : 0)) return `r${review}`;
  if (Number.isInteger(check) && check > 0) return `c${check}`;
  return undefined;
}

/**
 * Counts the fix round the env leads to, once per review or check. A new round ends the replay of an earlier answer.
 * Returns true when the state changed (the caller saves; a failed save fails the step).
 */
export function countRound(state, env) {
  const fr = fixRoundsOf(state);
  const key = roundKey(env);
  if (key !== undefined && fr.keys.includes(key)) {
    state.fixRounds = fr;
    return false;
  }
  fr.used += 1;
  if (key !== undefined) fr.keys.push(key);
  delete fr.replay;
  state.fixRounds = fr;
  return true;
}

export const roundsUsedUp = (state) => {
  const fr = fixRoundsOf(state);
  return fr.used >= fr.granted;
};

/** An answer to a disputed-finding question: the review checks again with a fresh two rounds. */
export function grantAfterDispute(state) {
  const fr = fixRoundsOf(state);
  fr.granted = fr.used + FIX_ROUNDS;
  state.fixRounds = fr;
}

/** The first `file:line` of a finding's text. */
export function placeOf(text) {
  const m = /[\w./-]{1,200}:\d{1,7}/.exec(String(text ?? ""));
  return m ? m[0] : undefined;
}

/** The open findings now: the blocking ones of the newest round, and the non-blocking ones no round fixed. `split` is the caller's. */
export function openFindings(state, split) {
  const last = state.rounds.at(-1);
  const out = new Map();
  for (const f of last?.findings ?? []) if (f.blocking && f.id) out.set(f.id, f);
  for (const f of split(state).followUp) if (f.id) out.set(f.id, f);
  return [...out.values()]
    .map((f) => ({ id: f.id, severity: f.severity, text: String(f.text).slice(0, 600), blocking: f.blocking === true }))
    .sort(byId);
}

/**
 * The question asked when the rounds are used up. It lists every open finding as they are now. Asked again for the same review (a resume
 * from reliability_question after C), it is a new question with a new id, so the old answer on the issue is not read as the new one.
 */
export function roundsQuestion(state, review, open) {
  const fr = fixRoundsOf(state);
  fr.askedFor = [...new Set([...fr.askedFor, review])];
  state.fixRounds = fr;
  const again = fr.again?.review === review ? fr.again.count : 0;
  return { id: again ? `r${review}-rounds-${again + 1}` : `r${review}-rounds`, kind: "rounds", review, findings: open, posted: false, person: fr.auto >= AUTO_MAX };
}

/** The same review is asked about again: the next question gets the next id. */
export function askAgain(state, review) {
  const fr = fixRoundsOf(state);
  fr.askedFor = fr.askedFor.filter((r) => r !== review);
  fr.passed = [];
  fr.again = { review, count: fr.again?.review === review ? fr.again.count + 1 : 1 };
  delete fr.replay;
  state.fixRounds = fr;
}

/** The id of a rounds question of this review (the first, or an ask-again one). */
export const isRoundsId = (id, review) => new RegExp(`^r${review}-rounds(?:-[2-9]\\d{0,2})?$`).test(String(id));

const oneLine = (t) => String(t ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
const noTags = (t) => t.replace(/^\[[^\]]*\]\s*(?:\[[^\]]*\]\s*)*/, "");

/** The comment of a rounds question, without its first line and without its two marker lines (the caller adds them). */
export function roundsComment(q, env, safeText) {
  const lines = [];
  lines.push("🤖 **Spaghetti Code Foundry** — the fix rounds of this run are used up, and the reliability review still finds a blocking problem. What now?", "");
  lines.push("**Q1. One more fix round, go on without the fix, or stop the story?**", "");
  lines.push(`**Kind:** ${q.person ? "owner_action" : "technical"}`, "");
  if (q.person) lines.push("The Foundry has already taken the recommendation for you twice in this run, so it waits for a person now. Answer with A, B or C.", "");
  if (q.findings.length) {
    lines.push("The open findings:");
    for (const f of q.findings) {
      const place = placeOf(f.text);
      lines.push(`- **${f.id}** [${f.severity}]${place ? ` \`${place}\`` : ""} — ${safeText(oneLine(noTags(f.text)).slice(0, 200))}`);
    }
    lines.push("");
  } else {
    lines.push("The review blocks, but it left no finding line to list.", "");
  }
  lines.push("- **A — one more fix round:** the coder fixes the blocking findings again, and the review checks them again.");
  lines.push("- **B — go on without the fix:** each open finding becomes a follow-up issue, named here and in the run report; the story goes on.");
  lines.push("- **C — stop the story:** the run stops, and the work stays on its branch.", "", "Only an answer from a person with write access counts.", "");
  lines.push("**Recommendation:** A — one more fix round: a blocking finding is not passed over without a person saying so.", "");
  const next = q.person ? env.FACTORY_NEXT_QUESTIONS_PERSON : env.FACTORY_NEXT_QUESTIONS;
  if (next) lines.push(`_${next}_`, "");
  return lines.join("\n");
}

// One answer that only takes the recommendation (mirrors takesRecommendationOnly in src/queue/owner-action.ts).
const TAKES_RECOMMENDATION = /^(?:\/defaults|(?:go with|use|take|accept)\s+(?:the|your)\s+recommendations?)\s*[.!]?$/i;
// The first line starts with the letter: `B`, `B.`, `B — go on`, `**B**`, `Q1. B`, `**Q1.** B`. Bounded: the line is cut first.
const LETTER = /^(?:\*\*)?(?:Q1[.:](?:\*\*)?\s?)?(?:\*\*)?([ABC])(?:\*\*)?(?:$|[.):,;!\u2014\u2013-]|\s+[\u2014\u2013-])/i;

/**
 * The newest answer that gives a clear choice: { choice: "A"|"B"|"C", by: "auto"|"owner" }, or undefined (the question stays open).
 * `answers` are { body, login?, own? } in time order (`own`: the comment was written by the Foundry's own account).
 * Every choice of a person (A, B, C and /defaults: A gives paid fix rounds) counts only from a login that `permission(login)` (true or
 * false; it throws when it cannot tell) says may write. The watcher's auto-defaults comment is A only when the Foundry's own account
 * wrote it (anyone can copy the marker text), and never an answer to a person-only question.
 */
export function readChoice(answers, { person = false, permission }) {
  for (let i = answers.length - 1; i >= 0; i--) {
    const body = String(answers[i]?.body ?? "");
    if (body.includes(AUTO_DEFAULTS_MARK)) {
      if (person || answers[i].own !== true) continue;
      return { choice: "A", by: "auto" };
    }
    const first = (body.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 200);
    let choice;
    if (TAKES_RECOMMENDATION.test(first)) choice = "A";
    else {
      const m = LETTER.exec(first);
      if (!m) continue;
      choice = m[1].toUpperCase();
    }
    const login = answers[i].login;
    if (typeof login === "string" && login && permission(login)) return { choice, by: "owner" };
  }
  return undefined;
}

/** `permission` text of `story permission` is write, maintain or admin. */
export const mayWrite = (text) => WRITERS.has(String(text ?? "").trim().toLowerCase());

/** Applies the choice to the state: the caller saves it together with the removal of the question. */
export function applyChoice(state, q, c) {
  const fr = fixRoundsOf(state);
  if (c.choice === "A") {
    fr.granted += 1;
    if (c.by === "auto") fr.auto += 1;
  } else if (c.choice === "B") {
    fr.passed = q.findings.map((f) => ({ ...f }));
    fr.passedReview = q.review;
  }
  fr.replay = { choice: c.choice, next: NEXTS[c.choice], review: q.review };
  state.fixRounds = fr;
}

/** The title, the text and the marker line (the last line of the text) of the follow-up issue of one finding. */
export function followUpIssue(f, { issue, runId }, safeText = (t) => t) {
  const of = /^[1-9]\d{0,14}$/.test(String(issue ?? "")) ? ` of #${issue}` : "";
  const text = safeText(oneLine(noTags(f.text)));
  const marker = `<!-- claude-factory run=${runId} reliability-followup=${f.id} -->`;
  const title = `Follow-up${of}: reliability finding ${f.id} (${f.severity}): ${oneLine(noTags(f.text)).slice(0, 80)}`;
  const body = [
    `The reliability review of the story${of} found this problem. The owner chose to go on without fixing it, so it is a follow-up. Check it, and fix it if it is real.`,
    "",
    `- **${f.id}** [${f.severity}]: ${text}`,
    "",
    marker,
  ].join("\n");
  return { title, body, marker };
}

const lastLineOf = (body) => String(body ?? "").replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";

/**
 * Files one follow-up issue per passed finding, and posts one note naming them. Throws on any failure (the run stops; a retry does
 * only what is missing). io:
 *   login()               the login the story tool acts as (undefined for a local project: nobody else writes there)
 *   list()                { issues: [{ number, url, body, state, author }], complete } of open AND closed issues; incomplete: the lookup refuses
 *   create({ title, body })  the address of the new issue
 *   comments()            the issue's comments [{ body, viewerDidAuthor }]
 *   note(text)            posts a comment on the story's issue
 *   save()                writes the state; called after every create, before the next
 * An issue counts as the follow-up only when its author is the login and its last line is the exact marker.
 */
export function passOver(state, io, { issue, runId, safeText = (t) => t, first = "" }) {
  const fr = fixRoundsOf(state);
  state.fixRounds = fr;
  const login = io.login();
  const lines = [];
  // One listing per call (it is the slow part of a call): every finding looks its marker up in the same list. A new issue is saved
  // at once (fr.filed), so a later call finds it in its own list.
  let listed;
  const find = (marker) => {
    listed ??= io.list();
    const l = listed;
    if (!l || l.complete !== true || !Array.isArray(l.issues)) throw new Error("the issues of the repository could not be listed completely: nothing is filed, so no issue is made twice");
    return l.issues.find((i) => i && typeof i.body === "string" && typeof i.url === "string" && lastLineOf(i.body) === marker && (login === undefined || i.author === login));
  };
  for (const f of [...fr.passed].sort(byId)) {
    if (!fr.filed[f.id]) {
      const made = followUpIssue(f, { issue, runId }, safeText);
      const known = find(made.marker);
      let url = known?.url;
      if (!url) {
        url = String(io.create({ title: made.title, body: made.body })).trim();
        if (!/^\S{1,300}$/.test(url)) throw new Error("the new issue has no address");
      }
      fr.filed[f.id] = url;
      io.save();
    }
    lines.push(`FOLLOW_UP_ISSUE: ${f.id} ${fr.filed[f.id]}`);
  }
  const review = fr.passedReview;
  if (fr.passed.length && review !== undefined && !fr.notedFor.includes(review)) {
    const mark = `<!-- claude-factory run=${runId} reliability-passed-over=r${review} -->`;
    const there = io.comments().some((c) => c && c.viewerDidAuthor === true && lastLineOf(c.body) === mark);
    if (!there) {
      const text = [
        ...(first ? [first, ""] : []),
        "🤖 **Spaghetti Code Foundry** — the owner chose to go on without the fix. Each open finding of the reliability review is now a follow-up issue:",
        "",
        ...[...fr.passed].sort(byId).map((f) => `- **${f.id}** [${f.severity}]: ${fr.filed[f.id]}`),
        "",
        `<!-- claude-factory run=${runId} -->`,
        mark,
      ].join("\n");
      io.note(text);
    }
    fr.notedFor.push(review);
    io.save();
  }
  delete fr.replay;
  io.save();
  return { lines };
}

/** The last line of the run's follow-up story: it is how an earlier try is found again (#1898). */
export const followUpStoryMarker = (runId) => `<!-- claude-factory run=${runId} reliability-followup-story -->`;

/**
 * Makes the run's one follow-up story. An issue that already ends with the run's marker (open or closed, authored by the story tool's
 * login) is used instead of a new one. Throws on any failure; state.followup is set only once the address is saved. io:
 *   login(), list()  as for passOver     create({ title, body })  the address of the new issue     save()  writes the state
 */
export function makeFollowUpStory(state, pending, io, { runId }) {
  if (typeof state.followup === "string" && state.followup) return state.followup;
  if (!/^[\w-]+$/.test(String(runId ?? ""))) throw new Error("FACTORY_RUN_ID is not set");
  if (!pending?.title || typeof pending.body !== "string") throw new Error("the follow-up text is incomplete");
  const marker = followUpStoryMarker(runId);
  const login = io.login();
  const l = io.list();
  if (!l || l.complete !== true || !Array.isArray(l.issues)) throw new Error("the issues of the repository could not be listed completely: no follow-up story is made, so none is made twice");
  const known = l.issues.find((i) => i && typeof i.body === "string" && typeof i.url === "string" && lastLineOf(i.body) === marker && (login === undefined || i.author === login));
  let url = known?.url;
  if (!url) {
    url = String(io.create({ title: pending.title, body: `${pending.body.trimEnd()}\n\n${marker}\n` })).trim();
    if (!/^\S{1,300}$/.test(url)) throw new Error("the new issue has no address");
  }
  state.followup = url;
  try {
    io.save();
  } catch (e) {
    delete state.followup;
    throw e;
  }
  return url;
}
