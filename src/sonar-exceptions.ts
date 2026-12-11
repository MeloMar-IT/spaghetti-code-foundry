// The file of SonarQube findings that Claude and Codex both say are wrong (#1405): its format, how it is read, and the rule of the
// guard for it. Pure: values in, values out. tools/sonar-fix writes the file; no agent does.
import { isSonarObject } from "./sonar-check.js";
import type { DiffFile } from "./sonar-lines.js";
import { safeText, type SonarSeverity } from "./sonar-scan.js";

export const EXCEPTIONS_PATH = "docs/SONAR_EXCEPTIONS.md";

/** One finding that was agreed to be a false alarm. Only Medium findings can be one. */
export interface SonarException {
  key: string;
  severity: SonarSeverity;
  rule: string;
  path: string;
  line?: number;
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
];

const KEY = /^[\w.:-]{1,200}$/;
const KEY_LINE = /^- Key: `([\w.:-]{1,200})`$/gm;

/** Only a key of this shape can be written to the file and found again. */
export const isExceptionKey = (key: string): boolean => KEY.test(key);

export const isExceptionsFile = (path: string): boolean => path.toLowerCase() === EXCEPTIONS_PATH.toLowerCase();

/** The lines of one entry. It starts with an empty line. Every server or model text goes through `safeText`. */
export function exceptionEntry(e: SonarException): string[] {
  const rule = safeText(e.rule, undefined, 100);
  const path = safeText(e.path, undefined, 200);
  const where = e.line === undefined ? path : `${path}:${e.line}`;
  return [
    "",
    `## \`${rule}\` in \`${where}\``,
    "",
    `- Rule: \`${rule}\``,
    `- File: \`${path}\``,
    `- Line: ${e.line === undefined ? "none" : e.line}`,
    `- Key: \`${e.key}\``,
    `- Claude: ${safeText(e.claude)}`,
    `- Codex: ${safeText(e.codex)}`,
  ];
}

/** The keys of the well-formed `- Key:` lines of the file. */
export function listedKeys(text: string): Set<string> {
  return new Set([...text.matchAll(KEY_LINE)].map((m) => m[1]!));
}

/**
 * The file with the entries added. An empty file gets the header. A key that is already listed is not added again.
 * Undefined when the file does not end in a newline: nothing is appended to a file that is not whole lines.
 */
export function withExceptions(existing: string, agreed: readonly SonarException[]): string | undefined {
  if (existing !== "" && !existing.endsWith("\n")) return undefined;
  const have = listedKeys(existing);
  const entries: string[] = [];
  for (const e of agreed) {
    if (!isExceptionKey(e.key) || have.has(e.key)) continue;
    have.add(e.key);
    entries.push(...exceptionEntry(e));
  }
  if (entries.length === 0) return existing;
  return `${existing}${[...(existing === "" ? EXCEPTIONS_HEADER : []), ...entries].join("\n")}\n`;
}

// ---- the file of agreed findings, for the guard ----

export const agreedFileContent = (agreed: readonly SonarException[]): string => `${JSON.stringify({ version: 1, agreed })}\n`;

function exception(v: unknown): SonarException | undefined {
  if (!isSonarObject(v)) return undefined;
  const { key, severity, rule, path, line, claude, codex } = v;
  if (typeof key !== "string" || !isExceptionKey(key) || severity !== "Medium") return undefined;
  if (typeof rule !== "string" || typeof path !== "string" || typeof claude !== "string" || typeof codex !== "string") return undefined;
  if (claude.trim() === "" || codex.trim() === "") return undefined;
  if (line !== undefined && !(typeof line === "number" && Number.isSafeInteger(line) && line > 0)) return undefined;
  return { key, severity, rule, path, claude, codex, ...(line === undefined ? {} : { line }) };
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
