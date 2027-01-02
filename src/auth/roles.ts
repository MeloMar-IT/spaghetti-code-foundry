import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { knownWorkspace } from "../workspaces/index.js";
import { prepareAuditBatchLocked, prepareAuditLocked, type AuditEvent, type PreparedAudit } from "./audit.js";
import { replayGrantLinesLocked } from "./grant-lines.js";
import { auditIdsOn } from "./audit-ids.js";
import { readIntents, saveIntentsLocked, type Intent } from "./role-audit.js";
import { setRoleAuditSettler } from "./role-pending.js";
import { getRepo } from "./repos.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";
import { GrantSchema, ROLE_NAME_RE, readUsersFile, writeUsersFileLocked, type Grant } from "./users.js";

/**
 * Named permissions, roles and grants (#1702).
 *
 * A permission is one right from a fixed list. A role is a named set of permissions. `admin` and `user` are built in. Other
 * roles are kept in roles.json and are given to an account for one workspace or one repository (a grant, in users.json).
 * In this part a grant can only narrow: it replaces the permissions of the account's built-in role where it applies, and the
 * rules of the permission table (`user: no`) still decide what a person may call at all.
 */

export const PERMISSIONS = [
  "see-work", "start-work", "approve", "accept-security-findings", "release", "see-costs", "manage-watchers", "manage-repos", "ask-foundry", "own-account", "manage-accounts", "manage-install",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** One short line for each permission, for the guide and `GET roles`. */
export const PERMISSION_NOTES: Record<Permission, string> = {
  "see-work": "read runs, the queue, the feed, search, repositories and refinement sessions",
  "start-work": "start, cancel, resume and archive runs; make changes and refinement sessions",
  approve: "answer, approve or reject a run, and act on a card in Your turn",
  "accept-security-findings": "accept, with a reason, a finding that blocks the security gate of a run",
  release: "start a release build of a repository",
  "see-costs": "read the cost of work: server totals, statistics and the spending limit of an issue",
  "manage-watchers": "change and run the watchers of repositories",
  "manage-repos": "connect, change and remove repositories and their settings",
  "ask-foundry": "use Ask Foundry",
  "own-account": "change your own password, view, stored secrets and notification settings",
  "manage-accounts": "manage accounts, service accounts, roles, grants and the audit log",
  "manage-install": "change the settings, flows, plugins and everything else of the install",
};

/** `user` holds every permission that a rule open to users (`yes` or `own`) names; a test checks it. */
export const BUILT_IN_ROLES: Record<"admin" | "user", readonly Permission[]> = {
  admin: PERMISSIONS,
  user: ["see-work", "start-work", "approve", "accept-security-findings", "release", "manage-repos", "ask-foundry", "own-account"],
};
export const isBuiltInRole = (name: string): name is "admin" | "user" => name === "admin" || name === "user";

export const MAX_ROLES = 100;
export const MAX_GRANTS = 20;

export type RoleErrorCode = "bad-name" | "bad-permissions" | "bad-grant" | "exists" | "built-in" | "in-use" | "not-found" | "admin-account" | "service-account" | "group-account";

/** A problem with what the caller asked for. The message is safe to show. */
export class RoleError extends Error {
  constructor(
    public code: RoleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RoleError";
  }
}

export const rolesPath = () => join(dataHome(), "roles.json");

const PermissionSchema = z.enum(PERMISSIONS);
const StoredRole = z
  .object({
    name: z.string().regex(ROLE_NAME_RE),
    permissions: z.array(PermissionSchema).max(PERMISSIONS.length),
    created: z.iso.datetime(),
    changed: z.iso.datetime(),
  })
  .strict();
export type StoredRole = z.infer<typeof StoredRole>;

const RolesFileSchema = z
  .object({ version: z.literal(1), roles: z.array(StoredRole).max(MAX_ROLES) })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.roles.forEach((role, i) => {
      if (isBuiltInRole(role.name) || seen.has(role.name)) ctx.addIssue({ code: "custom", message: "name", path: ["roles", i, "name"] });
      if (new Set(role.permissions).size !== role.permissions.length) ctx.addIssue({ code: "custom", message: "duplicate", path: ["roles", i, "permissions"] });
      seen.add(role.name);
    });
  });
type RolesFile = z.infer<typeof RolesFileSchema>;

/** roles.json; empty when it does not exist. Throws a StoreError when it cannot be used. */
export const readRolesFile = (): RolesFile => readJsonFile(rolesPath(), RolesFileSchema, { version: 1, roles: [] });

export interface RoleView {
  name: string;
  builtIn: boolean;
  permissions: Permission[];
}

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const inListOrder = (permissions: readonly Permission[]): Permission[] => PERMISSIONS.filter((p) => permissions.includes(p));

/** The built-in roles first, then the custom ones by name. */
export function listRoles(): RoleView[] {
  const custom = [...readRolesFile().roles].sort(byName).map((r) => ({ name: r.name, builtIn: false, permissions: inListOrder(r.permissions) }));
  return [
    { name: "admin", builtIn: true, permissions: [...BUILT_IN_ROLES.admin] },
    { name: "user", builtIn: true, permissions: [...BUILT_IN_ROLES.user] },
    ...custom,
  ];
}

/** True when the role is built in or in roles.json. Throws a StoreError for a roles.json that cannot be used. */
export function roleExists(name: string): boolean {
  return listRoles().some((r) => r.name === name);
}

export type RoleMap = ReadonlyMap<string, ReadonlySet<Permission>>;

/** Every role by name, the built-in ones and the file's. Throws a StoreError for a roles.json that cannot be used. */
export function roleMap(): RoleMap {
  return new Map(listRoles().map((r) => [r.name, new Set(r.permissions)]));
}

// ---- what an account may do where ------------------------------------------------------------------------

/** Where a call happens: the workspace, and the repository record when there is one. */
export interface GrantTarget {
  workspace: string;
  repo?: string;
}
type Holder = { role: "admin" | "user"; grants?: readonly Grant[]; groupAccess?: object };

const ALL: ReadonlySet<Permission> = new Set(PERMISSIONS);
const BASE: ReadonlySet<Permission> = new Set(BUILT_IN_ROLES.user);

/** The grant is for one repository. */
const repoGrant = (g: Grant): g is Extract<Grant, { repo: string }> => "repo" in g;

function united(grants: readonly Grant[], roles: RoleMap): Set<Permission> {
  // a grant of a role that is gone gives nothing: the narrowing stays
  return new Set(grants.flatMap((g) => [...(roles.get(g.role) ?? [])]));
}

/**
 * The permissions of an account at one place. Most specific wins: a repository grant beats a workspace grant, which beats the
 * built-in role. Several grants at one level add up. An admin holds all.
 */
export function permissionsAt(user: Holder, target: GrantTarget, roles: RoleMap): ReadonlySet<Permission> {
  if (user.role === "admin") return ALL;
  const grants = user.grants ?? [];
  const forRepo = target.repo === undefined ? [] : grants.filter((g) => repoGrant(g) && g.repo === target.repo);
  if (forRepo.length) return united(forRepo, roles);
  const forWorkspace = grants.filter((g) => !repoGrant(g) && g.workspace === target.workspace);
  if (forWorkspace.length) return united(forWorkspace, roles);
  // an account whose access comes from groups (#1705) has no built-in fallback: only the grants that match the target count
  return user.groupAccess ? new Set<Permission>() : BASE;
}

/** The permissions the account holds somewhere: its built-in role and every granted role. Used for a read of a list (the handler filters). */
export function permissionsAnywhere(user: Holder, roles: RoleMap): ReadonlySet<Permission> {
  if (user.role === "admin") return ALL;
  return new Set([...(user.groupAccess ? [] : BASE), ...united(user.grants ?? [], roles)]);
}

/**
 * The permissions the account holds in every place: those of each grant, and of the built-in role in each of its workspaces that
 * has no workspace grant. For a change through a list rule, which cannot say which repository it is about (fails closed).
 */
export function permissionsEverywhere(user: Holder, workspaces: Iterable<string>, roles: RoleMap): ReadonlySet<Permission> {
  if (user.role === "admin") return ALL;
  const grants = user.grants ?? [];
  // the grants of one place add up first (one repository, or one workspace); only then are the places compared
  const perPlace = new Map<string, Grant[]>();
  for (const g of grants) {
    const key = repoGrant(g) ? `repo:${g.repo}` : `workspace:${g.workspace}`;
    perPlace.set(key, [...(perPlace.get(key) ?? []), g]);
  }
  const sets: ReadonlySet<Permission>[] = [...perPlace.values()].map((gs) => united(gs, roles));
  const granted = new Set(grants.flatMap((g) => (repoGrant(g) ? [] : [g.workspace])));
  // A workspace without a workspace grant counts the built-in role, except for a group-managed account: there a repository grant
  // covers only its own repository, so the other repositories of the workspace give nothing (a list change fails closed, #1705).
  for (const w of workspaces) if (!granted.has(w)) sets.push(user.groupAccess ? new Set<Permission>() : BASE);
  if (!sets.length) return user.groupAccess ? new Set<Permission>() : BASE;
  return new Set(PERMISSIONS.filter((p) => sets.every((s) => s.has(p))));
}

// ---- writing --------------------------------------------------------------------------------------------

const nameList = (permissions: readonly string[]): string => (permissions.length ? permissions.join(", ") : "none");

/** The change was saved, but its audit line could not be written now. The line is kept (role-intents.json) and written later. */
export class AuditPendingError extends Error {
  /** `earlier`: a change before this one still waits for its line, so this one was not made. */
  constructor(public earlier = false) {
    super(
      earlier
        ? "an earlier role or grant change is still waiting for its audit line, so nothing was changed now; try again when the audit log can be written"
        : "the change was made, but its audit line could not be written now; it is kept and written at the next start or role change",
    );
    this.name = "AuditPendingError";
  }
}

/** True when the saved state is what the change left behind, so its audit line is true. */
function stateMatches(e: Intent["expect"]): boolean {
  if ("userId" in e) {
    return JSON.stringify(readUsersFile().users.find((u) => u.id === e.userId)?.grants ?? []) === JSON.stringify(e.grants);
  }
  const role = readRolesFile().roles.find((r) => r.name === e.role);
  return e.permissions === null ? role === undefined : role !== undefined && role.permissions.join(",") === e.permissions.join(",");
}

/**
 * Writes the audit lines of role and grant changes that were saved without their line (a stop between the two), then drops them.
 * An intent whose change never happened is dropped without a line. One that cannot be written or checked now is kept; a change
 * that happened and is kept is marked committed, so no later state can drop it. Then the owed group lines are written (#1847).
 * Only inside withAuthLock. Returns how many are still pending.
 */
export function replayAuditsLocked(): number {
  const pending = readIntents();
  const kept: Intent[] = [];
  for (const intent of pending) {
    let batch: PreparedAudit | undefined;
    let proven = false; // an unmarked intent whose state matches: the change happened
    try {
      if (intent.committed !== true) {
        if (!stateMatches(intent.expect)) continue;
        proven = true;
      }
      const detail = intent.detail === undefined ? {} : { detail: intent.detail };
      const id = intent.eventId === undefined ? {} : { id: intent.eventId };
      batch = prepareAuditBatchLocked(intent.by, [{ action: intent.action, result: "ok", target: intent.target, ...detail, ...id }], intent.time);
      batch.write();
    } catch {
      // not lost: tried again at the next start or change. A proven intent is kept as committed.
      kept.push(proven ? { ...intent, committed: true as const } : intent);
    } finally {
      batch?.close();
    }
  }
  if (pending.length) saveIntentsLocked(kept);
  return kept.length + replayGrantLinesLocked().left;
}

// deleteUser() writes the pending lines first: deleting the account would take away the state they are checked against
setRoleAuditSettler(replayAuditsLocked);

/**
 * Replays the pending lines, and stops the change when one is still pending: a new change would replace the state that proves
 * the earlier one happened, and the earlier line would then be dropped for good. Only inside withAuthLock.
 */
function settlePendingLocked(): void {
  if (replayAuditsLocked() > 0) throw new AuditPendingError(true);
}

/** Replays the pending audit lines at the start of the server. Takes the lock itself. Never throws. */
export function replayRoleAudits(log?: (message: string) => void): void {
  try {
    // one call writes a limited number of group lines; at the start of the server, go on while that helps (the lock is free in between)
    let more = true;
    while (more) more = withAuthLock(() => replayGrantLinesLocked()).more;
    const left = withAuthLock(() => replayAuditsLocked());
    if (left) log?.(`roles: ${left} audit line(s) still pending`);
  } catch {
    log?.("roles: pending audit lines cannot be replayed");
  }
}

interface AuditedChange {
  action: Intent["action"];
  target: string;
  detail?: string;
  /** What the saved state must be once the change is made (see `stateMatches`). */
  expect: Intent["expect"];
}

/**
 * Runs `change` (which saves the file) with its audit line made durable. A log that cannot be opened, or an intent that cannot be
 * saved, stops the change before anything changes. After the change the line is written and the intent removed; when the line
 * cannot be written the intent stays and this throws AuditPendingError. Only inside withAuthLock. Without `by` there is no line.
 */
function audited<T>(by: string | undefined, c: AuditedChange, change: () => T): T {
  if (by === undefined) return change();
  // the id is made before the intent is saved, so the intent and the line (also a replayed one) share it (#2132)
  const ids = auditIdsOn();
  const eventId = ids ? randomUUID() : undefined;
  const event: AuditEvent = { action: c.action, result: "ok", target: c.target, ...(c.detail === undefined ? {} : { detail: c.detail }), ...(eventId === undefined ? {} : { id: eventId }) };
  const log = prepareAuditLocked(by, event, undefined, ids);
  try {
    const intent: Intent = { id: randomUUID(), by, time: new Date().toISOString(), action: c.action, target: c.target, ...(c.detail === undefined ? {} : { detail: c.detail }), ...(eventId === undefined ? {} : { eventId }), expect: c.expect };
    saveIntentsLocked([...readIntents(), intent]);
    const result = change();
    try {
      // from here the line is owed whatever happens to the state later (an account may be deleted before it is written)
      saveIntentsLocked(readIntents().map((i) => (i.id === intent.id ? { ...i, committed: true as const } : i)));
    } catch {
      // not marked: replay falls back to the state check; the line is still tried below
    }
    try {
      log.write();
    } catch {
      throw new AuditPendingError();
    }
    try {
      saveIntentsLocked(readIntents().filter((i) => i.id !== intent.id));
    } catch {
      // the line is written; a copy left here is written again later (a double line, never none)
    }
    return result;
  } finally {
    log.close();
  }
}

export interface ChangeOptions {
  /** The account that makes the change; without it no audit line is written. */
  by?: string;
}

function checkNewName(name: unknown): string {
  if (typeof name !== "string" || !ROLE_NAME_RE.test(name)) {
    throw new RoleError("bad-name", "a role name has 1 to 40 characters: lowercase letters, digits and dashes, starting with a letter");
  }
  return name;
}

function checkPermissions(input: unknown): Permission[] {
  const list = Array.isArray(input) ? (input as unknown[]) : undefined;
  const known = (p: unknown): p is Permission => typeof p === "string" && (PERMISSIONS as readonly string[]).includes(p);
  if (!list || !list.every(known) || new Set(list).size !== list.length) {
    throw new RoleError("bad-permissions", `permissions must be a list of these names, each once: ${PERMISSIONS.join(", ")}`);
  }
  return inListOrder(list);
}

const builtInRefused = (name: string): RoleError => new RoleError("built-in", `"${name}" is a built-in role and cannot be created, changed or deleted`);

/** Makes a custom role. Writes the audit line `role-create`. */
export function createRole(nameInput: unknown, permissionsInput: unknown, opts: ChangeOptions = {}): RoleView {
  const name = checkNewName(nameInput);
  if (isBuiltInRole(name)) throw builtInRefused(name);
  const permissions = checkPermissions(permissionsInput);
  return withAuthLock(() => {
    settlePendingLocked(); // lines of earlier changes that were saved without theirs come first
    const file = readRolesFile();
    if (file.roles.some((r) => r.name === name)) throw new RoleError("exists", `the role "${name}" exists already`);
    if (file.roles.length >= MAX_ROLES) throw new RoleError("bad-name", `there can be at most ${MAX_ROLES} custom roles`);
    const now = new Date().toISOString();
    const next: RolesFile = { ...file, roles: [...file.roles, { name, permissions, created: now, changed: now }] };
    audited(opts.by, { action: "role-create", target: name, detail: nameList(permissions), expect: { role: name, permissions } }, () => writeJsonFile(rolesPath(), next));
    return { name, builtIn: false, permissions };
  });
}

/** Replaces the permissions of a custom role. Nothing is written when they do not change. Writes `role-change` with `old -> new`. */
export function updateRole(name: string, permissionsInput: unknown, opts: ChangeOptions = {}): { role: RoleView; changed: boolean } {
  if (isBuiltInRole(name)) throw builtInRefused(name);
  const permissions = checkPermissions(permissionsInput);
  return withAuthLock(() => {
    settlePendingLocked(); // also when nothing changes: a retry repairs a missing line
    const file = readRolesFile();
    const old = file.roles.find((r) => r.name === name);
    if (!old) throw new RoleError("not-found", `no role "${name}"`);
    const before = inListOrder(old.permissions);
    const role: RoleView = { name, builtIn: false, permissions };
    if (before.join(",") === permissions.join(",")) return { role, changed: false };
    const next: RolesFile = { ...file, roles: file.roles.map((r) => (r.name === name ? { ...r, permissions, changed: new Date().toISOString() } : r)) };
    audited(opts.by, { action: "role-change", target: name, detail: `${nameList(before)} -> ${nameList(permissions)}`, expect: { role: name, permissions } }, () => writeJsonFile(rolesPath(), next));
    return { role, changed: true };
  });
}

/** Deletes a custom role that no account holds. Removing a narrowing grant would widen access, so a role in use is refused. */
export function deleteRole(name: string, opts: ChangeOptions = {}): void {
  if (isBuiltInRole(name)) throw builtInRefused(name);
  withAuthLock(() => {
    settlePendingLocked();
    const file = readRolesFile();
    if (!file.roles.some((r) => r.name === name)) throw new RoleError("not-found", `no role "${name}"`);
    const holders = readUsersFile().users.filter((u) => u.grants?.some((g) => g.role === name)).length;
    if (holders) {
      throw new RoleError("in-use", `the role is granted to ${holders} account${holders === 1 ? "" : "s"}; take the grants away first`);
    }
    const next: RolesFile = { ...file, roles: file.roles.filter((r) => r.name !== name) };
    audited(opts.by, { action: "role-delete", target: name, expect: { role: name, permissions: null } }, () => writeJsonFile(rolesPath(), next));
  });
}

const grantKey = (g: Grant): string => `${g.role}|${repoGrant(g) ? `repo:${g.repo}` : `workspace:${g.workspace}`}`;
export const grantText = (g: Grant): string => `${g.role}@${repoGrant(g) ? `repo:${g.repo}` : `workspace:${g.workspace}`}`;

/**
 * Replaces the grants of one person (an empty list removes them). Every grant names `user` or an existing custom role, and a
 * known workspace or a repository of this account. Nothing is written when the list does not change. Writes `grant-change`.
 */
export function setGrants(userId: string, input: unknown, opts: ChangeOptions = {}): Grant[] {
  const parsed = z.array(GrantSchema).max(MAX_GRANTS).safeParse(input);
  if (!parsed.success) {
    throw new RoleError("bad-grant", `grants must be a list of at most ${MAX_GRANTS} objects: {"role": "<name>", "workspace": "<id>"} or {"role": "<name>", "repo": "<repository id>"}`);
  }
  const grants = parsed.data;
  if (new Set(grants.map(grantKey)).size !== grants.length) throw new RoleError("bad-grant", "a grant is given twice");
  return withAuthLock(() => {
    settlePendingLocked();
    const file = readUsersFile();
    const account = file.users.find((u) => u.id === userId);
    if (!account) throw new RoleError("not-found", "no such account");
    if (account.kind === "service") throw new RoleError("service-account", "a service account cannot hold a role");
    if (account.groupAccess) {
      throw new RoleError("group-account", "the roles of this account come from its groups in the identity provider; change the groups or the setting identity.group_roles");
    }
    if (account.role === "admin") throw new RoleError("admin-account", "an admin holds every permission everywhere; make the account a user first");
    const roles = readRolesFile();
    for (const g of grants) {
      if (g.role === "admin") throw new RoleError("bad-grant", 'the role "admin" cannot be granted');
      if (g.role !== "user" && !roles.roles.some((r) => r.name === g.role)) throw new RoleError("bad-grant", `no role "${g.role}"`);
      if (repoGrant(g)) {
        if (getRepo(g.repo)?.owner !== userId) throw new RoleError("bad-grant", "no such repository of this account");
      } else if (!knownWorkspace(g.workspace)) {
        throw new RoleError("bad-grant", `no workspace "${g.workspace}"`);
      }
    }
    const before = account.grants ?? [];
    if (JSON.stringify(before) === JSON.stringify(grants)) return grants;
    const users = file.users.map((u) => {
      if (u.id !== userId) return u;
      const { grants: _old, ...rest } = u;
      return grants.length ? { ...rest, grants } : rest;
    });
    const detail = grants.length ? grants.map(grantText).join(", ") : "none";
    audited(opts.by, { action: "grant-change", target: userId, detail, expect: { userId, grants } }, () => writeUsersFileLocked({ ...file, users }));
    return grants;
  });
}
