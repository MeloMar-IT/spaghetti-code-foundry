import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { removeCredentialsLocked } from "../credentials/store.js";
import { appendAuditLocked, prepareAuditBatchLocked, prepareAuditLocked, type AccountAuditEvent, type AuditEvent, type PreparedAudit } from "./audit.js";
import { COMMON_PASSWORDS } from "./common-passwords.js";
import { checkRefinements, removeRefinementsLocked } from "../refinement/store.js";
import { checkHelp, removeHelpLocked } from "../help/store.js";
import { checkAiAccountsFile, removeAiAssignmentLocked } from "./ai-accounts.js";
import { checkAppReposFile, removeAppReposLocked } from "./app-repos.js";
import { removeProgressLocked } from "../onboarding/progress-store.js";
import { removeLimitsLocked } from "./limits.js";
import { removeReposLocked, watchersRemovedDetail } from "./repos.js";
import { addSessionLocked, removeSessionsLocked, sessionId } from "./sessions.js";
import { WORKSPACE_ID_RE } from "../workspaces/list.js";
import { WORK_AUTHOR_ID_RE } from "../work-sources/contract.js";
import { settleRoleAuditsLocked } from "./role-pending.js";
import { ViewSchema, viewsFor, type View } from "./views.js";
import { markUndoneLocked, markedUndone } from "./users-downgrade-mark.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile, type StoreError } from "./store.js";
import { RESET_MAIL_BOOT, ResetMailNotKept, addResetMailLocked, dropResetMail, holdResetMail, otherResetMailsLocked, readResetMails, releaseResetMail, storeResetMailToken } from "./reset-mails.js";
import { passwordFingerprint, readResetLinks, writeResetLinks, type ResetLink } from "./reset-links.js";

export type UserErrorCode = "bad-name" | "bad-email" | "bad-password" | "email-taken" | "admin-exists" | "not-found" | "last-admin" | "bad-role" | "has-password" | "wrong-password" | "no-password" | "bad-limits" | "provider-account" | "service-account" | "name-taken" | "bad-answer" | "blocked" | "break-glass" | "changed" | "bad-jira-account" | "jira-account-taken" | "bad-linear-user" | "linear-user-taken";

/** A problem with what the caller asked for (not with the file). The message is safe to show. */
export class UserError extends Error {
  constructor(
    public code: UserErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UserError";
  }
}

/** Why a password or profile action is refused on a mirror account of the identity provider. */
export const PROVIDER_ACCOUNT = "this account signs in through the identity provider; change it there";
const noProvider = (u: { source?: "provider" }) => {
  if (u.source === "provider") throw new UserError("provider-account", PROVIDER_ACCOUNT);
};

/** Why a password, link, profile or view action is refused on a service account (an account for a program). */
export const SERVICE_ACCOUNT = "this is a service account; it has no password, link, view or break-glass mark";
const noService = (u: { kind?: "service" }) => {
  if (u.kind === "service") throw new UserError("service-account", SERVICE_ACCOUNT);
};

export const usersPath = () => join(dataHome(), "users.json");

// ---- password hash: scrypt$N=32768,r=8,p=3$<salt b64>$<key b64> -----------------------------------

const N = 32768;
const R = 8;
const P = 3;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const MAXMEM = 64 * 1024 * 1024; // Node's default of 32 MiB is too small for these parameters
const PARAMS = `N=${N},r=${R},p=${P}`;
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 200;

/** The salt and key of a hash in exactly our form, or undefined. Base64 must be canonical and padded. */
function parseHash(hash: string): { salt: Buffer; key: Buffer } | undefined {
  const parts = hash.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt" || parts[1] !== PARAMS) return undefined;
  const salt = Buffer.from(parts[2]!, "base64");
  const key = Buffer.from(parts[3]!, "base64");
  if (salt.length !== SALT_BYTES || key.length !== KEY_BYTES) return undefined;
  if (salt.toString("base64") !== parts[2] || key.toString("base64") !== parts[3]) return undefined;
  return { salt, key };
}

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, KEY_BYTES, { N, r: R, p: P, maxmem: MAXMEM }, (e, key) => (e ? reject(e) : resolve(key))),
  );

export function checkPassword(password: string): void {
  if (typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new UserError("bad-password", `the password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`);
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) throw new UserError("bad-password", "that password is too common; choose another");
}

export async function hashPassword(password: string): Promise<string> {
  checkPassword(password);
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt);
  return `scrypt$${PARAMS}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** False for a wrong password and for any stored string that is not a hash in our form. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const h = typeof stored === "string" ? parseHash(stored) : undefined;
  if (!h || typeof password !== "string") return false;
  try {
    return timingSafeEqual(await derive(password, h.salt), h.key);
  } catch {
    return false;
  }
}

// ---- the file --------------------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function checkName(input: string): string {
  const name = typeof input === "string" ? input.trim() : "";
  if (name.length < 1 || name.length > 100 || CONTROL.test(name)) {
    throw new UserError("bad-name", "the name must be 1 to 100 characters, without control characters");
  }
  return name;
}

/** The reserved e-mail domain of service accounts: no person may use it. */
export const SERVICE_EMAIL_DOMAIN = "service.invalid";

export function checkEmail(input: string): string {
  const email = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new UserError("bad-email", "that is not a valid e-mail address");
  if (email.endsWith(`@${SERVICE_EMAIL_DOMAIN}`)) throw new UserError("bad-email", "that e-mail domain is reserved");
  return email;
}

/** The name of a custom role (#1702). */
export const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** A role given to an account for one workspace or one repository (the id of its record). Several grants at one level add up (#1702). */
export const GrantSchema = z.union([
  z.object({ role: z.string().regex(ROLE_NAME_RE), workspace: z.string().regex(WORKSPACE_ID_RE) }).strict(),
  z.object({ role: z.string().regex(ROLE_NAME_RE), repo: z.uuid() }).strict(),
]);
export type Grant = z.infer<typeof GrantSchema>;

const UserSchema = z
  .object({
    id: z.uuid(),
    name: z.string().refine((s) => s === s.trim() && s.length >= 1 && s.length <= 100 && !CONTROL.test(s)),
    email: z.string().refine((s) => s === s.trim().toLowerCase() && s.length <= 254 && EMAIL_RE.test(s)),
    role: z.enum(["admin", "user"]),
    status: z.enum(["active", "blocked"]),
    /** Missing for an account that has not set its password yet (it cannot sign in). */
    passwordHash: z.string().refine((s) => parseHash(s) !== undefined).optional(),
    /** A one-time link to set the first password: `id` is the SHA-256 of the token. Never with a password (reset links are in reset-links.json, #1374). */
    passwordLink: z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), expires: z.iso.datetime() }).strict().optional(),
    created: z.iso.datetime(),
    lastSignIn: z.iso.datetime().nullable(),
    /** The id of a stop-work request the server has not handled yet. */
    stopWork: z.uuid().optional(),
    /** The view the account chose; missing means the default of its role. */
    view: ViewSchema.optional(),
    /** "provider": a mirror of an account of the identity provider (#833). It has no password. */
    source: z.literal("provider").optional(),
    /** The one workspace of a provider account. */
    workspace: z.string().regex(WORKSPACE_ID_RE).optional(),
    /** The one local admin that may sign in with a password while an identity provider is active; set only by `scf user break-glass`. */
    breakGlass: z.literal(true).optional(),
    /** "service": an account for a program. It has no password and signs in with a bearer token (#866). */
    kind: z.literal("service").optional(),
    /** Only a service: the rule keys (`GET runs`) of the routes it may call. */
    scope: z.array(z.string().min(1).max(210)).max(200).optional(),
    /** Only a service: `id` is the SHA-256 of the token. `used` is the time of the last request; `revoked` is set when an admin revokes it (the hash stays so a refused request can still name the account). */
    token: z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), created: z.iso.datetime(), used: z.iso.datetime().optional(), revoked: z.iso.datetime().optional() }).strict().optional(),
    /** Only a service: the id of the person whose work it sees and answers (#876). Written only when set. */
    actsFor: z.uuid().optional(),
    /** Only a person: the answer to "may the metrics of my runs be shared?" (#887). Missing means not asked yet. */
    metricsSharing: z.object({ answer: z.enum(["yes", "no"]), changed: z.iso.datetime() }).strict().optional(),
    /** Only a person who is not an admin: roles for one workspace or repository (#1702). They only narrow what `role` gives. Missing means none. An older version rejects this field: `scf user downgrade` (users-downgrade.ts) takes it out. */
    grants: z.array(GrantSchema).max(20).optional(),
    /** Only a provider account whose access comes from identity provider groups (#1705): the workspaces those groups give. Its `grants` are the ones from the groups. */
    groupAccess: z.object({ workspaces: z.array(z.string().regex(WORKSPACE_ID_RE)).max(20) }).strict().optional(),
    /** Only with `groupAccess`: the grants an admin set by hand before the groups took over. Inactive while the groups decide; restored into `grants` when they stop. */
    handGrants: z.array(GrantSchema).max(20).optional(),
    /**
     * Only a provider account: the `grant-change` lines of its group changes that are not written yet (#1847). They are saved in the
     * same write as the grants, so the change and its evidence cannot part; an entry is removed when its line is written. An older
     * version rejects this field: `scf user downgrade` refuses while a line is owed. The list has no limit: a limit would drop
     * evidence or refuse a change that takes access away. `logFile` and `logAt`: where in the log to look for the line (audit-tail.ts).
     */
    owedAudit: z
      .array(z.object({ time: z.iso.datetime(), detail: z.string().min(1).max(2000), logFile: z.string().min(1).max(100), logAt: z.number().int().nonnegative() }).strict())
      .optional(),
    /** Only a person: the Jira account id an admin mapped to it (#1947). Written only when set. */
    jiraAccountId: z.string().regex(WORK_AUTHOR_ID_RE).optional(),
    /** Only a person: the Linear user id an admin mapped to it (#2100). Written only when set. */
    linearUserId: z.string().regex(WORK_AUTHOR_ID_RE).optional(),
    /**
     * Only a provider account the company directory changed through SCIM (#1709). `change`: the id of its latest change, so a cut-off
     * change is known to have reached this file or not. `blocked`: the directory made the block that stands now; every other change of
     * the status removes it in the same write.
     */
    scim: z.object({ change: z.uuid(), blocked: z.literal(true).optional() }).strict().optional(),
  })
  .strict();

/**
 * Why a record is not a valid account of its kind, or undefined. A service has the role user, no password, link, provider
 * source, workspace, break-glass mark or view, a scope, and the reserved e-mail of its id. A person has no scope or token.
 */
export function accountProblem(u: z.infer<typeof UserSchema>): string | undefined {
  if (u.kind === "service") {
    if (u.role !== "user") return "service with a role";
    if (u.passwordHash !== undefined || u.passwordLink || u.source !== undefined || u.workspace !== undefined || u.breakGlass || u.view !== undefined || u.metricsSharing !== undefined || u.grants !== undefined || u.groupAccess !== undefined || u.handGrants !== undefined || u.jiraAccountId !== undefined || u.linearUserId !== undefined) return "service with person fields";
    if (u.scope === undefined) return "service without scope";
    if (u.email !== `${u.id}@${SERVICE_EMAIL_DOMAIN}`) return "service with a wrong e-mail";
    return undefined;
  }
  return u.scope !== undefined || u.token !== undefined || u.actsFor !== undefined ? "person with service fields" : undefined;
}

const FileSchema = z
  .object({
    version: z.literal(1),
    users: z.array(UserSchema),
    /** The audit line a Jira mapping change still owes (#1947; see setJiraAccount). Missing means none. */
    pendingJiraAudit: z.object({ by: z.union([z.literal("cli"), z.uuid()]), time: z.iso.datetime(), userId: z.uuid() }).strict().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    const emails = new Set<string>();
    const links = new Set<string>();
    const jira = new Set<string>();
    const linear = new Set<string>();
    let marks = 0;
    f.users.forEach((u, i) => {
      if (u.breakGlass && u.source === "provider") ctx.addIssue({ code: "custom", message: "break-glass on provider", path: ["users", i, "breakGlass"] });
      if (u.breakGlass && ++marks > 1) ctx.addIssue({ code: "custom", message: "second break-glass", path: ["users", i, "breakGlass"] });
      if (u.passwordHash !== undefined && u.passwordLink) ctx.addIssue({ code: "custom", message: "hash and link", path: ["users", i, "passwordLink"] });
      if (u.source === "provider" && (u.passwordHash !== undefined || u.passwordLink)) ctx.addIssue({ code: "custom", message: "provider with password", path: ["users", i, "source"] });
      if (u.workspace !== undefined && u.source !== "provider") ctx.addIssue({ code: "custom", message: "workspace without provider", path: ["users", i, "workspace"] });
      if ((u.groupAccess !== undefined || u.handGrants !== undefined) && u.source !== "provider") ctx.addIssue({ code: "custom", message: "group access without provider", path: ["users", i, "groupAccess"] });
      if (u.scim !== undefined && u.source !== "provider") ctx.addIssue({ code: "custom", message: "scim without provider", path: ["users", i, "scim"] });
      if (u.handGrants !== undefined && u.groupAccess === undefined) ctx.addIssue({ code: "custom", message: "hand grants without group access", path: ["users", i, "handGrants"] });
      if (u.passwordLink) {
        if (links.has(u.passwordLink.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "passwordLink", "id"] });
        links.add(u.passwordLink.id);
      }
      if (u.jiraAccountId !== undefined) {
        if (jira.has(u.jiraAccountId)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "jiraAccountId"] });
        jira.add(u.jiraAccountId);
      }
      if (u.linearUserId !== undefined) {
        if (linear.has(u.linearUserId)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "linearUserId"] });
        linear.add(u.linearUserId);
      }
      const problem = accountProblem(u);
      if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["users", i, "kind"] });
      if (ids.has(u.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "id"] });
      if (emails.has(u.email)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "email"] });
      ids.add(u.id);
      emails.add(u.email);
    });
  });

export type User = z.infer<typeof UserSchema>;
/** The account fields that only newer versions know (grants, group access, hand grants, SCIM state, Jira account); see users-downgrade.ts. */
export const NewerAccountFieldsSchema = UserSchema.pick({ grants: true, groupAccess: true, handGrants: true, owedAudit: true, scim: true, jiraAccountId: true, linearUserId: true });
/** Every key of an account record. */
export const ACCOUNT_FIELDS: readonly string[] = Object.keys(UserSchema.shape);
/** Why `file` is not a valid users.json, or undefined. */
export function usersFileProblem(file: unknown): string | undefined {
  const r = FileSchema.safeParse(file);
  return r.success ? undefined : (r.error.issues[0]?.message ?? "not valid");
}
export type PublicUser = Omit<User, "passwordHash" | "passwordLink" | "token" | "owedAudit" | "scim">;
export type UsersFile = z.infer<typeof FileSchema>;

const read = (): UsersFile => readJsonFile(usersPath(), FileSchema, { version: 1, users: [] });
export const readUsersFile = read;
/** The sidecar of `scf user downgrade` (users-downgrade.ts): present while users.json is prepared for an older version. */
export const usersDowngradePath = (): string => join(dataHome(), "users-downgrade.json");

/**
 * True for an account that holds a newer field that gives or narrows access, or the SCIM state of the directory (not only a Jira
 * account id, which changes no access).
 */
export const holdsAccessFields = (u: Pick<User, "grants" | "groupAccess" | "handGrants" | "owedAudit" | "scim">): boolean =>
  u.grants !== undefined || u.groupAccess !== undefined || u.handGrants !== undefined || u.owedAudit !== undefined || u.scim !== undefined;

/** True for an account that holds a field the older version does not know (grants, group access, hand grants, owed audit lines, SCIM state, Jira account). */
export const holdsNewerFields = (u: User): boolean => holdsAccessFields(u) || u.jiraAccountId !== undefined || u.linearUserId !== undefined;

/** True when the file holds data the older version rejects: an account with a newer field, or a pending Jira audit line. */
export const holdsNewerData = (file: Pick<UsersFile, "users" | "pendingJiraAudit">): boolean =>
  file.users.some(holdsNewerFields) || file.pendingJiraAudit !== undefined;

/**
 * The `committed` flag and the `prepared` time of the sidecar. An unreadable sidecar counts as not committed (the safe side:
 * writes are refused); `prepared` is set only when it is a string.
 */
function sidecarHead(): { committed: boolean; prepared?: string } {
  try {
    const raw = JSON.parse(readFileSync(usersDowngradePath(), "utf8")) as { committed?: unknown; prepared?: unknown };
    return { committed: raw.committed === true, ...(typeof raw.prepared === "string" ? { prepared: raw.prepared } : {}) };
  } catch {
    return { committed: false };
  }
}

/**
 * True when an undo of the prepared downgrade has put fields back (#2060): its mark exists, or (a sidecar from before the mark)
 * users.json holds newer data. Read-only. False without a committed sidecar.
 */
export function downgradeUndone(current?: UsersFile): boolean {
  const head = sidecarHead();
  if (!head.committed || !head.prepared) return false;
  return markedUndone(head.prepared) || holdsNewerData(current ?? read());
}

/**
 * The compatibility mode of a prepared downgrade (#1958). It is on while a sidecar exists and either it is not committed (an undo
 * stopped before its committed save), or no undo has put fields back yet. That is recorded in users-downgrade-undone.json (#2060),
 * so removing the last newer field later does not turn the mode on again. Only inside withAuthLock.
 */
export function downgradeCompatLocked(current?: UsersFile): boolean {
  if (!existsSync(usersDowngradePath())) return false;
  const head = sidecarHead();
  if (!head.committed || !head.prepared) return true;
  if (markedUndone(head.prepared)) return false;
  if (!holdsNewerData(current ?? read())) return true;
  // a sidecar from before #2060: newer data next to a committed sidecar can only come from an undo, so make that permanent now
  markUndoneLocked(head.prepared);
  return false;
}

/**
 * Writes users.json. Only inside withAuthLock. While the compatibility mode is on, no account may hold a newer field: the older
 * version would then reject the whole file. While an undo is unfinished, no other writer may change accounts that it restored
 * (a retried undo would otherwise restore a grant removed in between). `downgradeUndo` is the undo writer; `downgradePrepare`
 * is the prepare writer, which strips the fields and so may run while the file still holds them.
 */
export function writeUsersFileLocked(file: UsersFile, opts: { downgradeUndo?: boolean; downgradePrepare?: boolean } = {}): void {
  if (!opts.downgradeUndo && existsSync(usersDowngradePath())) {
    const current = read();
    if (!opts.downgradePrepare && holdsNewerData(current) && !sidecarHead().committed) {
      throw new Error("users.json has fields put back by an unfinished scf user downgrade-undo: run scf user downgrade-undo first");
    }
    // evaluated before the check of the new file, so a write that removes the last newer field still saves the mark first
    const compat = downgradeCompatLocked(current);
    if (holdsNewerData(file) && compat) {
      throw new Error("users.json is prepared for an older version: grants and group access cannot be written until scf user downgrade-undo has run");
    }
  }
  writeJsonFile(usersPath(), file);
}

export function listUsers(): User[] {
  return read().users;
}

export const getUser = (id: string): User | undefined => listUsers().find((u) => u.id === id);

export const findUserByEmail = (email: string): User | undefined => {
  const e = String(email).trim().toLowerCase();
  return listUsers().find((u) => u.email === e);
};

/** True when any local admin exists, blocked or not. Mirror accounts of an identity provider do not count. */
export const hasAdmin = (): boolean => listUsers().some((u) => u.role === "admin" && u.source !== "provider");

/** The admin account that was created first, blocked or not. Undefined when there is none. */
export const firstAdmin = (): User | undefined =>
  listUsers().filter((u) => u.role === "admin").sort((a, b) => Date.parse(a.created) - Date.parse(b.created))[0];

/** The one rule for the break-glass account: marked, local, an active admin with a password. Anything else does not count. */
export const isBreakGlass = (u: User): boolean =>
  u.breakGlass === true && u.source !== "provider" && u.role === "admin" && u.status === "active" && u.passwordHash !== undefined;

export function publicUser(u: User): PublicUser {
  const { passwordHash: _hash, passwordLink: _link, token: _token, owedAudit: _owed, scim: _scim, ...rest } = u;
  return rest;
}

export interface NewUser {
  name: string;
  email: string;
  password: string;
  role?: "admin" | "user";
  view?: View;
}

/** Hashes first (slow), then checks and writes under the lock. */
export async function createUser(input: NewUser, opts: { onlyIfNoAdmin?: boolean; by?: string; bySelf?: boolean } = {}): Promise<User> {
  const name = checkName(input.name);
  const email = checkEmail(input.email);
  if (input.view !== undefined && !viewsFor(input.role ?? "user").includes(input.view)) throw new UserError("bad-role", "this view is not open to this role");
  const passwordHash = await hashPassword(input.password);
  const user: User = {
    id: randomUUID(),
    name,
    email,
    role: input.role ?? "user",
    status: "active",
    passwordHash,
    created: new Date().toISOString(),
    lastSignIn: null,
    ...(input.view !== undefined ? { view: input.view } : {}),
  };
  return withAuthLock(() => {
    const file = read();
    if (opts.onlyIfNoAdmin && file.users.some((u) => u.role === "admin" && u.source !== "provider")) throw new UserError("admin-exists", "an admin account exists already");
    if (file.users.some((u) => u.email === email)) throw new UserError("email-taken", "an account with that e-mail exists already");
    audited(opts.bySelf ? user.id : opts.by, { action: "create", userId: user.id }, () => writeJsonFile(usersPath(), { ...file, users: [...file.users, user] }));
    return user;
  });
}

/** `by`: who did it ("cli" or an account id). When given, the change goes to the audit log. */
export interface ChangeOptions {
  by?: string;
}

export interface UserChanges {
  name?: string;
  email?: string;
  role?: "admin" | "user";
}

const LAST_ADMIN = "this is the only admin that is not blocked; make another admin first";
// An admin that has no password yet cannot sign in, so it does not count as another admin.
const isLastAdmin = (users: User[], u: User) =>
  u.source !== "provider" &&
  u.role === "admin" &&
  u.status === "active" &&
  !users.some((o) => o.id !== u.id && o.role === "admin" && o.status === "active" && o.passwordHash !== undefined);
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
type Audited = DistributiveOmit<AccountAuditEvent, "userId">;

/** Runs `mutate`; with `by` and an event, opens the audit log first and adds the line after. */
function audited<T>(by: string | undefined, event: AuditEvent | undefined, mutate: () => T): T {
  if (by === undefined || !event) return mutate();
  const log = prepareAuditLocked(by, event);
  try {
    const r = mutate();
    log.write();
    return r;
  } finally {
    log.close();
  }
}

function change(
  id: string,
  apply: (u: User, all: User[]) => { next: User; event?: Audited } | undefined,
  opts: { endSessions?: boolean; keepSession?: string; by?: string } = {},
): User {
  return withAuthLock(() => {
    const file = read();
    const i = file.users.findIndex((u) => u.id === id);
    if (i < 0) throw new UserError("not-found", "no such account");
    const current = file.users[i]!;
    const r = apply(current, file.users);
    if (!r) return current;
    if (accountProblem(r.next)) throw new UserError("service-account", SERVICE_ACCOUNT);
    const event = r.event && ({ ...r.event, userId: id } as AccountAuditEvent);
    return audited(opts.by, event, () => {
      // sessions first: if the user file cannot be written, the account is only signed out too early
      if (opts.endSessions) removeSessionsLocked((s) => s.userId === id && s.id !== opts.keepSession);
      writeJsonFile(usersPath(), { ...file, users: file.users.map((u, j) => (j === i ? r.next : u)) });
      return r.next;
    });
  });
}

/** The account chooses its own view. Nothing is audited: it is a display preference. */
export function setView(id: string, view: View): User {
  return change(id, (u) => {
    noService(u);
    if (!viewsFor(u.role).includes(view)) throw new UserError("bad-role", "this view is not open to your role");
    return u.view === view ? undefined : { next: { ...u, view } };
  });
}

// ---- Jira accounts (#1947) -------------------------------------------------------------------------

/** `null` passes; a Jira account id is returned; anything else is a `bad-jira-account` error. */
export function checkJiraAccountId(input: unknown): string | null {
  if (input === null) return null;
  if (typeof input === "string" && WORK_AUTHOR_ID_RE.test(input)) return input;
  throw new UserError("bad-jira-account", "the Jira account id must be 1 to 128 letters, digits, colons, dashes or underscores");
}

/**
 * Maps a Jira account id to a person account, or removes the mapping (`null`). One id belongs to one account. The same
 * value writes nothing (`changed: false`). A real change is one `edit` line (with `by`); the line never holds the id.
 *
 * The owed line is saved in the same write as the mapping (`pendingJiraAudit`) and removed once it is in the log. A stop or
 * a failed append in between leaves it there; the next call and the start of the server write it. A stop between the line
 * and the removal writes the line twice (with the same time), never zero times.
 */
export function setJiraAccount(id: string, accountId: string | null, opts?: ChangeOptions): { user: User; changed: boolean } {
  return setMapping("jiraAccountId", id, checkJiraAccountId(accountId), {
    changedText: "users.json is prepared for an older version: Jira accounts cannot be changed until scf user downgrade-undo has put the saved fields back",
    taken: "jira-account-taken",
    takenText: "this Jira account is mapped to another account",
  }, opts);
}

/** The shared body of setJiraAccount and setLinearUser (the crash-safe order is described at setJiraAccount). */
function setMapping(
  field: "jiraAccountId" | "linearUserId",
  id: string,
  wanted: string | null,
  words: { changedText: string; taken: UserErrorCode; takenText: string },
  opts?: ChangeOptions,
): { user: User; changed: boolean } {
  const by = opts?.by;
  return withAuthLock(() => {
    // An older version rejects this field and the owed mark: nothing is written while users.json is prepared for it.
    if (downgradeCompatLocked()) throw new UserError("changed", words.changedText);
    const file = settleJiraAuditLocked();
    const u = file.users.find((o) => o.id === id);
    if (!u) throw new UserError("not-found", "no such account");
    noService(u);
    if (wanted !== null && file.users.some((o) => o.id !== id && o[field] === wanted)) throw new UserError(words.taken, words.takenText);
    if (u[field] === (wanted ?? undefined)) return { user: u, changed: false };
    const { [field]: _old, ...rest } = u;
    const user: User = wanted === null ? rest : { ...rest, [field]: wanted };
    const next: UsersFile = { ...file, users: file.users.map((o) => (o.id === id ? user : o)) };
    if (by === undefined) {
      writeUsersFileLocked(next);
      return { user, changed: true };
    }
    const time = new Date().toISOString();
    const log = prepareAuditBatchLocked(by, [{ action: "edit", userId: id }], time); // a log that cannot be opened stops the change
    try {
      writeUsersFileLocked({ ...next, pendingJiraAudit: { by, time, userId: id } });
      log.write();
    } finally {
      log.close();
    }
    try {
      writeUsersFileLocked(next);
    } catch {
      // the change and its line are both written; the mark left here only writes the line again later
    }
    return { user, changed: true };
  });
}

/** Writes the audit line an earlier mapping change still owes, and returns the file without it. Throws when it cannot. Only inside withAuthLock. */
export function settleJiraAuditLocked(): UsersFile {
  const { pendingJiraAudit: owed, ...file } = read();
  if (!owed) return file;
  const log = prepareAuditBatchLocked(owed.by, [{ action: "edit", userId: owed.userId }], owed.time);
  try {
    log.write();
  } finally {
    log.close();
  }
  writeUsersFileLocked(file);
  return file;
}

/** Writes an owed audit line at the start of the server. Takes the lock itself, only when a line is owed. Never throws. */
export function replayJiraAccountAudit(log?: (message: string) => void): void {
  try {
    if (read().pendingJiraAudit) withAuthLock(() => settleJiraAuditLocked());
  } catch {
    log?.("jira accounts: a pending audit line cannot be written");
  }
}

/** The person account a Jira account id is mapped to; undefined for no mapping or a value that is not an id. */
export function userByJiraAccount(accountId: string): User | undefined {
  if (typeof accountId !== "string" || !WORK_AUTHOR_ID_RE.test(accountId)) return undefined;
  return listUsers().find((u) => u.kind !== "service" && u.jiraAccountId === accountId);
}

/** The accounts that have a Jira account id, in file order. */
export function listJiraAccounts(): { id: string; name: string; accountId: string }[] {
  const out: { id: string; name: string; accountId: string }[] = [];
  for (const u of listUsers()) if (u.jiraAccountId !== undefined) out.push({ id: u.id, name: u.name, accountId: u.jiraAccountId });
  return out;
}

// ---- Linear users (#2100) --------------------------------------------------------------------------

/** `null` passes; a Linear user id is returned; anything else is a `bad-linear-user` error. */
export function checkLinearUserId(input: unknown): string | null {
  if (input === null) return null;
  if (typeof input === "string" && WORK_AUTHOR_ID_RE.test(input)) return input;
  throw new UserError("bad-linear-user", "the Linear user id must be 1 to 128 letters, digits, colons, dashes or underscores");
}

/** Maps a Linear user id to a person account, or removes it (`null`). Works like setJiraAccount (one id, one account; the audit line never holds the id). */
export function setLinearUser(id: string, linearUserId: string | null, opts?: ChangeOptions): { user: User; changed: boolean } {
  return setMapping("linearUserId", id, checkLinearUserId(linearUserId), {
    changedText: "users.json is prepared for an older version: Linear users cannot be changed until scf user downgrade-undo has put the saved fields back",
    taken: "linear-user-taken",
    takenText: "this Linear user is mapped to another account",
  }, opts);
}

/** The person account a Linear user id is mapped to; undefined for no mapping or a value that is not an id. */
export function userByLinearUser(linearUserId: string): User | undefined {
  if (typeof linearUserId !== "string" || !WORK_AUTHOR_ID_RE.test(linearUserId)) return undefined;
  return listUsers().find((u) => u.kind !== "service" && u.linearUserId === linearUserId);
}

/** The accounts that have a Linear user id, in file order. */
export function listLinearUsers(): { id: string; name: string; linearUserId: string }[] {
  const out: { id: string; name: string; linearUserId: string }[] = [];
  for (const u of listUsers()) if (u.linearUserId !== undefined) out.push({ id: u.id, name: u.name, linearUserId: u.linearUserId });
  return out;
}

// ---- shared metrics (#887) -------------------------------------------------------------------------

export type SharingAnswer = "unasked" | "yes" | "no";
/** The audit target of a change of a sharing answer. */
export const SHARING_TARGET = "metrics-sharing";
/** The sharing answer of an account; a service account is never asked. */
export const sharingAnswer = (u: User): SharingAnswer => (u.kind === "service" ? "unasked" : (u.metricsSharing?.answer ?? "unasked"));

/**
 * Stores the account's own sharing answer. The same answer again writes nothing. A change opens the audit log first
 * (a log that cannot be written stops it) and adds one `settings-change` line by the account itself.
 */
export function setMetricsSharing(id: string, answer: "yes" | "no", now = new Date()): User {
  if (answer !== "yes" && answer !== "no") throw new UserError("bad-answer", 'the answer must be "yes" or "no"');
  return withAuthLock(() => {
    const file = read();
    const i = file.users.findIndex((u) => u.id === id);
    if (i < 0) throw new UserError("not-found", "no such account");
    const u = file.users[i]!;
    noService(u);
    const old = sharingAnswer(u);
    if (old === answer) return u;
    const next: User = { ...u, metricsSharing: { answer, changed: now.toISOString() } };
    return audited(id, { action: "settings-change", result: "ok", target: SHARING_TARGET, detail: `${old} -> ${answer}` }, () => {
      writeJsonFile(usersPath(), { ...file, users: file.users.map((o, j) => (j === i ? next : o)) });
      return next;
    });
  });
}

export async function setPassword(id: string, password: string, opts: ChangeOptions = {}): Promise<User> {
  const passwordHash = await hashPassword(password);
  return change(
    id,
    (u) => {
      noService(u);
      noProvider(u);
      const { passwordLink: _link, ...rest } = u;
      return { next: { ...rest, passwordHash }, event: { action: "password" } };
    },
    { endSessions: true, by: opts.by },
  );
}

/**
 * Changes the password of the signed-in account. The current password must fit (one scrypt), the new one is hashed
 * before the lock, and the stored hash is compared again under the lock. The session `keepSession` stays; the others end.
 */
export async function changePassword(id: string, current: string, password: string, opts: ChangeOptions & { keepSession?: string } = {}): Promise<User> {
  checkPassword(password);
  const u = getUser(id);
  if (!u) throw new UserError("not-found", "no such account");
  noService(u);
  noProvider(u);
  const stored = u.passwordHash;
  const fits = typeof current === "string" && current.length <= PASSWORD_MAX;
  const ok = stored !== undefined && fits && (await verifyPassword(current, stored));
  if (!ok) throw new UserError("wrong-password", "the current password is wrong");
  const passwordHash = await hashPassword(password);
  return change(
    id,
    (cur) => {
      noProvider(cur);
      if (cur.passwordHash !== stored) throw new UserError("wrong-password", "the current password is wrong");
      const { passwordLink: _link, ...rest } = cur;
      return { next: { ...rest, passwordHash }, event: { action: "password" } };
    },
    { endSessions: true, keepSession: opts.keepSession, by: opts.by ?? id },
  );
}

// ---- set-password link -----------------------------------------------------------------------------

export const LINK_TTL_MS = 24 * 60 * 60 * 1000;
const LINK_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface LinkResult {
  user: PublicUser;
  /** The one-time token. Only the SHA-256 of it is stored. */
  token: string;
  /** When the link ends (ISO time). */
  expires: string;
  /** With `mailPending`: false when the token could not be kept for a restart. */
  mailKept?: boolean;
  /** With `mailPending`: a record that was to be removed is still there. */
  recordsLeft?: boolean;
}

/** Errors of `newPasswordLink` after which a record of a reset mail is left for a later pass. */
const recordLeft = new WeakSet<object>();
export const leftResetRecord = (e: unknown): boolean => e instanceof Error && recordLeft.has(e);

/** The reset link `linkId` of this account, while it is live: see reset-links.ts (#1374). */
function liveResetLink(u: User, links: ResetLink[], linkId: string, now: number): ResetLink | undefined {
  if (u.passwordHash === undefined || u.breakGlass === true || u.status !== "active") return undefined;
  const fingerprint = passwordFingerprint(u.passwordHash);
  return links.find((l) => l.userId === u.id && l.id === linkId && Date.parse(l.expires) > now && l.email === u.email && l.passwordFingerprint === fingerprint);
}

/** The address a reset link may still be mailed to; undefined when the link is no longer live. Takes no lock. */
export function liveResetEmail(userId: string, linkId: string, now = Date.now()): string | undefined {
  const u = read().users.find((o) => o.id === userId);
  // only a local account of a person gets reset mail
  if (!u || u.kind === "service" || u.source === "provider") return undefined;
  return liveResetLink(u, readResetLinks(), linkId, now)?.email;
}

function makeLink(now = Date.now()): { token: string; link: { id: string; expires: string } } {
  const token = randomBytes(32).toString("base64url");
  return { token, link: { id: sessionId(token), expires: new Date(now + LINK_TTL_MS).toISOString() } };
}

/** Creates an account without a password and a one-time link to set it. */
export async function createUserWithLink(input: { name: string; email: string; role?: "admin" | "user"; view?: View }, opts: ChangeOptions = {}): Promise<LinkResult> {
  const name = checkName(input.name);
  const email = checkEmail(input.email);
  const role = input.role ?? "user";
  if (role !== "admin" && role !== "user") throw new UserError("bad-role", "the role must be admin or user");
  if (input.view !== undefined && !viewsFor(role).includes(input.view)) throw new UserError("bad-role", "this view is not open to this role");
  const { token, link } = makeLink();
  const user: User = {
    id: randomUUID(),
    name,
    email,
    role,
    ...(input.view !== undefined ? { view: input.view } : {}),
    status: "active",
    passwordLink: link,
    created: new Date().toISOString(),
    lastSignIn: null,
  };
  return withAuthLock(() => {
    const file = read();
    if (file.users.some((u) => u.email === email)) throw new UserError("email-taken", "an account with that e-mail exists already");
    audited(opts.by, { action: "create", userId: user.id }, () => writeJsonFile(usersPath(), { ...file, users: [...file.users, user] }));
    return { user: publicUser(user), token, expires: link.expires };
  });
}

/** Removes the stored reset links of an account. Best effort, only inside withAuthLock: never throws (a link left behind is dead anyway). */
function dropResetLinksLocked(userId: string, stored?: ResetLink[]): void {
  try {
    writeResetLinks((stored ?? readResetLinks()).filter((l) => l.userId !== userId));
  } catch {
    // the file could not be read or written; see reset-links.ts for why a leftover entry cannot be used
  }
}

type LinkOptions = ChangeOptions & {
  keepPassword?: boolean;
  expectEmail?: string;
  /** Keep a record and the token until the mail has an outcome. The caller releases the hold (`releaseResetMail`). */
  mailPending?: boolean;
  /** With `mailPending`: an auth lock that cannot be released is told here, and the work goes on. */
  onUnlockFailed?: (e: StoreError) => void;
};

/** The account a reset link may be made for. Only inside withAuthLock. */
function checkResetTarget(id: string, expectEmail: string | undefined): User & { passwordHash: string } {
  const u = read().users.find((o) => o.id === id);
  if (!u) throw new UserError("not-found", "no such account");
  noService(u);
  noProvider(u);
  if (u.status !== "active") throw new UserError("blocked", "this account is blocked");
  const { passwordHash } = u;
  if (passwordHash === undefined) throw new UserError("no-password", "this account has no password; make a new link instead");
  if (u.breakGlass) throw new UserError("break-glass", "the break-glass account is reset by an admin or the command line");
  if (expectEmail !== undefined && u.email !== expectEmail) throw new UserError("changed", "the account changed");
  return { ...u, passwordHash };
}

/** Stores the reset link in place of every other link of the account. Only inside withAuthLock. */
function writeResetLinkLocked(u: User & { passwordHash: string }, link: { id: string; expires: string }, by: string | undefined, written: () => void): void {
  const now = Date.now();
  const others = readResetLinks().filter((l) => l.userId !== u.id && Date.parse(l.expires) > now);
  const entry: ResetLink = { userId: u.id, id: link.id, expires: link.expires, email: u.email, passwordFingerprint: passwordFingerprint(u.passwordHash) };
  audited(by, { action: "link", userId: u.id }, () => {
    writeResetLinks([...others, entry]);
    written();
  });
}

/**
 * A reset link whose mail survives a restart (#1427, #1623). Three steps, so the slow secret store is never called under
 * the lock: the record, then the token, then the link. A link or a pending mail of the account is only replaced when
 * the new token is kept.
 */
async function newMailedResetLink(id: string, opts: LinkOptions, token: string, link: { id: string; expires: string }): Promise<LinkResult> {
  const unlockFailed = opts.onUnlockFailed ?? (() => {});
  holdResetMail(link.id);
  let recorded = false;
  let committed = false;
  let takenByOther = false;
  let expired: string[] = [];
  try {
    withAuthLock(
      () => {
        checkResetTarget(id, opts.expectEmail);
        expired = addResetMailLocked(id, link.id);
        recorded = true;
      },
      undefined,
      unlockFailed,
    );
    const stored = await storeResetMailToken(link.id, token);
    const done = withAuthLock(
      () => {
        const u = checkResetTarget(id, opts.expectEmail);
        const records = readResetMails();
        const own = records.find((m) => m.linkId === link.id);
        takenByOther = own !== undefined && own.boot !== RESET_MAIL_BOOT;
        const kept = stored && own !== undefined && !takenByOther;
        if (!kept) {
          const now = Date.now();
          const links = readResetLinks();
          const replaces = links.some((l) => liveResetLink(u, links, l.id, now) !== undefined) || records.some((m) => m.userId === id && m.linkId !== link.id);
          if (replaces) throw new ResetMailNotKept();
        }
        writeResetLinkLocked(u, link, opts.by, () => {
          committed = true;
        });
        let replaced: string[] = [];
        try {
          replaced = otherResetMailsLocked(id, link.id);
        } catch {
          // a record left behind points at a dead link and is never sent
        }
        return { user: publicUser(u), kept, replaced };
      },
      undefined,
      unlockFailed,
    );
    let recordsLeft = false;
    const drop = new Set([...expired, ...done.replaced, ...(done.kept || takenByOther ? [] : [link.id])]);
    for (const old of drop) if (!(await dropResetMail(old))) recordsLeft = true;
    return { user: done.user, token, expires: link.expires, mailKept: done.kept, ...(recordsLeft ? { recordsLeft } : {}) };
  } catch (e) {
    // once the link is stored, its record and token stay, so the mail can still be sent
    let left = committed;
    const unused = [...expired, ...(committed || takenByOther || !recorded ? [] : [link.id])];
    for (const old of unused) if (!(await dropResetMail(old))) left = true;
    if (left && e instanceof Error) recordLeft.add(e);
    releaseResetMail(link.id);
    throw e;
  }
}

/** Replaces the link of an account that has no password. The old link is dead. */
export async function newPasswordLink(id: string, opts: LinkOptions = {}): Promise<LinkResult> {
  const { token, link } = makeLink();
  if (opts.keepPassword) {
    // A reset link (#1374): the password and the sessions stay until the link is used. Every check runs under the lock.
    if (opts.mailPending) return newMailedResetLink(id, opts, token, link);
    return withAuthLock(() => {
      const u = checkResetTarget(id, opts.expectEmail);
      writeResetLinkLocked(u, link, opts.by, () => {});
      return { user: publicUser(u), token, expires: link.expires };
    });
  }
  const user = change(
    id,
    (u) => {
      noService(u);
      noProvider(u);
      if (u.passwordHash !== undefined) throw new UserError("has-password", "this account has a password already");
      const { breakGlass: _bg, ...rest } = u;
      return { next: { ...rest, passwordLink: link }, event: { action: "link" } };
    },
    { endSessions: true, by: opts.by },
  );
  return { user: publicUser(user), token, expires: link.expires };
}

/**
 * Takes the password away, ends all sessions of the account and stores a new one-time link. The last admin that can
 * sign in cannot be reset. Order: sessions, then the user file, then the audit line.
 */
export async function resetPassword(id: string, opts: ChangeOptions = {}): Promise<LinkResult> {
  const { token, link } = makeLink();
  const user = change(
    id,
    (u, all) => {
      noService(u);
      noProvider(u);
      if (u.passwordHash === undefined) throw new UserError("no-password", "this account has no password; make a new link instead");
      if (isLastAdmin(all, u)) throw new UserError("last-admin", LAST_ADMIN);
      const { passwordHash: _hash, breakGlass: _bg, ...rest } = u;
      return { next: { ...rest, passwordLink: link }, event: { action: "reset" } };
    },
    { endSessions: true, by: opts.by },
  );
  return { user: publicUser(user), token, expires: link.expires };
}

/**
 * Sets the first password with a link. Undefined for any link that is not live (malformed, unknown, used, expired,
 * replaced, or the account is blocked or gone); a bad password with a live link rejects. No session is started.
 */
export async function redeemPasswordLink(token: string, password: string, now = Date.now()): Promise<PublicUser | undefined> {
  if (typeof token !== "string" || !LINK_TOKEN_RE.test(token)) return undefined;
  const linkId = sessionId(token);
  const invite = (u: User) => u.passwordLink?.id === linkId && Date.parse(u.passwordLink.expires) > now && u.status === "active";
  // A reset link (#1374) is live only for the account it was mailed for, unchanged since: see reset-links.ts.
  const resetOf = (u: User, links: ResetLink[]) => liveResetLink(u, links, linkId, now);
  const listed = listUsers();
  const pending = readResetLinks();
  if (!listed.some(invite) && !listed.some((u) => resetOf(u, pending) !== undefined)) return undefined;
  const passwordHash = await hashPassword(password);
  return withAuthLock(() => {
    const file = read();
    const links = readResetLinks();
    const i = file.users.findIndex(invite);
    const j = i >= 0 ? -1 : file.users.findIndex((u) => resetOf(u, links) !== undefined);
    const k = i >= 0 ? i : j;
    if (k < 0) return undefined;
    const current = file.users[k]!;
    const { passwordLink: _link, ...rest } = current;
    const next: User = { ...rest, passwordHash };
    audited(next.id, { action: "password", userId: next.id }, () => {
      // a reset link (the account had a password): every session of the account ends, like any password change
      if (current.passwordHash !== undefined) removeSessionsLocked((s) => s.userId === next.id);
      writeJsonFile(usersPath(), { ...file, users: file.users.map((u, n) => (n === k ? next : u)) });
      // The password write is the commit point. The used link is already dead (its password fingerprint is obsolete),
      // so removing it is housekeeping: a failure here must not turn a done change into an error.
      if (i < 0) dropResetLinksLocked(next.id, links);
    });
    return publicUser(next);
  });
}

export interface StatusOptions extends ChangeOptions {
  /** With a block: ask the server to cancel the running work of the account too. */
  stopWork?: boolean;
}

export async function setStatus(id: string, status: "active" | "blocked", opts: StatusOptions = {}): Promise<User> {
  const stopWork = status === "blocked" && opts.stopWork === true;
  return change(
    id,
    (u, all) => {
      // blocking an account the directory blocked is a change too: the block becomes the caller's (#1709)
      if (u.status === status && !stopWork && !(status === "blocked" && u.scim?.blocked)) return undefined;
      if (status === "blocked" && isLastAdmin(all, u)) throw new UserError("last-admin", LAST_ADMIN);
      const { stopWork: _old, scim, ...rest } = u;
      // the block is no longer the directory's (#1709): it may not undo what is decided here
      const kept = scim ? { ...rest, scim: { change: scim.change } } : rest;
      const next: User = stopWork ? { ...kept, status, stopWork: randomUUID() } : { ...kept, status };
      return { next, event: status === "blocked" ? { action: "block", stopWork } : { action: "unblock" } };
    },
    { endSessions: status === "blocked", by: opts.by },
  );
}

/**
 * Hands the pending stop-work request of a blocked account to `act`, then removes it. Under the account lock, so an
 * unblock cannot slip in between. Returns false when there is nothing to do. If `act` throws, nothing is written.
 * The short lock wait keeps a busy lock from holding the event loop; the caller tries again later.
 */
export function takeStopWork(id: string, act: (request: string) => void, waitMs = 500): boolean {
  return withAuthLock(() => {
    const file = read();
    const i = file.users.findIndex((u) => u.id === id);
    const u = file.users[i];
    if (!u || u.stopWork === undefined) return false;
    if (u.status === "blocked") act(u.stopWork);
    const { stopWork: _done, ...rest } = u;
    writeJsonFile(usersPath(), { ...file, users: file.users.map((o, j) => (j === i ? rest : o)) });
    return true;
  }, waitMs);
}

/** Changes name, e-mail and role in one step. A role change is logged as `role`, any other change as `edit`. */
export async function updateUser(id: string, changes: UserChanges, opts: ChangeOptions = {}): Promise<User> {
  const name = changes.name === undefined ? undefined : checkName(changes.name);
  const email = changes.email === undefined ? undefined : checkEmail(changes.email);
  const role = changes.role;
  if (role !== undefined && role !== "admin" && role !== "user") throw new UserError("bad-role", "the role must be admin or user");
  const before = getUser(id)?.email;
  const user = change(
    id,
    (u, all) => {
      noService(u);
      noProvider(u);
      if (email !== undefined && all.some((o) => o.id !== id && o.email === email)) {
        throw new UserError("email-taken", "an account with that e-mail exists already");
      }
      if (role !== undefined && role !== "admin" && isLastAdmin(all, u)) throw new UserError("last-admin", LAST_ADMIN);
      const { breakGlass: _bg, ...plain } = u;
      const kept = (role ?? u.role) === "user" ? plain : u; // a plain user cannot hold the break-glass mark
      const next: User = { ...kept, name: name ?? u.name, email: email ?? u.email, role: role ?? u.role };
      if (next.name === u.name && next.email === u.email && next.role === u.role) return undefined;
      return { next, event: next.role !== u.role ? { action: "role", oldRole: u.role, newRole: next.role } : { action: "edit" } };
    },
    { by: opts.by },
  );
  // a reset link went to the old address: it ends with the change (redeem checks the e-mail too, so a missed write is safe)
  if (before !== undefined && user.email !== before) {
    try {
      withAuthLock(() => dropResetLinksLocked(id));
    } catch {
      // housekeeping after the committed change: redeem checks the e-mail itself, so a link left here is dead
    }
  }
  return user;
}

/**
 * Marks (or unmarks) the break-glass account. Marking needs an active local admin with a password and clears the mark
 * of every other account. Nothing is written when nothing changes. Each changed account is one `edit` line (with `by`).
 */
export function setBreakGlass(id: string, on: boolean, opts: ChangeOptions = {}): { user: User; cleared: User[]; changed: boolean } {
  return withAuthLock(() => {
    const file = read();
    const u = file.users.find((o) => o.id === id);
    if (!u) throw new UserError("not-found", "no such account");
    noService(u);
    if (on) {
      noProvider(u);
      if (u.role !== "admin") throw new UserError("bad-role", "only an admin can be the break-glass account");
      if (u.status !== "active") throw new UserError("bad-role", "a blocked account cannot be the break-glass account; unblock it first");
      if (u.passwordHash === undefined) throw new UserError("no-password", "this account has no password; set one first: scf user password <e-mail>");
    }
    const cleared = on ? file.users.filter((o) => o.id !== id && o.breakGlass) : [];
    const flips = (u.breakGlass === true) !== on;
    if (!flips && !cleared.length) return { user: u, cleared: [], changed: false };
    const strip = ({ breakGlass: _bg, ...rest }: User): User => rest;
    const users = file.users.map((o) => (o.id === id ? (on ? { ...o, breakGlass: true as const } : strip(o)) : on && o.breakGlass ? strip(o) : o));
    // one `edit` line per changed account, all prepared before the file changes; without `by` there is no line
    const by = opts.by;
    const ids = [...(flips ? [id] : []), ...cleared.map((o) => o.id)];
    const logs: PreparedAudit[] = [];
    try {
      if (by !== undefined) for (const userId of ids) logs.push(prepareAuditLocked(by, { action: "edit", userId }));
      writeJsonFile(usersPath(), { ...file, users });
      for (const log of logs) log.write();
    } finally {
      for (const log of logs) log.close();
    }
    return { user: users.find((o) => o.id === id)!, cleared: cleared.map(strip), changed: true };
  });
}

// ---- sign-in ---------------------------------------------------------------------------------------

// A valid hash in our form that no password is known for: checking against it costs exactly one scrypt.
const DUMMY_HASH = `scrypt$${PARAMS}$${Buffer.alloc(SALT_BYTES, 1).toString("base64")}$${Buffer.alloc(KEY_BYTES, 2).toString("base64")}`;

/**
 * The account for an e-mail and password, or undefined. An unknown e-mail still costs one scrypt, so the
 * time does not tell whether the account exists. The account may be blocked: the caller decides.
 */
export async function checkSignIn(email: string, password: string): Promise<User | undefined> {
  const user = findUserByEmail(email);
  const fits = typeof password === "string" && password.length <= PASSWORD_MAX;
  if (!user || !fits) {
    await verifyPassword(fits ? password : "", DUMMY_HASH);
    return undefined;
  }
  // An account without a password costs the same one scrypt, against the dummy hash.
  if (user.passwordHash === undefined) {
    await verifyPassword(password, DUMMY_HASH);
    return undefined;
  }
  return (await verifyPassword(password, user.passwordHash)) ? user : undefined;
}

/**
 * Creates the session once the password was checked. Reads the user again under the lock: the hash must be the one
 * that was checked and the account must be active, else there is no session (a password change or block in between wins).
 * `replaces` is the id of the session the sign-in came with. With `audit`, a `sign-in` line is added under the same
 * lock; a line that cannot be written leaves the session in place and comes back as `auditFailed`.
 */
export function startSession(
  userId: string,
  verifiedHash: string | undefined,
  replaces?: string,
  opts: { audit?: boolean; breakGlass?: boolean } = {},
): { user: User; token: string; auditFailed?: true } | undefined {
  return withAuthLock(() => {
    const file = read();
    const i = file.users.findIndex((u) => u.id === userId);
    const current = file.users[i];
    if (!current || verifiedHash === undefined || current.passwordHash !== verifiedHash || current.status !== "active") return undefined;
    const user: User = { ...current, lastSignIn: new Date().toISOString() };
    if (opts.breakGlass) {
      if (!isBreakGlass(current)) return undefined;
      // the audit line is required and comes first: if it cannot be written, nothing changes
      const log = prepareAuditLocked(userId, { action: "sign-in", result: "ok", target: "break-glass" });
      try {
        log.write();
        writeJsonFile(usersPath(), { ...file, users: file.users.map((u, j) => (j === i ? user : u)) });
        return { user, token: addSessionLocked(userId, replaces) };
      } finally {
        log.close();
      }
    }
    writeJsonFile(usersPath(), { ...file, users: file.users.map((u, j) => (j === i ? user : u)) });
    const token = addSessionLocked(userId, replaces);
    if (!opts.audit) return { user, token };
    try {
      appendAuditLocked(userId, { action: "sign-in", result: "ok", userId });
      return { user, token };
    } catch {
      return { user, token, auditFailed: true }; // best-effort: the session stands
    }
  });
}

// ---- delete ----------------------------------------------------------------------------------------

export interface DeletedUser {
  email: string;
  credentials: number;
  oldKeysLeft: number;
  /** The AI account assignment was removed, but its audit line could not be written. */
  aiAssignmentNotAudited?: true;
}

export const AI_ASSIGNMENT_NOT_AUDITED = "the removal of its AI account assignment is not in the audit log";

const beforeDelete: Array<() => void> = [];
/**
 * `settle` runs under the lock before an account is deleted, and may throw to stop the delete. SCIM (scim-store.ts) writes the audit
 * lines it owes this way (#1709); it registers itself, so that users.ts does not import it (a cycle).
 */
export function onBeforeDeleteLocked(settle: () => void): void {
  if (!beforeDelete.includes(settle)) beforeDelete.push(settle);
}

/**
 * Deletes an account. Order: limits override, repositories (with their watchers, one audit line each), refinement sessions and Ask Foundry conversations, sessions, then credentials (with a new key), then users.json, then the AI account assignment, so every partial state is
 * safe and a second run finishes the job. The last admin that is not blocked cannot be deleted.
 */
export function deleteUser(id: string, opts: ChangeOptions = {}): DeletedUser {
  return withAuthLock(() => {
    const file = read();
    const user = file.users.find((u) => u.id === id);
    if (!user) throw new UserError("not-found", "no such account");
    if (isLastAdmin(file.users, user)) throw new UserError("last-admin", LAST_ADMIN);
    // The audit line of a role or grant change is checked against the account: write the lines that are owed before it is gone.
    if (settleRoleAuditsLocked() > 0) {
      throw new UserError("changed", "a role or grant change still waits for its audit line; try again when the audit log can be written");
    }
    // The account also shows that a change of the directory was made (#1709): its lines are written first too. A failure stops the delete.
    for (const settle of beforeDelete) settle();
    return audited(opts.by, { action: "delete", userId: id }, () => {
      // A refinements.json that cannot be read stops the delete before anything changes; then the repository list
      // (a repos.json that cannot be read stops it too), then the refinement sessions.
      checkRefinements();
      checkHelp(); // a help.json that cannot be read stops the delete too
      checkAiAccountsFile(); // and so does a broken ai-accounts.json
      removeProgressLocked(id); // a progress file that cannot be read stops the delete here, before the rest
      removeLimitsLocked(id);
      checkAppReposFile(); // a broken app-repos.json stops the delete before anything changes
      removeReposLocked(id, (repoId, ids) => {
        if (opts.by !== undefined) appendAuditLocked(opts.by, { action: "repo-change", result: "ok", target: repoId, detail: watchersRemovedDetail(ids) });
      });
      removeRefinementsLocked(id);
      removeHelpLocked(id);
      removeAppReposLocked(id);
      removeSessionsLocked((s) => s.userId === id);
      const wiped = removeCredentialsLocked(id);
      writeJsonFile(usersPath(), { ...file, users: file.users.filter((u) => u.id !== id) });
      // Last, once the account is gone: a delete that stops earlier must not move the person's runs to the owner's setup.
      let removed = false;
      try {
        removed = removeAiAssignmentLocked(id);
      } catch {
        // the account is deleted; a leftover assignment blocks nothing and is cleared, with an audit line, when an AI account is removed
      }
      let notAudited = false;
      if (removed && opts.by !== undefined) {
        try {
          appendAuditLocked(opts.by, { action: "ai-account-assign", result: "ok", userId: id, detail: "claude: owner, codex: owner" });
        } catch {
          notAudited = true; // the account is deleted: the caller says that the line is missing
        }
      }
      return {
        email: user.email, credentials: wiped.removed, oldKeysLeft: wiped.oldKeysLeft,
        ...(notAudited ? { aiAssignmentNotAudited: true as const } : {}),
      };
    });
  });
}
