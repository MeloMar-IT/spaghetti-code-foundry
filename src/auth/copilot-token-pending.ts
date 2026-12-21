import { rmSync } from "node:fs";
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

const PendingSchema = z
  .object({
    version: z.literal(1),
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

/** Best effort: a record that stays is looked at again, and its line is then found. */
export function clearPendingCopilotLocked(): void {
  try {
    rmSync(copilotTokenPendingPath(), { force: true });
  } catch {
    // nothing more to do
  }
}
