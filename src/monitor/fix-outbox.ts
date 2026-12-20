import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FixFailure } from "./breaker.js";
import { findingsFile } from "./findings.js";
import { describeEntry, lookupLogged, writeLog } from "./guard.js";
import { bugStoryFixFailed, recordRepair, repairRecorded } from "./repair-log.js";

/**
 * The `fix-failed` events that are not yet in both the monitor log and the repair log (#1641). They have a file of their
 * own: an older version, after a rollback, rewrites the findings file without keys it does not know, but never this one.
 */

/** `id` names the event in the monitor log; `logged` and `repaired` say which of the two logs has it. */
export interface UnsentFixFailure { id: string; detector: string; fingerprint: string; repo?: string; issue: number; count: number; at: string; logged?: true; repaired?: true }

/** Next to the findings file. */
export const outboxFile = (findings = findingsFile()): string => join(dirname(findings), "monitor-unsent.json");

const positive = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

/** The event with only well-formed fields, or nothing. */
function tidy(v: unknown): UnsentFixFailure[] {
  const x = v as Partial<Record<keyof UnsentFixFailure, unknown>> | null;
  if (!x || typeof x !== "object" || typeof x.id !== "string" || !/^[0-9a-f]{16}$/.test(x.id)) return [];
  if (typeof x.detector !== "string" || typeof x.fingerprint !== "string" || (x.repo !== undefined && typeof x.repo !== "string")) return [];
  if (!positive(x.issue) || !positive(x.count) || typeof x.at !== "string" || Number.isNaN(Date.parse(x.at))) return [];
  return [{ id: x.id, detector: x.detector, fingerprint: x.fingerprint, ...(x.repo !== undefined ? { repo: x.repo } : {}), issue: x.issue, count: x.count, at: x.at, ...(x.logged === true ? { logged: true as const } : {}), ...(x.repaired === true ? { repaired: true as const } : {}) }];
}

/** A missing file is empty. One that cannot be understood is kept as `.broken`. A failed read throws: nothing is overwritten. */
export function readOutbox(file = outboxFile()): UnsentFixFailure[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  try {
    const data = JSON.parse(text) as { events?: unknown } | null;
    if (data && Array.isArray(data.events)) return data.events.flatMap((e: unknown) => tidy(e));
  } catch {
    // handled below
  }
  renameSync(file, `${file}.broken`);
  return [];
}

/** Writes through a temporary file, like saveFindings(). */
function saveOutbox(events: UnsentFixFailure[], file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, events }, null, 1));
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Adds the events of newly counted failed fixes. Call it before the counts are saved: a stop in between counts the same
 * runs again, and the id (made of what the event says) keeps it one event. Throws when the file cannot be read or written.
 */
export function queueFixFailures(failed: FixFailure[], file = outboxFile()): void {
  if (!failed.length) return;
  const events = readOutbox(file);
  const known = new Set(events.map((e) => e.id));
  for (const x of failed) {
    const { detector, fingerprint, fixFailed } = x.finding;
    const at = fixFailed?.at ?? "";
    const id = createHash("sha256").update(JSON.stringify([fingerprint, x.repo ?? "", x.issue, x.count, at])).digest("hex").slice(0, 16);
    if (!known.has(id)) events.push({ id, detector, fingerprint, ...(x.repo !== undefined ? { repo: x.repo } : {}), issue: x.issue, count: x.count, at });
  }
  saveOutbox(events, file);
}

export interface DeliverOptions {
  now: Date;
  /** Does this detector ask first? Then there is no repair line: it never shows in the daily digest. */
  ask: (detector: string) => boolean;
  onLogError?: (msg: string) => void;
  file?: string;
  /** The monitor log, older file first. */
  logFiles?: string[];
  repairFile?: string;
}

/**
 * Writes what is missing of one event. `onLogged` runs as soon as the monitor log has the line, so its receipt is saved
 * before anything else can stop (the log files rotate; the outbox keeps the receipt). Returns the same object when
 * nothing new is in either log. While the monitor log cannot be read, its line waits: writing could repeat it.
 */
function deliverOne(u: UnsentFixFailure, o: DeliverOptions, acted: string[], onLogged: (logged: UnsentFixFailure) => void): UnsentFixFailure {
  const entry = { event: "fix-failed" as const, detector: u.detector, fingerprint: u.fingerprint, repo: u.repo, issue: u.issue, count: u.count, id: u.id };
  let logged = u.logged === true;
  if (!logged) {
    const before = lookupLogged(entry.event, u.id, o.logFiles);
    if (before === "yes") logged = true;
    else if (before === "unknown") o.onLogError?.("the monitor log could not be read: a fix-failed event is written at a later check");
    else {
      writeLog(entry, { now: o.now, onError: o.onLogError, file: o.logFiles?.at(-1) });
      logged = lookupLogged(entry.event, u.id, o.logFiles) === "yes"; // read back: only a line that can be read counts
      if (logged) acted.push(describeEntry(entry));
    }
  }
  if (logged && u.logged !== true) onLogged({ ...u, logged: true });
  let repaired = u.repaired === true || o.ask(u.detector);
  if (!repaired) {
    const input = bugStoryFixFailed({ detector: u.detector, fingerprint: u.fingerprint, repo: u.repo, issue: u.issue, count: u.count, at: u.at });
    recordRepair(input, { file: o.repairFile, onError: o.onLogError });
    repaired = repairRecorded(input, { file: o.repairFile });
  }
  if (logged === (u.logged === true) && repaired === (u.repaired === true)) return u;
  return { ...u, ...(logged ? { logged: true as const } : {}), ...(repaired ? { repaired: true as const } : {}) };
}

/**
 * Writes the queued events to the monitor log and the repair log, once each. An event in both is dropped; one that is in
 * one of them remembers that. Returns a line for the card's activity per new log line. Never throws.
 */
export function deliverFixFailures(o: DeliverOptions): string[] {
  const file = o.file ?? outboxFile();
  const acted: string[] = [];
  let events: UnsentFixFailure[];
  try {
    events = readOutbox(file);
  } catch {
    o.onLogError?.("the unsent fix-failed events could not be read: they are delivered at a later check");
    return acted;
  }
  const list = [...events];
  const save = () => {
    try {
      saveOutbox(list.filter((u) => !(u.logged && u.repaired)), file);
    } catch {
      o.onLogError?.("the delivery of a fix-failed event could not be saved: it is checked again at the next check");
    }
  };
  events.forEach((u, k) => {
    try {
      list[k] = deliverOne(u, o, acted, (logged) => {
        list[k] = logged;
        save();
      });
    } catch {
      // kept as it is: tried again at the next check
    }
  });
  if (list.some((u, k) => u !== events[k])) save();
  return acted;
}
