import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { githubKey } from "../auth/repo-url.js";
import { writeAtomic } from "../engine/policy-store.js";
import { acquireLock, releaseLock } from "../home-migrate.js";
import { findingsFile, readFindings, RESERVATION_RE, STORY_COUNT_DAYS } from "./findings.js";
import { guardFile, LOCK_WAIT_MS, logFile, olderLogFile, writeLog, type LogEntry } from "./guard.js";

/**
 * The count of the bug stories that were made (#1852): one whole file, `monitor-stories.json`, that is never rotated and keeps 7 days,
 * more than the window of the daily limit. Both writers of bug stories (the Reporter and the product-fault filer) add their story here
 * first; the monitor log gets the line after it. A log line that is not in the file yet (written by an older version, or after a failed
 * save) is moved into the file when the count is read, so a log that rotates or is lost never loses a count.
 */

export const LEDGER_VERSION = 1;
export const LEDGER_KEEP_DAYS = STORY_COUNT_DAYS;
export const MAX_LEDGER_ENTRIES = 2000;
const MAX_ID = 40;
const MAX_DETECTOR = 80;
/** A repository name: an owner (39) and a name (100) fit in this. */
const MAX_REPO = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

export const storyLedgerFile = (): string => join(dirname(guardFile()), "monitor-stories.json");

export interface LedgerEntry {
  at: string;
  detector: string;
  id?: string;
  repo?: string;
  issue?: number;
  /** The reservation this story replaces. In memory only, never stored (#2001). */
  settles?: string;
}

export { RESERVATION_RE };

export type LedgerRead = { ok: true; entries: LedgerEntry[] } | { ok: false };

const sha = (t: string): string => createHash("sha256").update(t).digest("hex");

/** The id of a made story: its repository (normalized) and issue number, so the same story is one entry and #101 of two repositories are two. At most 40 characters. */
export const storyMadeId = (repo: string, issue: number): string => `sm-${sha(githubKey(repo)).slice(0, 12)}-${issue}`;

/** The one key that drops duplicates: the story of a repository and issue, otherwise the id; undefined when there is neither. */
export const ledgerKey = (e: Pick<LedgerEntry, "id" | "repo" | "issue">): string | undefined =>
  e.repo !== undefined && e.issue !== undefined ? storyMadeId(e.repo, e.issue) : e.id;

const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/** The entry, or undefined when a field is malformed. */
function tidyEntry(v: unknown): LedgerEntry | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const { at, detector, id, repo, issue, settles } = v as Record<string, unknown>;
  if (settles !== undefined && !(typeof settles === "string" && RESERVATION_RE.test(settles))) return undefined;
  if (!isTime(at) || typeof detector !== "string" || detector.length > MAX_DETECTOR) return undefined;
  if (id !== undefined && !(typeof id === "string" && id.length >= 1 && id.length <= MAX_ID)) return undefined;
  if (repo !== undefined && !(typeof repo === "string" && repo.length <= MAX_REPO)) return undefined;
  if (issue !== undefined && !(typeof issue === "number" && Number.isSafeInteger(issue) && issue >= 1)) return undefined;
  return { at, detector, ...(id !== undefined ? { id } : {}), ...(repo !== undefined ? { repo } : {}), ...(issue !== undefined ? { issue } : {}), ...(settles !== undefined ? { settles } : {}) };
}

/** Reads the file. A missing file is empty; one that cannot be read or understood is not ok. Never throws, never writes. */
export function readLedger(file = storyLedgerFile()): LedgerRead {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        lstatSync(file); // a dangling link is not "missing"
      } catch {
        return { ok: true, entries: [] };
      }
    }
    return { ok: false };
  }
  try {
    const j = JSON.parse(text) as { version?: unknown; entries?: unknown } | null;
    if (!j || typeof j !== "object" || j.version !== LEDGER_VERSION || !Array.isArray(j.entries)) return { ok: false };
    const entries: LedgerEntry[] = [];
    for (const raw of j.entries) {
      const e = tidyEntry(raw);
      if (!e) return { ok: false };
      entries.push(e);
    }
    return { ok: true, entries };
  } catch {
    return { ok: false };
  }
}

/**
 * Adds the entries that are not there yet (an entry with an `id` is written once). Returns how many were added. Throws when an entry is
 * malformed, when the lock is not free in `waitMs`, or when the file exists and cannot be read: a broken file is never overwritten.
 */
export function addEntries(list: readonly LedgerEntry[], o: { now?: Date; file?: string; waitMs?: number; drop?: readonly string[] } = {}): number {
  const checked = list.map((e) => {
    const t = tidyEntry(e);
    if (!t) throw new Error("a story entry is malformed");
    return t;
  });
  const file = o.file ?? storyLedgerFile();
  mkdirSync(dirname(file), { recursive: true });
  const lock = join(dirname(file), "monitor-stories.lock");
  if (!acquireLock(lock, o.waitMs ?? LOCK_WAIT_MS)) throw new Error("the count of bug stories is locked by another process");
  try {
    const cur = readLedger(file);
    if (!cur.ok) throw new Error("the count of bug stories (monitor-stories.json) cannot be read");
    const seen = new Set(cur.entries.flatMap((e) => { const k = ledgerKey(e); return k ? [k] : []; }));
    const fresh: LedgerEntry[] = [];
    for (const e of checked) {
      const k = ledgerKey(e);
      if (k) {
        if (seen.has(k)) continue;
        seen.add(k);
      }
      fresh.push(e);
    }
    // Only a reservation is ever dropped (#2001): the ids named by the caller and the ones the new entries replace.
    const drop = new Set([...(o.drop ?? []), ...checked.flatMap((e) => (e.settles ? [e.settles] : []))].filter((id) => RESERVATION_RE.test(id)));
    const dropped = cur.entries.some((e) => e.id !== undefined && drop.has(e.id));
    if (!fresh.length && !dropped) return 0;
    const from = (o.now ?? new Date()).getTime() - LEDGER_KEEP_DAYS * DAY_MS;
    const kept = [...cur.entries, ...fresh]
      .filter((e) => (e.id === undefined || !drop.has(e.id)) && Date.parse(e.at) >= from)
      .map(({ settles: _settles, ...rest }) => rest)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-MAX_LEDGER_ENTRIES);
    writeAtomic(file, JSON.stringify({ version: LEDGER_VERSION, entries: kept }, null, 1) + "\n");
    return fresh.length;
  } finally {
    releaseLock(lock);
  }
}

/** Adds one entry; true when it is new. Throws like `addEntries`. */
export const addToLedger = (e: LedgerEntry, o: { now?: Date; file?: string; waitMs?: number } = {}): boolean => addEntries([e], o) > 0;

/**
 * Holds a place in the count before a story is made (#2001). It is an ordinary entry (`rs-<24 hex>`, a detector and a repository), so an
 * older version reads it and counts it. Synchronous. Throws like `addEntries`: then no story may be made. Returns the id.
 */
export function reserveStory(r: { detector: string; repo: string; fingerprint?: string }, o: { now?: Date; file?: string; waitMs?: number } = {}): string {
  const now = o.now ?? new Date();
  const id = `rs-${sha([now.toISOString(), r.detector, r.repo, r.fingerprint ?? "", randomUUID()].join("|")).slice(0, 24)}`;
  addToLedger({ at: now.toISOString(), detector: r.detector.slice(0, MAX_DETECTOR), id, repo: r.repo.slice(0, MAX_REPO) }, { ...o, now });
  return id;
}

/** Gives back a reservation of a story that was not made. Throws on a malformed id or a failed write; the reservation then keeps counting. */
export function releaseReservation(id: string, o: { now?: Date; file?: string; waitMs?: number } = {}): void {
  if (!RESERVATION_RE.test(id)) throw new Error("not a reservation id");
  addEntries([], { ...o, drop: [id] });
}

/** The `story-made` lines of the log files. Not ok when a file exists and cannot be read (then nothing can be said about its lines). Never throws. */
export function readLogStories(files: readonly string[] = [olderLogFile(), logFile()]): { ok: true; entries: LedgerEntry[] } | { ok: false } {
  const entries: LedgerEntry[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") continue; // a missing file has no lines
      return { ok: false };
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"story-made"')) continue;
      try {
        const j = JSON.parse(line) as Record<string, unknown> | null;
        if (!j || j.event !== "story-made" || !isTime(j.at)) continue;
        // The id of a line with a repository and an issue is the one of the story (also a line of an older version, `pf-<n>`), so the same
        // story has one entry whether it comes from the file or from a log, and #101 of two repositories stay apart (#1852).
        const repo = typeof j.repo === "string" ? j.repo : undefined;
        const issue = typeof j.issue === "number" && Number.isSafeInteger(j.issue) && j.issue >= 1 ? j.issue : undefined;
        const id = repo !== undefined && issue !== undefined ? storyMadeId(repo, issue)
          : typeof j.id === "string" && j.id.length >= 1 && j.id.length <= MAX_ID ? j.id : `ln-${sha(line).slice(0, 24)}`;
        const settles = typeof j.reservation === "string" && RESERVATION_RE.test(j.reservation) ? j.reservation : undefined;
        const e = tidyEntry({ at: j.at, detector: typeof j.detector === "string" ? j.detector : "", id, repo, issue, settles });
        if (e) entries.push(e);
      } catch {
        // a broken line is not an entry
      }
    }
  }
  return { ok: true, entries };
}

/**
 * The stories the Reporter saved with its findings (`finding.report`, the last 7 days). Only read, never written. Not ok when the findings
 * file cannot be read. Never throws.
 */
export function readFindingStories(file = findingsFile(), now = new Date()): { ok: true; entries: LedgerEntry[] } | { ok: false } {
  try {
    if (readFindings(file).broken) return { ok: false };
    if (!existsSync(file)) return { ok: true, entries: [] };
    // The reference is read as it is stored, not as the findings reader tidies it: the reader drops a report with a malformed optional
    // field, and the Reporter would then see no story for that finding. A report whose accounting fields are malformed makes the count
    // unknown, so nothing is made on top of a story that cannot be counted (#1985).
    const data = JSON.parse(readFileSync(file, "utf8")) as { findings?: unknown };
    if (!Array.isArray(data.findings)) return { ok: false };
    const window = now.getTime() - LEDGER_KEEP_DAYS * DAY_MS;
    const entries: LedgerEntry[] = [];
    for (const raw of data.findings) {
      if (!raw || typeof raw !== "object") return { ok: false };
      const { report, detector, unaccountedAt } = raw as Record<string, unknown>;
      // The findings reader found a reference it could not count and left this mark, also after the reference itself was saved away (#2001).
      if (unaccountedAt !== undefined && !(isTime(unaccountedAt) && Date.parse(unaccountedAt) < window)) return { ok: false };
      if (report === undefined) continue;
      if (!report || typeof report !== "object") return { ok: false };
      const rep = report as Record<string, unknown>;
      if (typeof rep.repo !== "string" || typeof rep.issue !== "number" || !Number.isSafeInteger(rep.issue) || rep.issue < 1 || !isTime(rep.at)) return { ok: false };
      if (Date.parse(rep.at) < window) continue;
      const e = tidyEntry({
        at: rep.at, detector: typeof detector === "string" ? detector.slice(0, MAX_DETECTOR) : "",
        id: storyMadeId(rep.repo, rep.issue), repo: rep.repo.slice(0, MAX_REPO), issue: rep.issue,
        // The place the story held (#2021). A malformed one is ignored: the count may be one too high, never unknown.
        settles: typeof rep.reservation === "string" && RESERVATION_RE.test(rep.reservation) ? rep.reservation : undefined,
      });
      if (!e) return { ok: false };
      entries.push(e);
    }
    return { ok: true, entries };
  } catch {
    return { ok: false };
  }
}

export interface MadeOptions {
  detector?: string;
  file?: string;
  logFiles?: string[];
  /** The Reporter's findings file (default `monitor-findings.json`). */
  findingsFile?: string;
  now?: Date;
  /** How long to wait for the lock when entries are moved into the file (default: the usual wait). */
  waitMs?: number;
}

/**
 * The stories made at or after `from` (of one detector when given): the entries of the file plus the log lines that are not in the file
 * yet, which are moved into it now (a failed move is no harm: the count stands and the next read tries again). Undefined when the file
 * or a log file cannot be read: the limits then fail closed. Never throws.
 */
export function readMade(from: Date, o: MadeOptions = {}): LedgerEntry[] | undefined {
  const cur = readLedger(o.file);
  if (!cur.ok) return undefined;
  const log = readLogStories(o.logFiles);
  if (!log.ok) return undefined;
  const found = readFindingStories(o.findingsFile, o.now);
  if (!found.ok) return undefined;
  // A log line or a findings report that names a reservation settles it: the story it replaces is counted by that entry (#2001, #2021).
  const byFindings = new Set(found.entries.flatMap((e) => (e.settles ? [e.settles] : [])));
  const settled = new Set([...log.entries.flatMap((e) => (e.settles ? [e.settles] : [])), ...byFindings]);
  const live = cur.entries.filter((e) => e.id === undefined || !settled.has(e.id));
  const drop = cur.entries.flatMap((e) => (e.id !== undefined && settled.has(e.id) ? [e.id] : []));
  const have = new Set(cur.entries.flatMap((e) => { const k = ledgerKey(e); return k ? [k] : []; }));
  const window = (o.now ?? new Date()).getTime() - LEDGER_KEEP_DAYS * DAY_MS;
  const extra: LedgerEntry[] = [];
  // A place that only the findings file settles: if it cannot be dropped, the place and the story would both count.
  let fromFindings = drop.some((id) => byFindings.has(id));
  for (const e of [...log.entries, ...found.entries.map((x) => ({ ...x, fromFindings: true }))]) {
    const k = ledgerKey(e);
    if (!k || have.has(k) || Date.parse(e.at) < window) continue;
    have.add(k);
    const { fromFindings: ff, ...entry } = e as LedgerEntry & { fromFindings?: boolean };
    if (ff) fromFindings = true;
    extra.push(entry);
  }
  if (extra.length || drop.length) {
    try {
      addEntries(extra, { now: o.now, file: o.file, waitMs: o.waitMs, drop });
    } catch {
      // A story only the findings file knows must be in the count: the Reporter's next save may erase that reference. Cannot move it: unknown.
      // A log line stays in the log: the count stands and the next read tries again.
      if (fromFindings) return undefined;
    }
  }
  const since = from.getTime();
  const once = new Set<string>();
  const all = [...live, ...extra].filter((e) => {
    const k = ledgerKey(e);
    if (!k) return true;
    if (once.has(k)) return false;
    once.add(k);
    return true;
  });
  return all.filter((e) => Date.parse(e.at) >= since && (o.detector === undefined || e.detector === o.detector));
}

/** A story a writer refers to (a finding's `report`): its repository, issue and the time it was made. */
export interface HeldRef {
  repo: string;
  issue: number;
  at: string;
}

/**
 * The places of the daily limit that are taken (#1990), one count for every writer of bug stories: the `made` entries since `from`, plus
 * the stories that `refs` refer to (made since `from`, not already in `made` by id or by repository and issue, each story once), plus
 * `pending` (creates whose answer may be lost). Undefined when `made` or `pending` cannot be read, so the limit fails closed. A reference
 * whose time cannot be read counts. Never throws.
 */
export function placesTaken(from: Date, made: readonly LedgerEntry[] | undefined, refs: readonly HeldRef[], pending: number | undefined): number | undefined {
  if (made === undefined || pending === undefined) return undefined;
  try {
    const have = new Set(made.flatMap((e) => [...(e.id ? [e.id] : []), ...(e.repo !== undefined && e.issue !== undefined ? [storyMadeId(e.repo, e.issue)] : [])]));
    const since = from.getTime();
    let extra = 0;
    for (const r of refs) {
      const at = Date.parse(r.at);
      if (!Number.isNaN(at) && at < since) continue;
      const k = storyMadeId(r.repo, r.issue);
      if (have.has(k)) continue;
      have.add(k);
      extra++;
    }
    return made.length + extra + pending;
  } catch {
    return undefined;
  }
}

/** How many stories were made since `from`, or undefined when that cannot be told (see `readMade`). */
export const countMade = (from: Date, o: MadeOptions = {}): number | undefined => readMade(from, o)?.length;

/**
 * Counts a made story in the file, then writes its `story-made` line, only when the story is new. The id is the repository and issue when
 * there is no id. Returns true when newly counted. Throws when it cannot be counted (nothing is logged then).
 */
export function recordStoryMade(e: LogEntry, o: { at?: Date; now?: Date; file?: string; logFile?: string; waitMs?: number; onLogError?: (m: string) => void } = {}): boolean {
  const at = o.at ?? o.now ?? new Date();
  const detector = (e.detector ?? "").slice(0, MAX_DETECTOR);
  const id = e.id ?? (e.repo !== undefined && e.issue !== undefined ? storyMadeId(e.repo, e.issue) : `ln-${sha([at.toISOString(), detector, e.fingerprint ?? "", e.repo ?? "", e.issue ?? ""].join("|")).slice(0, 24)}`);
  const entry: LedgerEntry = {
    at: at.toISOString(), detector, id,
    ...(e.repo !== undefined ? { repo: e.repo.slice(0, MAX_REPO) } : {}),
    ...(e.issue !== undefined ? { issue: e.issue } : {}),
    ...(e.reservation !== undefined && RESERVATION_RE.test(e.reservation) ? { settles: e.reservation } : {}),
  };
  const added = addToLedger(entry, { now: o.now, file: o.file, waitMs: o.waitMs });
  if (added) writeLog({ ...e, id }, { now: at, file: o.logFile, onError: o.onLogError });
  return added;
}

/** How the Reporter keeps the count: the place before a story, giving it back, and the story itself. `log` gets one line for each failure.
 * `record` is how the server records a Reporter event: a made story is counted, every other event goes to the monitor log. */
export function storyCounter(log: (m: string) => void, o: { waitMs?: number } = {}): { reserve: (r: { detector: string; repo: string; fingerprint?: string }) => string; release: (id: string) => void; made: (e: LogEntry) => void; record: (e: LogEntry) => void } {
  const made = (e: LogEntry): void => {
    try {
      recordStoryMade(e, { ...o, onLogError: log });
    } catch (err) {
      // The story stands. The line still goes to the log, with the same id and the place it held: the next read of the count settles both.
      log(`a bug story could not be counted in monitor-stories.json (its held place keeps counting, and the findings file and the log keep it; the next count settles it): ${(err as Error).message}`);
      writeLog({ ...e, id: e.id ?? (e.repo !== undefined && e.issue !== undefined ? storyMadeId(e.repo, e.issue) : undefined) }, { onError: log });
    }
  };
  return {
    made,
    record: (e) => {
      if (e.event === "story-made") made(e);
      else writeLog(e, { onError: log });
    },
    reserve: (r) => reserveStory(r, o),
    release: (id) => {
      try {
        releaseReservation(id, o);
      } catch (err) {
        log(`a held place of the day limit could not be given back; it counts until the day ends: ${(err as Error).message}`);
      }
    },
  };
}
