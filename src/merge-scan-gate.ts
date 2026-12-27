/**
 * The security gate before the merge (#1720): the decisions. The git and process work is in tools/merge-scan-gate.mjs, the SARIF
 * reader in sarif.ts, the scanner runner in fast-scan.ts. A scanner runs on the base and on the head commit of a story; a finding
 * the head adds at or above the level blocks the merge, and so does a scanner without a usable result (fail closed).
 */
import { createHash } from "node:crypto";
import { orderScanFindings, hideTokens, SCAN_COMMANDS_MAX, scanDataBlock } from "./fast-scan.js";
import type { SarifFinding } from "./sarif.js";
import { safeText } from "./sonar-scan.js";
import { ACCEPTED_MAX, BLOCKING_LIST_MAX, GATE_FILE_MAX, REASON_MAX } from "./gate-files.js";

// the names and limits live in gate-files.ts (no imports); they are exported from here too
export { ACCEPT_RECORD_DIR, ACCEPTANCE_RECORD_RE, ACCEPTED_MAX, ACCEPTED_PATH, BLOCKING_FILE, BLOCKING_LIST_MAX, GATE_DIR, GATE_FILE_MAX, REASON_MAX } from "./gate-files.js";

export type GateLevel = "error" | "warning" | "note";
export const GATE_LEVELS: readonly GateLevel[] = ["error", "warning", "note"];

/** The level of the setting: empty is `error`; case and spaces around it do not matter. Anything else: undefined. */
export function gateLevel(value: string | undefined): GateLevel | undefined {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "") return "error";
  return GATE_LEVELS.find((l) => l === v);
}

/** True when `level` is as serious as `min` or more. */
export function atOrAbove(level: GateLevel, min: GateLevel): boolean {
  return GATE_LEVELS.indexOf(level) <= GATE_LEVELS.indexOf(min);
}

/**
 * The scanner lines of the setting: one per line, without blank lines and `#` lines; `off`, `no` or `none` alone: none.
 * More than SCAN_COMMANDS_MAX lines are all kept and `tooMany` is set: the gate never runs only the first ones.
 */
export function gateCommands(value: string | undefined): { commands: string[]; tooMany: boolean } {
  const lines = (value ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  if (lines.length === 1 && /^(?:off|no|none)$/i.test(lines[0] ?? "")) return { commands: [], tooMany: false };
  return { commands: lines, tooMany: lines.length > SCAN_COMMANDS_MAX };
}

/** All white space becomes one space, the ends are trimmed. Never cut: two lines must not look equal because of a cut. */
export function normaliseSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A finding with its normalised snippet (empty when there is none). `file` is the repository path, or "". */
export interface GateFinding extends SarifFinding {
  snippet: string;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * The identity of a finding: tool, rule, file and the digest of what it stands on. That is the scanner's partial fingerprints when
 * it gives some, else the normalised snippet, else (a choice of the gate) the message. The line is left out: lines move.
 */
export function gateFingerprint(f: GateFinding): string {
  const [kind, identity] = f.partial ? ["pf", f.partial] : f.snippet !== "" ? ["snippet", f.snippet] : ["message", f.message];
  return sha([f.tool, f.rule, f.file, kind, sha(identity)].join("\0"));
}

/** The findings of the head whose fingerprint is not among the base's, in the head's order. Two copies of a new one are both new. */
export function newFindings(base: readonly GateFinding[], head: readonly GateFinding[]): GateFinding[] {
  const known = new Set(base.map(gateFingerprint));
  return head.filter((f) => !known.has(gateFingerprint(f)));
}

/** What one commit gave: the problems (a scanner without a usable result) and the findings that could be read. */
export interface GateSide {
  problems: string[];
  findings: GateFinding[];
}

/** A finding a person accepted (#1721): tied to the finding's gate fingerprint and to the commit it was accepted on. */
export interface GateAcceptance {
  fingerprint: string;
  commit: string;
  by: string;
  at: string;
  reason: string;
}

export interface GateInput {
  level: GateLevel;
  base: GateSide;
  head: GateSide;
  baseCommit: string;
  headCommit: string;
  /** The acceptances of this run. One counts for a finding whose gate fingerprint it names, whatever the commit. */
  accepted?: readonly GateAcceptance[];
}

/** A finding the gate blocks on, as it is kept for a person: cleaned texts, no code snippet, no partial fingerprint. */
export interface GateBlockingFinding {
  fingerprint: string;
  tool: string;
  rule: string;
  file: string;
  line: number;
  level: GateLevel;
  message: string;
}

export interface GateDecision {
  block: boolean;
  lines: string[];
  /** Every finding at or above the level that the head adds (accepted or not); empty when a scanner had a problem. */
  blocking: GateBlockingFinding[];
  accepted: { finding: GateBlockingFinding; acceptance: GateAcceptance }[];
}

const short = (sha1: string): string => sha1.slice(0, 7);
const where = (f: GateBlockingFinding): string => (f.file === "" ? "(no file)" : `${f.file}${f.line > 0 ? `:${f.line}` : ""}`);

/** The identity was taken from the uncut texts; only what is kept for a person is redacted, made safe and cut. */
function blockingFinding(f: SarifFinding, fingerprint: string): GateBlockingFinding {
  const max = 1000;
  const clean = (s: string, n: number): string => safeText(hideTokens(s).slice(0, max), undefined, n);
  return { fingerprint, tool: clean(f.tool, 100), rule: clean(f.rule, 100), file: clean(f.file, 300), line: f.line, level: f.level, message: clean(f.message, 300) };
}

export function gateDecision(o: GateInput): GateDecision {
  const problems = [...o.head.problems, ...o.base.problems];
  if (problems.length > 0) {
    return {
      block: true,
      lines: [
        ...problems,
        "security gate: blocked — a scanner gave no usable result, so the change cannot be judged. Fix the scanner or merge_gate_cmds, then start a new run.",
      ],
      blocking: [],
      accepted: [],
    };
  }
  const added = newFindings(o.base.findings, o.head.findings);
  const atLevel = added.filter((f) => atOrAbove(f.level, o.level));
  const prints = new Map<SarifFinding, string>(atLevel.map((f): [SarifFinding, string] => [f, gateFingerprint(f)]));
  const blocking = orderScanFindings(atLevel).map((f) => blockingFinding(f, prints.get(f) ?? ""));
  const byPrint = new Map((o.accepted ?? []).map((a): [string, GateAcceptance] => [a.fingerprint, a]));
  const accepted: GateDecision["accepted"] = [];
  const open: GateBlockingFinding[] = [];
  for (const f of blocking) {
    const acceptance = byPrint.get(f.fingerprint);
    if (acceptance) accepted.push({ finding: f, acceptance });
    else open.push(f);
  }
  const at = `(base ${short(o.baseCommit)}, head ${short(o.headCommit)})`;
  if (open.length > 0) {
    const counts = accepted.length > 0 ? `, ${accepted.length} accepted, ${open.length} still open` : "";
    const rest = blocking.length > BLOCKING_LIST_MAX ? ` The run's page lists the first ${BLOCKING_LIST_MAX}: the other ${blocking.length - BLOCKING_LIST_MAX} must be fixed, they cannot be accepted.` : "";
    return {
      block: true,
      lines: [
        `security gate: blocked — the change adds ${blocking.length} finding(s) at level ${o.level} or above${counts} ${at}:`,
        scanDataBlock(open),
        `Fix them on the feature branch in the run's workspace (commit the fix), or have a person with the right accept each one with a reason on the run's page (Details → Evidence) and resume the run; or change the setting and start a new run: a resumed run keeps its settings.${rest}`,
      ],
      blocking,
      accepted,
    };
  }
  const below = added.length - atLevel.length;
  const old = o.head.findings.length - added.length;
  if (accepted.length === 0) {
    return {
      block: false,
      lines: [`security gate: passed — the change adds no finding at level ${o.level} or above (${below} new below it, ${old} already on the base)`],
      blocking,
      accepted,
    };
  }
  return {
    block: false,
    lines: [
      `security gate: passed — every finding at level ${o.level} or above that the change adds is accepted (${accepted.length} accepted, ${below} new below it, ${old} already on the base)`,
      ...accepted.map((a) => `security gate: accepted — ${a.finding.level} | ${a.finding.rule} | ${where(a.finding)} (accepted at ${short(a.acceptance.commit)})`),
    ],
    blocking,
    accepted,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
// C0 and C1 controls (also line breaks), zero-width, line and paragraph separators, bidi controls and the byte order mark
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

export const isFingerprint = (v: unknown): v is string => typeof v === "string" && HEX64.test(v);
export const isCommit = (v: unknown): v is string => typeof v === "string" && COMMIT.test(v);

/** The reason of an acceptance: trimmed, 1 to REASON_MAX characters on one line, no hidden characters, nothing that looks like a secret. Else undefined. */
export function acceptanceReason(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const r = v.trim();
  if (r === "" || [...r].length > REASON_MAX || HIDDEN.test(r) || hideTokens(r) !== r) return undefined;
  return r;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const sameKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(o).length === keys.length && keys.every((k) => k in o);
const isLevel = (v: unknown): v is GateLevel => v === "error" || v === "warning" || v === "note";

export interface GateBlockingFile {
  version: 1;
  base: string;
  head: string;
  level: GateLevel;
  findings: GateBlockingFinding[];
  /** Findings the file does not list (the cap). They count as open. */
  more: number;
}

const FINDING_KEYS = ["fingerprint", "tool", "rule", "file", "line", "level", "message"] as const;

function parseBlockingFinding(v: unknown): GateBlockingFinding | undefined {
  if (!isRecord(v) || !sameKeys(v, FINDING_KEYS)) return undefined;
  const { fingerprint, tool, rule, file, line, level, message } = v;
  if (!isFingerprint(fingerprint) || typeof tool !== "string" || typeof rule !== "string" || typeof file !== "string" || typeof message !== "string") return undefined;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 0 || !isLevel(level)) return undefined;
  return { fingerprint, tool, rule, file, line, level, message };
}

/** True when the text is within the size the readers accept for a gate file (the reader rejects a larger one). */
export function fitsGateFile(text: string): boolean {
  return Buffer.byteLength(text) <= GATE_FILE_MAX;
}

/**
 * The list the gate wrote when it blocked: the open findings first, then the accepted ones, at most BLOCKING_LIST_MAX and at most
 * what fits GATE_FILE_MAX (a larger file would be unreadable, so nothing could be accepted); `more` counts the rest.
 */
export function blockingFileContent(d: GateDecision, o: { base: string; head: string; level: GateLevel }): string {
  const acceptedPrints = new Set(d.accepted.map((a) => a.finding.fingerprint));
  const all = [...d.blocking.filter((f) => !acceptedPrints.has(f.fingerprint)), ...d.blocking.filter((f) => acceptedPrints.has(f.fingerprint))];
  const render = (n: number): string => {
    const doc: GateBlockingFile = { version: 1, base: o.base, head: o.head, level: o.level, findings: all.slice(0, n), more: all.length - n };
    return `${JSON.stringify(doc)}\n`;
  };
  // the size grows with the count: the largest count that fits, by binary search
  let lo = 0;
  let hi = Math.min(all.length, BLOCKING_LIST_MAX);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsGateFile(render(mid))) lo = mid;
    else hi = mid - 1;
  }
  return render(lo);
}

/** Undefined when the text is not a blocking file in full: one bad entry rejects it. */
export function parseBlockingFile(text: string): GateBlockingFile | undefined {
  const doc = parseJson(text);
  if (!isRecord(doc) || !sameKeys(doc, ["version", "base", "head", "level", "findings", "more"]) || doc.version !== 1) return undefined;
  const { base, head, level, findings, more } = doc;
  if (!isCommit(base) || !isCommit(head) || !isLevel(level) || !Array.isArray(findings) || findings.length > BLOCKING_LIST_MAX) return undefined;
  if (typeof more !== "number" || !Number.isInteger(more) || more < 0) return undefined;
  const list: GateBlockingFinding[] = [];
  for (const f of findings) {
    const one = parseBlockingFinding(f);
    if (!one) return undefined;
    list.push(one);
  }
  return { version: 1, base, head, level, findings: list, more };
}

const ACCEPTANCE_KEYS = ["fingerprint", "commit", "by", "at", "reason"] as const;

/** The acceptances of a run. Undefined when the file cannot be used: one bad or duplicate entry, or too many, rejects all of it. */
export function parseAcceptedFile(text: string): GateAcceptance[] | undefined {
  const doc = parseJson(text);
  if (!isRecord(doc) || !sameKeys(doc, ["version", "accepted"]) || doc.version !== 1 || !Array.isArray(doc.accepted) || doc.accepted.length > ACCEPTED_MAX) return undefined;
  const out: GateAcceptance[] = [];
  const seen = new Set<string>();
  for (const e of doc.accepted) {
    if (!isRecord(e) || !sameKeys(e, ACCEPTANCE_KEYS)) return undefined;
    const { fingerprint, commit, by, at, reason } = e;
    if (!isFingerprint(fingerprint) || !isCommit(commit) || typeof by !== "string" || !UUID.test(by)) return undefined;
    if (typeof at !== "string" || !ISO_TIME.test(at) || Number.isNaN(Date.parse(at))) return undefined;
    if (typeof reason !== "string" || acceptanceReason(reason) !== reason || seen.has(fingerprint)) return undefined;
    seen.add(fingerprint);
    out.push({ fingerprint, commit, by, at, reason });
  }
  return out;
}

export function acceptedFileContent(list: readonly GateAcceptance[]): string {
  return `${JSON.stringify({ version: 1, accepted: list })}\n`;
}

/**
 * The record the server writes when it accepts one finding (#1721), so the run evidence names the acceptance even when no later gate
 * pass uses it. Named by its content; never changed.
 */
export function acceptanceEntryRecord(a: GateAcceptance): { name: string; text: string } {
  const text = `${JSON.stringify({ version: 1, fingerprint: a.fingerprint, commit: a.commit, by: a.by, at: a.at, reason: a.reason })}\n`;
  return { name: `acceptance-${sha(text).slice(0, 16)}.json`, text };
}

/**
 * True when a server record (`logs/acceptance-*.json`) is the record of an acceptance that is in the list (#1897). The list only grows
 * and only the API writes it, so a record whose entry is not there is one left by an accept that stopped between its two writes.
 */
export function isCommittedEntryRecord(recordText: string, accepted: readonly GateAcceptance[]): boolean {
  return accepted.some((a) => acceptanceEntryRecord(a).text === recordText);
}

/**
 * The file of one gate pass that applied acceptances: what was accepted, by whom, when, why, and which finding it was. The name comes
 * from the content, so the same pass writes the same file and a file is never changed after it is written.
 */
export function acceptanceRecord(o: { base: string; head: string; level: GateLevel; accepted: GateDecision["accepted"] }): { name: string; text: string } {
  const accepted = o.accepted.map((a) => ({ ...a.acceptance, finding: a.finding }));
  const text = `${JSON.stringify({ version: 1, base: o.base, head: o.head, level: o.level, accepted })}\n`;
  return { name: `acceptance-${sha(text).slice(0, 16)}.json`, text };
}
