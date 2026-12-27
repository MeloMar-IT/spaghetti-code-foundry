#!/usr/bin/env node
// The one list of findings of a story (#1755). Run in the shell steps of issue-gitflow; nothing here reads the network.
//
//   findings-list.mjs collect <run-dir>
//       After the first pass of the checks and reviews: merges what they found into <run-dir>/findings.json and prints it
//       (blocking findings first). The last lines are `ROUND_CAUSE: tests|review` and `NEXT: fix` or `NEXT: none`.
//   findings-list.mjs confirm <run-dir> [--second-round]
//       After a fix pass and the pass of the checks that follows it: lists what is left. A blocking finding ends the output with
//       `NEXT: fix` (exit 0) after the first fix round when --second-round is given. Otherwise it exits 1, and the last line is
//       `FINDINGS_STOP: story — …` (the story's own findings) or `FINDINGS_STOP: check — …` (a check failed closed).
//   findings-list.mjs verdict
//       Reads FACTORY_OUT_RELIABILITY_REVIEW and prints `RELIABILITY_VERDICT: blocked|approved|unclear`.
// All text comes from FACTORY_OUT_* variables and files of the run folder; it is untrusted: control characters go, lines are cut,
// and nothing is ever run. Which pass a step belongs to is read from FACTORY_RAN_<STEP> (its place in the run history): a step
// counts in the confirm pass when it ran after fix_findings. The file is written to a temporary name and renamed; a failure
// exits 1 and leaves the earlier file.
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromLog } from "./failing-tests.mjs";
import { dayOf, readAccepted } from "./standing-decisions.mjs";

export const FILE = "findings.json";
export const PRINT_LIMIT = 15000;
// The display cuts a finding at TEXT_LIMIT; the file keeps the whole body up to BODY_LIMIT (the shell output of a step is at most 20,000 characters anyway).
const TEXT_LIMIT = 600;
const BODY_LIMIT = 20000;
const LIST_LIMIT = 20;
// The recognised tags of a finding, and nothing else: code such as `items[0]` is not a tag.
const TAGS = /\[(?:high|medium|low|changed|untouched|not changed|unchanged)\]/gi;
// The same rule as tools/risky-findings.mjs and the routes of the reliability review.
const LINE = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[(high|medium|low)\]/i;
const HIGH_BLOCKS = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?\[high\](?![^\n]*\[(?:untouched|not changed|unchanged)\])/i;
const LEADING = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?/;
const RANK = { high: 3, medium: 2, low: 1 };
// the control characters are written as escapes
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

export const clean = (text, limit = TEXT_LIMIT) => String(text ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, limit);

const lines = (text) => String(text ?? "").split("\n");
const num = (value) => {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/** Whether a step ran in the pass: after fix_findings (confirm), or at all (collect). */
export const ranIn = (env, step, pass) => {
  const n = num(env[`FACTORY_RAN_${step}`]);
  return pass === "confirm" ? n > num(env.FACTORY_RAN_FIX_FINDINGS) : n > 0;
};

const PATH_CHARS = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./@-");
const ONE_LETTER = new Set(["c", "h", "m", "r", "s"]);
const TRIM_OPEN = new Set("([`'\"*<");
const TRIM_CLOSE = new Set(")]`'\",;:*>.");

function trimToken(token) {
  let a = 0;
  let b = token.length;
  while (a < b && TRIM_OPEN.has(token[a])) a++;
  while (b > a && TRIM_CLOSE.has(token[b - 1])) b--;
  return token.slice(a, b);
}

/** The file and line a finding names, by tokens (no backtracking): `src/a.ts:12`, `src/a.ts:12-20`, `src/a.ts`. */
export function locate(text) {
  for (const raw of String(text ?? "").split(/\s/)) {
    const token = trimToken(raw);
    if (!token || token.length > 200 || token.startsWith("http")) continue;
    const colon = token.indexOf(":");
    const path = colon < 0 ? token : token.slice(0, colon);
    if (!path || path.length > 200 || [...path].some((ch) => !PATH_CHARS.has(ch)) || path.includes("..")) continue;
    const dot = path.lastIndexOf(".");
    const ext = dot < 0 ? "" : path.slice(dot + 1);
    if (!ext || !/^[A-Za-z]/.test(ext) || ext.length > 8 || (ext.length === 1 && !ONE_LETTER.has(ext.toLowerCase()))) continue;
    if (dot === 0 || path.endsWith("/")) continue;
    let line;
    if (colon >= 0) {
      let end = colon + 1;
      while (end < token.length && token[end] >= "0" && token[end] <= "9") end++;
      const digits = token.slice(colon + 1, end);
      if (digits && digits.length <= 6) line = Number.parseInt(digits, 10);
    }
    return line === undefined ? { file: path } : { file: path, line };
  }
  return {};
}

/** The words of a finding, for the comparison: tags, the file token and ids left out. */
export function words(text) {
  const where = locate(text);
  let t = String(text ?? "").toLowerCase().replace(TAGS, " ").replace(/\(f[1-9]\d{0,3}\)/g, " ");
  if (where.file) t = t.split(/\s/).filter((tok) => !trimToken(tok).toLowerCase().startsWith(where.file.toLowerCase())).join(" ");
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

/** A finding. Its place (file and line) is read from `at`, the tagged line, when given; else from the body. */
const make = (sources, severity, text, blocking, extra = {}, at = text) => {
  const body = clean(text, BODY_LIMIT);
  return { sources: [...sources], severity, ...locate(at), text: body, blocking, ...extra };
};

/** The tagged points of a review text: [high] / [medium] / [low]. The lines under a point, up to the next point, are its body. */
export function tagged(text, source, blocks = () => false) {
  const points = [];
  for (const line of lines(text)) {
    if (LINE.test(line)) points.push({ head: line, more: [] });
    else if (points.length && line.trim() && !line.startsWith("VERDICT:")) points.at(-1).more.push(line.trim());
  }
  return points.map(({ head, more }) => make([source], LINE.exec(head)[1].toLowerCase(), [head.replace(LEADING, ""), ...more].join(" "), blocks(head), {}, head));
}

const lastVerdict = (text) => lines(text).filter((l) => l.startsWith("VERDICT:")).at(-1);
const approves = (text) => /^VERDICT: APPROVE\s*$/.test(lastVerdict(text) ?? "");

/** A code review: its tagged points (never blocking). One finding when it asks for changes (or says nothing clear) with no tagged line. */
export function reviewFindings(text) {
  if (!String(text ?? "").trim()) return [];
  const found = tagged(text, "review");
  if (found.length || approves(text)) return found;
  return [make(["review"], "medium", "the code review asked for changes (or gave no clear verdict) but listed no point; read the review", false)];
}

/** A security review: its tagged points, none of them blocking. */
export function securityFindings(text) {
  if (!String(text ?? "").trim()) return [];
  const found = tagged(text, "security");
  if (found.length || approves(text)) return found;
  return [make(["security"], "medium", "the security review gave no clear verdict and listed no point", false)];
}

// A line the test tools print when the tests were stopped, had no slot or could not start: the tests did not give a verdict on the story.
const infraLine = (l) =>
  l.startsWith("test-silence: stopped") || l.startsWith("test-silence: cannot run") ||
  (l.startsWith("test-slot: ") && (l.includes("— not running") || l.startsWith("test-slot: stopped after") || l.startsWith("test-slot: cannot run"))) ||
  (l.startsWith("test lanes: ") && l.includes("could not start")) ||
  /^Workflow "[^"]*" ended as (?:timed_out|cancelled|startup_failure|stale)\b/.test(l);
// From here on the exit code says how the command ended, not what the tests said: 124 time limit, 125 silence, 126 and 127 could not
// start, 128 and up a signal.
const FIRST_STOP_CODE = 124;
// The failed count (not 0) in the summary of vitest, jest, tools/test-summary, pytest, node:test, cargo and gradle.
const FAILED_COUNT = [
  /^\s*(?:Test Files|Tests)\s+[1-9]\d* failed\b/,
  /^(?:Tests|Test Suites):\s+[1-9]\d* failed\b/,
  /^tests: \d+ run, \d+ passed, [1-9]\d* failed\b/,
  /^=+ [1-9]\d* (?:failed|errors?)\b/,
  /^(?:#|ℹ) fail [1-9]/,
  /^test result: FAILED\. \d+ passed; [1-9]\d* failed\b/,
  /^\d+ tests? completed, [1-9]\d* failed\b/,
];

/**
 * Whether the output of a failed test step proves that a test failed: it names one or counts one, and nothing says that the run was
 * stopped or could not start. A bare `result: FAILED (exit 1)` proves nothing (tools/test-slot ends with 1 when the tests are killed).
 * <run-dir>/failed-tests.txt is no proof either: a run that names no test leaves the list of an earlier run there.
 */
export function testsFailed(output) {
  // colours go first, and a line is cut before a pattern reads it
  const all = lines(output).map((l) => l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").slice(0, 2000));
  const code = /\(exit (\d{1,3})\)/.exec(all.filter((l) => l.startsWith("result:")).at(-1) ?? "");
  if (all.some(infraLine) || (code && Number(code[1]) >= FIRST_STOP_CODE)) return false;
  return all.some((l) => FAILED_COUNT.some((re) => re.test(l))) || fromLog(all.join("\n")).length > 0;
}

/** Failing tests and a failed static check: both block. A failed test step without proof of a failing test is a check finding. */
export function testFindings(output, failedList = [], staticText = "", failed = true) {
  const out = [];
  if (staticText) out.push(make(["static"], "high", `static checks failed: ${clean(staticText, 400)}`, true));
  if (failed) {
    const result = lines(output).filter((l) => l.startsWith("result:")).at(-1) ?? "";
    const names = failedList.map((l) => clean(l, 120)).filter(Boolean).slice(0, LIST_LIMIT);
    // the tests passed and the static check failed the step: that is the story's
    const noVerdict = !(staticText && result.startsWith("result: PASSED")) && !testsFailed(output);
    out.push(make(["tests"], "high", `the tests fail${result ? ` (${result.replace(/^result:\s*/, "")})` : ""}${names.length ? `: ${names.join("; ")}` : ""}`, true, noVerdict ? { check: true } : {}));
  }
  return out;
}

/** The OVER lines of the test budget: never blocking. */
export function budgetFindings(output) {
  return lines(output)
    .filter((l) => /^OVER\s/.test(l) && l.includes("no test-budget: reason"))
    .map((l) => make(["budget"], "medium", `test budget: ${l.replace(/^OVER\s+/, "")}`, false));
}

export const LEDGER_FILE = "reliability-findings.json";
const LEDGER_ID = /^F[1-9]\d{0,3}$/;

/** The findings of one round of the ledger (tools/risky-findings.mjs): its ids and its blocking marks, as the ledger has them. */
export function reliabilityFindings(round) {
  const out = [];
  for (const f of Array.isArray(round?.findings) ? round.findings : []) {
    if (typeof f?.text !== "string") continue;
    const ref = typeof f.id === "string" && LEDGER_ID.test(f.id) ? f.id : undefined;
    const sev = typeof f.severity === "string" && Object.hasOwn(RANK, f.severity) ? f.severity : (LINE.exec(f.text)?.[1]?.toLowerCase() ?? "medium");
    out.push(make(["reliability"], sev, f.text.replace(LEADING, ""), f.blocking === true, ref ? { ref } : {}, f.text));
  }
  return out;
}

/** What the reliability review said: blocked (a [high] point of the changed code), approved, or unclear (no APPROVE). */
export function reliabilityVerdict(text) {
  if (lines(text).some((l) => HIGH_BLOCKS.test(l))) return "blocked";
  return approves(text) ? "approved" : "unclear";
}

const merged = (a, b) => ({
  ...a,
  sources: [...new Set([...a.sources, ...b.sources])],
  severity: RANK[b.severity] > RANK[a.severity] ? b.severity : a.severity,
  blocking: a.blocking || b.blocking,
  // the two bodies are both kept when they differ
  text: a.text === b.text ? a.text : clean(`${a.text} | ${b.text}`, BODY_LIMIT),
  ...(a.ref === undefined && b.ref !== undefined ? { ref: b.ref } : {}),
  ...(a.check === true || b.check === true ? { check: true } : {}),
});

const mergeKey = (f) => {
  if (!f.file) return undefined;
  // the words of the title (the first TEXT_LIMIT characters), so a longer body under the same point does not split it
  const w = words(f.text.slice(0, TEXT_LIMIT));
  if (!w) return undefined;
  return f.line === undefined ? `${f.file}\u0000${w}` : `${f.file}\u0000${f.line}\u0000${w}`;
};

/**
 * One list from several lists (in the order given). Two findings are one when they share file and line and their words match,
 * or share file and words and both have no line. The same place with other words stays two findings. Ids: the reliability
 * ledger id (F<n>) when there is one, else a letter for the first source and a number.
 */
export function merge(lists) {
  const out = [];
  const byKey = new Map();
  for (const f of lists.flat()) {
    const k = mergeKey(f);
    const at = k === undefined ? undefined : byKey.get(k);
    if (at !== undefined) out[at] = merged(out[at], f);
    else {
      if (k !== undefined) byKey.set(k, out.length);
      out.push({ ...f });
    }
  }
  const letters = { tests: "T", static: "T", chain: "T", budget: "B", review: "C", security: "S", reliability: "R" };
  const counts = {};
  return out.map((f) => {
    const letter = letters[f.sources[0]] ?? "X";
    counts[letter] = (counts[letter] ?? 0) + 1;
    return { id: f.ref ?? `${letter}${counts[letter]}`, ...f };
  });
}

/** `tests` when a tests, static-check or chain-test finding is in the list, else `review`. A finding accepted by a standing decision does not count. */
export const roundCause = (findings) => (findings.filter((f) => !f.accepted).some((f) => f.sources.some((s) => s === "tests" || s === "static" || s === "chain")) ? "tests" : "review");

const ordered = (findings) => [...findings.filter((f) => f.blocking), ...findings.filter((f) => !f.blocking && !f.accepted), ...findings.filter((f) => !f.blocking && f.accepted)];
const place = (f) => (f.file ? ` ${f.file}${f.line === undefined ? "" : `:${f.line}`}` : "");

/** The printed list: blocking findings first, each line cut, the whole under PRINT_LIMIT characters. */
export function render(findings, head = "FINDINGS") {
  const blocking = findings.filter((f) => f.blocking).length;
  const accepted = findings.filter((f) => f.accepted).length;
  const out = [`${head}: ${findings.length} (${blocking} block${accepted ? `, ${accepted} accepted` : ""})`];
  let size = out[0].length;
  const list = ordered(findings);
  for (const [i, f] of list.entries()) {
    // only the printed line is cut; the file has the whole body
    const line = `- ${f.blocking ? "BLOCKS" : f.accepted ? "ACCEPTED" : "open"} ${f.id}${f.ref ? ` (${f.ref})` : ""} [${f.sources.join("+")}] ${f.severity}${place(f)}: ${clean(f.text, TEXT_LIMIT)}`;
    if (size + line.length + 1 > PRINT_LIMIT - 200) {
      out.push(`… ${list.length - i} more in ${FILE}`);
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join("\n");
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const validFinding = (f) =>
  isObject(f) && typeof f.id === "string" && Array.isArray(f.sources) && f.sources.every((s) => typeof s === "string") &&
  typeof f.severity === "string" && typeof f.text === "string" && typeof f.blocking === "boolean" &&
  (f.file === undefined || typeof f.file === "string") && (f.line === undefined || Number.isInteger(f.line)) && (f.ref === undefined || typeof f.ref === "string") &&
  (f.check === undefined || typeof f.check === "boolean") &&
  (f.accepted === undefined || (Array.isArray(f.accepted) && f.accepted.length <= 50 && f.accepted.every((a) => isObject(a) && typeof a.rule === "string" && typeof a.until === "string")));
const validPass = (p) => p === undefined || (isObject(p) && Array.isArray(p.findings) && p.findings.every(validFinding));

/** The stored snapshot: { version: 1, collect?, confirm? }. Missing file: an empty snapshot. Throws Error when it is not valid. */
export function readSnapshot(runDir) {
  let text;
  try {
    text = readFileSync(join(runDir, FILE), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { version: 1 };
    throw new Error("findings.json cannot be read", { cause: e });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("findings.json is not valid JSON", { cause: e });
  }
  if (!isObject(data) || data.version !== 1 || Object.keys(data).some((k) => !["version", "collect", "confirm"].includes(k)) || !validPass(data.collect) || !validPass(data.confirm)) {
    throw new Error("findings.json has an unexpected shape");
  }
  return data;
}

/** Writes the snapshot to a temporary file and renames it. Throws on failure; the earlier file stays. */
export function writeSnapshot(runDir, data) {
  const file = join(runDir, FILE);
  const tmp = `${file}.tmp`;
  try {
    // A link planted at the temporary name is removed (never followed), and the file is made new: flag "wx" is O_EXCL.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the original error is the one to report */
    }
    throw e;
  }
}

/**
 * The ledger of the reliability review (reliability-findings.json): undefined when there is none. Throws when it cannot be read or has
 * an unexpected shape. The findings come from this file, not from the printed output of a step, which the engine cuts to its last
 * 20,000 characters.
 */
export function readLedger(runDir) {
  let text;
  try {
    text = readFileSync(join(runDir, LEDGER_FILE), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw new Error(`${LEDGER_FILE} cannot be read`, { cause: e });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${LEDGER_FILE} is not valid JSON`, { cause: e });
  }
  const sound = (r) => isObject(r) && Array.isArray(r.findings) && r.findings.every((f) => isObject(f) && typeof f.text === "string");
  if (!isObject(data) || !Array.isArray(data.rounds) || !data.rounds.every(sound)) throw new Error(`${LEDGER_FILE} has an unexpected shape`);
  return data;
}

/** A file of the run folder that may be missing (no text), but whose read error stops the step: a finding must not be lost by it. */
const readText = (runDir, name) => {
  try {
    return readFileSync(join(runDir, name), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return "";
    throw new Error(`${name} cannot be read`, { cause: e });
  }
};

/** The style findings the owner accepts by a standing decision (#1758): one finding that never blocks. Throws when static-accepted.json is unreadable. */
export function acceptedFindings(runDir) {
  const data = readAccepted(runDir);
  if (!data?.rules.length) return [];
  const list = data.rules.map((r) => ({ rule: r.rule, until: r.until }));
  const names = data.rules.map((r) => `${r.rule} (${r.count})`).join(", ");
  const decisions = list.map((r) => `${r.rule} until ${dayOf(r.until)}`).join("; ");
  return [make(["static"], "low", `style findings accepted without a fix: ${names} (standing decision: ${decisions})`, false, { accepted: list })];
}

/** All findings of one pass. `pass` is collect or confirm. */
export function gather(env, runDir, pass) {
  const [tests, budget, review] = pass === "confirm" ? ["RUN_TESTS_1", "TEST_BUDGET_2", "REVIEW_2"] : ["RUN_TESTS", "TEST_BUDGET_1", "REVIEW_1"];
  const out = (step) => env[`FACTORY_OUT_${step}`] ?? "";
  const lists = [];
  if (ranIn(env, tests, pass)) {
    lists.push(testFindings(out(tests), lines(readText(runDir, "failed-tests.txt")), clean(readText(runDir, "static-failed"), 400), env[`FACTORY_FAILED_${tests}`] === "1"));
    lists.push(acceptedFindings(runDir));
  }
  if (ranIn(env, budget, pass)) lists.push(budgetFindings(out(budget)));
  if (ranIn(env, review, pass)) lists.push(reviewFindings(out(review)));
  if (ranIn(env, "SECURITY_REVIEW", pass)) lists.push(securityFindings(out("SECURITY_REVIEW")));
  if (ranIn(env, "RISKY_COLLECT", pass)) {
    // Nothing here is read from the printed output of risky_collect: the engine keeps only its last 20,000 characters, so a long ledger
    // would lose its head. The findings come from the ledger file, the verdict from the review itself, the chain status from risky_check.
    const round = readLedger(runDir)?.rounds.at(-1);
    const n = num(env.FACTORY_RAN_RELIABILITY_REVIEW);
    if (!ranIn(env, "RELIABILITY_REVIEW", pass) || !round || Number(round.review) !== n) {
      throw new Error(`the reliability ledger has no round for the newest review (${n})`);
    }
    const rel = reliabilityFindings(round);
    lists.push(rel);
    const check = out("RISKY_CHECK");
    if (ranIn(env, "RISKY_CHECK", pass) && /^RISKY: missing\s*$/m.test(check)) {
      const all = lines(check).filter((l) => /^(?:FAILED|NOT RUN|NO SLOT|TIMEOUT|CANNOT CHECK)\b/.test(l));
      const proof = all.slice(0, 5).map((l) => clean(l, 150));
      // only proof lines that are all FAILED are a verdict on the story; any check that could not finish (or no proof) is a check fault
      const extra = all.length && all.every((l) => l.startsWith("FAILED")) ? {} : { check: true };
      lists.push([make(["chain"], "high", `a chain test of a risky area has no proof from this run${proof.length ? `: ${proof.join("; ")}` : ""}`, true, extra)]);
    }
    // Fail closed: a blocked verdict with no blocking ledger entry, and a review without a clear verdict, still block.
    const verdict = reliabilityVerdict(out("RELIABILITY_REVIEW"));
    if (verdict === "blocked" && !rel.some((f) => f.blocking)) {
      lists.push([make(["reliability"], "high", "the reliability review blocks, but the ledger has no blocking entry for it; read the review", true, { check: true })]);
    }
    if (verdict === "unclear" && !rel.some((f) => f.blocking)) {
      lists.push([make(["reliability"], "high", "the reliability review gave no clear VERDICT: APPROVE and no blocking [high] [changed] finding; read the review", true, { check: true })]);
    }
  }
  return merge(lists);
}

/** The collect pass: writes findings.json and returns what the step prints. Throws when the file cannot be written. */
export function collectFindings(env, runDir) {
  const findings = gather(env, runDir, "collect");
  writeSnapshot(runDir, { version: 1, collect: { cause: roundCause(findings), findings } });
  return { findings, text: [render(findings), `ROUND_CAUSE: ${roundCause(findings)}`, `NEXT: ${findings.some((f) => !f.accepted) ? "fix" : "none"}`].join("\n"), ok: true };
}

export const STOP_PREFIX = "FINDINGS_STOP:";

/**
 * The last line of a stop: `FINDINGS_STOP: story — …` when the story's own blocking findings are left, `FINDINGS_STOP: check — …`
 * when a check failed closed (any blocker made by the step itself). "" when nothing blocks. Only ids and source names are printed.
 */
export function stopLine(findings) {
  const blockers = findings.filter((f) => f.blocking);
  if (!blockers.length) return "";
  const kind = blockers.some((f) => f.check === true) ? "check" : "story";
  const sorted = [...blockers.filter((f) => f.check === true), ...blockers.filter((f) => f.check !== true)];
  const named = sorted.slice(0, 5).map((f) => `${f.id} ${f.sources.join("+")}`).join(", ");
  const more = sorted.length > 5 ? `, ${sorted.length - 5} more` : "";
  return `${STOP_PREFIX} ${kind} — the confirm pass failed: ${blockers.length} blocking finding(s) left after the last fix round (${named}${more}); there is no second fix pass. The whole list is in ${FILE}.`;
}

/** The confirm pass: adds what is left to findings.json. ok is false when a blocking finding is left. Throws on an invalid file. */
export function confirmFindings(env, runDir, secondRound = false) {
  const snapshot = readSnapshot(runDir);
  const findings = gather(env, runDir, "confirm");
  writeSnapshot(runDir, { ...snapshot, version: 1, confirm: { findings } });
  const left = findings.filter((f) => f.blocking).length;
  const text = [render(findings, "FINDINGS_LEFT")];
  // A second fix round, once: an earlier confirm step after the newest findings_list means both rounds are used.
  // Only a step that asks for it (`--second-round`) has a route for it: a run saved with older steps must fail here, as before.
  const again = secondRound && left > 0 && num(env.FACTORY_RAN_FINDINGS_CONFIRM) <= num(env.FACTORY_RAN_FINDINGS_LIST);
  if (again) text.push(`${left} blocking finding(s) are left after the first fix round; there is one more.`, "NEXT: fix");
  else if (left) text.push(`stopped: ${left} blocking finding(s) are left after the last fix round. The whole list is in ${FILE}.`, stopLine(findings));
  return { findings, text: text.join("\n"), ok: left === 0 || again, again };
}

function main() {
  const [command, runDir, ...rest] = process.argv.slice(2);
  if (command === "verdict" && !runDir) {
    const review = process.env.FACTORY_OUT_RELIABILITY_REVIEW ?? "";
    const verdict = reliabilityVerdict(review);
    console.log(`RELIABILITY: ${review.trim() ? "review" : "none"}`);
    console.log(`RELIABILITY_VERDICT: ${verdict}`);
    return;
  }
  const secondRound = command === "confirm" && rest.length === 1 && rest[0] === "--second-round";
  if (!["collect", "confirm"].includes(command) || !runDir || (rest.length && !secondRound)) {
    process.stderr.write("usage: findings-list.mjs collect <run-dir> | confirm <run-dir> [--second-round] | verdict\n");
    process.exitCode = 2;
    return;
  }
  try {
    const r = command === "collect" ? collectFindings(process.env, runDir) : confirmFindings(process.env, runDir, secondRound);
    console.log(r.text);
    if (!r.ok) process.exitCode = 1;
  } catch (e) {
    console.log(`findings: the list could not be ${command === "collect" ? "written" : "checked"} (${e?.code ?? e?.message ?? "error"}) — the run stops here, the work is kept`);
    process.exitCode = 1;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
