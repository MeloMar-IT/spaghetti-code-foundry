// The fault record (<data>/product-faults.json), written like the incident record: a missing file is empty, a file that is not
// version 1 is kept as `.broken`, a bad record is left out (and the damaged original is kept as `.broken` before the next write).
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dataHome } from "../auth/store.js";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { writeAtomic } from "../engine/policy-store.js";
import { faultSummary, healthFingerprint, markRecovered, needsAck, mergeAlert, mergeHealthFailure, type FaultAlert, type FaultSummary, type HealthFailure, type ProductFault, type ProductFaultFile } from "./model.js";

export const productFaultsFile = (): string => join(dataHome(), "product-faults.json");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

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
  return { id, repo, title, ...(frame !== undefined ? { frame } : {}), text, count, firstSeen, lastSeen, kind, state, ...(recoveredAt !== undefined ? { recoveredAt } : {}) };
}

/** Read only. Missing: empty. Not a file of version 1: empty and `broken`. A bad record is left out (`partial`). Other read errors throw. */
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
  const faults = raw.flatMap((x) => {
    const f = asFault(x);
    return f ? [f] : [];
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
  if (r.broken) renameSync(file, backupName(file, now));
  if (r.partial) {
    const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      copyFileSync(file, tmp);
      renameSync(tmp, backupName(file, now));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return { file: r.file, partial: r.partial === true };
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
