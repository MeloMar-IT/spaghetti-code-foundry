import { basename } from "node:path";
import { findOwnedProject, findOwnedRepo, getRepo, type RepoRecord } from "../auth/repos.js";
import {
  permissionsAnywhere, permissionsAt, permissionsEverywhere, roleMap, type GrantTarget, type Permission, type RoleMap,
} from "../auth/roles.js";
import { StoreError } from "../auth/store.js";
import type { User } from "../auth/users.js";
import { readProductFault } from "../product-faults/story-files.js";
import { getSession } from "../refinement/store.js";
import { DEFAULT_WORKSPACE } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";
import { HttpError } from "./http.js";
import type { Rule } from "./permissions.js";
import type { ApiContext } from "./server.js";
import { userWorkspaces } from "./workspace-scope.js";
import { ownedRunRecord } from "./run-record.js";

/**
 * Roles and grants on the server (#1702). `authorize()` calls `checkGrants` after the role, ownership and workspace checks. It
 * only throws: a grant narrows what the account's built-in role gives and never opens a rule that is closed to users.
 * This file imports only types from permissions.ts, so the two do not form a cycle at run time.
 */

/** The permission of the rules that are named one by one (a key is `METHOD path`). */
const KEYS: Readonly<Record<string, Permission>> = {
  "GET info": "see-costs",
  "GET stats": "see-costs",
  "GET runs/:id/issue-limit": "see-costs",
  "GET admin/repos/:id/budget": "see-costs",
  "PUT runs/:id/issue-limit": "manage-repos",
  "POST repos/:id/publish-remote": "release",
  "POST repos/:id/environments/:env/deploy": "release",
  "POST repos/:id/environments/:env/rollback": "release",
  "POST repos/:id/environments/:env/rollback/dismiss": "release",
  "POST repos/:id/preview": "start-work",
  "DELETE repos/:id/preview": "start-work",
  "POST repos/:id/safe-points/restore": "start-work",
  "POST runs/:id/approve": "approve",
  "POST runs/:id/reject": "approve",
  "POST runs/:id/answer": "approve",
  "POST runs/:id/not-now": "approve",
  "POST runs/:id/checks": "approve",
  "POST runs/:id/checks/add": "approve",
  "POST runs/:id/security-gate/accept": "accept-security-findings",
  "GET flows": "see-work",
  "GET plugins/ui": "see-work",
  "GET help/usage": "manage-install",
  "POST product-signals/:owner/:name": "start-work",
  "POST webhooks/:id": "start-work",
  "POST product-faults/:id/hotfix": "approve",
};

/**
 * The permission of a path family: one permission for every call, or `[reads, changes]` (GET against POST, PUT and DELETE).
 * A path belongs to the longest family that is its prefix (`admin/repos/:id/watchers` before `admin/repos`).
 */
const FAMILIES: Readonly<Record<string, Permission | readonly [Permission, Permission]>> = {
  runs: ["see-work", "start-work"],
  changes: ["see-work", "start-work"],
  campaigns: ["see-work", "start-work"],
  "product-faults": "see-work",
  connectors: "manage-install",
  "admin/copilot": "manage-install",
  "admin/deploy": "manage-install",
  refinement: ["see-work", "start-work"],
  repos: ["see-work", "manage-repos"],
  "your-turn": ["see-work", "approve"],
  queue: "see-work", "run-owners": "see-work", "run-filters": "see-work", outcomes: "see-work", "delivery-measures": "see-work", "test-times": "see-work", next: "see-work", board: "see-work",
  since: "see-work", feed: "see-work", notices: "see-work", clarity: "see-work", search: "see-work",
  help: "ask-foundry",
  watchers: "manage-watchers", "admin/repos/:id/watchers": "manage-watchers", "admin/setting-backups": "manage-watchers", "admin/webhooks": "manage-watchers",
  "admin/repos": "manage-repos",
  password: "own-account", me: "own-account", account: "own-account", credentials: "own-account", "onboarding/progress": "own-account", "forgot-password": "own-account", live: "own-account", identity: "own-account",
  users: "manage-accounts", "service-accounts": "manage-accounts", roles: "manage-accounts", audit: "manage-accounts", "access-report": "manage-accounts",
  // no session and no role: the directory's token is the check (like `live` and `forgot-password`); a service token is refused (NEVER_GRANTED)
  scim: "own-account","admin/view-as": "manage-accounts", "admin/credentials": "manage-accounts", "admin/ai-accounts": "manage-accounts",
  config: "manage-install", settings: "manage-install", restart: "manage-install", governor: "manage-install", busy: "manage-install", monitor: "manage-install",
  clean: "manage-install", providers: "manage-install", "agent-roles": "manage-install", onboarding: "manage-install", starters: "manage-install",
  "setup-check": "manage-install", evals: "manage-install", flows: "manage-install", promotions: "manage-install", blocks: "manage-install", validate: "manage-install",
  generate: "manage-install", reliability: "manage-install", autonomy: "manage-install", health: "manage-install", skills: "manage-install", plugins: "manage-install",
  "self-update": "manage-install", "admin/controller-suggestions": "manage-install", "admin/components": "manage-install", "admin/data": "manage-install",
  "admin/install": "manage-install", "admin/sonar": "manage-install", "admin/mail": "manage-install",
};

const inFamily = (path: string, family: string): boolean => path === family || path.startsWith(`${family}/`);

/** The permission a call needs, or undefined for a route nobody has mapped (a test fails then; `checkGrants` denies it). */
export function permissionOf(method: string, path: string): Permission | undefined {
  const named = KEYS[`${method} ${path}`];
  if (named) return named;
  let best: string | undefined;
  for (const family of Object.keys(FAMILIES)) {
    if (inFamily(path, family) && (best === undefined || family.length > best.length)) best = family;
  }
  const found = best === undefined ? undefined : FAMILIES[best];
  if (found === undefined || typeof found === "string") return found;
  return method === "GET" ? found[0] : found[1];
}

const DENIED = "your role does not allow this here";
const ROLES_BROKEN = "the role list is not working; see the server log";
const LOOKUP_BROKEN = "your repositories cannot be read now; see the server log";

/** The error of a failed lookup or a broken roles.json: a fixed sentence and a log line with fixed words only, never a path or a value. */
function failClosed(ctx: ApiContext, e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof StoreError && basename(e.file) === "roles.json") {
    ctx.diagLog?.(`roles: roles.json ${e.kind}`);
    return new HttpError(500, ROLES_BROKEN);
  }
  ctx.diagLog?.("roles: lookup failed");
  return new HttpError(500, LOOKUP_BROKEN);
}

const workspaceOfRecord = (rec: RepoRecord): string => (validWorkspaceId(rec.workspace) ? rec.workspace : DEFAULT_WORKSPACE);
/** The place of a repository record: its workspace and its id. */
export const targetOfRepo = (rec: RepoRecord): GrantTarget => ({ workspace: workspaceOfRecord(rec), repo: rec.id });
/** A place that names no repository the caller owns: the workspace level only (the handler answers for the object itself). */
const WORKSPACE_LEVEL: GrantTarget = { workspace: DEFAULT_WORKSPACE };

function loadRoles(ctx: ApiContext): RoleMap {
  try {
    return roleMap();
  } catch (e) {
    throw failClosed(ctx, e);
  }
}

/**
 * The place a rule is about. A missing record, or one that is not the caller's, is the workspace level: the check never
 * skips a call, and the handler still answers for the object itself. A failed read throws (checkGrants fails closed).
 */
function targetOfRun(ctx: ApiContext, user: Pick<User, "id">, id: string): GrantTarget {
  const workspace = ctx.scheduler.workspaceOf(id);
  const name = ctx.scheduler.repoOf(id); // not caught: a failed read must not widen the answer
  // on a plugin platform host (#2008) the record of that host decides, not a github.com namesake's
  const rec = name === undefined ? undefined : ownedRunRecord(user.id, name);
  return rec ? targetOfRepo(rec) : { workspace };
}

function targetFor(ctx: ApiContext, user: User, rule: Rule, seg: string[]): GrantTarget {
  switch (rule.scope) {
    case "run":
      return targetOfRun(ctx, user, seg[1] ?? "");
    case "repo": {
      const rec = getRepo(seg[1] ?? "");
      return rec && rec.owner === user.id ? targetOfRepo(rec) : WORKSPACE_LEVEL;
    }
    case "repo-name": {
      const rec = findOwnedRepo(user.id, `${seg[1]}/${seg[2]}`);
      return rec ? targetOfRepo(rec) : WORKSPACE_LEVEL;
    }
    case "fault": {
      // The repository of the fault, checked at that repository only; a missing fault is the workspace level (the handler answers 404).
      const found = /^[0-9a-f]{64}$/.test(seg[1] ?? "") ? readProductFault(seg[1] ?? "") : undefined;
      const rec = found ? findOwnedRepo(user.id, found.fault.repo) : undefined;
      return rec ? targetOfRepo(rec) : WORKSPACE_LEVEL;
    }
    case "session": {
      const s = getSession(seg[1] ?? "");
      if (!s || s.owner !== user.id) return WORKSPACE_LEVEL;
      const rec = findOwnedProject(s.owner, s.repo);
      return rec ? targetOfRepo(rec) : WORKSPACE_LEVEL;
    }
    default:
      return WORKSPACE_LEVEL;
  }
}

/**
 * Throws 403 when the roles granted to the account do not give the permission the rule needs where the call happens. Returns at
 * once for an admin, a service account and an account without grants (it reads no file for them). A list call that reads is
 * allowed when the permission is held anywhere; a list call that changes something needs it at every grant and in every workspace
 * without one, because the rule cannot say which repository it is about. `POST runs` is checked by its handler (`requirePermission`).
 * A lookup that fails is a sanitized 500, never a wider answer.
 */
export function checkGrants(ctx: ApiContext, user: User, rule: Rule, seg: string[]): void {
  if (user.role === "admin" || user.kind === "service" || !user.grants?.length) return;
  if (rule.scope === "admin" || rule.scope === "none") return;
  const needed = rule.permission;
  if (needed === undefined) throw new HttpError(403, DENIED);
  try {
    const roles = loadRoles(ctx);
    let held: ReadonlySet<Permission>;
    if (rule.scope === "list") {
      if (rule.method === "POST" && rule.path === "runs") return;
      held = rule.method === "GET" ? permissionsAnywhere(user, roles) : permissionsEverywhere(user, userWorkspaces(user.id), roles);
    } else {
      held = permissionsAt(user, targetFor(ctx, user, rule, seg), roles);
    }
    if (!held.has(needed)) throw new HttpError(403, DENIED);
  } catch (e) {
    throw failClosed(ctx, e);
  }
}

/**
 * For a handler that knows the place of the call (`POST runs`: its repository, or the workspace of the job when it names none):
 * throws 403 unless the account holds every permission in `needed` there. Returns for an admin, a service account and an
 * account without grants.
 */
export function requirePermission(ctx: ApiContext, user: Pick<User, "id" | "role" | "kind" | "grants">, needed: readonly Permission[], target: GrantTarget): void {
  if (user.role === "admin" || user.kind === "service" || !user.grants?.length) return;
  try {
    const held = permissionsAt(user, target, loadRoles(ctx));
    if (!needed.every((p) => held.has(p))) throw new HttpError(403, DENIED);
  } catch (e) {
    throw failClosed(ctx, e);
  }
}

/** `requirePermission` at the place of a run, as the run routes check it (for an act that does what a run route does). */
export function requireAtRun(ctx: ApiContext, user: Pick<User, "id" | "role" | "kind" | "grants">, needed: readonly Permission[], runId: string): void {
  if (user.role === "admin" || user.kind === "service" || !user.grants?.length) return;
  try {
    requirePermission(ctx, user, needed, targetOfRun(ctx, user, runId));
  } catch (e) {
    throw failClosed(ctx, e);
  }
}
