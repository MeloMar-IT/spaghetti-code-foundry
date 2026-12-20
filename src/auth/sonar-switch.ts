import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { StoreError, authLockHeld, dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * The repositories kept out of SonarQube (#1350). The switch is not in `repos.json`: that file's schema is strict, so an
 * older version could not read a field it does not know. `auth/repos.ts` adds it to the records and splits it out again.
 * A broken file is an error, like a broken `repos.json`: it is never read as "all on".
 */
export const sonarOffPath = (): string => join(dataHome(), "sonar-off.json");

// not strict: a field a later version adds must not stop this one
const FileSchema = z.object({ version: z.literal(1), off: z.array(z.string().min(1).max(100)).max(100_000) });

export function readSonarOff(): Set<string> {
  return new Set(readJsonFile(sonarOffPath(), FileSchema, { version: 1 as const, off: [] }).off);
}

/** Writes the ids, only when they differ from the file's (no file is made for an empty list). Only inside withAuthLock. */
export function writeSonarOffLocked(ids: Iterable<string>): void {
  const next = new Set(ids);
  const now = readSonarOff();
  if (next.size === now.size && [...next].every((id) => now.has(id))) return;
  if (!next.size && !existsSync(sonarOffPath())) return;
  writeJsonFile(sonarOffPath(), { version: 1, off: [...next].sort((a, b) => (a < b ? -1 : 1)) });
}

/**
 * The repositories whose daily release is held on new serious findings (#1536): `settings.sonar_draft: "on"`. Kept beside
 * `repos.json` for the same reason as the switch above.
 */
export const sonarHoldPath = (): string => join(dataHome(), "sonar-hold.json");

export const HoldSchema =z.object({ version: z.literal(1), on: z.array(z.string().min(1).max(100)).max(100_000) });

export function readSonarHold(): Set<string> {
  return new Set(readJsonFile(sonarHoldPath(), HoldSchema, { version: 1 as const, on: [] }).on);
}

/** The ids, or undefined when the file is unreadable. */
export function tryReadSonarHold(): Set<string> | undefined {
  try {
    return readSonarHold();
  } catch {
    return undefined;
  }
}

/**
 * Writes the ids, only when they differ from the file's. Only inside withAuthLock. A broken file never stops a change of the
 * records: it is left as it is until a switch is turned on, which replaces it.
 */
export function writeSonarHoldLocked(ids: Iterable<string>): void {
  const next = new Set(ids);
  const now = tryReadSonarHold();
  if (!now) {
    if (!next.size) return;
    console.error("sonar: sonar-hold.json was unreadable and is written again");
  }
  if (now && next.size === now.size && [...next].every((id) => now.has(id))) return;
  if (!next.size && !existsSync(sonarHoldPath())) return;
  writeJsonFile(sonarHoldPath(), { version: 1, on: [...next].sort((a, b) => (a < b ? -1 : 1)) });
}

/**
 * An unfinished change of the release hold (#1620). `auth/repos.ts` writes it before the first hold write of a save that
 * also rewrites `repos.json`, and removes it when the save ends. A stop in between leaves it, and the files then tell
 * whether the change happened. (A change of the hold alone is one atomic write and needs no record.)
 */
export const sonarHoldPendingPath = (): string => join(dataHome(), "sonar-hold.pending.json");
/** A left-over record that the files do not prove either way is kept for a person to look at, each under its own name (#1663). */
export const sonarHoldUnresolvedName = (id: string): string => `sonar-hold.unresolved.${id}.json`;
export const sonarHoldUnresolvedPath = (id: string): string => join(dataHome(), sonarHoldUnresolvedName(id));

const Ids = z.array(z.string().min(1).max(100)).max(100_000);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);
export const PendingSchema = z.object({
  version: z.literal(1),
  /** The hold ids before the save; null: the file was unreadable. */
  before: Ids.nullable(),
  /** The ids written first. */
  union: Ids,
  /** The ids the save ends with. */
  after: Ids,
  /** The SHA-256 of `repos.json` before the save, and of the text the save writes. */
  reposBefore: Sha,
  reposAfter: Sha,
  /**
   * Which file `repos.json` was (identity, size and time), before the save and as the save writes it. An older version
   * that rewrites the same text makes another file, so its change is not taken for this save's. The second is added
   * before the new file gets its name.
   */
  reposFileBefore: z.string().max(100),
  reposFileAfter: z.string().max(100).optional(),
  /**
   * Set only in a copy (export or backup, #1663): `repos.json` was still the file named for the save's start or end when it
   * was copied. An import cannot check a file's identity itself. The live recovery does not read it.
   */
  copyOf: z.enum(["before", "after"]).optional(),
});

/** What `repos.json` is now. */
export interface ReposNow {
  sha: string;
  file: string;
}

export type PendingHold = z.infer<typeof PendingSchema>;

export function readSonarHoldPending(): PendingHold | undefined {
  return readJsonFile<PendingHold | undefined>(sonarHoldPendingPath(), PendingSchema, undefined);
}

export function writeSonarHoldPendingLocked(p: PendingHold): void {
  writeJsonFile(sonarHoldPendingPath(), p);
}

export function clearSonarHoldPendingLocked(): void {
  if (!authLockHeld()) throw new Error("clearSonarHoldPendingLocked must run inside withAuthLock");
  try {
    rmSync(sonarHoldPendingPath(), { force: true });
  } catch (e) {
    throw new StoreError("cannot-write", sonarHoldPendingPath(), `cannot be removed (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

/** Moves the record to a new name, never over an earlier one; returns that file name. */
export function setAsideSonarHoldPendingLocked(): string {
  if (!authLockHeld()) throw new Error("setAsideSonarHoldPendingLocked must run inside withAuthLock");
  const id = randomUUID();
  try {
    renameSync(sonarHoldPendingPath(), sonarHoldUnresolvedPath(id));
  } catch (e) {
    throw new StoreError("cannot-write", sonarHoldPendingPath(), `cannot be moved (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  return sonarHoldUnresolvedName(id);
}

/** `waiting`: `repos.json` cannot be read now, so the record stays. `left`: the files prove nothing; nothing is changed. */
export type HoldOutcome = "completed" | "undone" | "left" | "waiting";

const sameIds = (a: Set<string>, b: string[]) => {
  const other = new Set(b);
  return a.size === other.size && [...a].every((id) => other.has(id));
};

/** What a left-over record means, from the hold ids and `repos.json` now (undefined: unreadable). */
export function settlePendingHold(p: PendingHold, current: Set<string> | undefined, repos: ReposNow | undefined): { outcome: HoldOutcome; ids: Set<string> | undefined } {
  const keep = (outcome: HoldOutcome) => ({ outcome, ids: current });
  const completed = () => ({ outcome: "completed" as const, ids: new Set(p.after) });
  const undone = () => ({ outcome: "undone" as const, ids: new Set(p.before ?? []) });
  if (!current) return keep("left");
  if (sameIds(current, p.union)) {
    // the first write happened: only `repos.json` tells whether the save got further, and only while it is still the file
    // that was there before or the one this save wrote
    if (repos === undefined) return keep("waiting");
    if (p.reposBefore === p.reposAfter) return keep("left");
    if (repos.sha === p.reposAfter && repos.file === p.reposFileAfter) return completed();
    return repos.sha === p.reposBefore && repos.file === p.reposFileBefore ? undone() : keep("left");
  }
  if (sameIds(current, p.after)) return completed();
  return sameIds(current, p.before ?? []) ? undone() : keep("left");
}
