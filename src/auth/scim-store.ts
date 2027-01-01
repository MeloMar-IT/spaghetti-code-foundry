import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { SCIM_ACTOR, prepareAuditBatchLocked, withAuditIds, type AuditEvent, type PreparedAudit } from "./audit.js";
import { auditIdsOn } from "./audit-ids.js";
import { GroupNameSchema } from "./group-roles.js";
import { providerEmail } from "./provider-users.js";
import { removeSessionsLocked, sessionId } from "./sessions.js";
import { StoreError, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";
import { onBeforeDeleteLocked, readUsersFile, writeUsersFileLocked, type User, type UsersFile } from "./users.js";
import { DEFAULT_WORKSPACE } from "../workspaces/list.js";

/**
 * SCIM (#1709): what the company directory (Entra ID, Okta, …) keeps in `scim.json` in the data folder: the SHA-256 of its bearer
 * token, the user names of the accounts it manages (links), and its groups with their members. Account fields stay in users.json.
 * A missing file means SCIM is off. The token is never stored, only its hash. A user name or group name never goes into an audit
 * line or a log; every message of an error here is fixed text.
 */
export const scimPath = () => join(dataHome(), "scim.json");
export const SCIM_TOKEN_PREFIX = "scf_scim_";
export const MAX_SCIM_USERS = 10_000;
export const MAX_SCIM_GROUPS = 1_000;
export const MAX_GROUP_MEMBERS = 10_000;
export const MAX_TOTAL_MEMBERS = 50_000;
const TOKEN_RE = /^scf_scim_[A-Za-z0-9_-]{43}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const EXTERNAL = z.string().min(1).max(256).refine((s) => s === s.trim() && !CONTROL.test(s));

/** One audit event as kept in `pending`: ids, fixed words and the group id only, never a name. */
const PendingEvent = z
  .object({ action: z.string().max(40), result: z.enum(["ok", "failed"]).optional(), userId: z.uuid().optional(), target: z.string().max(255).optional(), detail: z.string().max(2000).optional(), stopWork: z.boolean().optional(), id: z.uuid().optional() })
  .strict();
const LinkSchema = z.object({ id: z.uuid(), userName: EXTERNAL, created: z.iso.datetime(), changed: z.iso.datetime() }).strict();
/**
 * The users.json part of a change. It is done when the account carries `change` (User.scim.change, written with the name and status).
 * If not, the change never got there: the link goes back to `undo` (null: there was none) and no line is written.
 */
const AccountPart = z.object({ id: z.uuid(), change: z.uuid(), undo: LinkSchema.nullable() }).strict();
/** `by`: the actor of the lines, when it is not the directory. */
const PendingBatch = z.object({ time: z.iso.datetime(), by: z.string().min(1).max(100).optional(), events: z.array(PendingEvent).min(1).max(4), account: AccountPart.optional() }).strict();
const GroupSchema = z
  .object({ id: z.uuid(), displayName: GroupNameSchema, externalId: EXTERNAL.optional(), members: z.array(z.uuid()).max(MAX_GROUP_MEMBERS), created: z.iso.datetime(), changed: z.iso.datetime() })
  .strict();
const FileSchema = z
  .object({
    version: z.literal(1),
    token: z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), created: z.iso.datetime() }).strict().optional(),
    users: z.array(LinkSchema).max(MAX_SCIM_USERS),
    groups: z.array(GroupSchema).max(MAX_SCIM_GROUPS),
    /** Audit lines of changes whose lines may not be written yet: kept here with the change and written by the next locked operation. */
    pending: z.array(PendingBatch).max(50).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    f.users.forEach((u, i) => {
      if (ids.has(u.id) || names.has(u.userName.toLowerCase())) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i] });
      ids.add(u.id);
      names.add(u.userName.toLowerCase());
    });
    const gids = new Set<string>();
    const gnames = new Set<string>();
    f.groups.forEach((g, i) => {
      if (gids.has(g.id) || gnames.has(g.displayName.toLowerCase()) || new Set(g.members).size !== g.members.length) ctx.addIssue({ code: "custom", message: "duplicate", path: ["groups", i] });
      gids.add(g.id);
      gnames.add(g.displayName.toLowerCase());
    });
  });

export type ScimFile = z.infer<typeof FileSchema>;
export type ScimLink = z.infer<typeof LinkSchema>;
export type ScimGroup = z.infer<typeof GroupSchema>;
export interface ScimUser {
  account: User;
  link: ScimLink;
}

export type ScimStoreErrorCode = "conflict" | "not-found" | "bad-value" | "full";
/** An expected refusal; its message is fixed text, never an input. */
export class ScimStoreError extends Error {
  constructor(
    public code: ScimStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (code: ScimStoreErrorCode, message: string): never => {
  throw new ScimStoreError(code, message);
};

const EMPTY: ScimFile = { version: 1, users: [], groups: [] };
export const readScimFile = (): ScimFile => readJsonFile(scimPath(), FileSchema, EMPTY);
export const scimEnabled = (): boolean => readScimFile().token !== undefined;
const now = () => new Date().toISOString();

type PendingBatch = z.infer<typeof PendingBatch>;

/**
 * What the pending changes come to: `file` without them, a change that never reached users.json taken back, and the batches whose
 * lines are still to be written. An account that is gone counts as not reached: deleteUser settles first (settleScimLocked), so a
 * change that was made is never seen that way.
 */
function settled(stored: ScimFile, accounts: readonly User[]): { file: ScimFile; batches: PendingBatch[] } {
  const { pending = [], ...file } = stored;
  const batches: PendingBatch[] = [];
  let users = file.users;
  for (const b of pending) {
    const a = b.account;
    if (!a || accounts.find((u) => u.id === a.id)?.scim?.change === a.change) batches.push(b);
    else users = users.flatMap((l) => (l.id !== a.id ? [l] : a.undo ? [a.undo] : []));
  }
  return { file: { ...file, users }, batches };
}

/**
 * Writes the audit lines of pending changes, in order. A line the log does not take is dropped (it would never be taken); a log that
 * cannot be written throws, and the batch stays pending. A crash right after the write repeats the lines: twice is better than never.
 */
function replayLocked(batches: readonly PendingBatch[]): void {
  for (const b of batches) {
    let log: PreparedAudit;
    try {
      log = prepareAuditBatchLocked(b.by ?? SCIM_ACTOR, b.events as AuditEvent[], b.time);
    } catch (e) {
      if (e instanceof StoreError) throw e;
      continue;
    }
    try {
      log.write();
    } finally {
      log.close();
    }
  }
}

/** The account a change writes to users.json, stamped with `scim.change`, and the link before the change. */
interface AccountWrite {
  users: UsersFile;
  account: User & { scim: { change: string } };
  undo: ScimLink | null;
}

/**
 * Writes one change of a file from openLocked. The state and its audit lines go into scim.json first, in one write, so a cut-off change
 * keeps its lines; then users.json when the change touches an account (sessions end before a block, as in setStatus); then the lines;
 * the pending record is removed last. The next locked operation settles a change cut off in between. Only inside withAuthLock.
 */
function commit(file: ScimFile, events: readonly AuditEvent[], write?: AccountWrite, by: string = SCIM_ACTOR): void {
  const time = now();
  // the ids are made here, once, and kept in the pending record: a replay writes the same line again (#2132)
  const ids = auditIdsOn();
  const stamped = withAuditIds(events, ids);
  // a log that cannot be opened stops the change before anything is written
  prepareAuditBatchLocked(by, stamped, time, ids).close();
  const batch: PendingBatch = {
    time,
    events: stamped as PendingBatch["events"],
    ...(by !== SCIM_ACTOR ? { by } : {}),
    ...(write ? { account: { id: write.account.id, change: write.account.scim.change, undo: write.undo } } : {}),
  };
  writeJsonFile(scimPath(), { ...file, pending: [batch] });
  if (write) {
    const { account, users } = write;
    if (account.status === "blocked") removeSessionsLocked((s) => s.userId === account.id);
    const known = users.users.some((u) => u.id === account.id);
    writeUsersFileLocked({ ...users, users: known ? users.users.map((u) => (u.id === account.id ? account : u)) : [...users.users, account] });
  }
  replayLocked([batch]);
  writeJsonFile(scimPath(), file);
}

/** The file with every earlier change settled: its lines written now, or the change taken back. Only inside withAuthLock. */
function openLocked(): ScimFile {
  const stored = readScimFile();
  if (!stored.pending) return stored;
  const { file, batches } = settled(stored, readUsersFile().users);
  replayLocked(batches);
  writeJsonFile(scimPath(), file);
  return file;
}

/** Settles a cut-off change now, before an account it may be about goes away. Throws when a line cannot be written. Only inside withAuthLock. */
export function settleScimLocked(): void {
  openLocked();
}
onBeforeDeleteLocked(settleScimLocked);

// ---- the token ---------------------------------------------------------------------------------------

/** Makes (or replaces) the token and returns it; only its SHA-256 is stored. Audited as `scim-token-set` by `by`. */
export function setScimToken(by: string): string {
  const token = `${SCIM_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  withAuthLock(() => {
    commit({ ...openLocked(), token: { id: sessionId(token), created: now() } }, [{ action: "scim-token-set", result: "ok", target: "scim" }], undefined, by);
  });
  return token;
}

/** Removes the token (the links and groups stay, but stop counting). False when there was none. */
export function clearScimToken(by: string): boolean {
  return withAuthLock(() => {
    const { token: had, ...file } = openLocked();
    if (!had) return false;
    commit(file, [{ action: "scim-token-clear", result: "ok", target: "scim" }], undefined, by);
    return true;
  });
}

/** True when `token` is the current token: the shape first, then the SHA-256 compared in constant time. */
export function scimTokenFits(token: string): boolean {
  if (!TOKEN_RE.test(token)) return false;
  const have = readScimFile().token?.id;
  const given = Buffer.from(sessionId(token), "hex");
  return have !== undefined && timingSafeEqual(given, Buffer.from(have, "hex"));
}

/** The names of the SCIM groups of a linked account; undefined when SCIM is off or the account is not linked. */
export function scimGroupsOf(accountId: string): string[] | undefined {
  const file = readScimFile();
  if (!file.token || !file.users.some((l) => l.id === accountId)) return undefined;
  return file.groups.filter((g) => g.members.includes(accountId)).map((g) => g.displayName);
}

// ---- users -------------------------------------------------------------------------------------------

const isMirror = (u: User | undefined): u is User => u !== undefined && u.source === "provider" && u.kind === undefined;

/** The file without links whose account is gone (or no longer a mirror account), and without members that are not linked. */
function pruned(file: ScimFile, accounts: readonly User[]): ScimFile {
  const mirrors = new Set(accounts.filter((u) => isMirror(u)).map((u) => u.id));
  const live = new Set(file.users.filter((l) => mirrors.has(l.id)).map((l) => l.id));
  return { ...file, users: file.users.filter((l) => live.has(l.id)), groups: file.groups.map((g) => (g.members.every((m) => live.has(m)) ? g : { ...g, members: g.members.filter((m) => live.has(m)) })) };
}

const totalMembers = (groups: readonly ScimGroup[]) => groups.reduce((n, g) => n + g.members.length, 0);

export function listScimUsers(): ScimUser[] {
  const accounts = readUsersFile().users;
  const byId = new Map(accounts.map((u) => [u.id, u]));
  return settled(readScimFile(), accounts).file.users.flatMap((link) => {
    const account = byId.get(link.id);
    return isMirror(account) ? [{ account, link }] : [];
  });
}

export const getScimUser = (id: string): ScimUser | undefined => listScimUsers().find((u) => u.account.id === id);

export interface NewScimUser {
  /** The account id: the provider's UUID, lower case. */
  id: string;
  userName: string;
  name: string;
  active: boolean;
}

/**
 * The account with `active` applied, and the audit event of it (none when nothing changes). A block becomes the directory's, with a
 * stop-work request; an account that is blocked already keeps the owner of its block. The directory undoes only its own block.
 */
function withActive(account: User, active: boolean | undefined, change: string): { account: User; events: AuditEvent[] } {
  if (active === false && account.status === "active") {
    return { account: { ...account, status: "blocked", stopWork: randomUUID(), scim: { change, blocked: true } }, events: [{ action: "block", userId: account.id, stopWork: true }] };
  }
  if (active === true && account.status === "blocked" && account.scim?.blocked === true) {
    const { stopWork: _done, ...rest } = account;
    return { account: { ...rest, status: "active", scim: { change } }, events: [{ action: "unblock", userId: account.id }] };
  }
  return { account, events: [] };
}

/**
 * Makes the link and the account; an existing unlinked mirror record gets the link and `active` (a user the directory deleted before
 * comes back that way). One change under one lock: a failure leaves nothing linked, and the retry starts again.
 */
export function createScimUser(input: NewScimUser): { user: ScimUser; created: boolean } {
  return withAuthLock(() => {
    const file = pruneKeep(openLocked());
    const users = readUsersFile();
    const link = file.users.find((l) => l.id === input.id);
    const cur = users.users.find((u) => u.id === input.id);
    if (cur && !isMirror(cur)) return refuse("conflict", "an account with this id exists");
    if (link) return refuse("conflict", "this account is managed already");
    if (file.users.some((l) => l.userName.toLowerCase() === input.userName.toLowerCase())) return refuse("conflict", "this user name is in use");
    const email = providerEmail(input.id);
    if (!cur && users.users.some((u) => u.email === email)) return refuse("conflict", "an account with this e-mail exists");
    if (file.users.length >= MAX_SCIM_USERS) return refuse("full", "the directory has too many users");
    const t = now();
    const change = randomUUID();
    const added: ScimLink = { id: input.id, userName: input.userName, created: t, changed: t };
    const next = { ...file, users: [...file.users, added] };
    if (cur) {
      const { account, events } = withActive(cur, input.active, change);
      commit(next, [{ action: "scim-user-change", result: "ok", target: cur.id, detail: "linked" }, ...events], events.length ? { users, account: { ...account, scim: { ...account.scim, change } }, undo: null } : undefined);
      return { user: { account, link: added }, created: false };
    }
    const account = {
      id: input.id, name: input.name, email, role: "user" as const, status: input.active ? ("active" as const) : ("blocked" as const), source: "provider" as const, workspace: DEFAULT_WORKSPACE, created: t, lastSignIn: null,
      scim: { change, ...(input.active ? {} : { blocked: true as const }) },
    };
    commit(next, [{ action: "create", userId: account.id }, ...(input.active ? [] : [{ action: "block" as const, userId: account.id }])], { users, account, undo: null });
    return { user: { account, link: added }, created: true };
  });
}

/** The file as it is; links of accounts that are gone are handled by `pruned` where a write needs it. */
const pruneKeep = (file: ScimFile): ScimFile => pruned(file, readUsersFile().users);

/**
 * Changes the user name, the account name and `active` of a managed account, as one change: all of it or nothing. A name change is an
 * `edit` line, a user name change a `scim-user-change` line. `restatus`: the status changed.
 */
export function updateScimUser(id: string, change: { userName?: string; name?: string; active?: boolean }): ScimUser & { restatus: boolean } {
  return withAuthLock(() => {
    const file = pruneKeep(openLocked());
    const users = readUsersFile();
    const link = file.users.find((l) => l.id === id);
    const account = users.users.find((u) => u.id === id);
    if (!link || !isMirror(account)) return refuse("not-found", "no such user");
    const events: AuditEvent[] = [];
    let nextLink = link;
    const stamp = randomUUID();
    const status = withActive(account, change.active, stamp);
    let nextAccount = status.account;
    if (change.userName !== undefined && change.userName !== link.userName) {
      if (file.users.some((l) => l.id !== id && l.userName.toLowerCase() === change.userName?.toLowerCase())) return refuse("conflict", "this user name is in use");
      nextLink = { ...link, userName: change.userName, changed: now() };
      events.push({ action: "scim-user-change", result: "ok", target: id, detail: "user name changed" });
    }
    if (change.name !== undefined && change.name !== account.name) {
      nextAccount = { ...nextAccount, name: change.name };
      events.push({ action: "edit", userId: id });
    }
    events.push(...status.events);
    if (!events.length) return { account, link, restatus: false };
    commit(
      { ...file, users: file.users.map((l) => (l.id === id ? nextLink : l)) },
      events,
      nextAccount !== account ? { users, account: { ...nextAccount, scim: { ...nextAccount.scim, change: stamp } }, undo: link } : undefined,
    );
    return { account: nextAccount, link: nextLink, restatus: status.events.length > 0 };
  });
}

/** Removes the link and the group memberships of an account (the account itself stays). Repeating it is safe. */
export function unlinkScimUser(id: string): void {
  withAuthLock(() => {
    const file = openLocked();
    if (!file.users.some((l) => l.id === id)) return refuse("not-found", "no such user");
    commit({ ...file, users: file.users.filter((l) => l.id !== id), groups: file.groups.map((g) => ({ ...g, members: g.members.filter((m) => m !== id) })) }, [{ action: "scim-user-change", result: "ok", target: id, detail: "unlinked" }]);
  });
}

// ---- groups ------------------------------------------------------------------------------------------

export const listScimGroups = (): ScimGroup[] => pruneKeep(readScimFile()).groups;
export const getScimGroup = (id: string): ScimGroup | undefined => listScimGroups().find((g) => g.id === id);

export interface GroupInput {
  displayName: string;
  externalId?: string;
  members: readonly string[];
}

/** The checked, de-duplicated members of a group write: every one must be a linked user. Over the caps is `full`, nothing written. */
function membersOf(file: ScimFile, input: GroupInput, others: readonly ScimGroup[]): string[] {
  const members = [...new Set(input.members)];
  const linked = new Set(file.users.map((l) => l.id));
  if (members.some((m) => !linked.has(m))) return refuse("bad-value", "a member is not a user of the directory");
  if (members.length > MAX_GROUP_MEMBERS || totalMembers(others) + members.length > MAX_TOTAL_MEMBERS) return refuse("full", "the groups have too many members");
  return members;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function createScimGroup(input: GroupInput): ScimGroup {
  return withAuthLock(() => {
    const file = pruneKeep(openLocked());
    if (file.groups.some((g) => sameName(g.displayName, input.displayName))) return refuse("conflict", "this group name is in use");
    if (file.groups.length >= MAX_SCIM_GROUPS) return refuse("full", "the directory has too many groups");
    const members = membersOf(file, input, file.groups);
    const t = now();
    const group: ScimGroup = { id: randomUUID(), displayName: input.displayName, ...(input.externalId !== undefined ? { externalId: input.externalId } : {}), members, created: t, changed: t };
    commit({ ...file, groups: [...file.groups, group] }, [{ action: "scim-group-change", result: "ok", target: group.id, detail: "created" }]);
    return group;
  });
}

/** Replaces name, external id and members of a group. Nothing is written (and no line) when nothing changes. */
export function updateScimGroup(id: string, change: GroupInput | ((cur: ScimGroup) => GroupInput)): ScimGroup {
  return withAuthLock(() => {
    const file = pruneKeep(openLocked());
    const cur = file.groups.find((g) => g.id === id);
    if (!cur) return refuse("not-found", "no such group");
    // a function reads the group it changes here, under the lock: a patch never works from an older copy
    const input = typeof change === "function" ? change(cur) : change;
    if (file.groups.some((g) => g.id !== id && sameName(g.displayName, input.displayName))) return refuse("conflict", "this group name is in use");
    const members = membersOf(file, input, file.groups.filter((g) => g.id !== id));
    const before = new Set(cur.members);
    const after = new Set(members);
    const added = members.filter((m) => !before.has(m)).length;
    const removed = cur.members.filter((m) => !after.has(m)).length;
    const renamed = cur.displayName !== input.displayName;
    const { externalId: _old, ...rest } = cur;
    const next: ScimGroup = { ...rest, displayName: input.displayName, ...(input.externalId !== undefined ? { externalId: input.externalId } : {}), members, changed: now() };
    if (!renamed && !added && !removed && cur.externalId === input.externalId) return cur;
    const detail = [renamed ? "renamed" : "", added || removed ? `members +${added} -${removed}` : ""].filter(Boolean).join(", ") || "changed";
    commit({ ...file, groups: file.groups.map((g) => (g.id === id ? next : g)) }, [{ action: "scim-group-change", result: "ok", target: id, detail }]);
    return next;
  });
}

export function deleteScimGroup(id: string): void {
  withAuthLock(() => {
    const file = pruneKeep(openLocked());
    if (!file.groups.some((g) => g.id === id)) return refuse("not-found", "no such group");
    commit({ ...file, groups: file.groups.filter((g) => g.id !== id) }, [{ action: "scim-group-change", result: "ok", target: id, detail: "deleted" }]);
  });
}
