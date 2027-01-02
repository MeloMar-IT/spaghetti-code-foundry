#!/usr/bin/env node
// The "already fixed" check of issue-gitflow (#1974): a planner answer of NOT_CODE that names the commit or file showing the point is
// already fixed, on a story the Foundry filed itself, is checked by an independent reviewer; when it agrees, the issue is closed with the proof.
// Run in flow steps. Text of the issue, the planner and the reviewer is read here, in Node: it never goes into a shell command.
//
//   already-fixed.mjs gate      (env: FACTORY_OUT_PLAN)  prints `FIXED: check`, `SNAPSHOT_SHA256: <hex>`, the claims and the snapshot of the issue
//                               when the reviewer may run, else `FIXED: no (<why>)`. Exit 0 always: a failure is a "no".
//   already-fixed.mjs verdict   (env: FACTORY_OUT_ALREADY_FIXED_REVIEW)  prints `FIXED: yes` or `FIXED: no (<why>)`.
//   already-fixed.mjs text      re-reads the issue and prints the text of the closing comment (without the first line and the marker).
//                               Exit 2 and `FIXED: changed (<why>)` when the issue changed since the gate; exit 1 when it cannot be read.
// Only the story tool reaches GitHub (started with an argument list, a time limit and SIGKILL).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The snapshot of the issue (text) may hold this many characters; more is refused, never cut. */
export const SNAPSHOT_CAP = 60_000;
/** The whole output of the gate may hold this many characters. The step's own output allowance (ALREADY_FIXED_MAX_OUTPUT in src/engine/guards.ts) is larger. */
export const OUTPUT_CAP = 90_000;
/** What of the reviewer's answer goes into the closing comment. */
export const REVIEW_CAP = 4000;
const CLAIMS_CAP = 10_000;

const STATUS_MARKERS = ["<!-- claude-factory status -->", "<!-- spaghetti-code-foundry status -->"];
const KINDS = [
  [/^<!-- claude-factory run=[A-Za-z0-9._-]{1,100} reliability-followup-story -->$/, "reliability-followup"],
  [/^<!-- claude-factory run=[A-Za-z0-9._-]{1,100} reliability-followup=F\d{1,6} -->$/, "reliability-followup"],
  [/^<!-- claude-factory monitor=[0-9a-f]{16} -->$/, "monitor"],
];

export class TooLargeError extends Error {}

const SAFE_TEXT = (t) => String(t ?? "").replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
const lines = (t) => String(t ?? "").replace(/\r/g, "").split("\n");
const lastLine = (t) => lines(t).map((l) => l.trim()).filter(Boolean).at(-1);
/** CRLF to LF, then trimmed (the rule of sameBody in src/github.ts). */
export const normal = (t) => String(t ?? "").replace(/\r\n/g, "\n").trim();
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The last `PLAN_STATUS:` line at the first column, or undefined. */
export function planStatus(plan) {
  const found = lines(plan).map((l) => /^PLAN_STATUS: *([A-Z_]+)/.exec(l)?.[1]).filter(Boolean);
  return found.at(-1);
}

/** The text of every `ALREADY_FIXED:` line at the first column (indented lines do not count). */
export function claimsOf(plan) {
  return lines(plan)
    .filter((l) => l.startsWith("ALREADY_FIXED:"))
    .map((l) => l.slice("ALREADY_FIXED:".length).trim())
    .filter(Boolean);
}

const EXT = /^[A-Za-z][A-Za-z0-9]{1,4}$/;
const FILE_NAME = /^[\w@-][\w@.-]*$/;
const PATH = /^[\w@.-]+(?:\/[\w@.-]+)+$/;
const SHA = /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/;
/** Does the claim name a commit id (7 to 40 hex digits) or a file (a path, or a name with a short extension)? A `:<line>` suffix is allowed. */
export function hasReference(claim) {
  for (const raw of String(claim).split(/\s+/)) {
    if (raw.length === 0 || raw.length > 200) continue;
    let t = raw.replace(/^[`"'(]+/, "");
    t = t.replace(/[`"',;:.)]+$/, "");
    const at = t.indexOf(":");
    if (at > 0 && /^\d{1,7}(?:-\d{1,7})?$/.test(t.slice(at + 1))) t = t.slice(0, at);
    if (SHA.test(t) || PATH.test(t)) return true;
    const dot = t.lastIndexOf(".");
    if (dot > 0 && FILE_NAME.test(t) && EXT.test(t.slice(dot + 1))) return true;
  }
  return false;
}

// The dependency block the Foundry appends after a story's marker: the format of renderPart/mergeDependsOn in
// src/queue/deps.ts. Change both. (This tool does not import dist/: a missing build must give "no", not a crash.)
const DEPS_START = "<!-- claude-factory depends-on -->";
const DEPS_END = "<!-- claude-factory depends-on end -->";
const DEPS_HEADER = "### Depends on";
const DEP_ITEM = /^- (?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#[1-9]\d{0,9}$/;
const DEP_REASON = /^_Added by the Spaghetti Code Foundry(?:\.|: [^<>\n]{1,200})_$/;

/** The line that should hold the marker: the last non-empty line, or the one before the Foundry's own dependency block. */
function markerLine(body) {
  const ls = lines(body).map((l) => l.trim()).filter(Boolean);
  if (ls.at(-1) !== DEPS_END) return ls.at(-1);
  let i = ls.length - 2;
  if (i < 0 || !DEP_REASON.test(ls[i])) return undefined;
  i--;
  const items = i;
  while (i >= 0 && DEP_ITEM.test(ls[i])) i--;
  if (i === items) return undefined;
  if (i < 0 || ls[i] !== DEPS_START) return undefined;
  i--;
  if (i < 0 || ls[i] !== DEPS_HEADER) return undefined;
  i--;
  return i >= 0 ? ls[i] : undefined;
}

/** "reliability-followup", "monitor" or undefined: the last non-empty line of the body counts, or the line before the Foundry's own dependency block. */
export function foundryKind(body) {
  const last = markerLine(body);
  if (last === undefined) return undefined;
  return KINDS.find(([re]) => re.test(last))?.[1];
}

/** A GitHub App login: a name and `[bot]`. A person's login cannot hold brackets. */
export const isBotLogin = (login) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\[bot\]$/.test(String(login ?? ""));

/** The closing comment of this run is the one with this marker as its last line. */
export const closeMarkerOf = (runId) => `<!-- claude-factory run=${runId} already-fixed -->`;

const isStatus = (c) => STATUS_MARKERS.includes(lastLine(c.body) ?? "");

/**
 * What the reviewer checks and the close compares: body, sorted labels, and the comments in API order. Two comments are left out, and
 * only when the account gh acts as wrote them (`viewerDidAuthor === true`): the status comment (its marker is the last line), and the
 * closing comment of this run while it is exactly `ownClose` (its last line is `closeMarker`). Throws TooLargeError above the cap.
 */
export function snapshotOf({ title, body, labels, comments, ownClose, closeMarker }) {
  const kept = (comments ?? []).filter((c) => {
    if (!c || c.viewerDidAuthor !== true) return true;
    if (isStatus(c)) return false;
    if (ownClose !== undefined && closeMarker !== undefined && lastLine(c.body) === closeMarker && normal(c.body) === normal(ownClose)) return false;
    return true;
  });
  // The title is part of what the reviewer reads and of the hash: a title-only change (a requirement in the title) stops the close.
  const snap = { title: String(title ?? ""), body: String(body ?? ""), labels: [...(labels ?? [])].sort(byCodeUnit), comments: kept.map((c) => [String(c.url ?? ""), String(c.body ?? "")]) };
  const text = JSON.stringify(snap, null, 1);
  if (text.length > SNAPSHOT_CAP) throw new TooLargeError("too large to check");
  return { sha256: createHash("sha256").update(text).digest("hex"), text, kept };
}

/** Why the plan alone does not qualify, or undefined. */
export function planWhy(plan, local) {
  if (planStatus(plan) !== "NOT_CODE") return "the plan is not NOT_CODE";
  const claims = claimsOf(plan);
  if (claims.length === 0) return "the plan has no ALREADY_FIXED line";
  if (!claims.some(hasReference)) return "no ALREADY_FIXED line names a commit or a file";
  if (local) return "a local project";
  return undefined;
}

/** Does this story go to the reviewer (check), or is the person asked? `sha256` and `text` are the snapshot of a "check". */
export function gateDecision({ plan, title, body, labels, comments, login, mine, local, reviewLabel, ownClose, closeMarker }) {
  const no = (why, claims = []) => ({ check: false, why, claims, sha256: "", text: "" });
  const early = planWhy(plan, local);
  if (early) return no(early);
  const claims = claimsOf(plan);
  if (claims.join("\n").length > CLAIMS_CAP) return no("too large to check");
  if (foundryKind(body) === undefined) return no("the issue does not end with a marker of a story the Foundry filed", claims);
  if (!isBotLogin(login)) return no("the Foundry does not act as a GitHub App", claims);
  if (mine !== true) return no("the acting account did not write the issue", claims);
  if (reviewLabel && (labels ?? []).includes(reviewLabel)) return no("the issue has the review-plan label", claims);
  try {
    const snap = snapshotOf({ title, body, labels, comments, ownClose, closeMarker });
    return { check: true, why: "", claims, sha256: snap.sha256, text: snap.text };
  } catch (e) {
    if (e instanceof TooLargeError) return no("too large to check", claims);
    throw e;
  }
}

/** "CONFIRMED", "NOT_CONFIRMED", or undefined: exactly one FIXED_VERDICT line, and it is the last non-empty line, word for word. */
export function verdictOf(review) {
  const all = lines(review);
  if (all.filter((l) => l.includes("FIXED_VERDICT:")).length !== 1) return undefined;
  const last = all.map((l) => l.trimEnd()).filter((l) => l.trim() !== "").at(-1);
  if (last === "FIXED_VERDICT: CONFIRMED") return "CONFIRMED";
  if (last === "FIXED_VERDICT: NOT_CONFIRMED") return "NOT_CONFIRMED";
  return undefined;
}

/** The text of the closing comment between the first line and the marker. Untrusted text is escaped and quoted; the reviewer's part is cut. */
export function closeText({ claims, review, label }) {
  const proof = lines(review).filter((l) => !/^\s*(?:FIXED_VERDICT|SKILL_REQUEST|PLAN_STATUS):/.test(l)).join("\n").trim();
  const cut = proof.length > REVIEW_CAP ? `${proof.slice(0, REVIEW_CAP)}\n[cut]` : proof;
  const quote = (t) => lines(SAFE_TEXT(t)).map((l) => `> ${l}`.trimEnd()).join("\n");
  const hint = /^[\w .:-]{1,60}$/.test(label ?? "") ? ` and add the label \`${label}\`` : "";
  return [
    "🤖 **Spaghetti Code Foundry** closed this issue as already fixed.",
    "",
    "The planner found that the point is already done:",
    ...claims.map((c) => `- ${SAFE_TEXT(c).replace(/\s+/g, " ")}`),
    "",
    "An independent reviewer checked the code and confirmed it:",
    quote(cut),
    "",
    `Wrong? Reopen the issue${hint}; the Foundry will plan it again.`,
  ].join("\n");
}

/** The whole comment the close posts. The shell step builds the same lines: the first line, a blank line, the text, a blank line, the marker. */
export const closeComment = ({ first, claims, review, label, marker }) => [first ?? "", "", closeText({ claims, review, label }), "", marker].join("\n");

// ---- the command line ----

const STORY = join(process.env.FACTORY_TOOLS || dirname(fileURLToPath(import.meta.url)), "story");
function storyCall(args) {
  return execFileSync(process.execPath, [STORY, ...args], {
    encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The login the story tool acts as; for a GitHub App (no user) the author of the newest comment the account wrote. Throws when it is not known. */
export function actingLogin(call) {
  try {
    const login = call(["login"]).trim();
    if (login) return login;
  } catch {
    // an App token has no user: ask for the author of our own comment
  }
  const view = JSON.parse(call(["comments-labels"]));
  const ids = (Array.isArray(view?.comments) ? view.comments : [])
    .filter((c) => c && c.viewerDidAuthor === true)
    .map((c) => /#issuecomment-([1-9]\d{0,18})$/.exec(String(c.url ?? ""))?.[1])
    .filter(Boolean);
  if (ids.length === 0) throw new Error("the login of the story tool is not known");
  return call(["comment-author", ids.at(-1)]).trim();
}

/** Reads the issue through the story tool (`call(args)` returns its output). */
export function readIssue(call) {
  const view = JSON.parse(call(["comments-labels"]));
  const comments = (Array.isArray(view?.comments) ? view.comments : []).map((c) => ({ body: String(c?.body ?? ""), url: String(c?.url ?? ""), viewerDidAuthor: c?.viewerDidAuthor === true }));
  const labels = call(["labels"]).split("\n").map((l) => l.trim()).filter(Boolean);
  const title = call(["title"]).replace(/\n$/, "");
  const body = call(["body"]).replace(/\n$/, "");
  const mineText = call(["issue-mine"]).trim();
  if (mineText !== "true" && mineText !== "false") throw new Error("GitHub did not say who wrote the issue");
  return { title, body, labels, comments, mine: mineText === "true", login: actingLogin(call) };
}

const reason = (e) => String(e?.stderr || e?.message || e).split("\n").find((l) => l.trim()) ?? "unknown";
const ranAfter = (a, b) => Number(process.env[a] ?? 0) > Number(process.env[b] ?? 0);

export function runCommand(command, env = process.env, call = storyCall) {
  const plan = env.FACTORY_OUT_PLAN ?? "";
  const local = (env.FACTORY_VAR_GITHUB_REPO ?? "").startsWith("local:");
  const reviewLabel = env.FACTORY_VAR_REVIEW_PLAN_LABEL ?? "Factory_review_plan";
  if (command === "gate") {
    const early = planWhy(plan, local);
    if (early) return { out: `FIXED: no (${early})`, code: 0 };
    try {
      const d = gateDecision({ plan, ...readIssue(call), local, reviewLabel });
      if (!d.check) return { out: `FIXED: no (${d.why})`, code: 0 };
      const out = ["FIXED: check", `SNAPSHOT_SHA256: ${d.sha256}`, "THE CLAIMS (the planner's, not checked):", ...d.claims.map((c) => `- ${c}`), "=== THE ISSUE ===", d.text].join("\n");
      if (out.length > OUTPUT_CAP) return { out: "FIXED: no (too large to check)", code: 0 };
      return { out, code: 0 };
    } catch (e) {
      return { out: `FIXED: no (could not check: ${reason(e).slice(0, 200)})`, code: 0 };
    }
  }
  if (command === "verdict") {
    return verdictOf(env.FACTORY_OUT_ALREADY_FIXED_REVIEW ?? "") === "CONFIRMED"
      ? { out: "FIXED: yes", code: 0 }
      : { out: "FIXED: no (the reviewer did not confirm it)", code: 0 };
  }
  if (command === "text") {
    const gateOut = env.FACTORY_OUT_ALREADY_FIXED_GATE ?? "";
    const review = env.FACTORY_OUT_ALREADY_FIXED_REVIEW ?? "";
    const stale = !(ranAfter("FACTORY_RAN_ALREADY_FIXED_VERDICT", "FACTORY_RAN_ALREADY_FIXED_REVIEW") && ranAfter("FACTORY_RAN_ALREADY_FIXED_REVIEW", "FACTORY_RAN_ALREADY_FIXED_GATE") && ranAfter("FACTORY_RAN_ALREADY_FIXED_GATE", "FACTORY_RAN_PLAN"));
    if (stale) return { out: "FIXED: changed (the check is older than the plan)", code: 2 };
    const gateLines = gateOut.split("\n");
    const hash = /^SNAPSHOT_SHA256: ([0-9a-f]{64})$/.exec(gateLines[1] ?? "")?.[1];
    if (gateLines[0] !== "FIXED: check" || !hash) return { out: "FIXED: changed (the gate did not ask for a review)", code: 2 };
    if (!/^FIXED: yes\s*$/.test(env.FACTORY_OUT_ALREADY_FIXED_VERDICT ?? "") || verdictOf(review) !== "CONFIRMED") return { out: "FIXED: changed (the reviewer did not confirm it)", code: 2 };
    const marker = closeMarkerOf(env.FACTORY_RUN_ID ?? "");
    const label = env.FACTORY_VAR_TRIGGER_LABEL ?? "";
    const claims = claimsOf(plan);
    const ownClose = closeComment({ first: env.FACTORY_FIRST_INFO ?? "", claims, review, label, marker });
    let d;
    try {
      d = gateDecision({ plan, ...readIssue(call), local, reviewLabel, ownClose, closeMarker: marker });
    } catch (e) {
      return { out: `could not read the issue: ${reason(e).slice(0, 200)}`, code: 1 };
    }
    if (!d.check) return { out: `FIXED: changed (${d.why})`, code: 2 };
    if (d.sha256 !== hash) return { out: "FIXED: changed (the issue changed since the check)", code: 2 };
    return { out: closeText({ claims, review, label }), code: 0 };
  }
  return { out: "usage: already-fixed.mjs gate|verdict|text", code: 1 };
}

// Runs as the command line only when this file is the entry point (the tests import the functions). realpath: the tools folder may be a link.
const isEntry = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  const { out, code } = runCommand(process.argv[2] ?? "");
  process.stdout.write(`${out}\n`, () => process.exit(code));
}
