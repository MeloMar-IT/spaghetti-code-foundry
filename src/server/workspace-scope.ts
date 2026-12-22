import { findOwnedProject, findOwnedRepo, getRepo, type RepoRecord } from "../auth/repos.js";
import { getUser, type Grant, type User } from "../auth/users.js";
import type { RunBrief } from "../engine/state.js";
import type { Session } from "../refinement/store.js";
import { getSession } from "../refinement/store.js";
import { DEFAULT_WORKSPACE, knownWorkspace, workspacesOf } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";
import { HttpError } from "./http.js";
import type { RuleScope } from "./permissions.js";
import type { ApiContext } from "./server.js";

/**
 * Workspace scope (#817). A user reaches only their own objects that are in their workspaces; an admin reaches everything.
 * Access only narrows: these checks come on top of the ownership checks and never grant anything.
 */

type Who = Pick<User, "id" | "role">;
type Set_ = ReadonlySet<string> | undefined;

/**
 * The workspaces of an account: exactly the ones that list it, else {default}. A provider account (#833) has its one workspace
 * (or {default}) and ignores the member lists. If the account cannot be read, the set is empty (fail closed).
 */
export function userWorkspaces(userId: string): ReadonlySet<string> {
  let u: User | undefined;
  try {
    u = getUser(userId);
  } catch {
    return new Set();
  }
  return accountWorkspaces(userId, u);
}

/** The workspaces of an account whose record is already read (`u` is undefined for a missing record: the member lists decide). */
export function accountWorkspaces(userId: string, u: User | undefined): ReadonlySet<string> {
  if (u?.source === "provider") {
    // access from identity provider groups (#1705): exactly the workspaces the groups give; none means none
    if (u.groupAccess) return new Set(u.groupAccess.workspaces.filter((w) => knownWorkspace(w)));
    const ws = u.workspace ?? DEFAULT_WORKSPACE;
    return new Set([knownWorkspace(ws) ? ws : DEFAULT_WORKSPACE]);
  }
  return new Set(workspacesOf(userId));
}

/** undefined for an admin (no check). */
export const callerWorkspaces = (user: Who): Set_ => (user.role === "admin" ? undefined : userWorkspaces(user.id));

/**
 * The grants of an account whose access comes from identity provider groups (#1705); undefined for any other account (no check).
 * An account that cannot be read gets no grants, so nothing is in its scope.
 */
function groupGrantsOf(user: Who): Grant[] | undefined {
  if (user.role === "admin") return undefined;
  let u: User | undefined;
  try {
    u = getUser(user.id);
  } catch {
    return [];
  }
  return u?.groupAccess ? (u.grants ?? []) : undefined;
}

/** True when a grant of the group-managed account reaches the repository: its workspace grant, or its own repository grant. */
function reachesRepo(grants: readonly Grant[] | undefined, rec: { id?: string; workspace?: string }): boolean {
  if (grants === undefined) return true;
  const ws = validWorkspaceId(rec.workspace) ? rec.workspace : DEFAULT_WORKSPACE;
  return grants.some((g) => ("repo" in g ? rec.id !== undefined && g.repo === rec.id : g.workspace === ws));
}

/** True when the value is in the set. No set means no check. A missing or invalid value reads as "default". */
export function inWorkspaces(ws: Set_, value: unknown): boolean {
  if (ws === undefined) return true;
  return ws.has(validWorkspaceId(value) ? value : DEFAULT_WORKSPACE);
}

/** A run brief the caller may see: an admin all; a user their own runs that are in their workspaces. */
export function briefInScope(user: Who, ws: Set_, b: RunBrief): boolean {
  return (
    user.role === "admin" ||
    (b.owner === user.id && inWorkspaces(ws, b.workspace) && runReaches(groupGrantsFor(user, ws), user.id, () => ({ name: b.githubRepo, id: b.repoId }), b.workspace))
  );
}

// The grants of one caller, read once for the workspace set that callerWorkspaces() made for the call (a list filter asks per item).
const grantsOfScope = new WeakMap<ReadonlySet<string>, Grant[] | undefined>();
function groupGrantsFor(user: Who, ws: Set_): Grant[] | undefined {
  if (ws === undefined) return undefined;
  if (!grantsOfScope.has(ws)) grantsOfScope.set(ws, groupGrantsOf(user));
  return grantsOfScope.get(ws);
}

/**
 * True when a group-managed account (#1705) may reach a run: through a grant on the run's own repository, or, for a run with no
 * repository record of the account, a workspace grant. Any other account is not checked here. A lookup that fails does not reach.
 */
function runReaches(grants: readonly Grant[] | undefined, userId: string, find: () => { name?: string; id?: string }, workspace: unknown): boolean {
  if (grants === undefined) return true;
  let rec: RepoRecord | undefined;
  try {
    const { name, id } = find();
    rec = id !== undefined ? getRepo(id) : name !== undefined ? findOwnedRepo(userId, name) : undefined;
  } catch {
    return false;
  }
  if (rec && rec.owner === userId) return reachesRepo(grants, rec);
  const ws = validWorkspaceId(workspace) ? workspace : DEFAULT_WORKSPACE;
  return grants.some((g) => !("repo" in g) && g.workspace === ws);
}

/** The "is it mine" check for a run: an admin all; a user the runs they started that are in their workspaces (and, for a group-managed account, that its grants reach). */
export function runInScope(ctx: ApiContext, user: Who, runId: string): boolean {
  if (user.role === "admin") return true;
  const ws = userWorkspaces(user.id);
  const workspace = ctx.scheduler.workspaceOf(runId);
  return (
    ctx.scheduler.ownerOf(runId) === user.id &&
    inWorkspaces(ws, workspace) &&
    runReaches(groupGrantsFor(user, ws), user.id, () => ({ name: ctx.scheduler.repoOf(runId) }), workspace)
  );
}

/** The records in the caller's workspaces (all for an admin); for a group-managed account only those its grants reach (#1705). */
export function scopedRepos<T extends { id?: string; workspace?: string }>(user: Who, repos: T[]): T[] {
  const ws = callerWorkspaces(user);
  const grants = groupGrantsOf(user);
  return ws === undefined ? repos : repos.filter((r) => inWorkspaces(ws, r.workspace) && reachesRepo(grants, r));
}

const repoInScope = (user: Who, rec: RepoRecord | undefined): RepoRecord | undefined =>
  rec && inWorkspaces(callerWorkspaces(user), rec.workspace) && reachesRepo(groupGrantsOf(user), rec) ? rec : undefined;

/** findOwnedRepo, but only when the record is in the caller's workspaces. */
export function findScopedRepo(user: Who, name: string): RepoRecord | undefined {
  return repoInScope(user, findOwnedRepo(user.id, name));
}

/** findOwnedProject, but only when the record is in the caller's workspaces. */
export function findScopedProject(user: Who, name: string): RepoRecord | undefined {
  return repoInScope(user, findOwnedProject(user.id, name));
}

/**
 * True when the session's repository is in the caller's workspaces. A session whose repository record is gone stays visible,
 * except for a group-managed account (#1705), which sees nothing it cannot place and nothing its grants do not reach.
 */
export function sessionInScope(user: Who, s: Pick<Session, "owner" | "repo">): boolean {
  if (user.role === "admin") return true;
  const ws = callerWorkspaces(user);
  const grants = groupGrantsFor(user, ws);
  let rec: RepoRecord | undefined;
  try {
    rec = findOwnedProject(s.owner, s.repo);
  } catch {
    return grants === undefined; // a group-managed account (#1705) cannot see what it cannot place
  }
  if (rec === undefined) return grants === undefined; // the record is gone: kept visible for other accounts, never for a group-managed one
  return inWorkspaces(ws, rec.workspace) && reachesRepo(grants, rec);
}

/** True when the repository record is in the caller's workspaces and, for a group-managed account (#1705), reached by a grant. */
export function repoReachable(user: Who, rec: { id?: string; workspace?: string }): boolean {
  if (user.role === "admin") return true;
  const ws = callerWorkspaces(user);
  return inWorkspaces(ws, rec.workspace) && reachesRepo(groupGrantsFor(user, ws), rec);
}

/**
 * The workspace check of a rule (called by authorize() after the role and ownership checks). Throws 404 with the same text as an
 * unknown object when the object is the caller's but outside their workspaces. Other cases are left to the handler.
 */
export function checkScope(ctx: ApiContext, user: User, scope: RuleScope, seg: string[]): void {
  if (user.role === "admin") return;
  const ws = callerWorkspaces(user);
  switch (scope) {
    case "run":
      if (!inWorkspaces(ws, ctx.scheduler.workspaceOf(seg[1] ?? ""))) throw new HttpError(404, "run not found");
      return;
    case "repo": {
      const rec = getRepo(seg[1] ?? "");
      if (rec && rec.owner === user.id && (!inWorkspaces(ws, rec.workspace) || !reachesRepo(groupGrantsOf(user), rec))) throw new HttpError(404, "no such repository");
      return;
    }
    case "repo-name": {
      let rec: RepoRecord | undefined;
      try {
        rec = findOwnedRepo(user.id, `${seg[1]}/${seg[2]}`);
      } catch {
        return; // a bad name: the handler validates it
      }
      if (rec && (!inWorkspaces(ws, rec.workspace) || !reachesRepo(groupGrantsOf(user), rec))) throw new HttpError(404, "no such repository");
      return;
    }
    case "session": {
      const s = getSession(seg[1] ?? "");
      if (!s || s.owner !== user.id) return;
      if (!sessionInScope(user, s)) throw new HttpError(404, "no such refinement session");
      // The architect run keeps the workspace it was queued in: a repository moved since then does not open it, nor its run (#817).
      const run = s.architect?.runId;
      if (run && !inWorkspaces(ws, ctx.scheduler.workspaceOf(run))) throw new HttpError(404, "no such refinement session");
      return;
    }
    default:
      return;
  }
}
