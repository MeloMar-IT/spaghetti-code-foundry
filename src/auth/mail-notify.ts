import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "./store.js";
import { providerEmail } from "./provider-users.js";
import { listUsers, readUsersFile, UserError, type User } from "./users.js";

/**
 * The switches live in their own file, not in `users.json`: an older version reads `users.json` with a strict schema and would
 * refuse the whole account store for a field it does not know. An older version never reads this file.
 */
const SwitchSchema = z.object({ needs: z.boolean(), done: z.boolean(), doneSince: z.iso.datetime().optional() }).strict();
const FileSchema = z.object({ version: z.literal(1), users: z.record(z.uuid(), SwitchSchema) }).strict();
type Switches = z.infer<typeof SwitchSchema>;

export const mailNotifyPath = () => join(dataHome(), "mail-notify.json");
const readSwitches = () => readJsonFile(mailNotifyPath(), FileSchema, { version: 1 as const, users: {} });

/** The e-mail switches of an account (#1375): "a run of mine needs me" and "a run of mine finished". */
export interface MailNotify {
  needs: boolean;
  done: boolean;
}

/** Both switches of an account; a service account or a missing field gives both off. */
export function mailNotifyOf(u: User): MailNotify {
  if (u.kind === "service") return { needs: false, done: false };
  const sw = readSwitches().users[u.id];
  return { needs: sw?.needs ?? false, done: sw?.done ?? false };
}

/** Can this account be mailed? An active person with a real address (a provider account has a placeholder). */
export function mailDeliverable(u: User): boolean {
  return u.kind !== "service" && u.status === "active" && !noAddress(u);
}

/** A provider account has the placeholder address of `providerEmail`, which is no mailbox. */
const noAddress = (u: User): boolean => u.source === "provider" || u.email.endsWith(providerEmail(""));

/**
 * Sets the switches of the account itself. `doneSince` is the time "finished" went on; it stays while "finished" stays on.
 * Both off removes the field. A service or provider account is refused. Writes nothing when nothing changes.
 */
export function setMailNotify(id: string, change: Partial<MailNotify>, now = new Date()): User {
  return withAuthLock(() => {
    const u = readUsersFile().users.find((o) => o.id === id);
    if (!u) throw new UserError("not-found", "no such account");
    if (u.kind === "service") throw new UserError("service-account", "a service account has no e-mail notifications");
    if (noAddress(u)) throw new UserError("provider-account", "this account has no e-mail address to notify");
    const file = readSwitches();
    const old = file.users[id];
    const needs = change.needs ?? old?.needs ?? false;
    const done = change.done ?? old?.done ?? false;
    const { [id]: _old, ...others } = file.users;
    let next: Switches | undefined;
    if (needs || done) {
      const doneSince = done ? (old?.done && old.doneSince ? old.doneSince : now.toISOString()) : undefined;
      next = { needs, done, ...(doneSince ? { doneSince } : {}) };
    }
    if (JSON.stringify(next) === JSON.stringify(old)) return u;
    writeJsonFile(mailNotifyPath(), { version: 1, users: next ? { ...others, [id]: next } : others });
    return u;
  });
}

export interface MailRecipient extends MailNotify {
  id: string;
  email: string;
  doneSince?: string;
}

/** The accounts to mail: deliverable, with at least one switch on. Never throws: a broken file gives none. */
export function mailRecipients(log?: (m: string) => void): MailRecipient[] {
  try {
    const switches = readSwitches().users;
    return listUsers()
      .filter((u) => mailDeliverable(u) && (switches[u.id]?.needs || switches[u.id]?.done))
      .map((u) => {
        const sw = switches[u.id]!;
        return { id: u.id, email: u.email, needs: sw.needs, done: sw.done, ...(sw.doneSince ? { doneSince: sw.doneSince } : {}) };
      });
  } catch (e) {
    log?.(`mail: ${e instanceof StoreError ? e.kind : "error"}`);
    return [];
  }
}
