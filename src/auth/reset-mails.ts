import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { addItem, deleteItem, findItem } from "../credentials/keychain.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { pidAlive } from "../home-migrate.js";
import { sessionId } from "./sessions.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";

/**
 * Reset mails that have no outcome yet (#1427), so a restart does not lose one. The record holds the account id and the
 * hashed link id; the token itself is in the secret store, never in a plain file. The record is saved before the token
 * and before the link, so every stored token has a record that leads to its removal. Its own file: an older build
 * ignores it, and `reset-links.json` keeps its strict format.
 */
export const resetMailsPath = () => join(dataHome(), "reset-mails.json");

/** This process. A record with another value was left by an earlier (or another) process. */
export const RESET_MAIL_BOOT: string = randomUUID();
/** A record of another process that still seems alive is taken over after this long (a reused pid). */
export const RESET_MAIL_STALE_MS = 60 * 60 * 1000;
/** The lifetime of a link: an older record is of no use. */
export const RESET_MAIL_KEEP_MS = 24 * 60 * 60 * 1000;

const SERVICE = "spaghetti-code-foundry";
const account = (linkId: string) => `reset-mail-${linkId}`;
const WAIT_MS = 500;

const Entry = z
  .object({
    userId: z.uuid(),
    linkId: z.string().regex(/^[0-9a-f]{64}$/),
    boot: z.uuid(),
    pid: z.number().int().positive(),
    /** When the record was made: the 24 h keep time counts from here. */
    time: z.iso.datetime(),
    /** When the current owner claimed it. Its staleness counts from here, not from `time`. */
    claimed: z.iso.datetime().optional(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), mails: z.array(Entry) }).strict();
export type ResetMail = z.infer<typeof Entry>;

/** The records. A missing file has none; a file that cannot be read is a StoreError. */
export const readResetMails = (): ResetMail[] => readJsonFile(resetMailsPath(), FileSchema, { version: 1, mails: [] }).mails;

const save = (mails: ResetMail[]) => writeJsonFile(resetMailsPath(), { version: 1, mails });

/** Removes the token first, then the record: a token never stays without a record. Only inside withAuthLock. */
export function dropResetMailLocked(linkId: string): void {
  deleteItem(SERVICE, account(linkId));
  const mails = readResetMails();
  if (mails.some((m) => m.linkId === linkId)) save(mails.filter((m) => m.linkId !== linkId));
}

/**
 * Saves the record, then the token. False when the token could not be stored (the record is taken back). Throws a
 * StoreError when the record cannot be written. Only inside withAuthLock.
 */
export function beginResetMailLocked(userId: string, linkId: string, token: string): boolean {
  const now = Date.now();
  for (const old of readResetMails().filter((m) => now - Date.parse(m.time) > RESET_MAIL_KEEP_MS)) {
    try {
      dropResetMailLocked(old.linkId);
    } catch {
      // the old record stays and is tried again
    }
  }
  save([...readResetMails(), { userId, linkId, boot: RESET_MAIL_BOOT, pid: process.pid, time: new Date(now).toISOString() }]);
  try {
    addItem(SERVICE, account(linkId), token);
    return true;
  } catch {
    try {
      dropResetMailLocked(linkId);
    } catch {
      // the record stays: a later pass removes it
    }
    return false;
  }
}

/** Removes the other records of an account, after its new link is stored. Never throws. Only inside withAuthLock. */
export function dropOtherResetMailsLocked(userId: string, linkId: string): void {
  try {
    for (const m of readResetMails().filter((x) => x.userId === userId && x.linkId !== linkId)) dropResetMailLocked(m.linkId);
  } catch {
    // a record left behind points at a dead link and is never sent
  }
}

/** After a send outcome. Takes the lock; false when the record or token could not be removed. Never throws. */
export function endResetMail(linkId: string): boolean {
  try {
    withAuthLock(() => dropResetMailLocked(linkId), WAIT_MS);
    return true;
  } catch {
    return false;
  }
}

/** The records an earlier process left: not this process's, and their process is gone, reused, or too old to believe. */
export function leftResetMails(records: ResetMail[], now = Date.now(), alive: (pid: number) => boolean = pidAlive): ResetMail[] {
  return records.filter((m) => {
    if (m.boot === RESET_MAIL_BOOT) return false;
    const since = Date.parse(m.claimed ?? m.time);
    return m.pid === process.pid || !alive(m.pid) || now - since > RESET_MAIL_STALE_MS;
  });
}

/** Makes the record ours, so no other pass sends it, and starts its claim time. Only inside withAuthLock. */
export function claimResetMailLocked(linkId: string): void {
  const claimed = new Date().toISOString();
  save(readResetMails().map((m) => (m.linkId === linkId ? { ...m, boot: RESET_MAIL_BOOT, pid: process.pid, claimed } : m)));
}

/** The stored token; undefined when it is missing or is not the token of this link. Throws when the store cannot be read. */
export function readResetMailToken(linkId: string): string | undefined {
  const token = findItem(SERVICE, account(linkId));
  return token !== undefined && sessionId(token) === linkId ? token : undefined;
}
