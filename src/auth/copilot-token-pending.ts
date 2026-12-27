import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MONITOR_ACTOR, type AuditRecord, type EventAction } from "./audit.js";
import { authLockHeld, dataHome, readJsonFile, StoreError, writeJsonFile } from "./store.js";

/**
 * A Copilot token change whose audit line may not be written yet (#1668). The record is saved before the secret store
 * changes and removed once the line is in the log. It holds the action, actor and time, never the token. At most one
 * record exists: every change settles a leftover one before it saves its own.
 */
export const copilotTokenPendingPath = () => join(dataHome(), "copilot-token-pending.json");

export type CopilotTokenAction = Extract<EventAction, "copilot-token-set" | "copilot-token-clear">;

/**
 * Version 1 is a change that holds `auth.lock` from start to end. Version 2 (#1779) is a change that releases the lock
 * while the secret store works. The fields are the same: the number is there for older versions, which do not know the
 * marker below. They read only version 1, so they refuse to settle this record or to change the token beside it.
 */
const PendingSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    id: z.uuid(),
    action: z.enum(["copilot-token-set", "copilot-token-clear"]),
    by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal(MONITOR_ACTOR), z.uuid()]),
    time: z.iso.datetime(),
  })
  .strict();

export type PendingCopilotChange = z.infer<typeof PendingSchema>;

/**
 * The word that ties an audit line to its record. The whole id is used, not a prefix: two changes may share the first
 * characters of their ids, and a line of one must never settle the record of the other.
 */
export const pendingRef = (id: string): string => `ref=${id}`;

/** True when the audit line ends with the reference of the record `id`. */
export const carriesPendingRef = (r: AuditRecord, id: string): boolean => r.detail?.split(" ").at(-1) === pendingRef(id);

const isCopilotTokenAction = (a: string): boolean => a === "copilot-token-set" || a === "copilot-token-clear";

/**
 * The check the audit clean-up uses (#1699): a line that stays however old it is. With a record, the Copilot token lines
 * of that record; with a record that cannot be read, every Copilot token line (the reference is not known); without a
 * record, nothing. Only inside withAuthLock, the same lock as the rewrite.
 */
export function copilotPurgeKeeperLocked(): (r: AuditRecord) => boolean {
  if (!authLockHeld()) throw new Error("copilotPurgeKeeperLocked must run inside withAuthLock");
  let p: PendingCopilotChange | undefined;
  try {
    p = readPendingCopilotLocked();
  } catch (e) {
    if (e instanceof StoreError) return (r) => isCopilotTokenAction(r.action);
    throw e;
  }
  if (!p) return () => false;
  const id = p.id;
  return (r) => isCopilotTokenAction(r.action) && carriesPendingRef(r, id);
}

/** The leftover record, if any. A file that cannot be read or is not valid is a StoreError. Only inside withAuthLock. */
export function readPendingCopilotLocked(): PendingCopilotChange | undefined {
  if (!authLockHeld()) throw new Error("readPendingCopilotLocked must run inside withAuthLock");
  return readJsonFile(copilotTokenPendingPath(), PendingSchema.optional(), undefined);
}

export function savePendingCopilotLocked(p: PendingCopilotChange): void {
  if (!authLockHeld()) throw new Error("savePendingCopilotLocked must run inside withAuthLock");
  const checked = PendingSchema.safeParse(p);
  if (!checked.success) throw new StoreError("wrong-format", copilotTokenPendingPath(), "cannot hold this change");
  writeJsonFile(copilotTokenPendingPath(), checked.data);
}

/** Best effort, and only the record with this id: a change that was settled meanwhile must not take the record of a newer one. */
export function clearPendingCopilotIfLocked(id: string): void {
  try {
    if (readPendingCopilotLocked()?.id === id) clearPendingCopilotLocked();
  } catch {
    // a record that stays is settled by the next change
  }
}

/**
 * The marker of a change that is running now (#1779): its id, the process that runs it and the time. It lives in its own
 * file beside the record. The record of a change is "in progress", not abandoned, while the marker names the same id and
 * its process is alive.
 */
export const copilotBusyPath = () => join(dataHome(), "copilot-token-busy.json");

const BusySchema = z
  .object({
    version: z.literal(1),
    id: z.uuid(),
    pid: z.number().int().positive(),
    time: z.iso.datetime(),
  })
  .strict();

export type CopilotBusyMarker = z.infer<typeof BusySchema>;

/** The marker, if any. A file that cannot be read or is not valid is a StoreError. Only inside withAuthLock. */
export function readBusyLocked(): CopilotBusyMarker | undefined {
  if (!authLockHeld()) throw new Error("readBusyLocked must run inside withAuthLock");
  return readJsonFile(copilotBusyPath(), BusySchema.optional(), undefined);
}

export function saveBusyLocked(m: CopilotBusyMarker): void {
  if (!authLockHeld()) throw new Error("saveBusyLocked must run inside withAuthLock");
  const checked = BusySchema.safeParse(m);
  if (!checked.success) throw new StoreError("wrong-format", copilotBusyPath(), "cannot hold this marker");
  writeJsonFile(copilotBusyPath(), checked.data);
}

/** Removes the marker when it names `id`. Best effort, never throws. Only inside withAuthLock. */
export function clearBusyIfLocked(id: string): void {
  try {
    if (readBusyLocked()?.id === id) rmSync(copilotBusyPath(), { force: true });
  } catch {
    // a marker of a dead process is ignored by the next change
  }
}

/**
 * Removes the marker when it names `id`, without `auth.lock`. Best effort, never throws. Only for a change of this
 * process whose last step could not get the lock: while its marker stays, no other change can save a marker, so
 * nobody writes this file meanwhile.
 */
export function clearBusyIfUnlocked(id: string): void {
  try {
    const m = BusySchema.safeParse(JSON.parse(readFileSync(copilotBusyPath(), "utf8")));
    if (m.success && m.data.id === id) rmSync(copilotBusyPath(), { force: true });
  } catch {
    // no marker, or one that is not ours
  }
}

/** Best effort: a record that stays is looked at again, and its line is then found. */
export function clearPendingCopilotLocked(): void {
  try {
    rmSync(copilotTokenPendingPath(), { force: true });
  } catch {
    // nothing more to do
  }
}
