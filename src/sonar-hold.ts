// The decisions of the release hold (#1536). Pure: values in, values out. tools/sonar-hold does the git and file work, and
// src/engine/sonar-step.ts keeps the records. Server text is used only in `renderHold`, as one safe line in a code span.
import { createHash } from "node:crypto";
import { isSonarObject } from "./sonar-check.js";
import { orderFindings, parseFindingsFile } from "./sonar-fix.js";
import { ALL_MAX, LIST_MAX, safeText, type SonarListedFinding } from "./sonar-scan.js";

/** The files of the run folder: the engine's input of the step, the record the step leaves, and its part of the pull request. */
export const RECORDS_IN = "sonar-records-in.json";
export const RECORD_OUT = "sonar-record.json";
export const HOLD_REPORT = "sonar-hold.md";
/** The newest records kept per repository (the one last used as baseline is kept too). */
export const RECORDS_KEEP = 5;
/** The listed findings and the Info ones, each at most `ALL_MAX`. */
export const RECORD_MAX_KEYS = 2 * ALL_MAX;

const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{16}$/;

export interface SonarScanRecord {
  commit: string;
  at: string;
  /** Hashes (`keyHash`) of the keys of every open finding, Info too. Hashes keep the record small and hold no server text. */
  keys: string[];
}

export const keyHash = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);

export interface HoldInput {
  hold: boolean;
  /** Null: the stored records could not be read. */
  records: SonarScanRecord[] | null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const isHashes = (v: unknown): v is string[] => Array.isArray(v) && v.length <= RECORD_MAX_KEYS && v.every((k) => typeof k === "string" && HASH.test(k));

function scanRecord(v: unknown): SonarScanRecord | undefined {
  if (!isSonarObject(v)) return undefined;
  const { commit, at, keys } = v;
  if (typeof commit !== "string" || !COMMIT.test(commit) || typeof at !== "string" || !isHashes(keys)) return undefined;
  return { commit, at, keys };
}

export function holdInputContent(hold: boolean, records: SonarScanRecord[] | null): string {
  return `${JSON.stringify({ version: 1, hold, records })}\n`;
}

export function parseHoldInput(text: string): HoldInput | undefined {
  const doc = parseJson(text);
  if (!isSonarObject(doc) || doc.version !== 1 || typeof doc.hold !== "boolean") return undefined;
  if (doc.records === null) return { hold: doc.hold, records: null };
  if (!Array.isArray(doc.records)) return undefined;
  const records: SonarScanRecord[] = [];
  for (const raw of doc.records as unknown[]) {
    const r = scanRecord(raw);
    if (!r) return undefined;
    records.push(r);
  }
  return { hold: doc.hold, records };
}

export interface ScannedFindings {
  /** The commit that was scanned. */
  commit: string;
  open: SonarListedFinding[];
  /** The hashes of every open key; undefined when the Info findings could not be read, so the list is not complete. */
  keys: string[] | undefined;
}

/** `sonar-findings.json` with its commit; undefined when it cannot be read whole or names no commit. */
export function parseScanned(text: string): ScannedFindings | undefined {
  const open = parseFindingsFile(text);
  const doc = parseJson(text);
  if (!open || !isSonarObject(doc) || typeof doc.commit !== "string" || !COMMIT.test(doc.commit)) return undefined;
  const info: unknown = doc.infoKeys ?? [];
  if (!Array.isArray(info) || !info.every((k): k is string => typeof k === "string")) return undefined;
  const keys = doc.infoMissing === true ? undefined : [...new Set([...open.map((f) => f.key), ...info].map(keyHash))];
  return { commit: doc.commit, open, keys };
}

const newestFirst = (a: SonarScanRecord, b: SonarScanRecord): number => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);

/** The newest record whose commit reached the main branch. */
export function pickBaseline(records: readonly SonarScanRecord[], reached: (commit: string) => boolean): SonarScanRecord | undefined {
  return [...records].sort(newestFirst).find((r) => reached(r.commit));
}

/** The open Blockers and Highs that were not open at the baseline scan. */
export function newSerious(open: readonly SonarListedFinding[], base: SonarScanRecord): SonarListedFinding[] {
  const before = new Set(base.keys);
  return orderFindings(open.filter((f) => (f.severity === "Blocker" || f.severity === "High") && !before.has(keyHash(f.key))));
}

export type HoldOutcome =
  | { state: "held"; found: SonarListedFinding[] }
  | { state: "clear" }
  | { state: "no-record" }
  | { state: "not-checked"; why: string };

/** `why`: fixed text for a missing list. Without a list or without an earlier record nothing is held. */
export function decideHold(open: readonly SonarListedFinding[] | undefined, base: SonarScanRecord | undefined, why: string): HoldOutcome {
  if (!open) return { state: "not-checked", why };
  if (!base) return { state: "no-record" };
  const found = newSerious(open, base);
  return found.length ? { state: "held", found } : { state: "clear" };
}

const branchName = (b: string, other: string): string => b.replace(/[^\w./-]/g, "_").slice(0, 100) || other;

/** The part of the pull request (or of the release question of a local project). */
export function renderHold(o: HoldOutcome, branches: { develop: string; main: string }, local: boolean): string {
  const develop = branchName(branches.develop, "develop");
  const main = branchName(branches.main, "main");
  if (o.state === "not-checked") return `**Release hold:** not checked — ${o.why}; nothing is held.\n`;
  if (o.state === "no-record") return `**Release hold:** nothing is held — there is no earlier scan of a commit that reached \`${main}\` to compare with.\n`;
  if (o.state === "clear") return `**Release hold:** no new Blocker or High finding since the last commit that reached \`${main}\`.\n`;
  const out = [
    local ? "#### New serious SonarQube findings" : "#### Held as a draft: new serious SonarQube findings",
    "",
    `These Blocker or High findings are still open on \`${develop}\` and were not open at the scan of the last commit that reached \`${main}\`:`,
    "",
  ];
  for (const f of o.found.slice(0, LIST_MAX)) {
    const where = f.path ? ` — \`${safeText(f.path, undefined, 200)}${f.line ? `:${f.line}` : ""}\`` : "";
    out.push(`- **${f.severity}** \`${safeText(f.rule, undefined, 100)}\` \`${safeText(f.message)}\`${where}`);
  }
  if (o.found.length > LIST_MAX) out.push(`- … and ${o.found.length - LIST_MAX} more`);
  if (!local) out.push("", "_You can still mark the pull request ready and merge it._");
  return `${out.join("\n")}\n`;
}

/** The fixed route line of the step: `SONAR HOLD: held` starts only for a held release. */
export function holdLine(o: HoldOutcome): string {
  if (o.state === "held") return `SONAR HOLD: held — ${o.found.length} new Blocker or High findings`;
  if (o.state === "clear") return "SONAR HOLD: not held — no new Blocker or High finding";
  if (o.state === "no-record") return "SONAR HOLD: not held — no earlier record";
  return `SONAR HOLD: not held — not checked: ${o.why}`;
}

export function recordOutContent(commit: string, keys: string[], base: string): string {
  return `${JSON.stringify({ version: 1, commit, keys, base })}\n`;
}

export function parseRecordOut(text: string): { commit: string; keys: string[]; base: string } | undefined {
  const doc = parseJson(text);
  if (!isSonarObject(doc) || doc.version !== 1) return undefined;
  const { commit, keys, base } = doc;
  if (typeof commit !== "string" || !COMMIT.test(commit) || !isHashes(keys)) return undefined;
  if (typeof base !== "string" || (base !== "" && !COMMIT.test(base))) return undefined;
  return { commit, keys, base };
}

/** The records to keep after `next`: one per commit, the newest `RECORDS_KEEP`, and the one last used as baseline. */
export function keptRecords(records: readonly SonarScanRecord[], next: SonarScanRecord, base: string): SonarScanRecord[] {
  const all = [next, ...records.filter((r) => r.commit !== next.commit).sort(newestFirst)];
  return all.filter((r, i) => i < RECORDS_KEEP || r.commit === base);
}
