// The fault record (<data>/product-faults.json), written like the incident record: a missing file is empty, a file that is not
// version 1 is kept as `.broken`, a bad record is left out (and the damaged original is kept as `.broken` before the next write).
// The stories and the urgent state of the faults are in story-files.ts.
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dataHome } from "../auth/store.js";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { writeAtomic } from "../engine/policy-store.js";
import { faultSummary, healthFingerprint, markRecovered, needsAck, mergeAlert, mergeHealthFailure, type FaultAlert, type FaultInvestigation, type FaultSummary, type HealthFailure, type ProductFault, type ProductFaultFile } from "./model.js";

export const productFaultsFile = (): string => join(dataHome(), "product-faults.json");

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

const SHA = /^[0-9a-f]{40}$/;
const VERDICTS = ["bug", "one-off", "person", "template"] as const;
const WHYS = ["limit", "failed", "unclear", "no_checkout"] as const;
const KINDS = ["observed", "inferred", "unknown"] as const;
const MAX_INV_TEXT = 300;
const MAX_INV_LIST = 6;

const oneOf = <T extends string>(set: readonly T[], v: unknown): v is T => typeof v === "string" && (set as readonly string[]).includes(v);
const invText = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= MAX_INV_TEXT;

/** A stored investigation, or undefined when any part of it is malformed (the fault is kept without it). */
function tidyInvestigation(v: unknown): FaultInvestigation | undefined {
  if (!isObject(v)) return undefined;
  const { at, base, verdict, why, commit, cause, evidence, files, todo } = v;
  if (!isTime(at) || !oneOf(VERDICTS, verdict)) return undefined;
  if (why !== undefined && !oneOf(WHYS, why)) return undefined;
  if (base !== undefined && !(typeof base === "string" && SHA.test(base))) return undefined;
  if (commit !== undefined && !(typeof commit === "string" && SHA.test(commit))) return undefined;
  if (cause !== undefined && !invText(cause)) return undefined;
  if (todo !== undefined && !invText(todo)) return undefined;
  let ev: FaultInvestigation["evidence"];
  if (evidence !== undefined) {
    if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > MAX_INV_LIST) return undefined;
    const list: NonNullable<FaultInvestigation["evidence"]> = [];
    for (const e of evidence as unknown[]) {
      if (!isObject(e) || !oneOf(KINDS, e.kind) || !invText(e.text)) return undefined;
      list.push({ kind: e.kind, text: e.text });
    }
    ev = list;
  }
  let fl: string[] | undefined;
  if (files !== undefined) {
    if (!Array.isArray(files) || files.length < 1 || files.length > MAX_INV_LIST || !files.every((x) => invText(x))) return undefined;
    fl = [...(files as string[])];
  }
  return {
    at, verdict,
    ...(why !== undefined ? { why } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(ev ? { evidence: ev } : {}),
    ...(fl ? { files: fl } : {}),
    ...(todo !== undefined ? { todo } : {}),
  };
}

function asFault(v: unknown): ProductFault | undefined {
  if (!isObject(v)) return undefined;
  const { id, repo, title, frame, text, count, firstSeen, lastSeen, state } = v;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || typeof repo !== "string" || typeof title !== "string" || typeof text !== "string") return undefined;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || !isTime(firstSeen) || !isTime(lastSeen)) return undefined;
  if (state !== "open" && state !== "recovered") return undefined;
  // a record from before #1800 has no kind: it is an alert
  const kind = v.kind ?? "alert";
  if (kind !== "alert" && kind !== "health") return undefined;
  const recoveredAt = v.recoveredAt;
  if (recoveredAt !== undefined && !isTime(recoveredAt)) return undefined;
  if (frame !== undefined && typeof frame !== "string") return undefined;
  const investigation = tidyInvestigation(v.investigation);
  return { id, repo, title, ...(frame !== undefined ? { frame } : {}), text, count, firstSeen, lastSeen, kind, state, ...(recoveredAt !== undefined ? { recoveredAt } : {}), ...(investigation ? { investigation } : {}) };
}

/**
 * The investigations live beside the fault record, in `<name>.investigations.json`. An older Foundry rewrites the whole fault record
 * from the fields it knows (every alert), so a field kept there would be lost on a rollback or by an older writer running alongside;
 * it never reads or writes this file. (#1803)
 */
export const investigationsFile = (file: string): string => `${file.replace(/\.json$/, "")}.investigations.json`;

/**
 * The stored investigations by fault id. Missing: none. Not JSON or not version 1: none, and `broken`. A malformed entry is left out
 * (`partial`). Other read errors throw. A reader only reads; a writer keeps a damaged file first (see keepDamaged).
 */
function readInvestigations(file: string): { map: Map<string, FaultInvestigation>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultInvestigation>();
  let text: string;
  try {
    text = readFileSync(investigationsFile(file), "utf8");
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
  if (!isObject(j) || j.version !== 1 || !isObject(j.investigations)) return { map, broken: true, partial: false };
  const entries = Object.entries(j.investigations);
  for (const [id, v] of entries) {
    const inv = /^[0-9a-f]{64}$/.test(id) ? tidyInvestigation(v) : undefined;
    if (inv) map.set(id, inv);
  }
  return { map, broken: false, partial: map.size < entries.length };
}

/** Read only. Missing: empty. Not a file of version 1: empty and `broken`. A bad record is left out (`partial`). Other read errors throw. The investigations of the sibling file are put on their faults (they win over one inside the record). */
export function readProductFaults(file: string = productFaultsFile()): { file: ProductFaultFile; broken: boolean; partial?: boolean } {
  const empty = (): ProductFaultFile => ({ version: 1, faults: [] });
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { file: empty(), broken: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { file: empty(), broken: true };
  }
  if (!isObject(j) || j.version !== 1 || !Array.isArray(j.faults)) return { file: empty(), broken: true };
  const raw: unknown[] = j.faults;
  const inv = readInvestigations(file).map;
  const faults = raw.flatMap((x) => {
    const f = asFault(x);
    if (!f) return [];
    const own = inv.get(f.id);
    return [own ? { ...f, investigation: own } : f];
  });
  return { file: { version: 1, faults }, broken: false, ...(faults.length < raw.length ? { partial: true } : {}) };
}

/** The stored credentials cannot be read, so the alert text cannot be redacted. Nothing is written. */
export class RedactionUnavailableError extends Error {}

/** A name for a recovery copy that no earlier copy has: `<name>.broken-<time>-<random>.json` beside the file (it ends in .json so the data catalogue's temp-file patterns stay apart). */
const backupName = (file: string, now: Date): string => `${file.replace(/\.json$/, "")}.broken-${now.getTime()}-${randomBytes(4).toString("hex")}.json`;

/**
 * As readProductFaults. A broken file is moved to a new `<file>.broken-…` name, a partly damaged one is copied to a temporary file
 * and then renamed to one, before it is written over. An earlier copy is never replaced; when the copy fails, this throws and
 * the damaged original stays where it is.
 */
function loadProductFaults(file: string, now: Date): { file: ProductFaultFile; partial: boolean } {
  const r = readProductFaults(file);
  keepDamaged(file, r.broken, r.partial === true, now);
  return { file: r.file, partial: r.partial === true };
}

/** Before a damaged file is written over: a broken one is moved to a new `.broken-…` name, a partly damaged one is copied to one. Throws when that fails. */
export function keepDamaged(file: string, broken: boolean, partial: boolean, now: Date): void {
  if (broken) renameSync(file, backupName(file, now));
  if (partial) {
    const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      copyFileSync(file, tmp);
      renameSync(tmp, backupName(file, now));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

/**
 * Adds one alert to the record: load, merge, save, with no await between. The caller holds withAuthLock, so no other write
 * (in this process or another) comes in between. The text is redacted before it is stored. `partial` is set when damaged records were dropped.
 */
export function recordAlert(alert: FaultAlert, now: Date, file: string = productFaultsFile()): { fault: ProductFault; created: boolean; partial: boolean } {
  // A working redactor first: without one the redaction answers a placeholder, and the merge would write it over the stored details.
  const redactor = liveRedactor();
  if (redactor === BLOCKED) throw new RedactionUnavailableError("the stored credentials cannot be read");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const loaded = loadProductFaults(file, now);
  const merged = mergeAlert(loaded.file.faults, alert, now, (t) => redactor.redact(t));
  writeAtomic(file, JSON.stringify({ version: 1, faults: merged.faults }, null, 2) + "\n");
  return { fault: merged.fault, created: merged.created, partial: loaded.partial };
}

/**
 * Stores an investigation on a fault, only when the fault still holds the investigation that was selected (`expected` is its `at`,
 * undefined for none). False when the fault is gone or has changed; nothing is written then. Load and write with no await between:
 * the caller holds withAuthLock, the lock of the alert writes.
 */
export function saveFaultInvestigation(id: string, inv: FaultInvestigation, expected: string | undefined, now: Date, file: string = productFaultsFile()): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const loaded = loadProductFaults(file, now);
  const have = loaded.file.faults.find((f) => f.id === id);
  if (!have || have.investigation?.at !== expected) return false;
  // The fault record itself is not written: an investigation save cannot damage an alert, and an older writer cannot drop it.
  // A damaged file beside the record is kept under a new name first; when that fails this throws and nothing is written.
  const side = readInvestigations(file);
  keepDamaged(investigationsFile(file), side.broken, side.partial, now);
  const all = side.map;
  all.set(id, inv);
  const live = new Set(loaded.file.faults.map((f) => f.id));
  const investigations = Object.fromEntries([...all].filter(([k]) => live.has(k)));
  writeAtomic(investigationsFile(file), JSON.stringify({ version: 1, investigations }, null, 2) + "\n");
  return true;
}

/** The record of health faults (#1800). A file of its own: an older Foundry that rewrites the alert file would strip the kind of a health fault from it. */
export const productHealthFile = (): string => join(dataHome(), "product-health.json");

/** Opens the health fault of a failed check (or leaves an open one as it is: nothing is written). Under withAuthLock; the text is redacted first. */
export function recordHealthFailure(f: HealthFailure, now: Date, file: string = productHealthFile()): { fault: ProductFault; changed: boolean; created: boolean; partial: boolean } {
  const redactor = liveRedactor();
  if (redactor === BLOCKED) throw new RedactionUnavailableError("the stored credentials cannot be read");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // read only first: an open fault needs no copy and no write
  const seen = readProductFaults(file);
  const id = healthFingerprint(f.repo.toLowerCase(), f.url);
  const have = seen.file.faults.find((x) => x.id === id);
  if (!seen.broken && !seen.partial && have?.state === "open" && !needsAck(have, f.at)) return { fault: have, changed: false, created: false, partial: false };
  const loaded = loadProductFaults(file, now);
  const merged = mergeHealthFailure(loaded.file.faults, f, now, (t) => redactor.redact(t));
  if (merged.changed || loaded.partial) writeAtomic(file, JSON.stringify({ version: 1, faults: merged.faults }, null, 2) + "\n");
  return { fault: merged.fault, changed: merged.changed, created: merged.created, partial: loaded.partial };
}

/** Marks the open health fault of a check `recovered`. With no open fault it writes nothing (not even a file). */
export function recordHealthPass(repo: string, url: string, now: Date, file: string = productHealthFile()): { changed: boolean; fault?: ProductFault } {
  const id = healthFingerprint(repo.toLowerCase(), url);
  if (!readProductFaults(file).file.faults.some((x) => x.id === id && x.state === "open")) return { changed: false };
  const loaded = loadProductFaults(file, now);
  const r = markRecovered(loaded.file.faults, id, now);
  if (r.changed) writeAtomic(file, JSON.stringify({ version: 1, faults: r.faults }, null, 2) + "\n");
  return { changed: r.changed, ...(r.fault ? { fault: r.fault } : {}) };
}

/**
 * The faults of one repository (alerts and health faults), newest `lastSeen` first (ties by id), without their text.
 * `partial` says that records of a file were lost. `healthFile` is beside `file` unless given.
 */
export function listProductFaults(repo: string, file: string = productFaultsFile(), healthFile: string = join(dirname(file), "product-health.json")): { faults: FaultSummary[]; partial: boolean } {
  const r = readProductFaults(file);
  const h = readProductFaults(healthFile);
  const want = repo.toLowerCase();
  const faults = [...r.file.faults, ...h.file.faults]
    .filter((f) => f.repo.toLowerCase() === want)
    .sort((a, b) => (a.lastSeen > b.lastSeen ? -1 : a.lastSeen < b.lastSeen ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(faultSummary);
  return { faults, partial: r.partial === true || r.broken || h.partial === true || h.broken };
}
