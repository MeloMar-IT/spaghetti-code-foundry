import { isDeepStrictEqual } from "node:util";
import { appendAuditLocked, DETAIL_MAX } from "./audit.js";
import { auditMark } from "./audit-tail.js";
import { groupGrantsText } from "./group-roles.js";
import { replayAuditsLocked } from "./roles.js";
import { addSessionLocked, readSessions } from "./sessions.js";
import { withAuthLock } from "./store.js";
import { readUsersFile, writeUsersFileLocked, type Grant, type User } from "./users.js";

/**
 * Mirror accounts of the identity provider (#833). The provider is the source of truth for who someone is, their role and
 * their workspace; users.json keeps one `source: "provider"` record per account so the ~30 places that look an account up by
 * id keep working. A record never has a password. Recheck never creates a record.
 */

/** UserSchema needs a unique, valid e-mail: a provider record gets a name that can never be real. */
export const providerEmail = (id: string): string => `${id}@identity-provider.invalid`;

export interface ProviderIdentity {
  id: string;
  name: string;
  role: "admin" | "user";
  workspace: string;
  /** Set when identity provider groups decide the access (#1705): the grants and workspaces they give. */
  groups?: { grants: Grant[]; workspaces: string[] };
}

/**
 * The record after the provider's answer. With groups: `grants` are the group grants and `groupAccess` the workspaces; the grants
 * an admin set by hand move to `handGrants` and wait. Without groups, a record that was group-managed gets its hand grants back and
 * loses `groupAccess`; any other record keeps its grants.
 */
function withIdentity(u: User, identity: ProviderIdentity): User {
  const { grants, groupAccess, handGrants, ...rest } = u;
  const base = { ...rest, name: identity.name, role: identity.role, workspace: identity.workspace };
  if (identity.groups) {
    const held = groupAccess ? handGrants : grants;
    return {
      ...base,
      ...(identity.groups.grants.length ? { grants: identity.groups.grants } : {}),
      groupAccess: { workspaces: identity.groups.workspaces },
      ...(held?.length ? { handGrants: held } : {}),
    };
  }
  if (groupAccess) return { ...base, ...(handGrants?.length ? { grants: handGrants } : {}) };
  return { ...base, ...(grants ? { grants } : {}) };
}

/** The detail text of the audit line of a change of the grants that come from groups, or undefined when nothing of it changed. */
function groupGrantEvent(before: User | undefined, after: User): string | undefined {
  if (isDeepStrictEqual(before?.grants, after.grants) && isDeepStrictEqual(before?.groupAccess, after.groupAccess)) return undefined;
  const detail = after.groupAccess ? `from groups: ${groupGrantsText(after.grants ?? [])}` : "groups no longer decide";
  return detail.slice(0, DETAIL_MAX).trim(); // a cut can end on a space, which the log refuses
}

/** Replays the owed lines (role and group changes). True when some are still owed, or the replay itself failed. Only inside withAuthLock. */
function replayDebtLocked(): boolean {
  try {
    return replayAuditsLocked() > 0;
  } catch {
    return true;
  }
}

/** True when some account of users.json owes a line. Read from the file the caller has already read. */
const anyOwed = (users: readonly User[]): boolean => users.some((u) => (u.owedAudit?.length ?? 0) > 0);

/**
 * The time of a new line: now, but after every line the account still owes, so two owed lines of one account never share a time and
 * detail (the replay tells them apart by that, #1847).
 */
function lineTime(now: Date, owed: readonly { time: string }[]): string {
  const last = owed.reduce((m, o) => Math.max(m, Date.parse(o.time)), 0);
  return new Date(Math.max(now.getTime(), last + 1)).toISOString();
}

/**
 * Saves a change of the account and, when its grants or group access change, keeps the `grant-change` line owed on the account in the
 * SAME write (#1847). Then the owed lines are replayed. A group change can take access away, so the change is never refused because
 * of its line: a log that cannot be written only leaves the line owed. A failure of `write` propagates and nothing is changed.
 * `debt`: the replay before this change left lines, so a second one now would not help. Returns true when a line is still owed (the
 * caller reports it). Only inside withAuthLock.
 */
function writeGrantChangeLocked(before: User | undefined, after: User, debt: boolean, write: (u: User) => void): boolean {
  const detail = groupGrantEvent(before, after);
  if (detail === undefined) {
    write(after);
    return debt;
  }
  const owed = after.owedAudit ?? [];
  write({ ...after, owedAudit: [...owed, { time: lineTime(new Date(), owed), detail, ...auditMark() }] });
  return debt || replayDebtLocked();
}

export type ProviderStart = { kind: "ok"; user: User; token: string; auditFailed?: true } | { kind: "blocked" } | { kind: "taken" };

/**
 * Under one lock: creates or updates the record, sets `lastSignIn`, starts the session (`replaces` is the id of the session the
 * request came with) and adds the sign-in audit line (best effort). A local account with the id or the e-mail is never taken over.
 */
export function startProviderSession(identity: ProviderIdentity, replaces?: string, now = new Date(), target: "identity-provider" | "directory" = "identity-provider"): ProviderStart {
  return withAuthLock((): ProviderStart => {
    const debt = replayDebtLocked();
    const file = readUsersFile();
    const i = file.users.findIndex((u) => u.id === identity.id);
    const cur = file.users[i];
    if (cur && cur.source !== "provider") return { kind: "taken" };
    if (cur && cur.status !== "active") return { kind: "blocked" };
    const email = providerEmail(identity.id);
    if (!cur && file.users.some((u) => u.email === email)) return { kind: "taken" };
    const lastSignIn = now.toISOString();
    const start: User = cur ?? { id: identity.id, name: identity.name, email, role: identity.role, status: "active", source: "provider", workspace: identity.workspace, created: lastSignIn, lastSignIn };
    const user: User = { ...withIdentity(start, identity), lastSignIn };
    const owedLeft = writeGrantChangeLocked(cur, user, debt, (u) => writeUsersFileLocked({ ...file, users: cur ? file.users.map((x, j) => (j === i ? u : x)) : [...file.users, u] }));
    const token = addSessionLocked(user.id, replaces, now.getTime());
    let failed = owedLeft;
    try {
      appendAuditLocked(user.id, { action: "sign-in", result: "ok", target });
    } catch {
      failed = true; // best-effort: the session stands
    }
    return failed ? { kind: "ok", user, token, auditFailed: true } : { kind: "ok", user, token };
  });
}

export type ProviderRefresh = { kind: "ok"; user: User; auditFailed?: true } | { kind: "refused" };

const same = (u: User, id: ProviderIdentity) => isDeepStrictEqual(withIdentity(u, id), u);

/**
 * A recheck after the provider answered again. The session and the account are read now, after the answer: a revoked or expired
 * session, or a missing, blocked or local account is refused. Nothing is created, and nothing is written when nothing changed.
 * That path takes no lock, except while an account owes an audit line: then the owed lines are replayed and reported (#1847).
 */
export function refreshProviderSession(sessionKey: string, identity: ProviderIdentity, now = Date.now()): ProviderRefresh {
  const live = () => readSessions().some((s) => s.id === sessionKey && s.userId === identity.id && Date.parse(s.expires) > now);
  const known = readUsersFile().users;
  const fast = known.find((u) => u.id === identity.id);
  if (fast && fast.source === "provider" && fast.status === "active" && same(fast, identity) && !anyOwed(known)) return live() ? { kind: "ok", user: fast } : { kind: "refused" };
  return withAuthLock((): ProviderRefresh => {
    if (!live()) return { kind: "refused" };
    const debt = replayDebtLocked();
    const file = readUsersFile();
    const i = file.users.findIndex((u) => u.id === identity.id);
    const cur = file.users[i];
    if (!cur || cur.source !== "provider" || cur.status !== "active") return { kind: "refused" };
    if (same(cur, identity)) return debt ? { kind: "ok", user: cur, auditFailed: true } : { kind: "ok", user: cur };
    const user = withIdentity(cur, identity);
    const owedLeft = writeGrantChangeLocked(cur, user, debt, (u) => writeUsersFileLocked({ ...file, users: file.users.map((x, j) => (j === i ? u : x)) }));
    return owedLeft ? { kind: "ok", user, auditFailed: true } : { kind: "ok", user };
  });
}
