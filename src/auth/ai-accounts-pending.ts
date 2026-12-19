import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AI_ACCOUNT_KINDS } from "./ai-accounts.js";
import { auditPath, MONITOR_ACTOR, prepareAuditBatchLocked, scanAuditLocked, type ActionAuditEvent, type AuditRecord } from "./audit.js";
import { authLockHeld, dataHome, readJsonFile, StoreError, writeJsonFile } from "./store.js";

/**
 * The audit lines of an AI account removal that may not be written yet (#1614). The record is saved before
 * `ai-accounts.json` changes and removed once every line is in the log. It holds ids and kinds only, never a secret. The
 * removal took effect exactly when the account is no longer listed: the account and the assignments are written in one
 * step. At most one record exists: every change replays a leftover one before it saves its own.
 */
export const aiAccountsPendingPath = () => join(dataHome(), "ai-accounts-pending.json");
/**
 * A record that was not replayed, because the log already shows another removal of the account. Each has its own name,
 * so a later one never replaces it.
 */
export const aiAccountsSetAsidePath = (id: string) => join(dataHome(), `ai-accounts-pending.set-aside.${id}.json`);

/** The audit detail of an assignment that was cleared. */
export const OWNER_ONLY = "claude: owner, codex: owner";

// built in a function: this module and ai-accounts.ts import each other, so its kinds are not there at load time
const pendingSchema = () =>
  z
    .object({
      version: z.literal(1),
      by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal(MONITOR_ACTOR), z.uuid()]),
      time: z.iso.datetime(),
      account: z.uuid(),
      kind: z.enum(AI_ACCOUNT_KINDS),
      cleared: z.array(z.uuid()),
    })
    .strict();

export type PendingRemoval = z.infer<ReturnType<typeof pendingSchema>>;

/** The audit events of one removal: a line for each cleared person, then the removal line. */
export function eventsOfRemoval(p: PendingRemoval): { cleared: ActionAuditEvent[]; removal: ActionAuditEvent } {
  return {
    cleared: p.cleared.map((userId): ActionAuditEvent => ({ action: "ai-account-assign", result: "ok", userId, detail: OWNER_ONLY })),
    removal: { action: "ai-account-remove", result: "ok", target: p.account, detail: p.kind },
  };
}

export function savePendingLocked(p: PendingRemoval): void {
  if (!authLockHeld()) throw new Error("savePendingLocked must run inside withAuthLock");
  const checked = pendingSchema().safeParse(p);
  if (!checked.success) throw new StoreError("wrong-format", aiAccountsPendingPath(), "cannot hold this removal");
  writeJsonFile(aiAccountsPendingPath(), checked.data);
}

/** Best effort: a record that stays is looked at again at the next replay, which then finds its lines. */
export function clearPendingLocked(): void {
  try {
    rmSync(aiAccountsPendingPath(), { force: true });
  } catch {
    // nothing more to do
  }
}

const sameLine = (r: AuditRecord, p: PendingRemoval, e: ActionAuditEvent) =>
  r.time === p.time && r.by === p.by && r.action === e.action && r.result === e.result && r.userId === e.userId && r.target === e.target && r.detail === e.detail;

/**
 * Writes the lines of a leftover record that are missing from the log, with its time and actor. `listed` says whether
 * the account is still in `ai-accounts.json`; then nothing was removed and the record is dropped. A record that cannot
 * be read, or lines that cannot be written, are a StoreError and the record stays. Only inside withAuthLock.
 */
export function replayPendingLocked(listed: (account: string) => boolean): { written: number; setAside: boolean } {
  if (!authLockHeld()) throw new Error("replayPendingLocked must run inside withAuthLock");
  const nothing = { written: 0, setAside: false };
  const p = readJsonFile(aiAccountsPendingPath(), pendingSchema().optional(), undefined);
  if (!p) return nothing;
  if (listed(p.account)) {
    clearPendingLocked();
    return nothing;
  }
  const { cleared, removal } = eventsOfRemoval(p);
  const missing = [...cleared, removal];
  let foreign = false;
  scanAuditLocked((r) => {
    const at = missing.findIndex((e) => sameLine(r, p, e));
    if (at !== -1) missing.splice(at, 1);
    else if (r.action === "ai-account-remove" && r.result === "ok" && r.target === p.account && r.time !== p.time) foreign = true;
  });
  if (!missing.length) {
    clearPendingLocked();
    return nothing;
  }
  if (foreign) {
    try {
      renameSync(aiAccountsPendingPath(), aiAccountsSetAsidePath(randomUUID()));
    } catch (e) {
      throw new StoreError("cannot-write", aiAccountsPendingPath(), `cannot be set aside (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
    return { written: 0, setAside: true };
  }
  const audit = prepareAuditBatchLocked(p.by, missing, p.time);
  try {
    audit.write();
  } catch {
    throw new StoreError("cannot-write", auditPath(), "could not be written; lines of an earlier AI account removal are still missing");
  } finally {
    audit.close();
  }
  clearPendingLocked();
  return { written: missing.length, setAside: false };
}
