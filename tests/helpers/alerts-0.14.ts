// The record code of the 0.14.0 build (tag release-2026-12-27, src/reliability/alerts.ts), copied word for word, with the constants
// and the type it uses and their 0.14.0 values. It is the last release that keeps plugin keys only in reliability-alerts.json.
// Tests use it to show what a rollback to that build reads. Do not change it, and do not import constants of the current build here.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acquireLock, lockHolder, releaseLock } from "../../src/home-migrate.js";
import type { Alert } from "../../src/reliability/alerts.js";

export const MAX_REMEMBERED = 300;
export const MAX_REMEMBERED_PLUGIN = 1000;
export const PLUGIN_KEY_PREFIX = "plugin|";
type AlertKind = "rollback" | "no-answer" | "red-main" | "budget" | "dependency" | "plugin";

// ---- what was sent, and what is still being sent

/** A delivery is tried this often, the first time included; then the alert counts as sent. */
export const MAX_ATTEMPTS = 3;

/** An alert that not every channel got yet. */
export interface PendingAlert {
  alert: Alert;
  /** When it was first queued. */
  at: string;
  /** Attempts started; counted on disk before anything is sent, so the bound holds when a later save fails. */
  attempts: number;
  /** The channels that got it: they are not used again for this alert. */
  done: string[];
}

/**
 * What was sent is in `reliability-alerts.json`, in the form of every older build. What is still being sent is in its own file
 * (`pendingFile`): an older build never reads or writes it, so its saves cannot drop an unfinished delivery. A record of an older
 * build has no pending alerts.
 */
export interface AlertRecord { version: 1; sent: Record<string, string>; pending: Record<string, PendingAlert> }
/** `reliability-alerts-pending.json` next to `reliability-alerts.json`. */
export const pendingFile = (file: string): string => file.replace(/\.json$/, "-pending.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

function pendingOf(key: string, v: unknown): PendingAlert | undefined {
  if (!isObject(v) || !isObject(v.alert) || !isTime(v.at) || !Number.isInteger(v.attempts) || !Array.isArray(v.done)) return undefined;
  const a = v.alert;
  if (a.key !== key || typeof a.kind !== "string" || typeof a.title !== "string" || typeof a.text !== "string") return undefined;
  if (!v.done.every((c): c is string => typeof c === "string")) return undefined;
  return { alert: { key, kind: a.kind as AlertKind, title: a.title, text: a.text }, at: v.at, attempts: v.attempts as number, done: v.done };
}

/**
 * The `name` entries of one record file. A file that is not there is empty. Anything else is thrown (a read failure, text that is
 * not this record, one entry that is not valid), so a change never replaces a file it did not fully read.
 */
function readPart<T>(file: string, name: "sent" | "pending", entry: (key: string, v: unknown) => T | undefined): Record<string, T> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  const j: unknown = JSON.parse(text);
  const part = isObject(j) && j.version === 1 ? j[name] : undefined;
  if (!isObject(part)) throw new Error("not an alert record");
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(part)) {
    const e = entry(k, v);
    if (e === undefined) throw new Error("not an alert record");
    out[k] = e;
  }
  return out;
}

/** Both files. Throws when one of them is there and cannot be read as a record. */
function loadRecord(file: string): AlertRecord {
  const sent = readPart(file, "sent", (_, v) => (isTime(v) ? v : undefined));
  const pending = readPart(pendingFile(file), "pending", pendingOf);
  // a pending alert that is also recorded as sent is done (a save that stopped between the two files)
  for (const k of Object.keys(pending)) if (sent[k] !== undefined) delete pending[k];
  return { version: 1, sent, pending };
}

/** The record for a plain look; empty when it cannot be read. Never saved. */
export function readAlerts(file: string): AlertRecord {
  try {
    return loadRecord(file);
  } catch {
    return { version: 1, sent: {}, pending: {} };
  }
}

/** `dependency|<id>|` for the key of a dependency alert: what the keys of all its down periods start with. */
const dependencyGroup = (key: string): string | undefined => (key.startsWith("dependency|") ? key.slice(0, key.lastIndexOf("|") + 1) : undefined);

function saveAlerts(file: string, rec: AlertRecord): void {
  const entries = Object.entries(rec.sent);
  const newest = (list: [string, string][], max: number) => list.sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, max);
  const others = newest(entries.filter(([k]) => !dependencyGroup(k) && !k.startsWith(PLUGIN_KEY_PREFIX)), MAX_REMEMBERED);
  const plugin = newest(entries.filter(([k]) => k.startsWith(PLUGIN_KEY_PREFIX)), MAX_REMEMBERED_PLUGIN);
  const kept = [...entries.filter(([k]) => dependencyGroup(k)), ...others, ...plugin];
  const tmp = `${file}.${process.pid}.tmp`;
  const write = (to: string, body: object) => {
    try {
      // flushed before the rename: a power cut must not leave an empty record, which would stop every alert
      writeFileSync(tmp, JSON.stringify(body), { mode: 0o600, flush: true });
      renameSync(tmp, to);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  };
  // what was sent first: a save that stops between the two files leaves an alert in both, which reads as sent
  write(file, { version: 1, sent: Object.fromEntries(kept) });
  if (Object.keys(rec.pending).length) write(pendingFile(file), { version: 1, pending: rec.pending });
  else rmSync(pendingFile(file), { force: true });
}

/** How long a change waits for another server on the same data folder. */
const LOCK_WAIT_MS = 1000;

/**
 * Reads the record, changes it and saves it when `change` says so, under a lock so two servers never save over each other.
 * False when it could not be read, locked or saved. Never throws.
 */
function update(file: string, change: (rec: AlertRecord) => boolean): boolean {
  const lock = `${file}.lock`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // no change spans a wait, so a lock with this pid is left from an earlier process that had the same one
    if (lockHolder(lock) === process.pid) rmSync(lock, { recursive: true, force: true });
    if (!acquireLock(lock, LOCK_WAIT_MS)) return false;
    try {
      const rec = loadRecord(file);
      if (change(rec)) saveAlerts(file, rec);
      return true;
    } finally {
      releaseLock(lock);
    }
  } catch {
    return false;
  }
}

/**
 * Records new alerts as pending, before any of them is sent, and answers the keys of the given alerts that still have to be
 * delivered. Undefined when the record cannot be read or written: nothing is then to be sent (better silent than twice). Never throws.
 */
export function queueAlerts(file: string, alerts: readonly Alert[], now: Date): string[] | undefined {
  const keys = new Set<string>();
  const saved = update(file, (rec) => {
    let changed = false;
    for (const a of alerts) {
      if (rec.sent[a.key] !== undefined) {
        // a plugin alert that still fires is seen as newest, so the record forgets it only after 1000 other plugin keys were seen since
        if (a.key.startsWith(PLUGIN_KEY_PREFIX)) {
          rec.sent[a.key] = now.toISOString();
          changed = true;
        }
        continue;
      }
      keys.add(a.key);
      if (rec.pending[a.key]) continue;
      // the period that ended is never claimed again: its key can go. Not by time, which a changed clock would get wrong.
      const group = dependencyGroup(a.key);
      if (group) for (const list of [rec.sent, rec.pending]) for (const k of Object.keys(list)) if (k.startsWith(group)) delete list[k];
      rec.pending[a.key] = { alert: { key: a.key, kind: a.kind, title: a.title, text: a.text }, at: now.toISOString(), attempts: 0, done: [] };
      changed = true;
    }
    return changed;
  });
  return saved ? [...keys] : undefined;
}

/**
 * Counts an attempt for a pending alert and saves that, before it is sent. Undefined when there is nothing to send: it is not
 * pending, its attempts are used up (it then counts as sent), or the record cannot be written.
 */
export function startDelivery(file: string, key: string): PendingAlert | undefined {
  let out: PendingAlert | undefined;
  const saved = update(file, (rec) => {
    const p = rec.pending[key];
    if (!p) return false;
    if (p.attempts >= MAX_ATTEMPTS) {
      rec.sent[key] = p.at;
      delete rec.pending[key];
      return true;
    }
    p.attempts++;
    out = p;
    return true;
  });
  return saved ? out : undefined;
}

/** Records that one channel got a pending alert. False when the record could not be written. Never throws. */
export function markDelivered(file: string, key: string, channel: string): boolean {
  return update(file, (rec) => {
    const p = rec.pending[key];
    if (!p || p.done.includes(channel)) return false;
    p.done.push(channel);
    return true;
  });
}

/** Pending alerts become sent. False when the record could not be written: they then stay pending. Never throws. */
export function settleAlerts(file: string, keys: readonly string[]): boolean {
  return update(file, (rec) => {
    let changed = false;
    for (const k of keys) {
      const p = rec.pending[k];
      if (!p) continue;
      rec.sent[k] = p.at;
      delete rec.pending[k];
      changed = true;
    }
    return changed;
  });
}

/** Gives back the attempt of a delivery that a stop cut short. False when the record could not be written. Never throws. */
export function releaseDelivery(file: string, key: string): boolean {
  return update(file, (rec) => {
    const p = rec.pending[key];
    if (!p || p.attempts < 1) return false;
    p.attempts--;
    return true;
  });
}
