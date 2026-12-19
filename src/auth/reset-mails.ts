import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { addItemAsync, deleteItemAsync, findItemAsync } from "../credentials/keychain.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { pidAlive } from "../home-migrate.js";
import { sessionId } from "./sessions.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";

/**
 * Reset mails that have no outcome yet (#1427), so a restart does not lose one. The record holds the account id and the
 * hashed link id; the token itself is in the secret store, never in a plain file. The record is saved before the token
 * and before the link, so every stored token has a record that leads to its removal. Its own file: an older build
 * ignores it, and `reset-links.json` keeps its strict format.
 *
 * The calls to the secret store are slow and never run under the auth lock (#1623). Which records this process is busy
 * with, sent or failed to send is kept in memory, so the file keeps its format.
 */
export const resetMailsPath = () => join(dataHome(), "reset-mails.json");

/** This process. A record with another value was left by an earlier (or another) process. */
export const RESET_MAIL_BOOT: string = randomUUID();
/** A record of another process that still seems alive is taken over after this long (a reused pid). */
export const RESET_MAIL_STALE_MS = 60 * 60 * 1000;
/** The lifetime of a link: an older record is of no use. */
export const RESET_MAIL_KEEP_MS = 24 * 60 * 60 * 1000;
/** The longest wait between two tries of a failed send. */
export const RESET_MAIL_RETRY_MAX_MS = 30 * 60 * 1000;

const SERVICE = "spaghetti-code-foundry";
const account = (linkId: string) => `reset-mail-${linkId}`;
const WAIT_MS = 500;

/** A new link is not made: its token cannot be kept, and it would replace a link or a pending mail. */
export class ResetMailNotKept extends Error {
  constructor() {
    super("the reset mail cannot be kept");
    this.name = "ResetMailNotKept";
  }
}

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

/** Links that work of this process is busy with. */
const held = new Set<string>();
/** Links that were sent (or may have been): their record only needs removing. */
const sent = new Set<string>();
const failures = new Map<string, { tries: number; due: number }>();

/** Marks the link as being worked on; false when it is already. */
export function holdResetMail(linkId: string): boolean {
  if (held.has(linkId)) return false;
  held.add(linkId);
  return true;
}
export const releaseResetMail = (linkId: string): void => void held.delete(linkId);
export const noteResetMailSent = (linkId: string): void => void sent.add(linkId);
export const resetMailSentHere = (linkId: string): boolean => sent.has(linkId);

/** The wait after the `tries`th failed send: `baseMs`, then doubled each time, at most 30 minutes. */
export const resetMailRetryDelay = (tries: number, baseMs: number): number =>
  Math.min(RESET_MAIL_RETRY_MAX_MS, baseMs * 2 ** Math.max(0, tries - 1));

export function noteResetMailFailed(linkId: string, baseMs: number, now = Date.now()): void {
  const tries = (failures.get(linkId)?.tries ?? 0) + 1;
  const delay = resetMailRetryDelay(tries, baseMs);
  // a little early, so a timer of the same length does not just miss it
  failures.set(linkId, { tries, due: now + delay - Math.trunc(delay / 20) });
}
export const resetMailDue = (linkId: string, now = Date.now()): boolean => now >= (failures.get(linkId)?.due ?? 0);

/** Tests only: forgets what is in memory, as a new process would. */
export function forgetResetMailStateForTests(): void {
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") throw new Error("this is for tests only");
  held.clear();
  sent.clear();
  failures.clear();
}

/** Saves the record of a new link. Returns the links of the records that are too old to keep. Only inside withAuthLock. */
export function addResetMailLocked(userId: string, linkId: string): string[] {
  const now = Date.now();
  const mails = readResetMails();
  save([...mails, { userId, linkId, boot: RESET_MAIL_BOOT, pid: process.pid, time: new Date(now).toISOString() }]);
  return mails.filter((m) => now - Date.parse(m.time) > RESET_MAIL_KEEP_MS && !held.has(m.linkId)).map((m) => m.linkId);
}

/** Stores the token of a saved record; false when the secret store does not keep it. Never throws. */
export async function storeResetMailToken(linkId: string, token: string): Promise<boolean> {
  try {
    await addItemAsync(SERVICE, account(linkId), token);
    return true;
  } catch {
    try {
      await deleteItemAsync(SERVICE, account(linkId));
    } catch {
      // whoever removes the record removes the token first
    }
    return false;
  }
}

/**
 * Removes the token first, then the record: a token never stays without a record. Takes the lock for the record only.
 * False when one of them could not be removed. Never throws.
 */
export async function dropResetMail(linkId: string): Promise<boolean> {
  try {
    await deleteItemAsync(SERVICE, account(linkId));
    withAuthLock(
      () => {
        const mails = readResetMails();
        if (mails.some((m) => m.linkId === linkId)) save(mails.filter((m) => m.linkId !== linkId));
      },
      WAIT_MS,
      () => {}, // the record is removed
    );
  } catch {
    return false;
  }
  sent.delete(linkId);
  failures.delete(linkId);
  return true;
}

/**
 * The other records of an account that a new link may remove: those nobody is busy with here, and those another process
 * left. A record of another live process stays with its owner. Only inside withAuthLock.
 */
export function otherResetMailsLocked(userId: string, linkId: string): string[] {
  return leftResetMails(readResetMails().filter((m) => m.userId === userId && m.linkId !== linkId)).map((m) => m.linkId);
}

/**
 * The records nobody is working on: those of this process that no work holds, and those of another process that is gone,
 * reused, or too old to believe.
 */
export function leftResetMails(records: ResetMail[], now = Date.now(), alive: (pid: number) => boolean = pidAlive): ResetMail[] {
  return records.filter((m) => {
    if (m.boot === RESET_MAIL_BOOT) return !held.has(m.linkId);
    const since = Date.parse(m.claimed ?? m.time);
    return m.pid === process.pid || !alive(m.pid) || now - since > RESET_MAIL_STALE_MS;
  });
}

/** Makes the record ours, so no other process sends it, and starts its claim time. Only inside withAuthLock. */
export function claimResetMailLocked(linkId: string): void {
  const claimed = new Date().toISOString();
  save(readResetMails().map((m) => (m.linkId === linkId ? { ...m, boot: RESET_MAIL_BOOT, pid: process.pid, claimed } : m)));
}

/** The stored token; undefined when it is missing or is not the token of this link. Throws when the store cannot be read. */
export async function readResetMailToken(linkId: string): Promise<string | undefined> {
  const token = await findItemAsync(SERVICE, account(linkId));
  return token !== undefined && sessionId(token) === linkId ? token : undefined;
}
