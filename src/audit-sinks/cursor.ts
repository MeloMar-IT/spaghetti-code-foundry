import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "../auth/store.js";

/**
 * How far one audit sink has read `audit.jsonl` (#1713), kept in `audit-sink-<name>.json` so a restart or a crash goes on where
 * it stopped. The file holds a place and counts, never the text of a line. It imports auth/store.ts only, never auth/audit.ts.
 */

const ANCHOR_BYTES = 256;

const PlaceSchema = z.object({
  /** The inode of the log this place was taken in; 0 when there was no log yet. */
  ino: z.number().nonnegative(),
  /** The first byte that is not delivered. */
  offset: z.number().int().nonnegative(),
  /** SHA-256 of the (at most 256) bytes before `offset`: proof that the place belongs to the file. */
  anchor: z.string().max(64),
  /** The lines that were never delivered and are gone, in all. */
  dropped: z.number().int().nonnegative(),
  /** When the last of them went (milliseconds). */
  droppedAt: z.number().optional(),
});
/** `next` is the place in the cleaned-up log, saved before the log is replaced; which of the two holds is seen from the log. */
const CursorSchema = z.object({ version: z.literal(1), ...PlaceSchema.shape, next: PlaceSchema.optional() });
export type Place = z.infer<typeof PlaceSchema>;

export const auditLogPath = (): string => join(dataHome(), "audit.jsonl");
export const cursorPath = (name: string): string => join(dataHome(), `audit-sink-${name}.json`);

/** Opens the log and hands it to `fn`; undefined when there is no log. */
export function withLog<T>(path: string, fn: (fd: number, ino: number, size: number) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    return fn(fd, st.ino, st.size);
  } finally {
    closeSync(fd);
  }
}

/** Reads up to `length` bytes from `pos`; fewer at the end of the file. */
export function readAt(fd: number, pos: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const got = readSync(fd, buf, n, length - n, pos + n);
    if (got === 0) break;
    n += got;
  }
  return buf.subarray(0, n);
}

export function anchorAt(fd: number, offset: number): string {
  const length = Math.min(offset, ANCHOR_BYTES);
  return length === 0 ? "" : createHash("sha256").update(readAt(fd, offset - length, length)).digest("hex");
}

const fits = (fd: number, size: number, p: Place): boolean => p.offset <= size && anchorAt(fd, p.offset) === p.anchor;

/** The place that belongs to the log as it is now; undefined when none does (the log was replaced by something else). */
export function placeInLog(places: readonly Place[]): Place | undefined {
  const found = withLog(auditLogPath(), (fd, ino, size) => {
    const good = places.filter((p) => fits(fd, size, p));
    const place = good.find((p) => p.ino === ino) ?? good.find((p) => p.offset > 0) ?? good[0];
    return { place: place && { ...place, ino } };
  });
  if (found) return found.place;
  return places.find((p) => p.offset === 0); // no log: only a place at its start still holds
}

/** The place before the first line of the log; it fits every log. */
export const logStart = (dropped = 0): Place => ({ ino: 0, offset: 0, anchor: "", dropped });

/** The saved places, the current one first; none when nothing was saved, "damaged" when the file does not parse. */
export function loadPlaces(name: string): Place[] | "damaged" {
  try {
    const c = readJsonFile(cursorPath(name), CursorSchema.optional(), undefined);
    if (!c) return [];
    const { version: _version, next, ...place } = c;
    return next ? [place, next] : [place];
  } catch (e) {
    if (e instanceof StoreError && (e.kind === "not-json" || e.kind === "wrong-format")) return "damaged";
    throw e;
  }
}

/** Only inside withAuthLock. */
export function savePlaceLocked(name: string, place: Place, next?: Place): void {
  writeJsonFile(cursorPath(name), { version: 1, ...place, ...(next ? { next } : {}) });
}

/** Takes the lock without waiting: the caller tries again later when it is held. */
export function savePlace(name: string, place: Place): void {
  withAuthLock(() => savePlaceLocked(name, place), 0);
}

/** A line that a clean-up removes: its first byte and the byte after its newline, in the old log. */
export interface RemovedLine {
  start: number;
  end: number;
}

/** Where `place` is in the cleaned-up log `path`. Removed lines that were not delivered yet count as dropped. */
export function placeAfterCleanUp(place: Place, removed: readonly RemovedLine[], path: string): Place {
  let offset = place.offset;
  let dropped = place.dropped;
  for (const r of removed) {
    if (r.start >= place.offset) dropped++;
    else offset -= r.end - r.start;
  }
  const droppedAt = dropped > place.dropped ? Date.now() : place.droppedAt;
  const drops = { dropped, ...(droppedAt !== undefined ? { droppedAt } : {}) };
  return withLog(path, (fd, ino) => ({ ino, offset, anchor: anchorAt(fd, offset), ...drops })) ?? { ino: 0, offset: 0, anchor: "", ...drops };
}
