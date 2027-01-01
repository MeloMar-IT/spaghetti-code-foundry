import { basename } from "node:path";
import { AppReposError, getAppRepos, setAppRepos } from "../auth/app-repos.js";
import { auditAction } from "../auth/audit.js";
import { isView, viewOf } from "../auth/views.js";
import { checkLimitsPatch, getLimits, setDefaultLimits, setUserLimits, type LimitsChange } from "../auth/limits.js";
import { LookupError, findPersonId } from "../auth/lookup.js";
import { StoreError } from "../auth/store.js";
import {
  AI_ASSIGNMENT_NOT_AUDITED, UserError, checkEmail, checkName, createUserWithLink, deleteUser, listUsers, getUser, listJiraAccounts, listLinearUsers, newPasswordLink, resetPassword, setJiraAccount, setLinearUser, setStatus, updateUser, type DeletedUser, type PublicUser, type UserErrorCode,
} from "../auth/users.js";
import { KeyError } from "../credentials/keychain.js";
import { removeRunPictureCopies } from "../engine/workspace.js";
import { architectRunsOf, cancelReads, pictureWorkdirsOf } from "../refinement/architect.js";
import { resetSecondFactor, secondFactorUsers, setSecondFactorRequired } from "../auth/second-factors.js";
import { cancelAccountNow } from "./account-work.js";
import { throttlesOf } from "./api-auth.js";
import { OLD_KEY_LEFT } from "./api-credentials.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

const INTERNAL = "the account list is not working; see the server log";
const STATUS: Record<UserErrorCode, number> = {
  "bad-name": 400, "bad-email": 400, "bad-password": 400, "bad-role": 400, "email-taken": 409, "admin-exists": 409, "not-found": 404, "last-admin": 409, "has-password": 409,
  "wrong-password": 403, "no-password": 409, "bad-limits": 400, "provider-account": 409, "service-account": 409, "name-taken": 409, "bad-answer": 400,
  blocked: 409, "break-glass": 409, changed: 409, "bad-jira-account": 400, "jira-account-taken": 409, "bad-linear-user": 400, "linear-user-taken": 409,
};

/** Turns an error into a 4xx for input problems; anything else is logged (file and kind, never a path or value) and answered with a plain 500. */
export function failUsers(ctx: ApiContext, e: unknown): never {
  return fail(ctx, e);
}

/** Not found is a 404; more than one match is a 409 that lists the ids. */
export function lookupHttpError(e: LookupError): HttpError {
  return e.code === "ambiguous" ? new HttpError(409, e.message, undefined, { ids: e.ids }) : new HttpError(404, e.message);
}

const PERSON_ROUTES = new Set(["limits", "block", "unblock", "unlock", "app-repos", "link", "reset", "second-factor", "jira-account", "linear-user"]);

/**
 * The server splits the decoded path, so `Team%2F` and `Team/` would both read as `Team` and could reach another account.
 * A name or e-mail with a slash is therefore refused in the path; its id still works.
 */
export function refuseSlashInPath(req: { url?: string }): void {
  const raw = new URL(req.url ?? "/", "http://x").pathname;
  if (/%2f|%5c|\/\/|(?:\/$)/i.test(raw)) throw new HttpError(400, "a name or e-mail with a slash or a backslash cannot be given in the path; use the id");
}

function fail(ctx: ApiContext, e: unknown): never {
  if (e instanceof LookupError) throw lookupHttpError(e);
  if (e instanceof UserError) throw new HttpError(STATUS[e.code], e.message);
  if (e instanceof AppReposError) throw new HttpError(e.code === "bad-list" ? 400 : 404, e.message);
  if (e instanceof HttpError) throw e;
  const log = ctx.diagLog;
  if (e instanceof StoreError) log?.(`users: ${basename(e.file)} ${e.kind}`);
  else if (e instanceof KeyError) log?.(`users: keychain ${e.code === "wrong-key" ? "wrong-key" : "failed"}`);
  else log?.(`users: unexpected ${e instanceof Error ? e.name : "error"}`);
  throw new HttpError(500, INTERNAL);
}

/** Runs account-store code (see `fail`). */
function guardedUsers<T>(ctx: ApiContext, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    return fail(ctx, e);
  }
}

/** The same for an async store call. */
async function guardedUsersAsync<T>(ctx: ApiContext, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    return fail(ctx, e);
  }
}

/** The number of runs of each account. */
function runCounts(ctx: ApiContext): Map<string, number> {
  const counts = new Map<string, number>();
  try {
    for (const b of ctx.scheduler.briefs()) if (b.owner) counts.set(b.owner, (counts.get(b.owner) ?? 0) + 1);
  } catch {
    // fixed words only: a run-store error can hold a path
    ctx.diagLog?.("users: runs cannot-read");
    throw new HttpError(500, INTERNAL);
  }
  return counts;
}

/** The ids with a second factor, or null when second-factors.json cannot be read (logged in fixed words). */
function factorsOf(ctx: ApiContext): Set<string> | null {
  try {
    return secondFactorUsers();
  } catch {
    ctx.diagLog?.("users: second-factors.json cannot-read");
    return null;
  }
}

/** The account as the API shows it: twelve or thirteen fields picked one by one (`provider` only for a provider account), never a hash or a token. */
function view(ctx: ApiContext, u: PublicUser, runs: number, hasPassword: boolean, factors: Set<string> | null = factorsOf(ctx)) {
  const until = throttlesOf(ctx).accounts.lockedUntilOf(u.email);
  const lockedUntil = until === undefined ? null : new Date(until).toISOString();
  return { id: u.id, name: u.name, email: u.email, role: u.role, view: viewOf(u), status: u.status, created: u.created, lastSignIn: u.lastSignIn, runs, hasPassword, lockedUntil, secondFactor: factors ? factors.has(u.id) : null, ...(u.source === "provider" ? { provider: true } : {}) };
}

/** Cancels the account's work at once; a queue.json that cannot be written is logged in fixed words only. */
function cancelNow(ctx: ApiContext, id: string, why: "blocked" | "deleted", stopWork = false) {
  try {
    return cancelAccountNow(ctx.scheduler, ctx.diagLog, id, why, stopWork);
  } catch (e) {
    if (e instanceof UserError || e instanceof StoreError || e instanceof HttpError) return fail(ctx, e);
    ctx.diagLog?.("users: queue.json cannot-write");
    throw new HttpError(500, INTERNAL);
  }
}

const hasPassword = (u: object): boolean => "passwordHash" in u && (u as { passwordHash?: unknown }).passwordHash !== undefined;

/** The message for a delete that was made but is not complete; undefined when all of it was done. */
export function deletedButText(r: Pick<DeletedUser, "oldKeysLeft" | "aiAssignmentNotAudited">): string | undefined {
  const parts = [...(r.oldKeysLeft ? [OLD_KEY_LEFT] : []), ...(r.aiAssignmentNotAudited ? [AI_ASSIGNMENT_NOT_AUDITED] : [])];
  return parts.length ? `the account was deleted, but ${parts.join("; also, ")}` : undefined;
}

/** The accounts API, for admins (the permission table decides who gets here). */
export const userRoutes: Route = async (ctx, req, res, seg, method, caller) => {
  if (seg[0] !== "users") return false;
  const by = caller.id;
  const log = ctx.diagLog;
  const runsOf = (id: string) => runCounts(ctx).get(id) ?? 0;

  if (seg.length === 1 && method === "GET") {
    const runs = runCounts(ctx);
    const factors = factorsOf(ctx);
    // people only: service accounts have their own list (GET /api/service-accounts)
    return send(res, 200, guardedUsers(ctx, () => listUsers().filter((u) => u.kind !== "service")).map((u) => view(ctx, u, runs.get(u.id) ?? 0, hasPassword(u), factors))), true;
  }

  if (seg.length === 1 && method === "POST") {
    const body = await readJson(req);
    const r = await guardedUsersAsync(ctx, async () => {
      const name = checkName(body.name as string);
      const email = checkEmail(body.email as string);
      if (body.role !== "admin" && body.role !== "user") throw new UserError("bad-role", "the role must be admin or user");
      if (body.view !== undefined && !isView(body.view)) throw new UserError("bad-role", "view must be simple, advanced or admin");
      return createUserWithLink({ name, email, role: body.role, ...(body.view !== undefined ? { view: body.view } : {}) }, { by });
    });
    return send(res, 201, { user: view(ctx, r.user, 0, false), token: r.token, expires: r.expires }), true;
  }

  // The scheduler enforces runs at the same time and runs per day. An audit line names the fields, never the amounts.
  const answer = (target: string, r: LimitsChange) => {
    if (r.changed.length) {
      auditAction(log, by, "limits-change", target, r.changed.join(", "));
      try {
        ctx.scheduler.recheck(); // a raised limit starts held jobs now
      } catch {
        // the next pump or the sweep looks again
      }
    }
    return send(res, 200, r.limits), true;
  };
  if (seg.length === 2 && seg[1] === "limits" && method === "GET") return send(res, 200, guardedUsers(ctx, () => getLimits())), true;
  if (seg.length === 2 && seg[1] === "limits" && method === "PUT") {
    const body = await readJson(req);
    return answer("defaults", guardedUsers(ctx, () => setDefaultLimits(checkLimitsPatch(body), { by })));
  }

  // the requirement for a second factor (#1704): before the person routes, which would read "second-factor-required" as a name
  if (seg.length === 2 && seg[1] === "second-factor-required" && method === "PUT") {
    const body = await readJson(req);
    if (typeof body.required !== "boolean") throw new HttpError(400, "required must be true or false");
    const required = body.required;
    guardedUsers(ctx, () => setSecondFactorRequired(required, by));
    return send(res, 200, { required }), true;
  }

  // the Jira accounts mapped to people (#1947): before the person routes too
  if (seg.length === 2 && seg[1] === "jira-accounts" && method === "GET") return send(res, 200, { accounts: guardedUsers(ctx, () => listJiraAccounts()) }), true;

  // the Linear users mapped to people (#2100)
  if (seg.length === 2 && seg[1] === "linear-users" && method === "GET") return send(res, 200, { users: guardedUsers(ctx, () => listLinearUsers()) }), true;

  const raw = seg[1];
  if (raw === undefined || seg.length > 3) return false;
  if (seg.length === 3 && !PERSON_ROUTES.has(seg[2]!)) return false;
  refuseSlashInPath(req);
  // the person may be named by id or e-mail; the stores below only ever get the id
  const id = guardedUsers(ctx, () => findPersonId(raw, listUsers()));

  if (seg.length === 2 && method === "PUT") {
    const body = await readJson(req);
    const u = await guardedUsersAsync(ctx, () => updateUser(id, { name: body.name as string, email: body.email as string, role: body.role as "admin" }, { by }));
    ctx.watchers.sync(); // a new role or e-mail changes who may own a watcher
    return send(res, 200, { user: view(ctx, u, runsOf(id), hasPassword(u)) }), true;
  }

  if (seg.length === 3 && seg[2] === "jira-account" && method === "PUT") {
    const body = await readJson(req);
    const keys = Object.keys(body);
    const accountId = body.accountId;
    if (keys.length !== 1 || keys[0] !== "accountId" || (accountId !== null && typeof accountId !== "string")) {
      throw new HttpError(400, 'the body must be {"accountId": "<Jira account id>"} or {"accountId": null}');
    }
    const r = guardedUsers(ctx, () => setJiraAccount(id, accountId, { by }));
    return send(res, 200, { changed: r.changed }), true;
  }

  if (seg.length === 3 && seg[2] === "linear-user" && method === "PUT") {
    const body = await readJson(req);
    const keys = Object.keys(body);
    const linearUserId = body.linearUserId;
    if (keys.length !== 1 || keys[0] !== "linearUserId" || (linearUserId !== null && typeof linearUserId !== "string")) {
      throw new HttpError(400, 'the body must be {"linearUserId": "<Linear user id>"} or {"linearUserId": null}');
    }
    const r = guardedUsers(ctx, () => setLinearUser(id, linearUserId, { by }));
    return send(res, 200, { changed: r.changed }), true;
  }

  if (seg.length === 3 && seg[2] === "limits" && method === "PUT") {
    const body = await readJson(req);
    return answer(id, guardedUsers(ctx, () => setUserLimits(id, checkLimitsPatch(body), { by })));
  }

  if (seg.length === 3 && seg[2] === "block" && method === "POST") {
    const body = await readJson(req);
    if (body.stopWork !== undefined && typeof body.stopWork !== "boolean") throw new HttpError(400, "stopWork must be true or false");
    const stopWork = body.stopWork === true;
    const u = await guardedUsersAsync(ctx, () => setStatus(id, "blocked", { by, stopWork }));
    ctx.watchers.sync();
    const cancelled = cancelNow(ctx, id, "blocked", stopWork);
    return send(res, 200, { user: view(ctx, u, runsOf(id), hasPassword(u)), cancelled }), true;
  }

  if (seg.length === 3 && seg[2] === "unblock" && method === "POST") {
    const u = await guardedUsersAsync(ctx, () => setStatus(id, "active", { by }));
    ctx.watchers.sync();
    return send(res, 200, { user: view(ctx, u, runsOf(id), hasPassword(u)) }), true;
  }

  if (seg.length === 3 && seg[2] === "unlock" && method === "POST") {
    // Removes the account's wrong tries and its lock. A wait for the client address is not touched.
    const u = guardedUsers(ctx, () => {
      const found = getUser(id);
      if (!found) throw new UserError("not-found", "no such account");
      return found;
    });
    throttlesOf(ctx).accounts.clear(u.email);
    return send(res, 200, { user: view(ctx, u, runsOf(id), hasPassword(u)) }), true;
  }

  if (seg.length === 3 && seg[2] === "app-repos" && method === "GET") {
    const repos = guardedUsers(ctx, () => {
      if (!getUser(id)) throw new UserError("not-found", "no such account");
      return getAppRepos(id);
    });
    return send(res, 200, { repos }), true;
  }

  if (seg.length === 3 && seg[2] === "app-repos" && method === "PUT") {
    const body = await readJson(req);
    const r = guardedUsers(ctx, () => setAppRepos(id, body.repos, { by }));
    return send(res, 200, { repos: r.repos }), true;
  }

  if (seg.length === 3 && seg[2] === "link" && method === "POST") {
    const r = await guardedUsersAsync(ctx, () => newPasswordLink(id, { by }));
    return send(res, 200, { user: view(ctx, r.user, runsOf(id), false), token: r.token, expires: r.expires }), true;
  }

  if (seg.length === 3 && seg[2] === "reset" && method === "POST") {
    const r = await guardedUsersAsync(ctx, () => resetPassword(id, { by }));
    return send(res, 200, { user: view(ctx, r.user, runsOf(id), false), token: r.token, expires: r.expires }), true;
  }

  if (seg.length === 3 && seg[2] === "second-factor" && method === "DELETE") {
    if (!guardedUsers(ctx, () => getUser(id))) throw new HttpError(404, "no such account");
    if (!guardedUsers(ctx, () => resetSecondFactor(id, by))) throw new HttpError(409, "this account has no second factor");
    const u = guardedUsers(ctx, () => getUser(id));
    if (!u) throw new HttpError(404, "no such account");
    return send(res, 200, { user: view(ctx, u, runsOf(id), hasPassword(u)) }), true;
  }

  if (seg.length === 2 && method === "DELETE") {
    // The architect's reads of the account's sessions: running and paused ones are cancelled once the account is gone.
    const reads = guardedUsers(ctx, () => architectRunsOf(id));
    // the workspaces of the account's runs with pictures, listed before their sessions go
    const copies = guardedUsers(ctx, () => pictureWorkdirsOf({ scheduler: ctx.scheduler, repo: ctx.opts.repo, log: ctx.diagLog }, id));
    let r;
    try {
      r = guardedUsers(ctx, () => deleteUser(id, { by }));
    } finally {
      ctx.watchers.sync(); // also after a half-finished delete: the repositories and their watchers may be gone
    }
    cancelReads({ scheduler: ctx.scheduler, repo: ctx.opts.repo, log: ctx.diagLog }, reads);
    removeRunPictureCopies(copies); // runs still going remove their copy when they end (settleFinished)
    const cancelled = cancelNow(ctx, id, "deleted");
    if (r.oldKeysLeft) log?.(`users: ${r.oldKeysLeft} old key(s) still in the Keychain; run scf credential rotate-key`);
    if (r.aiAssignmentNotAudited) log?.(`users: the removal of the AI account assignment of ${id} is not in the audit log`);
    const but = deletedButText(r);
    if (but) throw new HttpError(500, but);
    return send(res, 200, { ok: true, credentials: r.credentials, cancelled }), true;
  }

  return false;
};
