import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { prepareAuditBatchLocked, prepareAuditLocked, type PreparedAudit } from "./audit.js";
import { GITHUB_LOGIN_RE, providerPlatformLogin } from "./identity.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";
import { getUser, listUsers } from "./users.js";

/**
 * The GitHub login linked to each account (#1711), for `platform_access`. A provider account (#833) gets its login from the
 * identity provider, in memory only; any other account uses the link an admin set here. A change is audited with an intent that
 * sits in the same file as the link, so the change and its mark are one atomic write:
 *  1. the log is opened (a log that cannot be written stops the change), and the intent is saved;
 *  2. the link is saved together with the intent marked `committed`;
 *  3. the audit line is written (account id and operation only, never a login), then the intent is removed.
 * A pending intent is replayed at the start of the server and before every change. A stop between the line and the removal of
 * the intent writes the line twice, never zero times (as role-audit.ts).
 */

export const platformLoginsPath = () => join(dataHome(), "platform-logins.json");

const IntentSchema = z
  .object({
    id: z.uuid(),
    by: z.string().min(1).max(64),
    time: z.iso.datetime(),
    userId: z.uuid(),
    before: z.string().regex(GITHUB_LOGIN_RE).nullable(),
    after: z.string().regex(GITHUB_LOGIN_RE).nullable(),
    committed: z.literal(true).optional(),
  })
  .strict();
type Intent = z.infer<typeof IntentSchema>;

const FileSchema = z
  .object({
    version: z.literal(1),
    logins: z.record(z.uuid(), z.string().regex(GITHUB_LOGIN_RE)),
    pending: z.array(IntentSchema).max(100).default([]),
  })
  .strict();
type FileData = z.infer<typeof FileSchema>;

const EMPTY: FileData = { version: 1, logins: {}, pending: [] };
const readFile = (): FileData => readJsonFile(platformLoginsPath(), FileSchema, EMPTY);
const save = (logins: Record<string, string>, pending: Intent[]): void => writeJsonFile(platformLoginsPath(), { version: 1, logins, pending });

export type PlatformLoginErrorCode = "unknown" | "provider" | "bad-login" | "pending" | "unwritten";
export class PlatformLoginError extends Error {
  constructor(
    public code: PlatformLoginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlatformLoginError";
  }
}

/** The links an admin set (account id → login). Throws a StoreError for a file that cannot be used. */
export const readPlatformLogins = (): Record<string, string> => readFile().logins;

const operationOf = (before: string | null, after: string | null): "set" | "changed" | "removed" => (before === null ? "set" : after === null ? "removed" : "changed");

/** Writes the lines of pending intents and keeps those that cannot be written. Only inside withAuthLock. Returns how many are left. */
function replayLocked(): number {
  const file = readFile();
  if (!file.pending.length) return 0;
  const kept: Intent[] = [];
  for (const intent of file.pending) {
    let batch: PreparedAudit | undefined;
    try {
      // not marked: the link was saved only when the file still shows the new value
      if (intent.committed !== true && (file.logins[intent.userId] ?? null) !== intent.after) continue;
      batch = prepareAuditBatchLocked(intent.by, [{ action: "platform-login-change", result: "ok", target: intent.userId, detail: operationOf(intent.before, intent.after) }], intent.time);
      batch.write();
    } catch {
      kept.push(intent);
    } finally {
      batch?.close();
    }
  }
  save(file.logins, kept);
  return kept.length;
}

/** Replays the pending audit lines at the start of the server. Takes the lock itself. Never throws. */
export function replayPlatformLoginAudits(log?: (message: string) => void): void {
  try {
    const left = withAuthLock(() => replayLocked());
    if (left) log?.(`platform logins: ${left} audit line(s) still pending`);
  } catch {
    log?.("platform logins: pending audit lines cannot be replayed");
  }
}

/**
 * Links a GitHub login to an account, changes it, or (with null) removes it. Writes one `platform-login-change` line. The same
 * value writes nothing. Throws PlatformLoginError (`unknown`, `provider`, `bad-login`, `pending`, `unwritten`) or a StoreError.
 */
export function setPlatformLogin(userId: string, login: string | null, o: { by: string }): "changed" | "same" {
  if (login !== null && !GITHUB_LOGIN_RE.test(login)) throw new PlatformLoginError("bad-login", "not a GitHub login");
  const u = getUser(userId);
  if (!u) throw new PlatformLoginError("unknown", "no such account");
  if (u.source === "provider") throw new PlatformLoginError("provider", "the login of a provider account comes from the identity provider");
  return withAuthLock(() => {
    if (replayLocked() > 0) throw new PlatformLoginError("pending", "an earlier change is still waiting for its audit line; try again when the audit log can be written");
    const file = readFile();
    const before = file.logins[userId] ?? null;
    if (before === login) return "same";
    const log = prepareAuditLocked(o.by, { action: "platform-login-change", result: "ok", target: userId, detail: operationOf(before, login) });
    try {
      const intent: Intent = { id: randomUUID(), by: o.by, time: new Date().toISOString(), userId, before, after: login };
      save(file.logins, [...file.pending, intent]);
      const logins = { ...file.logins };
      if (login === null) delete logins[userId];
      else logins[userId] = login;
      save(logins, [...file.pending, { ...intent, committed: true as const }]);
      try {
        log.write();
      } catch {
        throw new PlatformLoginError("unwritten", "the change was made, but its audit line could not be written now; it is kept and written later");
      }
      try {
        save(logins, file.pending);
      } catch {
        // the line is written; a copy left here is written again later (a double line, never none)
      }
      return "changed";
    } finally {
      log.close();
    }
  });
}

/** The GitHub login of an account, or undefined. Never throws. A provider account uses what the provider said; any other the admin's link. */
export function platformLoginOf(userId: string): string | undefined {
  try {
    const u = getUser(userId);
    if (!u) return undefined;
    if (u.source === "provider") return providerPlatformLogin(userId);
    return readFile().logins[userId];
  } catch {
    return undefined;
  }
}

export interface PlatformLoginRow {
  id: string;
  name: string;
  login: string;
  from: "admin" | "provider";
}

/** Every account with a link, by name. Throws a StoreError for a file that cannot be used. */
export function listPlatformLogins(): PlatformLoginRow[] {
  const links = readFile().logins;
  const rows: PlatformLoginRow[] = [];
  for (const u of listUsers()) {
    if (u.source === "provider") {
      const login = providerPlatformLogin(u.id);
      if (login !== undefined) rows.push({ id: u.id, name: u.name, login, from: "provider" });
    } else {
      const login = links[u.id];
      if (login !== undefined) rows.push({ id: u.id, name: u.name, login, from: "admin" });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
