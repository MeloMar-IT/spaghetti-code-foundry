import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendAuditLocked, auditPath, MONITOR_ACTOR } from "../auth/audit.js";
import { dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "../auth/store.js";
import { pidAlive } from "../home-migrate.js";

/**
 * Intents of the mail actions that need an audit line (#1419): an SMTP password change and a test e-mail. The intent is
 * saved before the action and removed after its outcome line is written, so a crash in between leaves a record. After a
 * restart the intent becomes one `failed` line ("outcome not known"). Nothing here repeats an action, and the file holds
 * no password and no address.
 */
export type MailIntentAction = "mail-password-set" | "mail-test";

export const MAIL_INTENT_MAX = 100;
/** A foreign intent older than this belongs to a reused pid (a test send takes at most about 7 minutes). */
export const MAIL_INTENT_STALE_MS = 60 * 60 * 1000;
const WAIT_MS = 500;
const AUDIT_TARGET = "smtp";

export const UNKNOWN_OUTCOME: Record<MailIntentAction, string> = {
  "mail-password-set": "outcome not known: the process stopped before it finished; the password may have changed",
  "mail-test": "outcome not known: the process stopped before it finished; the e-mail was not sent again",
};

export const mailIntentsPath = () => join(dataHome(), "mail-intents.json");

const IntentSchema = z
  .object({
    id: z.uuid(),
    action: z.enum(["mail-password-set", "mail-test"]),
    by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal(MONITOR_ACTOR), z.uuid()]),
    pid: z.number().int().positive(),
    time: z.iso.datetime(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), intents: z.array(IntentSchema).max(MAIL_INTENT_MAX) }).strict();
type Intent = z.infer<typeof IntentSchema>;
const EMPTY = { version: 1 as const, intents: [] as Intent[] };

/** The short reference an outcome line carries in its detail: `ref=<8 hex>`. */
export const intentRef = (id: string): string => `ref=${id.replace(/-/g, "").slice(0, 8)}`;

const read = () => readJsonFile(mailIntentsPath(), FileSchema, EMPTY);
const save = (intents: Intent[]) => writeJsonFile(mailIntentsPath(), { version: 1, intents });

/** Whether the audit log already holds a line with this reference. A missing log has none. */
function auditHasRef(ref: string): boolean {
  let text: string;
  try {
    text = readFileSync(auditPath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new StoreError("unreadable", auditPath(), "cannot be read");
  }
  return text.includes(`${ref}"`);
}

/**
 * Turns every stale intent into one `failed` line and drops it. Only inside withAuthLock. Stale: its process has stopped,
 * or it belongs to another process and is older than MAIL_INTENT_STALE_MS. An intent whose reference is already in the
 * audit log is only dropped. Stops at the first failure and keeps the rest. Returns how many were handled.
 */
export function resolveMailIntentsLocked(now = Date.now(), alive: (pid: number) => boolean = pidAlive): number {
  let intents = read().intents;
  let done = 0;
  for (const i of [...intents]) {
    const old = now - Date.parse(i.time) > MAIL_INTENT_STALE_MS;
    if (alive(i.pid) && !(i.pid !== process.pid && old)) continue;
    const ref = intentRef(i.id);
    if (!auditHasRef(ref)) {
      appendAuditLocked(i.by, { action: i.action, result: "failed", target: AUDIT_TARGET, detail: `${UNKNOWN_OUTCOME[i.action]} ${ref}` });
    }
    intents = intents.filter((x) => x.id !== i.id);
    save(intents);
    done++;
  }
  return done;
}

/** Saves an intent (resolving stale ones first). Only inside withAuthLock. Throws a StoreError; a broken file is left as it is. */
export function beginMailIntentLocked(action: MailIntentAction, by: string, id: string = randomUUID()): string {
  resolveMailIntentsLocked();
  const intents = read().intents;
  if (intents.length >= MAIL_INTENT_MAX) throw new StoreError("too-large", mailIntentsPath(), "holds too many unfinished actions");
  const entry = IntentSchema.safeParse({ id, action, by, pid: process.pid, time: new Date().toISOString() });
  if (!entry.success) throw new StoreError("wrong-format", mailIntentsPath(), "cannot take this action");
  save([...intents, entry.data]);
  return id;
}

/** Removes the intent once its outcome line is written. Only inside withAuthLock. */
export function endMailIntentLocked(id: string): void {
  const intents = read().intents;
  if (intents.some((i) => i.id === id)) save(intents.filter((i) => i.id !== id));
}

/** At server start: resolves what an earlier process left. Never throws; logs fixed words only. */
export function resolveMailIntents(log?: (message: string) => void): void {
  try {
    const n = withAuthLock(() => resolveMailIntentsLocked(), WAIT_MS);
    if (n > 0) log?.("mail: unfinished actions were written to the audit log");
  } catch {
    log?.("mail: unfinished actions could not be resolved");
  }
}

/** Runs `fn` under the lock with the wait of this module. */
export const withMailLock = <T>(fn: () => T): T => withAuthLock(fn, WAIT_MS);
