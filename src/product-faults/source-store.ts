// Faults a fault source reported (#1801): the fault itself is a plain alert in product-faults.json (only the fields every version knows);
// where it came from (the source, its key, the link and the culprit) lives beside it in `<name>.sources.json`, which an older Foundry never
// reads or writes, so a rollback or an older writer cannot drop it. Written after the fault file; a resend fills in a missing entry.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { writeAtomic } from "../engine/policy-store.js";
import { FAULT_SOURCE_NAME_RE, MAX_REPORT_KEY, type FaultReport } from "../fault-sources/contract.js";
import { safeSentence } from "../failure.js";
import { mergeSourceReport, sourceFingerprint, type ProductFault } from "./model.js";
import { isObject, keepDamaged, loadProductFaults, productFaultsFile, readProductFaults, RedactionUnavailableError } from "./store.js";

export const MAX_SOURCE_CULPRIT = 300;
export const MAX_SOURCE_LINK = 500;

/** Where a fault came from. `key` is the source's own id of it (kept only when it holds no secret). */
export interface FaultSourceEntry {
  source: string;
  key?: string;
  link?: string;
  culprit?: string;
}

export const sourcesFile = (file: string): string => `${file.replace(/\.json$/, "")}.sources.json`;

/** `v` when it is an https address without user or password, at most 500 characters; else undefined. */
export function safeLink(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_SOURCE_LINK) return undefined;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return undefined;
  } catch {
    return undefined;
  }
  return v;
}

function tidyEntry(v: unknown): FaultSourceEntry | undefined {
  if (!isObject(v)) return undefined;
  const { source, key, link, culprit } = v;
  if (typeof source !== "string" || !FAULT_SOURCE_NAME_RE.test(source)) return undefined;
  if (key !== undefined && !(typeof key === "string" && key.length >= 1 && key.length <= MAX_REPORT_KEY)) return undefined;
  if (culprit !== undefined && !(typeof culprit === "string" && culprit.length >= 1 && culprit.length <= MAX_SOURCE_CULPRIT)) return undefined;
  // a link that is not https (put there by hand, or by another writer) is dropped; the entry stays
  const goodLink = link === undefined ? undefined : safeLink(link);
  return { source, ...(key !== undefined ? { key } : {}), ...(goodLink !== undefined ? { link: goodLink } : {}), ...(culprit !== undefined ? { culprit } : {}) };
}

/**
 * The stored source entries by fault id. Missing: none. Not JSON or not version 1: none, and `broken`. A malformed entry is left out
 * (`partial`). Other read errors throw. A reader only reads; a writer keeps a damaged file first (see keepDamaged).
 */
export function readFaultSources(file: string = productFaultsFile()): { map: Map<string, FaultSourceEntry>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultSourceEntry>();
  let text: string;
  try {
    text = readFileSync(sourcesFile(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { map, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { map, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.sources)) return { map, broken: true, partial: false };
  const entries = Object.entries(j.sources);
  for (const [id, v] of entries) {
    const e = /^[0-9a-f]{64}$/.test(id) ? tidyEntry(v) : undefined;
    if (e) map.set(id, e);
  }
  return { map, broken: false, partial: map.size < entries.length };
}

/** The entry of one fault; undefined when there is none. Throws when the file cannot be read. */
export function readFaultSourceEntry(id: string, file: string = productFaultsFile()): FaultSourceEntry | undefined {
  return readFaultSources(file).map.get(id);
}

// ---- resolved notes (#1802) ----
// A fault source may say that a fault is resolved (a resolved PagerDuty incident). The note lives in its own file,
// `<name>.resolved.json`, which an older Foundry never reads or writes. The fault record itself does not change.

/** That a fault source said the fault is resolved: the source and the time the Foundry got the message (an ISO time). */
export interface FaultResolvedNote {
  source: string;
  at: string;
}

const MAX_NOTE_TIME = 40;
const FAULT_ID_RE = /^[0-9a-f]{64}$/;

export const resolvedFile = (file: string): string => `${file.replace(/\.json$/, "")}.resolved.json`;

function tidyNote(v: unknown): FaultResolvedNote | undefined {
  if (!isObject(v)) return undefined;
  const { source, at } = v;
  if (typeof source !== "string" || !FAULT_SOURCE_NAME_RE.test(source)) return undefined;
  if (typeof at !== "string" || at.length === 0 || at.length > MAX_NOTE_TIME || Number.isNaN(Date.parse(at))) return undefined;
  return { source, at };
}

/**
 * The stored resolved notes by fault id. Missing: none. Not JSON or not version 1: none, and `broken`. A malformed entry is left out
 * (`partial`). Other read errors throw. A reader only reads; a writer keeps a damaged file first (see keepDamaged).
 */
export function readFaultResolutions(file: string = productFaultsFile()): { map: Map<string, FaultResolvedNote>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultResolvedNote>();
  let text: string;
  try {
    text = readFileSync(resolvedFile(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { map, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { map, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.resolved)) return { map, broken: true, partial: false };
  const entries = Object.entries(j.resolved);
  for (const [id, v] of entries) {
    const n = FAULT_ID_RE.test(id) ? tidyNote(v) : undefined;
    if (n) map.set(id, n);
  }
  return { map, broken: false, partial: map.size < entries.length };
}

/** The note of one fault; undefined when there is none. Throws when the file cannot be read. */
export function readFaultResolved(id: string, file: string = productFaultsFile()): FaultResolvedNote | undefined {
  return readFaultResolutions(file).map.get(id);
}

/**
 * Notes that the fault with this source key is resolved. The caller holds withAuthLock; there is no await between read and write.
 * `unknown`: no such fault (nothing is stored). `unreadable`: the fault record cannot be read whole, so nothing can be said (nothing
 * is stored). `already`: noted before (nothing is written). `noted`: written now. A write error throws.
 */
export function recordSourceResolved(
  a: { repo: string; source: string; key: string; now: Date },
  file: string = productFaultsFile(),
): { id: string; state: "unknown" | "unreadable" | "noted" | "already"; at?: string } {
  const id = sourceFingerprint(a.repo.toLowerCase(), a.source, a.key);
  const faults = readProductFaults(file);
  if (faults.broken) return { id, state: "unreadable" };
  const partial = faults.partial === true;
  const known = faults.file.faults.some((f) => f.id === id);
  // a damaged read drops records: an id that is absent from it proves nothing
  if (!known) return { id, state: partial ? "unreadable" : "unknown" };
  const side = readFaultResolutions(file);
  const have = side.map.get(id);
  if (have) return { id, state: "already", at: have.at };
  keepDamaged(resolvedFile(file), side.broken, side.partial, a.now);
  const at = a.now.toISOString();
  const all = side.map;
  all.set(id, { source: a.source, at });
  const live = new Set(faults.file.faults.map((f) => f.id));
  const resolved = Object.fromEntries([...all].filter(([k]) => partial || live.has(k)));
  writeAtomic(resolvedFile(file), JSON.stringify({ version: 1, resolved }, null, 2) + "\n");
  return { id, state: "noted", at };
}

/** The fault was recorded, but its details (link, culprit) were not saved. The fault is kept; a resend of the same report fills them in. */
export class SourceDetailsError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("the details of the fault were not saved", options);
    this.name = "SourceDetailsError";
  }
}

/** The entry to store for a report: every text redacted on its full value first; a key or link that holds a secret is left out. */
function entryFor(source: string, report: FaultReport, redact: (t: string) => string): FaultSourceEntry {
  const link = safeLink(report.link);
  const culprit = report.culprit === undefined ? "" : safeSentence(redact(report.culprit), MAX_SOURCE_CULPRIT);
  return {
    source,
    ...(redact(report.key) === report.key ? { key: report.key } : {}),
    ...(link !== undefined && redact(link) === link ? { link } : {}),
    ...(culprit !== "" ? { culprit } : {}),
  };
}

/**
 * Records one report of a fault source: load, merge, write the fault file, then the side file, with no await between. The caller holds
 * withAuthLock. A report of a known fault changes nothing (no count up) but fills in a missing side entry. A failure of the side file
 * after the fault was written is a SourceDetailsError: the fault is kept.
 */
export function recordSourceFault(
  a: { repo: string; source: string; report: FaultReport; now: Date },
  file: string = productFaultsFile(),
): { fault: ProductFault; created: boolean; partial: boolean; reset: boolean } {
  // A working redactor first: without one the redaction answers a placeholder, and the merge would write it over the stored details.
  const redactor = liveRedactor();
  if (redactor === BLOCKED) throw new RedactionUnavailableError("the stored credentials cannot be read");
  const redact = (t: string): string => redactor.redact(t);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const loaded = loadProductFaults(file, a.now);
  const merged = mergeSourceReport(loaded.file.faults, a.repo, a.source, a.report, a.now, redact);
  if (merged.changed || loaded.partial || loaded.broken) writeAtomic(file, JSON.stringify({ version: 1, faults: merged.faults }, null, 2) + "\n");
  const result = { fault: merged.fault, created: merged.created, partial: loaded.partial || loaded.broken, reset: loaded.broken };
  try {
    const side = readFaultSources(file);
    if (side.map.has(merged.fault.id)) return result;
    keepDamaged(sourcesFile(file), side.broken, side.partial, a.now);
    const all = side.map;
    all.set(merged.fault.id, entryFor(a.source, a.report, redact));
    // The fault list of a damaged read lists only some faults: the entries of the others are not dropped for that.
    const complete = !loaded.broken && !loaded.partial;
    const live = new Set(merged.faults.map((f) => f.id));
    const sources = Object.fromEntries([...all].filter(([k]) => !complete || live.has(k)));
    writeAtomic(sourcesFile(file), JSON.stringify({ version: 1, sources }, null, 2) + "\n");
  } catch (e) {
    throw new SourceDetailsError({ cause: e });
  }
  return result;
}
