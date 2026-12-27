import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { StoreError, authLockHeld, dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * A repository add that is not finished (#1860): the record is written first and the token second, so a stop between the
 * two leaves a record whose token is missing. This file names the record and its credential (ids only, never the token), so
 * the next read can take the record back. It belongs to `repos.json` and `credentials.json`.
 */
export const repoAddPendingPath = (): string => join(dataHome(), "repo-add.pending.json");

// not strict: a field a later version adds must not stop this one
const PendingSchema = z.object({ version: z.literal(1), repoId: z.uuid(), owner: z.uuid(), credentialId: z.uuid() });

export type PendingAdd = z.infer<typeof PendingSchema>;

/** The record, or undefined when there is none. Throws a StoreError when the file is broken. */
export function readRepoAddPending(): PendingAdd | undefined {
  return readJsonFile<PendingAdd | undefined>(repoAddPendingPath(), PendingSchema, undefined);
}

/** Writes the record. Never replaces one: an unresolved earlier add must be settled first. Only inside withAuthLock. */
export function writeRepoAddPendingLocked(p: PendingAdd): void {
  if (existsSync(repoAddPendingPath())) throw new StoreError("cannot-write", repoAddPendingPath(), "exists already; an earlier add is not settled");
  writeJsonFile(repoAddPendingPath(), { version: 1, repoId: p.repoId, owner: p.owner, credentialId: p.credentialId });
}

/** Removes the record. Only inside withAuthLock. */
export function clearRepoAddPendingLocked(): void {
  if (!authLockHeld()) throw new Error("clearRepoAddPendingLocked must run inside withAuthLock");
  try {
    rmSync(repoAddPendingPath(), { force: true });
  } catch (e) {
    throw new StoreError("cannot-write", repoAddPendingPath(), `cannot be removed (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
}
