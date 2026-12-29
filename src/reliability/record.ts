// The two small records that the reliability targets need and nothing else keeps (#1031):
// the minutes in which the server was up, and the releases of main with the time each was installed.
// Both live in the data folder. Reading never throws; a broken file reads as empty.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const UP_FILE = "reliability-up.json";
export const RELEASES_FILE = "reliability-releases.json";
const MIN = 60_000;
const DAY = 86_400_000;
/** Days of up-minutes that are kept (a little more than the longest window of 30 days). */
export const KEEP_DAYS = 35;
export const MAX_RELEASES = 200;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

function writeJson(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Notes beside a record that history of it was lost (`<file>.lost`), before the damaged data is replaced: the new file reads
 * as sound, but a quiet system must not be judged from it (#1274). The time of the marker file is the time of the loss.
 */
export const markLost = (file: string): void => writeFileSync(`${file}.lost`, "", { mode: 0o600 });

/** What a record file holds, and whether something of it could not be used. A file that does not exist is no damage. */
function parseFile(file: string): { json?: unknown; damaged: boolean } {
  try {
    return { json: JSON.parse(readFileSync(file, "utf8")) as unknown, damaged: false };
  } catch (e) {
    return { damaged: (e as NodeJS.ErrnoException).code !== "ENOENT" };
  }
}

// ---- minutes the server was up

/** One bit per minute of a UTC day, as base64 (180 bytes). `first`: the first minute ever recorded (ms), so a new install is not counted as down. */
export interface UpRecord { version: 1; first?: number; days: Record<string, string> }

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const isDayEntry = ([k, v]: [string, unknown]) => /^\d{4}-\d{2}-\d{2}$/.test(k) && typeof v === "string" && v.length <= 400;

function parseUp(file: string): { record: UpRecord; damaged: boolean } {
  const { json: j, damaged } = parseFile(file);
  if (j === undefined || !isObject(j) || j.version !== 1 || !isObject(j.days)) return { record: { version: 1, days: {} }, damaged: damaged || j !== undefined };
  const all = Object.entries(j.days);
  const kept = all.filter(isDayEntry);
  const first = typeof j.first === "number" && Number.isFinite(j.first) ? j.first : undefined;
  return {
    record: { version: 1, ...(first !== undefined ? { first } : {}), days: Object.fromEntries(kept) as Record<string, string> },
    // without `first`, no minute counts: recorded days would look like a server that was never down
    damaged: kept.length < all.length || (first === undefined && (j.first !== undefined || all.length > 0)),
  };
}

/** Whether the minute starting at `minuteMs` is marked in `rec`. */
export function wasUp(rec: UpRecord, minuteMs: number): boolean {
  const bytes = Buffer.from(rec.days[dayKey(minuteMs)] ?? "", "base64");
  const i = Math.floor((((minuteMs % DAY) + DAY) % DAY) / MIN);
  return ((bytes[i >> 3] ?? 0) & (1 << (i & 7))) !== 0;
}

/**
 * The first minute the record still keeps (#1916). markUp drops the days before the latest day less KEEP_DAYS, so a day
 * that is missing before this minute was pruned: it is unknown, not a down minute. Undefined when no day is kept.
 */
function keptFrom(rec: UpRecord): number | undefined {
  let latest: string | undefined;
  for (const k of Object.keys(rec.days)) if (latest === undefined || k > latest) latest = k;
  if (latest === undefined) return undefined;
  const ms = Date.parse(`${latest}T00:00:00.000Z`) - KEEP_DAYS * DAY;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Whether the server, and so its monitor, was not running in some complete minute of [fromMs, toMs) (#1916):
 * a minute with no mark, or a minute before the first record. Minutes of days that were pruned are unknown, not down.
 * Undefined when the record has no first minute (nothing is known). Reads each day once; stops at the first such minute.
 */
export function downBetween(rec: UpRecord, fromMs: number, toMs: number): boolean | undefined {
  if (rec.first === undefined || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) return undefined;
  const kept = keptFrom(rec);
  const start = Math.max(Math.ceil(fromMs / MIN) * MIN, kept ?? Number.NEGATIVE_INFINITY);
  const end = Math.floor(toMs / MIN) * MIN;
  if (start >= end) return false;
  if (start < rec.first) return true;
  const days = new Map<string, Buffer>();
  for (let m = start; m < end; m += MIN) {
    const key = dayKey(m);
    let bytes = days.get(key);
    if (!bytes) {
      bytes = Buffer.from(rec.days[key] ?? "", "base64");
      days.set(key, bytes);
    }
    const i = Math.floor((((m % DAY) + DAY) % DAY) / MIN);
    if (((bytes[Math.floor(i / 8)] ?? 0) & (1 << (i % 8))) === 0) return true;
  }
  return false;
}

/** Marks the minute of `now` in `rec`; false when it was marked already. Drops the days older than KEEP_DAYS. */
export function markUp(rec: UpRecord, now: Date): boolean {
  const minuteMs = Math.floor(now.getTime() / MIN) * MIN;
  if (!Number.isFinite(minuteMs)) return false;
  if (wasUp(rec, minuteMs)) return false;
  const key = dayKey(minuteMs);
  const bytes = Buffer.alloc(180);
  Buffer.from(rec.days[key] ?? "", "base64").copy(bytes, 0, 0, 180);
  const i = Math.floor((((minuteMs % DAY) + DAY) % DAY) / MIN);
  bytes[i >> 3] = (bytes[i >> 3] ?? 0) | (1 << (i & 7));
  rec.days[key] = bytes.toString("base64");
  if (rec.first === undefined || minuteMs < rec.first) rec.first = minuteMs;
  const oldest = dayKey(minuteMs - KEEP_DAYS * DAY);
  for (const k of Object.keys(rec.days)) if (k < oldest) delete rec.days[k];
  return true;
}

/** Marks the minutes the server answers. One instance per server; it writes once a minute at most. Never throws. */
export class UpRecorder {
  private rec?: UpRecord;
  constructor(private file: string) {}
  mark(now: Date): void {
    try {
      if (!this.rec) {
        const read = parseUp(this.file);
        if (read.damaged) markLost(this.file); // before the first write replaces it; if this fails, nothing is written
        this.rec = read.record;
      }
      if (markUp(this.rec, now)) writeJson(this.file, this.rec);
    } catch {
      // a record that cannot be written must not stop the heartbeat
    }
  }
}

/** True when a record file exists but something of it cannot be used: the readers leave that out, which looks like a quiet system. */
export const recordDamaged = (file: string, field: "releases" | "days"): boolean => (field === "releases" ? parseReleases(file) : parseUp(file)).damaged;

export const upFile = (dir: string): string => join(dir, UP_FILE);
export const readUpFile = (dir: string): UpRecord => parseUp(upFile(dir)).record;

/** Complete minutes in [from, to) that were up and that count: minutes before the first record are not counted. */
export function upMinutes(rec: UpRecord, from: Date, to: Date): { up: number; total: number } {
  if (rec.first === undefined) return { up: 0, total: 0 };
  const start = Math.max(Math.ceil(from.getTime() / MIN) * MIN, rec.first);
  const end = Math.floor(to.getTime() / MIN) * MIN;
  let up = 0;
  let total = 0;
  for (let m = start; m < end; m += MIN) {
    total++;
    if (wasUp(rec, m)) up++;
  }
  return { up, total };
}

// ---- releases of main

/** A commit of main as the self-update first saw it, and when a version that holds it was installed. */
export interface ReleaseRecord { commit: string; seenAt: string; installedAt?: string }
export interface ReleasesFile { version: 1; releases: ReleaseRecord[] }

function parseReleases(file: string): { record: ReleasesFile; damaged: boolean } {
  const { json: j, damaged } = parseFile(file);
  if (j === undefined || !isObject(j) || j.version !== 1 || !Array.isArray(j.releases)) return { record: { version: 1, releases: [] }, damaged: damaged || j !== undefined };
  const releases = j.releases.flatMap((r): ReleaseRecord[] => {
    if (!isObject(r) || typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit) || !isTime(r.seenAt)) return [];
    return [{ commit: r.commit, seenAt: r.seenAt, ...(isTime(r.installedAt) ? { installedAt: r.installedAt } : {}) }];
  });
  return { record: { version: 1, releases }, damaged: releases.length < j.releases.length };
}

export const readReleases = (file: string): ReleasesFile => parseReleases(file).record;

export const releasesFile = (dir: string): string => join(dir, RELEASES_FILE);

export interface ReleaseNote {
  /** The commit of main the last check saw. */
  main?: string;
  /** The commit that runs. */
  running?: string;
  /** When the newest install was confirmed (the `updated` record of the self-update). */
  installedAt?: string;
  now: Date;
}

/**
 * Pure. A new commit of main (not the running one) starts a record; an install closes every record seen before it,
 * because the installed version holds all earlier commits of main. Returns whether anything changed.
 */
export function noteRelease(file: ReleasesFile, n: ReleaseNote): boolean {
  let changed = false;
  const at = n.installedAt && isTime(n.installedAt) ? Date.parse(n.installedAt) : Number.NaN;
  for (const r of file.releases) {
    if (r.installedAt === undefined && Number.isFinite(at) && Date.parse(r.seenAt) <= at) {
      r.installedAt = n.installedAt;
      changed = true;
    }
  }
  if (n.main && n.main !== n.running && !file.releases.some((r) => r.commit === n.main)) {
    file.releases.push({ commit: n.main, seenAt: n.now.toISOString() });
    changed = true;
  }
  if (file.releases.length > MAX_RELEASES) file.releases.splice(0, file.releases.length - MAX_RELEASES);
  return changed;
}

/** Reads, notes and writes the releases file. Never throws. */
export function recordRelease(file: string, n: ReleaseNote): void {
  try {
    const { record, damaged } = parseReleases(file);
    if (!noteRelease(record, n)) return;
    if (damaged) markLost(file); // before the write replaces it; if this fails, nothing is written
    writeJson(file, record);
  } catch {
    // the update must not stop for a record
  }
}
