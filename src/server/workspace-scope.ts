import { findOwnedProject, findOwnedRepo, getRepo, type RepoRecord } from "../auth/repos.js";
import { getUser, type Grant, type User } from "../auth/users.js";
import { platformHostOf } from "../code-platforms/project.js";
import { hostOfRepoName } from "../code-platforms/stored-host.js";
import { ownedRunRecord } from "./run-record.js";
import { GITHUB_HOST } from "../auth/repo-url.js";
import type { Config } from "../config.js";
import type { RunBrief } from "../engine/state.js";
import type { Session } from "../refinement/store.js";
import { getSession } from "../refinement/store.js";
import { DEFAULT_WORKSPACE, knownWorkspace, workspacesOf } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";
import { HttpError } from "./http.js";
import { isLocalRepoName } from "../auth/local-name.js";
import { NO_ACCESS, platformAccessOn, platformAllows, platformRefusal, type Need, type PlatformTarget } from "./platform-access.js";
import type { GrantTarget, Permission } from "../auth/roles.js";
import { allowedAt, placeOfRecord, placesOfName, placesOfRun, seesName, seesRun } from "./access-scope.js";
import type { Rule, RuleScope } from "./permissions.js";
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

/** A run brief the caller may see: an admin all; a user their own runs that are in their workspaces. The access decider (#1710) must allow each. */
export function briefInScope(user: Who, ws: Set_, b: RunBrief): boolean {
  return ownBriefInScope(user, ws, b) && seesRun(user, b);
}

function ownBriefInScope(user: Who, ws: Set_, b: RunBrief): boolean {
  return (
    user.role === "admin" ||
    (b.owner === user.id &&
      inWorkspaces(ws, b.workspace) &&
      runReaches(groupGrantsFor(user, ws), user.id, () => ({ name: b.githubRepo, id: b.repoId }), b.workspace) &&
      (!platformAccessOn() || platformAllows(user, targetOfRepo(b.owner, b.githubRepo, b.repoId), "read")))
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
    // a name on a plugin platform host (#2008) is looked up on that host only
    rec = id !== undefined ? getRepo(id) : name !== undefined ? findOwnedRepo(userId, name, hostOfRepoName(name) ?? GITHUB_HOST) : undefined;
  } catch {
    return false;
  }
  if (rec && rec.owner === userId) return reachesRepo(grants, rec);
  const ws = validWorkspaceId(workspace) ? workspace : DEFAULT_WORKSPACE;
  return grants.some((g) => !("repo" in g) && g.workspace === ws);
}

/** The "is it mine" check for a run: an admin all; a user the runs they started that are in their workspaces (and, for a group-managed account, that its grants reach). */
export function runInScope(ctx: ApiContext, user: Who, runId: string): boolean {
  return ownRunInScope(ctx, user, runId) && seesRunId(ctx, user, runId);
}

/** The places of a run by its id (#1710): its local project or repository, also while it is still queued. */
export function placesOfRunId(ctx: ApiContext, runId: string): GrantTarget[] {
  const vars = ctx.scheduler.slimOf(runId)?.vars;
  const githubRepo = vars?.github_repo || ctx.scheduler.repoOf(runId);
  return placesOfRun({ ...(!githubRepo && vars?.repo_id ? { repoId: vars.repo_id } : {}), githubRepo, owner: ctx.scheduler.ownerOf(runId), workspace: ctx.scheduler.workspaceOf(runId) });
}

/** The access decider's part (#1710): may the account see work at the place of this run? Always true without a decider. */
export const seesRunId = (ctx: ApiContext, user: Who, runId: string): boolean => allowedAt(user, "see-work", () => placesOfRunId(ctx, runId));

/** What a record (a next step, a card, an item of Your turn) is about: a run and/or a repository name. */
export interface WorkRef { repo?: string; runId?: string }

/** True when the access decider (#1710) lets the account use `permission` where the record's work is. Always true without a decider. */
export function mayAtWork(ctx: ApiContext, user: Who, permission: Permission, work: WorkRef): boolean {
  return allowedAt(user, permission, () => {
    const { runId } = work;
    const known = runId !== undefined && (ctx.scheduler.slimOf(runId) !== undefined || ctx.scheduler.repoOf(runId) !== undefined);
    return known ? placesOfRunId(ctx, runId) : placesOfName(work.repo, user.role === "admin" ? undefined : user.id);
  });
}

export const seesWork = (ctx: ApiContext, user: Who, work: WorkRef): boolean => mayAtWork(ctx, user, "see-work", work);

function ownRunInScope(ctx: ApiContext, user: Who, runId: string): boolean {
  if (user.role === "admin") return true;
  const ws = userWorkspaces(user.id);
  const workspace = ctx.scheduler.workspaceOf(runId);
  return (
    ctx.scheduler.ownerOf(runId) === user.id &&
    inWorkspaces(ws, workspace) &&
    runReaches(groupGrantsFor(user, ws), user.id, () => ({ name: ctx.scheduler.repoOf(runId) }), workspace) &&
    (!platformAccessOn() || platformAllows(user, runTarget(ctx, runId), "read")) // the target is looked up only when the setting is on
  );
}

/** The records in the caller's workspaces (all for an admin); for a group-managed account only those its grants reach (#1705). */
export function scopedRepos<T extends { id?: string; workspace?: string }>(user: Who, repos: T[]): T[] {
  return ownScopedRepos(user, repos).filter((r) => allowedAt(user, "see-work", () => [r.id === undefined ? { workspace: r.workspace ?? DEFAULT_WORKSPACE } : placeOfRecord({ id: r.id, workspace: r.workspace })]));
}

/** `scopedRepos` without the access decider: for a lookup made for another account than the caller (the caller is then asked about the result). */
export function ownScopedRepos<T extends { id?: string; workspace?: string }>(user: Who, repos: T[]): T[] {
  const ws = callerWorkspaces(user);
  const grants = groupGrantsOf(user);
  if (ws === undefined) return repos;
  const platform = platformAccessOn();
  return repos.filter((r) => inWorkspaces(ws, r.workspace) && reachesRepo(grants, r) && (!platform || platformAllows(user, targetOfRecord(r.id), "read")));
}

const repoInScope = (user: Who, rec: RepoRecord | undefined): RepoRecord | undefined =>
  rec && inWorkspaces(callerWorkspaces(user), rec.workspace) && reachesRepo(groupGrantsOf(user), rec) ? rec : undefined;

/** The record only when the caller's GitHub access (platform access, #1711) reaches `need`. "unchecked" skips that check. */
const withPlatform = (user: Who, rec: RepoRecord | undefined, need: Need | "unchecked"): RepoRecord | undefined =>
  rec && (need === "unchecked" || platformAllows(user, { rec }, need)) ? rec : undefined;

/** findOwnedRepo, but only when the record is in the caller's workspaces and the GitHub login may `need` it (default: write). */
export function findScopedRepo(user: Who, name: string, need: Need | "unchecked" = "write", host?: string): RepoRecord | undefined {
  return withPlatform(user, repoInScope(user, host === undefined ? findOwnedRepo(user.id, name) : findOwnedRepo(user.id, name, host)), need);
}

/** findScopedRepo for a run's repository: on a plugin platform host (#2008) only the caller's record on that host counts. */
export function findScopedRunRepo(
  user: Who,
  name: string,
  config: Partial<Pick<Config, "code_platform" | "code_platform_hosts">>,
  need: Need | "unchecked" = "write",
): RepoRecord | undefined {
  return findScopedRepo(user, name, need, platformHostOf(config, name)?.host);
}

/** findOwnedProject, but only when the record is in the caller's workspaces and the GitHub login may `need` it (default: write). */
export function findScopedProject(user: Who, name: string, need: Need | "unchecked" = "write"): RepoRecord | undefined {
  return withPlatform(user, repoInScope(user, findOwnedProject(user.id, name)), need);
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

// ---- platform access (#1711) -------------------------------------------------------------------------

/** Calls that clean up after the access is gone: they are never refused for it. */
export const EXEMPT: ReadonlySet<string> = new Set(["DELETE repos/:id", "DELETE repos/:owner/:name", "PUT repos/:id/auth", "POST runs/:id/cancel", "POST refinement/:id/drop"]);

/** The target of a failed lookup: it fails closed (no access). */
const UNKNOWN: PlatformTarget = { name: "unknown/unknown" };

/** The record of a repository given by id or by name (of one owner), or its name when there is no record. */
function targetOfRepo(owner: string | undefined, name: string | undefined, id?: string): PlatformTarget | undefined {
  try {
    // a name on a plugin platform host (#2008): the owner's record on that host, never a github.com namesake's
    const rec = id !== undefined ? getRepo(id) : name !== undefined && owner !== undefined ? ownedRunRecord(owner, name) : undefined;
    if (rec) return { rec };
    return name !== undefined ? { name } : undefined;
  } catch {
    return UNKNOWN;
  }
}

function targetOfRecord(id: string | undefined): PlatformTarget | undefined {
  if (id === undefined) return undefined;
  try {
    const rec = getRepo(id);
    return rec ? { rec } : undefined;
  } catch {
    return UNKNOWN;
  }
}

/** The repository of a run. A run with no known repository is not checked. */
function runTarget(ctx: ApiContext, runId: string): PlatformTarget | undefined {
  try {
    return targetOfRepo(ctx.scheduler.ownerOf(runId), ctx.scheduler.repoOf(runId));
  } catch {
    return UNKNOWN;
  }
}

/** The repository of a refinement session; one whose record is gone gives its name. */
const sessionTarget = (s: Pick<Session, "owner" | "repo">): PlatformTarget | undefined => targetOfRepo(s.owner, s.repo);

/**
 * The repository a call is about, found from the path for every caller (owned or not: the handler still answers 404 for an object
 * that is not the caller's, and the platform check fails closed on top). Undefined for a call that names none.
 */
export function platformTargetOf(ctx: ApiContext, who: Who, rule: Pick<Rule, "path">, seg: string[]): PlatformTarget | undefined {
  const parts = rule.path.split("/");
  const [first, second] = parts;
  if (first === "repos" && second === ":owner" && parts[2] === ":name") {
    try {
      const rec = findOwnedRepo(who.id, `${seg[1]}/${seg[2]}`);
      return rec ? { rec } : undefined;
    } catch {
      return undefined; // a bad name: the handler validates it
    }
  }
  if (first === "repos" && second === ":id") return targetOfRecord(seg[1]);
  if (first === "admin" && second === "repos" && parts[2] === ":id") return targetOfRecord(seg[2]);
  if (first === "runs" && second === ":id") return runTarget(ctx, seg[1] ?? "");
  if ((first === "refinement" || first === "changes") && second === ":id") {
    try {
      const s = getSession(seg[1] ?? "");
      return s ? sessionTarget(s) : undefined;
    } catch {
      return UNKNOWN;
    }
  }
  return undefined;
}

/**
 * The platform check of a rule (called by authorize()): 403 when the caller's GitHub login has no access to the repository the call
 * is about, or only read access for a call that changes something. Admins, the clean-up calls and calls that name no repository pass.
 */
export function checkPlatformScope(ctx: ApiContext, user: Who, rule: Rule, seg: string[]): void {
  if (!platformAccessOn() || user.role === "admin" || EXEMPT.has(`${rule.method} ${rule.path}`)) return;
  let target: PlatformTarget | undefined;
  try {
    target = platformTargetOf(ctx, user, rule, seg);
  } catch {
    throw new HttpError(403, NO_ACCESS);
  }
  const refusal = platformRefusal(user, target, rule.method === "GET" ? "read" : "write");
  if (refusal !== undefined) throw new HttpError(403, refusal);
}

/**
 * The repository an open stream is about (for its ticks), or undefined when no check applies: a clean-up call, or a call that names
 * no repository. An admin gets a target too: the role is looked at again on every tick, as it can be taken away while the stream
 * is open. It does not depend on the setting: the ticks check that.
 */
export function platformWatchTarget(ctx: ApiContext, who: Who, rule: Pick<Rule, "method" | "path">, seg: string[]): PlatformTarget | undefined {
  if (EXEMPT.has(`${rule.method} ${rule.path}`)) return undefined;
  try {
    return platformTargetOf(ctx, who, rule, seg);
  } catch {
    return UNKNOWN;
  }
}

/** The refusal for a refinement session or change request (read access), or undefined. For list filters; also the access decider's (#1710). */
export function sessionPlatformRefusal(who: Who, s: Pick<Session, "owner" | "repo">): string | undefined {
  if (!seesName(who, s.repo, s.owner)) return NO_ACCESS;
  if (!platformAccessOn()) return undefined;
  return platformRefusal(who, sessionTarget(s), "read");
}

/** True when a queued job's repository may be seen (read access). A job with no repository is not checked. */
export function jobInScope(who: Who, githubRepo?: string): boolean {
  if (githubRepo === undefined || !platformAccessOn() || isLocalRepoName(githubRepo)) return true;
  return platformAllows(who, targetOfRepo(who.id, githubRepo), "read");
}
