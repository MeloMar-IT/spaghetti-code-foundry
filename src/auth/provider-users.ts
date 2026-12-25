import { isDeepStrictEqual } from "node:util";
import { appendAuditLocked } from "./audit.js";
import { groupGrantsText } from "./group-roles.js";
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

/** The best-effort audit line of a change of the grants that come from groups, written by the account itself. */
function groupGrantAudit(before: User | undefined, after: User): void {
  if (isDeepStrictEqual(before?.grants, after.grants) && isDeepStrictEqual(before?.groupAccess, after.groupAccess)) return;
  const detail = after.groupAccess ? `from groups: ${groupGrantsText(after.grants ?? [])}` : "groups no longer decide";
  appendAuditLocked(after.id, { action: "grant-change", result: "ok", target: after.id, detail });
}

export type ProviderStart = { kind: "ok"; user: User; token: string; auditFailed?: true } | { kind: "blocked" } | { kind: "taken" };

/**
 * Under one lock: creates or updates the record, sets `lastSignIn`, starts the session (`replaces` is the id of the session the
 * request came with) and adds the sign-in audit line (best effort). A local account with the id or the e-mail is never taken over.
 */
export function startProviderSession(identity: ProviderIdentity, replaces?: string, now = new Date(), target: "identity-provider" | "directory" = "identity-provider"): ProviderStart {
  return withAuthLock((): ProviderStart => {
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
    writeUsersFileLocked({ ...file, users: cur ? file.users.map((u, j) => (j === i ? user : u)) : [...file.users, user] });
    const token = addSessionLocked(user.id, replaces, now.getTime());
    try {
      groupGrantAudit(cur, user);
      appendAuditLocked(user.id, { action: "sign-in", result: "ok", target });
      return { kind: "ok", user, token };
    } catch {
      return { kind: "ok", user, token, auditFailed: true }; // best-effort: the session stands
    }
  });
}

export type ProviderRefresh = { kind: "ok"; user: User } | { kind: "refused" };

const same = (u: User, id: ProviderIdentity) => isDeepStrictEqual(withIdentity(u, id), u);

/**
 * A recheck after the provider answered again. The session and the account are read now, after the answer: a revoked or expired
 * session, or a missing, blocked or local account is refused. Nothing is created, and nothing is written when nothing changed
 * (that path takes no lock).
 */
export function refreshProviderSession(sessionKey: string, identity: ProviderIdentity, now = Date.now()): ProviderRefresh {
  const live = () => readSessions().some((s) => s.id === sessionKey && s.userId === identity.id && Date.parse(s.expires) > now);
  const fast = readUsersFile().users.find((u) => u.id === identity.id);
  if (fast && fast.source === "provider" && fast.status === "active" && same(fast, identity)) return live() ? { kind: "ok", user: fast } : { kind: "refused" };
  return withAuthLock((): ProviderRefresh => {
    if (!live()) return { kind: "refused" };
    const file = readUsersFile();
    const i = file.users.findIndex((u) => u.id === identity.id);
    const cur = file.users[i];
    if (!cur || cur.source !== "provider" || cur.status !== "active") return { kind: "refused" };
    if (same(cur, identity)) return { kind: "ok", user: cur };
    const user = withIdentity(cur, identity);
    writeUsersFileLocked({ ...file, users: file.users.map((u, j) => (j === i ? user : u)) });
    try {
      groupGrantAudit(cur, user);
    } catch {
      /* best effort: the change stands without its line */
    }
    return { kind: "ok", user };
  });
}
