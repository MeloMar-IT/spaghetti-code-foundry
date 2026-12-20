import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { z } from "zod";
import { hideValueSource } from "../credentials/redact.js";
import {
  CredentialError, addCredentialLocked, checkCredentialName, checkSecret, fingerprintOf, listCredentials, oldKeysLeft, readSecret, removeCredentialsLocked,
  type Removed,
} from "../credentials/store.js";
import { clearPendingLocked, eventsOfRemoval, replayPendingLocked, savePendingLocked, type PendingRemoval } from "./ai-accounts-pending.js";
import { checkAiToken } from "./ai-token.js";
import { appendAuditLocked, prepareAuditBatchLocked, prepareAuditLocked, type AuditEvent } from "./audit.js";
import { StoreError, authLockHeld, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";
import { getUser, listUsers } from "./users.js";

/**
 * Shared AI accounts (#1376): billing credentials an admin stores, and which one the Claude and the Codex steps of a
 * person use. `ai-accounts.json` holds no secret: each secret is a record of the credential store, owned by
 * AI_ACCOUNTS_OWNER and named `ai-account:<id>`. The record here is written before the secret and removed after it, so
 * a change that stops halfway leaves an account that is listed (`ready: false`) and can be removed.
 */
export const aiAccountsPath = () => join(dataHome(), "ai-accounts.json");

/** The owner of the secrets in the credential store. No account has this id. */
export const AI_ACCOUNTS_OWNER = "00000000-0000-4000-8000-000000000a11";
export const AI_ACCOUNT_KINDS = ["anthropic-api-key", "claude-oauth-token", "openai-api-key"] as const;
export type AiAccountKind = (typeof AI_ACCOUNT_KINDS)[number];
export type AiAgent = "claude" | "codex";
export const AGENT_KINDS: Record<AiAgent, readonly AiAccountKind[]> = {
  claude: ["anthropic-api-key", "claude-oauth-token"],
  codex: ["openai-api-key"],
};
const AGENTS: readonly AiAgent[] = ["claude", "codex"];
export const AI_ACCOUNTS_MAX = 100;

export type AiAccountErrorCode =
  | "bad-name" | "bad-kind" | "bad-secret" | "bad-agent" | "duplicate" | "too-many" | "in-use" | "incomplete"
  | "not-found" | "no-user" | "not-audited" | "unreadable" | "busy";

/** A problem with an AI account change. The message is safe to show and never holds a secret. */
export class AiAccountError extends Error {
  constructor(
    public code: AiAccountErrorCode,
    message: string,
    /** Set on a `not-audited` removal: old keys that could not be deleted. */
    public oldKeysLeft?: number,
  ) {
    super(message);
    this.name = "AiAccountError";
  }
}

const AccountSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1).max(100),
    kind: z.enum(AI_ACCOUNT_KINDS),
    created: z.iso.datetime(),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  })
  .strict();

const FileSchema = z
  .object({
    version: z.literal(1),
    accounts: z.array(AccountSchema),
    assignments: z.record(z.uuid(), z.object({ claude: z.uuid().optional(), codex: z.uuid().optional() }).strict()),
  })
  .strict();

type Account = z.infer<typeof AccountSchema>;
type AiFile = z.infer<typeof FileSchema>;
type Assignment = AiFile["assignments"][string];
const EMPTY: AiFile = { version: 1, accounts: [], assignments: {} };

/** Reads the file; a missing one is empty, a broken one throws a StoreError. */
const read = (): AiFile => readJsonFile(aiAccountsPath(), FileSchema, EMPTY);
const write = (file: AiFile) => writeJsonFile(aiAccountsPath(), file);

export interface PublicAiAccount extends Account {
  /** False when the secret is missing. */
  ready: boolean;
  assigned: { userId: string; agent: AiAgent }[];
}

const recordName = (id: string) => `ai-account:${id}`;

/** The ids of the accounts whose secret is stored. Reads the file only, never the Keychain. */
const storedIds = (): Set<string> => new Set(listCredentials(AI_ACCOUNTS_OWNER).filter((c) => c.name === recordName(c.id)).map((c) => c.id));

const assignedTo = (file: AiFile, id: string): PublicAiAccount["assigned"] =>
  Object.entries(file.assignments)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([userId, a]) => AGENTS.filter((agent) => a[agent] === id).map((agent) => ({ userId, agent })));

/** Built field by field, so nothing else can get in. */
const publicAccount = (file: AiFile, a: Account, ready: boolean): PublicAiAccount => ({
  id: a.id, name: a.name, kind: a.kind, created: a.created, fingerprint: a.fingerprint, ready, assigned: assignedTo(file, a.id),
});

// ---- redaction -------------------------------------------------------------------------------------

/** The secrets this process has stored or read. Add-only until restart, so a removed one stays hidden. */
const seen = new Set<string>();

/** Registers the values with the redactor. */
export function hideAiAccounts(): void {
  hideValueSource("ai-accounts", () => seen);
}

function hide(secret: string): void {
  seen.add(secret);
  hideAiAccounts();
}

// ---- reading ---------------------------------------------------------------------------------------

export function listAiAccounts(): PublicAiAccount[] {
  const file = read();
  const ready = storedIds();
  return file.accounts.map((a) => publicAccount(file, a, ready.has(a.id))).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The ids and names of the AI accounts, for looking one up by name. Reads the file only: no lock, no Keychain. */
export function aiAccountRefs(): { id: string; name: string }[] {
  return read().accounts.map((a) => ({ id: a.id, name: a.name }));
}

/** Throws a StoreError when the file is broken. Writes nothing. */
export function checkAiAccountsFile(): void {
  read();
}

/** The AI accounts a run uses, by id (#1378). Never a secret. `unreadable`: the file was broken when the run started. */
export interface RunAiAccounts {
  claude?: string;
  codex?: string;
  unreadable?: true;
}

/**
 * The account ids assigned to the owner of a run, to record in its run.json. Undefined when there is no owner or no
 * assignment. A broken file gives `{ unreadable: true }`. Reads the file only: no lock, no Keychain.
 */
export function aiAccountIdsOf(owner: string | undefined): RunAiAccounts | undefined {
  if (owner === undefined) return undefined;
  let file: AiFile;
  try {
    file = read();
  } catch {
    return { unreadable: true };
  }
  const a = file.assignments[owner];
  if (!a || !(a.claude || a.codex)) return undefined;
  return { ...(a.claude ? { claude: a.claude } : {}), ...(a.codex ? { codex: a.codex } : {}) };
}

const UNREADABLE = "the secret of the assigned AI account cannot be read";
const BUSY = "the credential store is temporarily unavailable; the AI account could not be read";

/**
 * One AI account by id, with its secret, for the steps of `agent`. Throws an AiAccountError `unreadable` (no secret in the
 * message) when the file is broken, the account is gone, its kind does not fit the agent or its secret cannot be read,
 * and `busy` when another process holds the auth lock: that one passes, so the caller may try again.
 * Takes the auth lock: never call it inside withAuthLock.
 */
export function readAiAccount(id: string, agent: AiAgent): { id: string; name: string; kind: AiAccountKind; secret: string } {
  let file: AiFile;
  try {
    file = read();
  } catch {
    throw new AiAccountError("unreadable", UNREADABLE);
  }
  const account = file.accounts.find((a) => a.id === id);
  if (!account || !AGENT_KINDS[agent].includes(account.kind)) throw new AiAccountError("unreadable", UNREADABLE);
  let secret: string;
  try {
    secret = readSecret(AI_ACCOUNTS_OWNER, id);
  } catch (e) {
    if (e instanceof StoreError && e.kind === "locked") throw new AiAccountError("busy", BUSY);
    throw new AiAccountError("unreadable", UNREADABLE);
  }
  hide(secret);
  return { id, name: account.name, kind: account.kind, secret };
}

/**
 * The AI account the steps of `agent` of this person use, with its secret; undefined when none is assigned.
 * Takes the auth lock: never call it inside withAuthLock.
 */
export function aiAccountFor(userId: string, agent: AiAgent): { id: string; name: string; kind: AiAccountKind; secret: string } | undefined {
  const id = read().assignments[userId]?.[agent];
  return id === undefined ? undefined : readAiAccount(id, agent);
}

// ---- changes ---------------------------------------------------------------------------------------

const NOT_AUDITED = "the AI account change was made but is not in the audit log";

/**
 * One change with its audit line, and the lines of `also` (written first) for what the change does besides. The log is
 * opened for every line first, so a log that cannot be opened stops the change. With `pending`, the lines are first saved
 * in that record, which stays until they are all written. Only inside withAuthLock.
 */
function auditedLocked<T>(
  by: string,
  event: AuditEvent,
  change: () => T,
  also: readonly AuditEvent[] = [],
  pending?: PendingRemoval,
  keysLeft?: (result: T) => number,
): T {
  // one handle for all the lines, so the number of open files does not grow with the number of lines
  const audit = prepareAuditBatchLocked(by, [...also, event], pending?.time);
  try {
    // outside the `failed` line below: a record that cannot be saved stops the change before it starts
    if (pending) savePendingLocked(pending);
    let result: T;
    try {
      result = change();
    } catch (e) {
      if (pending) clearPendingLocked();
      try {
        appendAuditLocked(by, { ...event, result: "failed" } as AuditEvent);
      } catch {
        // the error of the change is the one to report
      }
      throw e;
    }
    try {
      audit.write();
    } catch {
      throw new AiAccountError("not-audited", NOT_AUDITED, keysLeft?.(result));
    }
    if (pending) clearPendingLocked();
    return result;
  } finally {
    audit.close();
  }
}

/** Writes the audit lines a removal that stopped partway left behind. Only inside withAuthLock. */
const replayLocked = (file: AiFile) => replayPendingLocked((id) => file.accounts.some((a) => a.id === id));

/**
 * The same, for the server start. Best effort: never throws, and names the outcome in `log` (fixed words only). The
 * accounts are read only when there is a record.
 */
export function resolvePendingAiAudit(log?: (msg: string) => void): void {
  let msg: string | undefined;
  try {
    const r = withAuthLock(() => replayPendingLocked((id) => read().accounts.some((a) => a.id === id)), 500);
    if (r.written) msg = "audit: the missing lines of an AI account removal were written";
    else if (r.setAside) msg = "audit: ai-accounts-pending.json was set aside as ai-accounts-pending.set-aside.*.json; the log already shows another removal of that account";
  } catch (e) {
    const why = e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error";
    msg = `audit: the lines of an AI account removal could not be written (${why})`;
  }
  try {
    if (msg) log?.(msg);
  } catch {
    // the log itself must not stop the server
  }
}

/** Runs a check of the credential store and gives its message as an error of this module. */
function checked<T>(code: AiAccountErrorCode, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new AiAccountError(code, e instanceof Error ? e.message : "not valid");
  }
}

const isKind = (v: unknown): v is AiAccountKind => (AI_ACCOUNT_KINDS as readonly unknown[]).includes(v);

export function addAiAccount(input: { name: unknown; kind: unknown; secret: unknown }, by = "cli"): PublicAiAccount {
  const name = checked("bad-name", () => checkCredentialName(input.name));
  const { kind } = input;
  if (!isKind(kind)) throw new AiAccountError("bad-kind", `the kind must be one of: ${AI_ACCOUNT_KINDS.join(", ")}`);
  const secret = checked("bad-secret", () => {
    if (typeof input.secret !== "string") throw new CredentialError("bad-secret", "the secret must be text");
    checkAiToken(input.secret);
    return checkSecret("token", input.secret);
  });
  return withAuthLock(() => {
    const file = read();
    replayLocked(file);
    if (file.accounts.length >= AI_ACCOUNTS_MAX) throw new AiAccountError("too-many", `there can be at most ${AI_ACCOUNTS_MAX} AI accounts`);
    if (file.accounts.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new AiAccountError("duplicate", "there is an AI account with that name already");
    const account: Account = { id: randomUUID(), name, kind, created: new Date().toISOString(), fingerprint: fingerprintOf(secret) };
    hide(secret);
    return auditedLocked(by, { action: "ai-account-add", result: "ok", target: account.id, detail: kind }, () => {
      const next: AiFile = { ...file, accounts: [...file.accounts, account] };
      write(next);
      try {
        addCredentialLocked({ id: account.id, userId: AI_ACCOUNTS_OWNER, type: "token", name: recordName(account.id), secret });
      } catch (e) {
        try {
          write(file);
        } catch {
          // the record stays: it is listed as not ready and can be removed
        }
        throw e;
      }
      return publicAccount(next, account, true);
    });
  });
}

/** The assignments without any use of one AI account. */
function withoutAccount(assignments: AiFile["assignments"], id: string): AiFile["assignments"] {
  return Object.fromEntries(
    Object.entries(assignments).flatMap(([userId, a]) => {
      const kept: Assignment = { ...a };
      for (const agent of AGENTS) if (kept[agent] === id) delete kept[agent];
      return AGENTS.some((agent) => kept[agent]) ? [[userId, kept]] : [];
    }),
  );
}

/** The assignments without the entries of these people. */
function withoutUsers(assignments: AiFile["assignments"], userIds: readonly string[]): AiFile["assignments"] {
  return Object.fromEntries(Object.entries(assignments).filter(([userId]) => !userIds.includes(userId)));
}

/**
 * Removes an AI account that nobody is assigned to: the secret first, then the record. It also clears every assignment
 * (to any AI account) of a person who is no longer in users.json, with an audit line each. `oldKeysLeft`: old keys that
 * could not be deleted; running it again tries them again. A `not-audited` error still carries `oldKeysLeft`: the
 * account is removed. The lines are saved in `ai-accounts-pending.json` before anything changes, so a removal that
 * stops partway still gets them at the next start or AI account change (#1614).
 */
export function removeAiAccount(id: string, by = "cli"): { oldKeysLeft: number } {
  return withAuthLock(() => {
    const file = read();
    replayLocked(file);
    const account = file.accounts.find((a) => a.id === id);
    if (!account) return removeLeftoversLocked(id, by);
    // users.json is read only when there is an assignment; a broken one stops the removal
    const assigned = Object.keys(file.assignments);
    const names = new Map(assigned.length ? listUsers().map((u) => [u.id, u.name]) : []);
    // an entry of a deleted person (a delete that stopped at its last write) blocks nothing
    const who = assignedTo(file, id).flatMap((u) => {
      const name = names.get(u.userId);
      return name === undefined ? [] : [`${name} (${u.agent})`];
    });
    if (who.length) {
      throw new AiAccountError("in-use", `this AI account is still used by ${who.join(", ")}; give them another AI account or the owner's setup first`);
    }
    const gone = assigned.filter((userId) => !names.has(userId)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pending: PendingRemoval = { version: 1, by, time: new Date().toISOString(), account: id, kind: account.kind, cleared: gone };
    const { cleared, removal } = eventsOfRemoval(pending);
    return auditedLocked(by, removal, () => {
      const { oldKeysLeft } = removeCredentialsLocked(AI_ACCOUNTS_OWNER, id);
      write({ ...file, accounts: file.accounts.filter((a) => a.id !== id), assignments: withoutAccount(withoutUsers(file.assignments, gone), id) });
      return { oldKeysLeft };
    }, cleared, pending, (r) => r.oldKeysLeft);
  });
}

/**
 * A retry for an account whose record is already gone (its old keys could not be deleted before). It cleans those keys,
 * audited like any change; when it changes nothing it is not-found and writes no line. Only inside withAuthLock.
 */
function removeLeftoversLocked(id: string, by: string): { oldKeysLeft: number } {
  const keysBefore = oldKeysLeft();
  const audit = prepareAuditLocked(by, { action: "ai-account-remove", result: "ok", target: id });
  try {
    let r: Removed;
    try {
      r = removeCredentialsLocked(AI_ACCOUNTS_OWNER, id);
    } catch (e) {
      try {
        appendAuditLocked(by, { action: "ai-account-remove", result: "failed", target: id });
      } catch {
        // the error of the change is the one to report
      }
      throw e;
    }
    const changed = r.removed > 0 || r.oldKeysLeft < keysBefore;
    if (!changed) {
      // nothing was changed: no line; old keys still left are reported again
      if (r.oldKeysLeft) return { oldKeysLeft: r.oldKeysLeft };
      throw new AiAccountError("not-found", "no such AI account");
    }
    try {
      audit.write();
    } catch {
      throw new AiAccountError("not-audited", NOT_AUDITED, r.oldKeysLeft);
    }
    return { oldKeysLeft: r.oldKeysLeft };
  } finally {
    audit.close();
  }
}

export interface AiAccountRef {
  id: string;
  name: string;
  kind: AiAccountKind;
}
export interface AiAccountsOf {
  userId: string;
  claude: AiAccountRef | null;
  codex: AiAccountRef | null;
}

const BAD_AGENT = 'give "claude" and/or "codex": an AI account id, or null (or "") for the owner\'s setup';

/** The wanted value of one agent: undefined (leave it), null (clear it) or an AI account id. */
function wanted(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new AiAccountError("bad-agent", BAD_AGENT);
  return v;
}

/** Sets or clears the AI account of one person, per agent. A field left out stays. */
export function setAiAccountOf(userId: string, input: { claude?: unknown; codex?: unknown }, by = "cli"): AiAccountsOf {
  const want = { claude: wanted(input.claude), codex: wanted(input.codex) };
  if (want.claude === undefined && want.codex === undefined) throw new AiAccountError("bad-agent", BAD_AGENT);
  return withAuthLock(() => {
    if (!getUser(userId)) throw new AiAccountError("no-user", "no such account");
    const file = read();
    replayLocked(file);
    const old: Assignment = file.assignments[userId] ?? {};
    const next: Assignment = { ...old };
    const ready = storedIds();
    for (const agent of AGENTS) {
      const id = want[agent];
      if (id === undefined) continue;
      if (id === null) {
        delete next[agent];
        continue;
      }
      const account = file.accounts.find((a) => a.id === id);
      if (!account) throw new AiAccountError("not-found", "no such AI account");
      if (!AGENT_KINDS[agent].includes(account.kind)) throw new AiAccountError("bad-kind", `${agent} steps need an AI account of the kind ${AGENT_KINDS[agent].join(" or ")}`);
      if (!ready.has(id)) throw new AiAccountError("incomplete", "this AI account has no secret; remove it and add it again");
      next[agent] = id;
    }
    const ref = (id: string | undefined): AiAccountRef | null => {
      const a = file.accounts.find((x) => x.id === id);
      return a ? { id: a.id, name: a.name, kind: a.kind } : null;
    };
    const result: AiAccountsOf = { userId, claude: ref(next.claude), codex: ref(next.codex) };
    if (AGENTS.every((agent) => old[agent] === next[agent])) return result;
    const { [userId]: _gone, ...others } = file.assignments;
    const detail = AGENTS.map((agent) => `${agent}: ${next[agent] ?? "owner"}`).join(", ");
    return auditedLocked(by, { action: "ai-account-assign", result: "ok", userId, detail }, () => {
      write({ ...file, assignments: AGENTS.some((agent) => next[agent]) ? { ...others, [userId]: next } : others });
      return result;
    });
  });
}

/** Removes the assignment of a deleted account; false (and nothing written) when there is none. Only inside withAuthLock. */
export function removeAiAssignmentLocked(userId: string): boolean {
  if (!authLockHeld()) throw new Error("removeAiAssignmentLocked must run inside withAuthLock");
  const file = read();
  if (!(userId in file.assignments)) return false;
  const { [userId]: _gone, ...others } = file.assignments;
  write({ ...file, assignments: others });
  return true;
}
