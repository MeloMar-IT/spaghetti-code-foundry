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

/**
 * The check of a fault after its fix was released (#1806). `verifying`: the quiet window runs until `until`. `gone`: the window passed
 * quietly. `back`: an alert or a failed health check came after the release. `done` is set when the comment and the close or
 * reopen of the decided outcome are finished.
 */
export interface FaultCheck {
  issue: number;
  tag: string;
  sha: string;
  madeAt: string;
  until: string;
  hours: number;
  state: "verifying" | "gone" | "back";
  /** The counts when `gone` was decided: a later rise is a recurrence. */
  baseline?: { count: number; healthCount: number };
  by?: "alert" | "health";
  decidedAt?: string;
  /** What the decision was made from (see fingerprint in verify.ts). */
  fp?: string;
  claim?: { id: string; until: string };
  done?: true;
  problem?: string;
  /** The last time an outcome of this check was tried and not finished; the oldest goes first, so one blocked fault never starves the rest. */
  attempt?: string;
}

/** The count of a fault (and of failed health checks of its repository) seen at a time. */
export interface FaultSnap {
  at: string;
  count: number;
  healthCount: number;
}

export interface FaultHealth {
  at: string;
  count: number;
}

export interface VerifyData {
  checks: Map<string, FaultCheck>;
  snaps: Map<string, FaultSnap[]>;
  health: Map<string, FaultHealth>;
}

const MAX_SNAPS = 2;
const MAX_TAG = 200;

/**
 * The checks live beside the fault record, in `<name>.verify.json`, for the same reason as the stories: an older Foundry drops a
 * fault whose state is not `open` and never reads or writes this file. (#1806)
 */
export const verifyFile = (file: string): string => `${file.replace(/\.json$/, "")}.verify.json`;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function tidyCheck(v: unknown): FaultCheck | undefined {
  if (!isObject(v)) return undefined;
  const { issue, tag, sha, madeAt, until, hours, state, baseline, by, decidedAt, fp, claim, done, problem, attempt } = v;
  if (attempt !== undefined && !isTime(attempt)) return undefined;
  if (!(typeof issue === "number" && Number.isSafeInteger(issue) && issue >= 1)) return undefined;
  if (!(typeof tag === "string" && tag.length >= 1 && tag.length <= MAX_TAG) || !(typeof sha === "string" && SHA.test(sha))) return undefined;
  if (!isTime(madeAt) || !isTime(until) || !(typeof hours === "number" && Number.isInteger(hours) && hours >= 1 && hours <= 720)) return undefined;
  if (!oneOf(["verifying", "gone", "back"] as const, state)) return undefined;
  if (by !== undefined && !oneOf(["alert", "health"] as const, by)) return undefined;
  if (decidedAt !== undefined && !isTime(decidedAt)) return undefined;
  if (fp !== undefined && !(typeof fp === "string" && fp.length <= 400)) return undefined;
  if (done !== undefined && done !== true) return undefined;
  if (problem !== undefined && !(typeof problem === "string" && problem.length >= 1 && problem.length <= MAX_PROBLEM)) return undefined;
  let base: FaultCheck["baseline"];
  if (baseline !== undefined) {
    if (!isObject(baseline) || !isCount(baseline.count) || !isCount(baseline.healthCount)) return undefined;
    base = { count: baseline.count, healthCount: baseline.healthCount };
  }
  let cl: FaultCheck["claim"];
  if (claim !== undefined) {
    if (!isObject(claim) || typeof claim.id !== "string" || claim.id.length < 1 || claim.id.length > 100 || !isTime(claim.until)) return undefined;
    cl = { id: claim.id, until: claim.until };
  }
  return {
    issue, tag, sha, madeAt, until, hours, state,
    ...(base ? { baseline: base } : {}), ...(by !== undefined ? { by } : {}), ...(decidedAt !== undefined ? { decidedAt } : {}),
    ...(fp !== undefined ? { fp } : {}), ...(cl ? { claim: cl } : {}), ...(done ? { done } : {}), ...(problem !== undefined ? { problem } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
  };
}

function tidySnaps(v: unknown): FaultSnap[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_SNAPS) return undefined;
  const out: FaultSnap[] = [];
  for (const s of v as unknown[]) {
    if (!isObject(s) || !isTime(s.at) || !isCount(s.count) || !isCount(s.healthCount)) return undefined;
    out.push({ at: s.at, count: s.count, healthCount: s.healthCount });
  }
  return out;
}

/** As readFaultStories: missing is none; not JSON or not version 1 is none and `broken`; a malformed entry is left out (`partial`). */
export function readFaultVerify(file: string = productFaultsFile()): { data: VerifyData; broken: boolean; partial: boolean } {
  const data: VerifyData = { checks: new Map(), snaps: new Map(), health: new Map() };
  let text: string;
  try {
    text = readFileSync(verifyFile(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { data, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { data, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.checks) || !isObject(j.snaps) || !isObject(j.health)) return { data, broken: true, partial: false };
  let total = 0;
  let kept = 0;
  for (const [id, v] of Object.entries(j.checks)) {
    total++;
    const c = /^[0-9a-f]{64}$/.test(id) ? tidyCheck(v) : undefined;
    if (c) { data.checks.set(id, c); kept++; }
  }
  for (const [id, v] of Object.entries(j.snaps)) {
    total++;
    const s = /^[0-9a-f]{64}$/.test(id) ? tidySnaps(v) : undefined;
    if (s) { data.snaps.set(id, s); kept++; }
  }
  for (const [repo, v] of Object.entries(j.health)) {
    total++;
    if (isObject(v) && isTime(v.at) && isCount(v.count) && v.count >= 1 && repo.length <= 200) { data.health.set(repo, { at: v.at, count: v.count }); kept++; }
  }
  return { data, broken: false, partial: kept < total };
}

/**
 * Changes the verify file: `change` gets the data and returns true when it changed it. Entries of faults that are gone are dropped.
 * Load and write with no await between: the caller holds withAuthLock. A damaged file is kept under a new name first; when that
 * fails this throws. False when nothing was written.
 */
export function changeFaultVerify(change: (d: VerifyData, faults: readonly ProductFault[]) => boolean, now: Date, file: string = productFaultsFile()): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const primary = readProductFaults(file);
  const faults = primary.file.faults;
  // A fault file that is broken or lost records lists only some faults: the entries of the others are not dropped for that.
  const incomplete = primary.broken || primary.partial === true;
  const side = readFaultVerify(file);
  if (!change(side.data, faults)) return false;
  keepDamaged(verifyFile(file), side.broken, side.partial, now);
  const live = new Set(faults.map((f) => f.id));
  const d = side.data;
  const keep = <T>(m: Map<string, T>): Record<string, T> => Object.fromEntries([...m].filter(([k]) => incomplete || live.has(k)));
  writeAtomic(verifyFile(file), JSON.stringify({ version: 1, checks: keep(d.checks), snaps: keep(d.snaps), health: Object.fromEntries(d.health) }, null, 2) + "\n");
  return true;
}

/** Writes the check of one fault: `next` gets the current one and returns the new one, or undefined for no write. False when the fault is gone or nothing was written. */
export function saveFaultCheck(id: string, next: (cur: FaultCheck | undefined) => FaultCheck | undefined, now: Date, file: string = productFaultsFile()): boolean {
  return changeFaultVerify((d, faults) => {
    if (!faults.some((f) => f.id === id)) return false;
    const entry = next(d.checks.get(id));
    if (!entry) return false;
    d.checks.set(id, entry);
    return true;
  }, now, file);
}

/** Notes one failed health check of a repository (lower case): the time and a count. The caller holds withAuthLock. */
export function recordHealthFailure(repo: string, now: Date, file: string = productFaultsFile()): { count: number } {
  let count = 0;
  changeFaultVerify((d) => {
    count = (d.health.get(repo)?.count ?? 0) + 1;
    d.health.set(repo, { at: now.toISOString(), count });
    return true;
  }, now, file);
  return { count };
}

/** Keeps the last two snapshots of the given faults (one per pass is enough; a snapshot with the same counts as the newest is not added). */
export function recordSnapshots(entries: readonly { id: string; snap: FaultSnap }[], now: Date, file: string = productFaultsFile()): boolean {
  return changeFaultVerify((d) => {
    let changed = false;
    for (const { id, snap } of entries) {
      const have = d.snaps.get(id) ?? [];
      const last = have[have.length - 1];
      if (last && last.count === snap.count && last.healthCount === snap.healthCount) continue;
      d.snaps.set(id, [...have, snap].slice(-MAX_SNAPS));
      changed = true;
    }
    return changed;
  }, now, file);
}

/** Checks are an extra: a verify file that cannot be read leaves the faults without them. */
function verifyOrNone(file: string): VerifyData {
  try {
    return readFaultVerify(file).data;
  } catch {
    return { checks: new Map(), snaps: new Map(), health: new Map() };
  }
}

/** The checks of the faults, by fault id (empty when the file cannot be read). */
export const readFaultChecks = (file: string = productFaultsFile()): Map<string, FaultCheck> => verifyOrNone(file).checks;

/** A fault in the list: the summary, the verdict (never `template`), whether only a person can fix it, its story and why there is none. */
export type FaultListItem = Omit<FaultSummary, "state"> & {
  /** `verifying`: the fix is released and the fault is watched. `gone`: it stayed quiet. `open`: all else, and after it came back. */
  state: "open" | "verifying" | "gone";
  verdict?: "bug" | "one-off" | "person";
  forPerson?: true;
  story?: { issue: number; url?: string };
  problem?: string;
  check?: { tag: string; until: string; state: FaultCheck["state"] };
};

function listItem(f: ProductFault, story: FaultStory | undefined, check?: FaultCheck): FaultListItem {
  const verdict = f.investigation && f.investigation.verdict !== "template" ? f.investigation.verdict : undefined;
  return {
    ...faultSummary(f),
    state: check && check.state !== "back" ? check.state : "open",
    ...(check ? { check: { tag: check.tag, until: check.until, state: check.state } } : {}),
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
  const checks = readFaultChecks(file);
  const faults = r.file.faults
    .filter((f) => f.repo.toLowerCase() === want)
    .sort((a, b) => (a.lastSeen > b.lastSeen ? -1 : a.lastSeen < b.lastSeen ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => listItem(f, stories.get(f.id), checks.get(f.id)));
  return { faults, partial: r.partial === true || r.broken };
}

/** One fault with its text, investigation and story; undefined when there is none with this id. */
export function readProductFault(id: string, file: string = productFaultsFile()): { fault: ProductFault; item: FaultListItem } | undefined {
  const fault = readProductFaults(file).file.faults.find((f) => f.id === id);
  return fault ? { fault, item: listItem(fault, storiesOrNone(file).get(id), readFaultChecks(file).get(id)) } : undefined;
}
