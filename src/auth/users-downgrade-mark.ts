import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, writeJsonFile } from "./store.js";

/**
 * The mark of a finished undo (#2060). `scf user downgrade-undo` records here that it has put fields back, so the compatibility
 * mode (users.ts) does not come on again when the last newer field is removed later. It is a file of its own because the sidecar
 * of release-2026-12-27 is strict: a new field there would make that version reject the sidecar.
 * The mark belongs to one prepared downgrade (the `prepared` time of the sidecar): a left-over mark never ends the mode of a later one.
 */
export const usersDowngradeMarkPath = (): string => join(dataHome(), "users-downgrade-undone.json");

const MarkSchema = z.object({ version: z.literal(1), prepared: z.iso.datetime() }).strict();

/** True when a readable mark exists for this prepared time. A missing, damaged or other mark gives false. Never throws. */
export function markedUndone(prepared: string): boolean {
  try {
    return MarkSchema.parse(JSON.parse(readFileSync(usersDowngradeMarkPath(), "utf8"))).prepared === prepared;
  } catch {
    return false;
  }
}

/** Writes the mark (nothing when it is there already). Throws when it cannot be written. Only inside withAuthLock. */
export function markUndoneLocked(prepared: string): void {
  if (markedUndone(prepared)) return;
  writeJsonFile(usersDowngradeMarkPath(), { version: 1, prepared });
}

/** Removes the mark. Only inside withAuthLock. */
export function clearUndoneMarkLocked(): void {
  rmSync(usersDowngradeMarkPath(), { force: true });
}
