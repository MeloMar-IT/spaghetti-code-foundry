import type { IncomingMessage } from "node:http";
import { accessFromGroups, type GroupAccess, type GroupRole } from "../auth/group-roles.js";
import { REASON_GROUPS, REASON_TAKEN, reportIdentityProblem, resolveIdentity, type IdentityRequest, type Resolution } from "../auth/identity.js";
import { refreshProviderSession, startProviderSession, type ProviderIdentity } from "../auth/provider-users.js";
import { findOwnedRepo } from "../auth/repos.js";
import { scimGroupsOf } from "../auth/scim-store.js";
import { roleExists } from "../auth/roles.js";
import { revokeSession, sessionId } from "../auth/sessions.js";
import type { User } from "../auth/users.js";
import { DEFAULT_WORKSPACE, knownWorkspace } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";

/**
 * The session flow of the identity provider (#833): asks the provider about a request, then signs in or rechecks a session.
 * Everything that reads the stores happens after the provider has answered, so a change made while it was thinking wins.
 */

/** The request as the provider sees it: the session cookie is removed, other cookies stay. */
export function identityRequest(req: IncomingMessage, cookieName: string): IdentityRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const v = Array.isArray(value) ? value.join(", ") : value;
    if (name === "cookie") {
      const kept = v
        .split(";")
        .map((p) => p.trim())
        .filter((p) => p !== "" && p.slice(0, Math.max(p.indexOf("="), 0)).trim() !== cookieName);
      if (kept.length) headers.cookie = kept.join("; ");
      continue;
    }
    headers[name] = v;
  }
  return { method: req.method ?? "GET", url: req.url ?? "/", headers, remoteAddress: req.socket?.remoteAddress ?? "" };
}

/** An unknown (but well-formed) workspace becomes "default". */
function toIdentity(r: Extract<Resolution, { kind: "user" }>): ProviderIdentity {
  const ws = r.workspace ?? DEFAULT_WORKSPACE;
  return { id: r.id, name: r.name, role: r.role, workspace: knownWorkspace(ws) ? ws : DEFAULT_WORKSPACE };
}

type Identified = { kind: "ok"; identity: ProviderIdentity } | { kind: "no-access" } | { kind: "error" };

/**
 * The identity to store for an answer (#1705). The groups decide only when there are rows and the answer has a `groups` list
 * or the person is linked to the directory (SCIM, #1709; its groups are joined with the answer's):
 * then the role, grants and workspaces come from the matching rows, and no matching row (or nothing that counts) is no access.
 * Otherwise the answer's own role and workspace apply. A group name never leaves this function.
 */
function identityOf(r: Extract<Resolution, { kind: "user" }>, groupRoles: () => readonly GroupRole[]): Identified {
  const base = toIdentity(r);
  let access: GroupAccess;
  try {
    const rows = groupRoles();
    if (rows.length === 0) return { kind: "ok", identity: base };
    // the directory's (SCIM) groups of a linked person count too (#1709); undefined without a token or a link
    const scim = scimGroupsOf(r.id);
    if (r.groups === undefined && scim === undefined) return { kind: "ok", identity: base };
    access = accessFromGroups([...new Set([...(r.groups ?? []), ...(scim ?? [])])], rows, {
      knownWorkspace,
      knownRole: roleExists,
      ownRepo: (name) => {
        const rec = findOwnedRepo(r.id, name);
        return rec ? { id: rec.id, workspace: validWorkspaceId(rec.workspace) ? rec.workspace : DEFAULT_WORKSPACE } : undefined;
      },
    });
  } catch {
    return { kind: "error" };
  }
  if (access.kind === "none") return { kind: "no-access" };
  if (access.kind === "too-many") {
    reportIdentityProblem(REASON_GROUPS);
    return { kind: "error" };
  }
  return {
    kind: "ok",
    identity: { ...base, role: access.role, workspace: access.workspaces[0] ?? DEFAULT_WORKSPACE, groups: { grants: access.grants, workspaces: access.workspaces } },
  };
}

export type SessionCheck = { kind: "ok"; user: User } | { kind: "revoked" } | { kind: "refused" } | { kind: "error" };

/**
 * Asks the provider again for a live provider session. A null answer or another id revokes the session, and so does an answer
 * whose groups give no access. A provider error does not (the caller answers 503). A recheck never creates an account or a session.
 * `groupRoles` is read after the answer arrives, so a change of the mapping applies to the call in flight.
 */
export async function recheckProviderSession(
  req: IncomingMessage,
  cookieName: string,
  cur: { token: string; user: User },
  groupRoles: () => readonly GroupRole[] = () => [],
): Promise<SessionCheck> {
  const r = await resolveIdentity(identityRequest(req, cookieName));
  if (r.kind === "error") return { kind: "error" };
  const key = sessionId(cur.token);
  if (r.kind === "none" || r.id !== cur.user.id) {
    revokeSession(key);
    return { kind: "revoked" };
  }
  const who = identityOf(r, groupRoles);
  if (who.kind === "error") return { kind: "error" };
  if (who.kind === "no-access") {
    revokeSession(key);
    return { kind: "revoked" };
  }
  const refreshed = refreshProviderSession(key, who.identity);
  return refreshed.kind === "ok" ? { kind: "ok", user: refreshed.user } : { kind: "refused" };
}

export type ProviderSignIn =
  | { kind: "ok"; user: User; token: string; auditFailed?: true }
  | { kind: "none" }
  | { kind: "error" }
  | { kind: "blocked"; id: string }
  | { kind: "no-access"; id: string };

/** Signs in whoever the provider names (creates or updates their record). `replaces` is the id of the session the request came with. */
export async function providerSignIn(
  req: IncomingMessage,
  cookieName: string,
  replaces?: string,
  groupRoles: () => readonly GroupRole[] = () => [],
): Promise<ProviderSignIn> {
  const r = await resolveIdentity(identityRequest(req, cookieName));
  if (r.kind !== "user") return { kind: r.kind };
  const who = identityOf(r, groupRoles);
  if (who.kind === "error") return { kind: "error" };
  if (who.kind === "no-access") return { kind: "no-access", id: r.id };
  const started = startProviderSession(who.identity, replaces);
  if (started.kind === "taken") {
    reportIdentityProblem(REASON_TAKEN);
    return { kind: "error" };
  }
  if (started.kind === "blocked") return { kind: "blocked", id: r.id };
  return started;
}
