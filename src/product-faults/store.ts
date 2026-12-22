// The fault record (<data>/product-faults.json), written like the incident record: a missing file is empty, a file that is not
// version 1 is kept as `.broken`, a bad record is left out (and the damaged original is kept as `.broken` before the next write).
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dataHome } from "../auth/store.js";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { writeAtomic } from "../engine/policy-store.js";
import { faultSummary, mergeAlert, type FaultAlert, type FaultInvestigation, type FaultSummary, type ProductFault, type ProductFaultFile } from "./model.js";

export const productFaultsFile = (): string => join(dataHome(), "product-faults.json");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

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
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || !isTime(firstSeen) || !isTime(lastSeen) || state !== "open") return undefined;
  if (frame !== undefined && typeof frame !== "string") return undefined;
  const investigation = tidyInvestigation(v.investigation);
  return { id, repo, title, ...(frame !== undefined ? { frame } : {}), text, count, firstSeen, lastSeen, state: "open", ...(investigation ? { investigation } : {}) };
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
function keepDamaged(file: string, broken: boolean, partial: boolean, now: Date): void {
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

/** The bug story of one fault (#1804), kept in `<name>.stories.json`. `pending` is saved before the create call and kept until its effect is known. */
export interface FaultStory {
  at: string;
  issue?: number;
  url?: string;
  pending?: { at: string };
  /** Why there is no story now (one short fixed line). */
  problem?: string;
}

const MAX_PROBLEM = 300;

/**
 * The stories live beside the fault record, in `<name>.stories.json`, for the same reason as the investigations: an older Foundry
 * rewrites the record from the fields it knows, and never reads or writes this file. (#1804)
 */
export const storiesFile = (file: string): string => `${file.replace(/\.json$/, "")}.stories.json`;

function tidyStory(v: unknown): FaultStory | undefined {
  if (!isObject(v)) return undefined;
  const { at, issue, url, pending, problem } = v;
  if (!isTime(at)) return undefined;
  if (issue !== undefined && !(typeof issue === "number" && Number.isSafeInteger(issue) && issue >= 1)) return undefined;
  if (url !== undefined && !(typeof url === "string" && url.startsWith("https://github.com/") && url.length <= 300)) return undefined;
  if (problem !== undefined && !(typeof problem === "string" && problem.length >= 1 && problem.length <= MAX_PROBLEM)) return undefined;
  let pend: FaultStory["pending"];
  if (pending !== undefined) {
    if (!isObject(pending) || !isTime(pending.at)) return undefined;
    pend = { at: pending.at };
  }
  return { at, ...(issue !== undefined ? { issue } : {}), ...(url !== undefined ? { url } : {}), ...(pend ? { pending: pend } : {}), ...(problem !== undefined ? { problem } : {}) };
}

/** As readInvestigations: missing is none; not JSON or not version 1 is none and `broken`; a malformed entry is left out (`partial`). */
export function readFaultStories(file: string = productFaultsFile()): { map: Map<string, FaultStory>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultStory>();
  let text: string;
  try {
    text = readFileSync(storiesFile(file), "utf8");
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
  if (!isObject(j) || j.version !== 1 || !isObject(j.stories)) return { map, broken: true, partial: false };
  const entries = Object.entries(j.stories);
  for (const [id, v] of entries) {
    const s = /^[0-9a-f]{64}$/.test(id) ? tidyStory(v) : undefined;
    if (s) map.set(id, s);
  }
  return { map, broken: false, partial: map.size < entries.length };
}

/**
 * Changes the story entry of one fault: `next` gets the current entry and returns the new one, or undefined for no write. Entries of
 * faults that are gone are dropped. False when nothing was written (the fault is gone, or `next` said no). Load and write with no
 * await between: the caller holds withAuthLock. A damaged stories file is kept under a new name first; when that fails this throws.
 */
export function saveFaultStory(id: string, next: (cur: FaultStory | undefined) => FaultStory | undefined, now: Date, file: string = productFaultsFile()): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const faults = readProductFaults(file).file.faults;
  if (!faults.some((f) => f.id === id)) return false;
  const side = readFaultStories(file);
  const entry = next(side.map.get(id));
  if (!entry) return false;
  keepDamaged(storiesFile(file), side.broken, side.partial, now);
  side.map.set(id, entry);
  const live = new Set(faults.map((f) => f.id));
  const stories = Object.fromEntries([...side.map].filter(([k]) => live.has(k)));
  writeAtomic(storiesFile(file), JSON.stringify({ version: 1, stories }, null, 2) + "\n");
  return true;
}

/** A fault in the list: the summary, the verdict (never `template`), whether only a person can fix it, its story and why there is none. */
export type FaultListItem = FaultSummary & {
  verdict?: "bug" | "one-off" | "person";
  forPerson?: true;
  story?: { issue: number; url?: string };
  problem?: string;
};

function listItem(f: ProductFault, story: FaultStory | undefined): FaultListItem {
  const verdict = f.investigation && f.investigation.verdict !== "template" ? f.investigation.verdict : undefined;
  return {
    ...faultSummary(f),
    ...(verdict ? { verdict } : {}),
    ...(verdict === "person" ? { forPerson: true as const } : {}),
    ...(story?.issue !== undefined ? { story: { issue: story.issue, ...(story.url !== undefined ? { url: story.url } : {}) } } : {}),
    ...(story?.problem !== undefined && story.issue === undefined ? { problem: story.problem } : {}),
  };
}

/** Stories are an extra: a stories file that cannot be read leaves the faults without them. */
function storiesOrNone(file: string): Map<string, FaultStory> {
  try {
    return readFaultStories(file).map;
  } catch {
    return new Map();
  }
}

/** The faults of one repository, newest `lastSeen` first (ties by id), without their text. `partial` says that records of the file were lost. */
export function listProductFaults(repo: string, file: string = productFaultsFile()): { faults: FaultListItem[]; partial: boolean } {
  const r = readProductFaults(file);
  const want = repo.toLowerCase();
  const stories = storiesOrNone(file);
  const faults = r.file.faults
    .filter((f) => f.repo.toLowerCase() === want)
    .sort((a, b) => (a.lastSeen > b.lastSeen ? -1 : a.lastSeen < b.lastSeen ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => listItem(f, stories.get(f.id)));
  return { faults, partial: r.partial === true || r.broken };
}

/** One fault with its text, investigation and story; undefined when there is none with this id. */
export function readProductFault(id: string, file: string = productFaultsFile()): { fault: ProductFault; item: FaultListItem } | undefined {
  const fault = readProductFaults(file).file.faults.find((f) => f.id === id);
  return fault ? { fault, item: listItem(fault, storiesOrNone(file).get(id)) } : undefined;
}
