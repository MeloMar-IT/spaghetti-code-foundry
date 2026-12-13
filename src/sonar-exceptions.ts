// The file of SonarQube findings that Claude and Codex both say are wrong (#1405, #1226): its format, how it is read, and the rule of the
// guard for it. Pure: values in, values out. tools/sonar-fix writes the file; no agent does.
import { createHash } from "node:crypto";
import { isSonarObject } from "./sonar-check.js";
import type { DiffFile } from "./sonar-lines.js";
import { safeText, type SonarSeverity } from "./sonar-scan.js";

export const EXCEPTIONS_PATH = "docs/SONAR_EXCEPTIONS.md";

/** One finding that was agreed to be a false alarm. Only Medium findings can be one. */
export interface SonarException {
  key: string;
  severity: SonarSeverity;
  rule: string;
  /** The file, as a path from the repository root. */
  path: string;
  line?: number;
  /** SHA-256 (hex) of the flagged code at the tested commit: see `codeFingerprint`. */
  fingerprint: string;
  /** The day the entry was made, YYYY-MM-DD. */
  date: string;
  /** A security finding. Missing: not known, handled as security. The reasons of such an entry are held back. */
  security?: boolean;
  /** Claude's reason. */
  claude: string;
  /** Codex's reason. */
  codex: string;
}

export const EXCEPTIONS_HEADER: readonly string[] = [
  "# SonarQube exceptions",
  "",
  "These SonarQube findings were left as they are, because Claude and Codex both said that SonarQube is wrong about them.",
  "The Foundry writes this file. Do not edit it by hand: the entries are checked.",
  "An entry counts only for a Medium finding of the same rule and file whose code has the same fingerprint. When that code changes, the entry no longer counts.",
];

/** The text of an entry for a security finding, instead of the reasons: the file may be public. */
export const SECURITY_REASON = "held back: this is a security finding. The reasons are in the report of the run, not in the repository.";

/** How many lines before and after the flagged line the fingerprint covers. */
export const FINGERPRINT_CONTEXT = 2;

const KEY = /^[\w.:-]{1,200}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_MAX = 300;

/** Only a key of this shape can be written to the file and found again. */
export const isExceptionKey = (key: string): boolean => KEY.test(key);
export const isFingerprint = (v: string): boolean => FINGERPRINT.test(v);
export const isExceptionDate = (v: string): boolean => DATE.test(v);

export const isExceptionsFile = (path: string): boolean => path.toLowerCase() === EXCEPTIONS_PATH.toLowerCase();

/** A rule or path that is written to the file as it is: `safeText` would not change or cut it. */
export const isWritable = (s: string): boolean => s !== "" && [...s].length <= TEXT_MAX && !s.includes("`") && safeText(s, undefined, TEXT_MAX) === s;

/**
 * The SHA-256 of the flagged line and up to two lines before and after it. Only line endings are normalized; all other whitespace counts.
 * Without a line the whole file is hashed. Undefined when the line is not in the file.
 */
export function codeFingerprint(fileText: string, line?: number): string | undefined {
  const text = fileText.replace(/\r\n?/g, "\n");
  let chosen = text;
  if (line !== undefined) {
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (!Number.isSafeInteger(line) || line < 1 || line > lines.length) return undefined;
    chosen = lines.slice(Math.max(0, line - 1 - FINGERPRINT_CONTEXT), line + FINGERPRINT_CONTEXT).join("\n");
  }
  return createHash("sha256").update(chosen, "utf8").digest("hex");
}

/** The path from the repository root of a SonarQube component: the project key and its colon are taken off. Undefined for an unsafe path. */
export function repoPath(component: string, projectKey: string): string | undefined {
  const prefix = `${projectKey}:`;
  const path = projectKey !== "" && component.startsWith(prefix) ? component.slice(prefix.length) : component;
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return undefined;
  if (path.split("/").some((part) => part === ".." || part === "")) return undefined;
  return path;
}

/** The identity of an entry: lossless, never shortened or changed by `safeText`. */
export const exceptionId = (e: { rule: string; path: string; fingerprint: string }): string => JSON.stringify([e.rule, e.path, e.fingerprint]);

/** The lines of one entry. It starts with an empty line. Rule and path are written as they are (see `isWritable`); reasons go through `safeText`. */
export function exceptionEntry(e: SonarException): string[] {
  const where = e.line === undefined ? e.path : `${e.path}:${e.line}`;
  const reasons = e.security === false ? [`- Claude: ${safeText(e.claude)}`, `- Codex: ${safeText(e.codex)}`] : [`- Reason: ${SECURITY_REASON}`];
  return [
    "",
    `## \`${e.rule}\` in \`${where}\``,
    "",
    `- Rule: \`${e.rule}\``,
    `- File: \`${e.path}\``,
    `- Line: ${e.line === undefined ? "none" : e.line}`,
    "- Severity: Medium",
    `- Fingerprint: \`${e.fingerprint}\``,
    `- Date: ${e.date}`,
    `- Key: \`${e.key}\``,
    ...reasons,
  ];
}

const RULE_LINE = /^- Rule: `([^`\n]{1,300})`$/gm;
const FILE_LINE = /^- File: `([^`\n]{1,300})`$/gm;
const SEVERITY_LINE = /^- Severity: ([^\n]{1,20})$/gm;
const FINGERPRINT_LINE = /^- Fingerprint: `([0-9a-f]{64})`$/gm;

/** The value of the one line of this shape in the block; undefined when there is none or more than one. */
function only(block: string, re: RegExp): string | undefined {
  const found = [...block.matchAll(re)];
  return found.length === 1 ? found[0]?.[1] : undefined;
}

/** The identities of the well-formed Medium entries of the file. An entry without a fingerprint (#1405) is not one. */
export function listedIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const block of text.split(/^## /m)) {
    const rule = only(block, RULE_LINE);
    const path = only(block, FILE_LINE);
    const fingerprint = only(block, FINGERPRINT_LINE);
    if (rule !== undefined && path !== undefined && fingerprint !== undefined && only(block, SEVERITY_LINE) === "Medium") {
      ids.add(exceptionId({ rule, path, fingerprint }));
    }
  }
  return ids;
}

/**
 * The file with the entries added. An empty file gets the header. An entry with an id that is already listed is not added again.
 * Undefined when the file does not end in a newline: nothing is appended to a file that is not whole lines.
 */
export function withExceptions(existing: string, agreed: readonly SonarException[]): string | undefined {
  if (existing !== "" && !existing.endsWith("\n")) return undefined;
  const have = listedIds(existing);
  const entries: string[] = [];
  for (const e of agreed) {
    if (!isExceptionKey(e.key) || !isFingerprint(e.fingerprint) || !isExceptionDate(e.date) || !isWritable(e.rule) || !isWritable(e.path)) continue;
    const id = exceptionId(e);
    if (have.has(id)) continue;
    have.add(id);
    entries.push(...exceptionEntry(e));
  }
  if (entries.length === 0) return existing;
  return `${existing}${[...(existing === "" ? EXCEPTIONS_HEADER : []), ...entries].join("\n")}\n`;
}

// ---- the file of agreed findings, for the guard ----

export const agreedFileContent = (agreed: readonly SonarException[]): string => `${JSON.stringify({ version: 1, agreed })}\n`;

function exception(v: unknown): SonarException | undefined {
  if (!isSonarObject(v)) return undefined;
  const { key, severity, rule, path, line, claude, codex, fingerprint, date, security } = v;
  if (typeof key !== "string" || !isExceptionKey(key) || severity !== "Medium") return undefined;
  if (typeof rule !== "string" || typeof path !== "string" || typeof claude !== "string" || typeof codex !== "string") return undefined;
  if (claude.trim() === "" || codex.trim() === "") return undefined;
  if (typeof fingerprint !== "string" || !isFingerprint(fingerprint) || typeof date !== "string" || !isExceptionDate(date)) return undefined;
  if (security !== undefined && typeof security !== "boolean") return undefined;
  if (line !== undefined && !(typeof line === "number" && Number.isSafeInteger(line) && line > 0)) return undefined;
  return {
    key,
    severity,
    rule,
    path,
    fingerprint,
    date,
    claude,
    codex,
    ...(line === undefined ? {} : { line }),
    ...(security === undefined ? {} : { security }),
  };
}

/** The agreed findings of the file; none when it cannot be read whole. An entry that is not a Medium finding makes the whole file unreadable. */
export function parseAgreed(text: string): SonarException[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  if (!isSonarObject(doc) || doc.version !== 1 || !Array.isArray(doc.agreed)) return [];
  const out: SonarException[] = [];
  for (const raw of doc.agreed as unknown[]) {
    const e = exception(raw);
    if (!e) return [];
    out.push(e);
  }
  return out;
}

// ---- the guard rule ----

export type ExceptionsChange = { ok: true } | { ok: false; line?: number };

/**
 * Is this change of the exceptions file exactly what the tool writes for the agreed findings? The file stays at its own path; nothing is
 * removed, renamed or deleted; the added lines are the entries of the agreed Medium findings, in order. The diff has the whole file.
 */
export function exceptionsChange(file: DiffFile, agreed: readonly SonarException[]): ExceptionsChange {
  const path = file.newPath ?? file.oldPath ?? "";
  if (file.newPath === undefined || path !== EXCEPTIONS_PATH || (file.oldPath !== undefined && file.oldPath !== file.newPath)) return { ok: false };
  const removed = file.lines.find((l) => l.kind === "-");
  if (removed) return { ok: false, line: removed.oldLine };
  if (agreed.length === 0 || agreed.some((e) => e.severity !== "Medium")) return { ok: false };
  const kept = file.lines.filter((l) => l.kind === " ").map((l) => l.text);
  const before = kept.length === 0 ? "" : `${kept.join("\n")}\n`;
  if (file.oldPath === undefined && before !== "") return { ok: false };
  const after = withExceptions(before, agreed);
  if (after === undefined || !after.startsWith(before)) return { ok: false };
  const expected = after.slice(before.length).replace(/\n$/, "").split("\n");
  const added = file.lines.filter((l) => l.kind === "+");
  const same = added.length === expected.length && added.every((l, i) => l.text === expected[i]);
  return same ? { ok: true } : { ok: false, line: added.find((l, i) => l.text !== expected[i])?.newLine ?? added[0]?.newLine };
}
