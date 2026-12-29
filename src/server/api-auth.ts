import { timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { adoptRuns } from "../auth/run-owner.js";
import { writeAudit } from "../auth/audit.js";
import { hasIdentityProvider, hasIdentityRedirect, redirectIdentity } from "../auth/identity.js";
import { hasDirectory } from "../auth/directory.js";
import {
  changePassword, checkPassword, createUser, checkSignIn, findUserByEmail, getUser, hasAdmin, isBreakGlass, PROVIDER_ACCOUNT, redeemPasswordLink, setMetricsSharing, setView, sharingAnswer, startSession, UserError, type User,
} from "../auth/users.js";
import {
  SecondFactorError, SignInChallenges, confirmEnrollment, disableSecondFactor, enrollmentCodeFits, newRecoveryCodes, otpauthUri, secondFactorCodeFits, secondFactorStatus, secondStepOf, startEnrollment, useSecondFactorCode,
} from "../auth/second-factors.js";
import { asParam } from "./view-as.js";
import { findServiceByToken } from "../auth/service-accounts.js";
import { clientLabel, refuseBearer, resolveActing, serviceBearer } from "./service-requests.js";
import { directorySignIn, identityRequest, providerSignIn, recheckDirectorySession, recheckProviderSession, type SessionCheck } from "./identity-session.js";
import { identityFinishRoute, identityRedirectRoute, providerCookieLines } from "./identity-redirect.js";
import { isView, viewOf, viewsFor } from "../auth/views.js";
import { SESSION_TTL_MS, csrfToken, findSession, revokeSession, sessionId } from "../auth/sessions.js";
import { StoreError } from "../auth/store.js";
import { homeMoved } from "../home.js";
import { HttpError, readJson, readOptionalJson, send, str } from "./http.js";
import { forgotPasswordRoute, resetMailReady } from "./forgot-password.js";
import { localGateway } from "./gateway.js";
import { clientAddress, isLoopback, requestAccess } from "./net.js";
import type { ApiContext, Route } from "./server.js";
import { Throttle, retryAfter, verdictText, worst, type Verdict } from "./sign-in-throttle.js";

/** How often an open response re-checks its session (it must be gone within 5 seconds). */
export const SESSION_RECHECK_MS = 4000;

/** The wait and lock counters of a server: one per e-mail (entries of stored accounts are kept), one per client address. */
export interface Throttles {
  accounts: Throttle;
  clients: Throttle;
  /** Forgot-password requests per address and per client (#1374): separate from sign-in, never lock. */
  resetAddresses: Throttle;
  resetClients: Throttle;
  /** The sign-ins that wait for a second-factor code (#1704). Only in memory. */
  challenges: SignInChallenges;
}
const throttles = new WeakMap<ApiContext, Throttles>();
export function throttlesOf(ctx: ApiContext): Throttles {
  let t = throttles.get(ctx);
  if (!t) {
    const now = ctx.opts.signInClock;
    t = {
      accounts: new Throttle({ lock: true, now }),
      clients: new Throttle({ lock: false, now }),
      resetAddresses: new Throttle({ lock: false, now }),
      resetClients: new Throttle({ lock: false, now }),
      challenges: new SignInChallenges({ now }),
    };
    throttles.set(ctx, t);
  }
  return t;
}
/** Throws the 429 for a verdict that refuses. */
function refuse(v: Verdict): void {
  if (v.kind !== "open") throw new HttpError(429, verdictText(v), { "retry-after": String(retryAfter(v.waitMs)) });
}
const BUSY = "the server is busy; try again in a moment";
/** At most this many password checks (scrypt) run at the same time. */
const MAX_CHECKS = 16;
let checking = 0;
const MAX_EMAIL = 254;

/** The key of the caller in the sign-in throttle. */
const clientKey = (req: IncomingMessage): string => clientAddress(req.socket.remoteAddress ?? "unknown", req.headers["x-forwarded-for"], localGateway());
const BAD_LOGIN = "wrong e-mail or password";
const INTERNAL = "sign-in is not working; see the server log";

/**
 * Runs auth code. Input errors and HttpErrors pass through; everything else is logged (file and kind, never a value)
 * and answered with a plain 500.
 */
export async function guarded<T>(ctx: ApiContext, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const log = ctx.opts.log;
    if (e instanceof StoreError) log?.(`auth: ${basename(e.file)} ${e.kind}`);
    else log?.(`auth: unexpected ${e instanceof Error ? e.name : "error"}`);
    throw new HttpError(500, INTERNAL);
  }
}

const cookieName = (ctx: ApiContext) => `scf_session_${ctx.opts.port}`;
const COOKIE_ATTRS = "HttpOnly; SameSite=Strict; Path=/";

function cookieToken(ctx: ApiContext, req: IncomingMessage): string | undefined {
  const name = cookieName(ctx);
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

const accessOf = (ctx: ApiContext, req: IncomingMessage) => requestAccess(req, ctx.config().server, ctx.opts.port);
/** `Secure` only when the browser reached us over HTTPS (through the proxy). */
const secure = (ctx: ApiContext, req: IncomingMessage) => (accessOf(ctx, req).https ? "; Secure" : "");

const setCookie = (ctx: ApiContext, req: IncomingMessage, res: ServerResponse, token: string) =>
  res.setHeader("set-cookie", `${cookieName(ctx)}=${token}; ${COOKIE_ATTRS}; Max-Age=${SESSION_TTL_MS / 1000}${secure(ctx, req)}`);
const clearCookie = (ctx: ApiContext, req: IncomingMessage, res: ServerResponse) =>
  res.setHeader("set-cookie", `${cookieName(ctx)}=; ${COOKIE_ATTRS}; Max-Age=0${secure(ctx, req)}`);

interface Current {
  token: string;
  user: User;
}

/** The signed-in account of a request, or undefined. A session of a missing or blocked account does not count. */
function currentSession(ctx: ApiContext, req: IncomingMessage): Current | undefined {
  const token = cookieToken(ctx, req);
  const session = findSession(token);
  if (!token || !session) return undefined;
  const user = getUser(session.userId);
  if (!user || user.status !== "active") return undefined;
  // With an identity provider only provider sessions and the break-glass admin's session count; without one, provider records
  // have sessions only while a directory is supplied (#1708)
  const fits = hasIdentityProvider() ? user.source === "provider" || isBreakGlass(user) : user.source !== "provider" || hasDirectory();
  return fits ? { token, user } : undefined;
}

const IDENTITY_DOWN = "sign-in is not working; try again in a moment";

/** What the browser may know about the account: never the hash. */
const viewFields = (u: Pick<User, "role" | "view">) => ({ view: viewOf(u), views: viewsFor(u.role) });
const publicFields = (u: User) => ({ id: u.id, name: u.name, email: u.email, role: u.role, ...viewFields(u), ...(u.source === "provider" ? { provider: true as const } : {}) });
const sessionBody = (c: Current) => ({ user: publicFields(c.user), csrfToken: csrfToken(c.token) });

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A password exactly as sent: no trimming, and spaces count. The password policy decides what is allowed. */
function passwordOf(body: Record<string, unknown>): string {
  const v = body.password;
  if (typeof v !== "string") throw new HttpError(400, `"password" must be a string`);
  return v;
}

/** Passes with a session (and a matching CSRF token unless the call only reads) and gives the account. Else 401 or 403. */
export async function requireSession(ctx: ApiContext, req: IncomingMessage, method: string): Promise<User> {
  // A service token has its own path (server.ts). Here (the files of plugins) it is refused and audited, and its request never falls back to a cookie.
  const bearer = serviceBearer(req);
  if (bearer !== undefined) refuseBearer(ctx, bearer, method, "plugin file", clientLabel(req));
  const cur = await guarded(ctx, () => currentSession(ctx, req));
  if (!cur) throw new HttpError(401, "sign in first");
  if (method !== "GET" && method !== "HEAD") {
    const sent = req.headers["x-csrf-token"];
    if (typeof sent !== "string" || !sameToken(sent, csrfToken(cur.token))) throw new HttpError(403, "bad CSRF token");
  }
  // a provider session asks the provider again on every call, a directory session every 5 minutes; a break-glass session is not rechecked
  const recheck = recheckOf(ctx, req, cur);
  if (!recheck) return cur.user;
  const check = await guarded(ctx, () => recheck);
  if (check.kind === "error") throw new HttpError(503, IDENTITY_DOWN);
  if (check.kind !== "ok") throw new HttpError(401, "sign in first");
  return check.user;
}

/** The id of the request's session (the hash of the cookie token, never the token), or undefined without a cookie. */
export function sessionKey(ctx: ApiContext, req: IncomingMessage): string | undefined {
  const token = cookieToken(ctx, req);
  return token ? sessionId(token) : undefined;
}

/** The signed-in account of a request. Only `viewRunning` calls it: it needs the caller read fresh from the session. */
export function sessionUser(ctx: ApiContext, req: IncomingMessage): User {
  // a service request is the account of its token, never the cookie that may come with it
  const bearer = serviceBearer(req);
  if (bearer !== undefined) {
    const service = findServiceByToken(bearer);
    if (!service) throw new HttpError(401, "this service token is not valid");
    return resolveActing(service); // the same acting user as the request itself (#876)
  }
  const cur = currentSession(ctx, req);
  if (!cur) throw new HttpError(401, "sign in first");
  return cur.user;
}

/**
 * The account of an open stream's request, as sessionUser gives it, but a provider session is asked again first (#1711), as
 * requireSession does on every call. Throws when the provider no longer knows the session, so the stream ends.
 */
export async function sessionUserFresh(ctx: ApiContext, req: IncomingMessage): Promise<User> {
  if (serviceBearer(req) !== undefined) return sessionUser(ctx, req);
  const cur = currentSession(ctx, req);
  if (!cur) throw new HttpError(401, "sign in first");
  const recheck = recheckOf(ctx, req, cur);
  if (!recheck) return cur.user;
  const check = await recheck;
  if (check.kind !== "ok") throw new HttpError(401, "sign in first");
  return check.user;
}

/** True while the request still has a live session; false when it ended or the store cannot be read. */
export function sessionAlive(ctx: ApiContext, req: IncomingMessage): boolean {
  try {
    const bearer = serviceBearer(req);
    if (bearer !== undefined) {
      // a revoked, expired or blocked service ends its open streams, and so does a person it acts for who can no longer sign in
      const service = findServiceByToken(bearer);
      if (!service) return false;
      resolveActing(service);
      return true;
    }
    return currentSession(ctx, req) !== undefined;
  } catch {
    return false;
  }
}

function notMoved() {
  if (homeMoved()) throw new HttpError(503, "the data folder moved; the server restarts onto it — try again in a minute");
}

/** A sign-in line that could not be written: file and kind only. The sign-in goes on. */
const auditLost = (ctx: ApiContext) => ctx.opts.log?.("auth: audit.jsonl cannot-write");

/** Adds the `failed` sign-in line. Does not wait for a held lock, and never throws. */
function auditFailedSignIn(ctx: ApiContext, userId?: string): void {
  try {
    writeAudit("anonymous", { action: "sign-in", result: "failed", ...(userId ? { userId } : {}) }, 0);
  } catch {
    auditLost(ctx);
  }
}

/** The mapping of groups to roles (#1705), read when the provider's answer is there, so a change of config.yaml applies to the call in flight. */
const groupRowsOf = (ctx: ApiContext) => () => ctx.config().identity.group_roles;

/** The recheck of a session, or undefined when it needs none (a local or break-glass account). See recheckProviderSession and recheckDirectorySession. */
function recheckOf(ctx: ApiContext, req: IncomingMessage, cur: Current): Promise<SessionCheck> | undefined {
  if (cur.user.source !== "provider") return undefined;
  const check = hasIdentityProvider() ? recheckProviderSession(req, cookieName(ctx), cur, groupRowsOf(ctx)) : recheckDirectorySession(cur, groupRowsOf(ctx));
  return check.then((c) => {
    if (c.kind === "ok" && c.auditFailed) auditLost(ctx); // a grant-change line is pending or lost (#1847)
    return c;
  });
}

/** GET /api/session while an identity provider is active: recheck a live provider session, else sign in whoever the provider names. */
async function providerSessionView(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  const flags = { identityProvider: true, setupNeeded: false, ...(hasIdentityRedirect() ? { identitySignIn: true } : {}) };
  const cur = await guarded(ctx, () => currentSession(ctx, req));
  if (cur) {
    if (cur.user.source !== "provider") return send(res, 200, { ...sessionBody(cur), ...flags }); // break-glass: no recheck
    const check = await guarded(ctx, () => recheckProviderSession(req, cookieName(ctx), cur, groupRowsOf(ctx)));
    if (check.kind === "ok") {
      if (check.auditFailed) auditLost(ctx);
      return send(res, 200, { ...sessionBody({ token: cur.token, user: check.user }), ...flags });
    }
    if (check.kind === "error") return send(res, 200, { user: null, identityError: true, ...flags });
    clearCookie(ctx, req, res); // revoked or refused: the next call signs in again
    return send(res, 200, { user: null, ...flags });
  }
  notMoved();
  const old = cookieToken(ctx, req);
  const r = await guarded(ctx, () => providerSignIn(req, cookieName(ctx), old ? sessionId(old) : undefined, groupRowsOf(ctx)));
  if (r.kind === "ok") {
    if (r.auditFailed) auditLost(ctx);
    setCookie(ctx, req, res, r.token);
    return send(res, 200, { ...sessionBody({ token: r.token, user: r.user }), ...flags });
  }
  if (r.kind === "error") return send(res, 200, { user: null, identityError: true, ...flags });
  if (r.kind === "blocked" || r.kind === "no-access") auditFailedSignIn(ctx, r.id);
  send(res, 200, { user: null, ...flags });
}

async function signIn(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  notMoved();
  const body = await readJson(req);
  const { accounts, clients } = throttlesOf(ctx);
  const typed = str(body, "email").trim(); // case kept: only the directory gets it
  const email = typed.toLowerCase();
  const password = passwordOf(body);
  const client = clientKey(req);
  refuse(clients.check(client));
  // Nothing long is kept or hashed: an over-long address is a wrong sign-in that counts for the address only.
  if (email.length > MAX_EMAIL) {
    clients.count(client);
    throw new HttpError(401, BAD_LOGIN);
  }
  refuse(worst(clients.check(client), accounts.check(email)));
  if (checking >= MAX_CHECKS) throw new HttpError(429, BUSY);
  // Count the try before the slow password check (no await between the check and the count): requests that run at the
  // same time must not all pass the limit. A right password gives the address try back (below).
  let stored = false;
  try {
    stored = findUserByEmail(email) !== undefined;
  } catch {
    // the check below reports an unreadable file
  }
  const clientTry = clients.count(client);
  accounts.count(email, { keep: stored });
  checking++;
  await guarded(ctx, async () => {
    const user = await checkSignIn(email, password).finally(() => checking--);
    if (!user) {
      // the directory is asked only after the local check failed, so a local account always wins with its own password (#1708)
      if (hasDirectory() && !hasIdentityProvider()) return await finishDirectorySignIn(ctx, req, res, { typed, email, password }, clientTry);
      auditFailedSignIn(ctx, findUserByEmail(email)?.id);
      throw new HttpError(401, BAD_LOGIN);
    }
    // With an identity provider only the break-glass admin may use a password; any other account looks like a wrong password.
    const glass = hasIdentityProvider();
    if (glass && !isBreakGlass(user)) {
      auditFailedSignIn(ctx, user.id);
      throw new HttpError(401, BAD_LOGIN);
    }
    if (user.status === "blocked") {
      accounts.clear(email);
      clientTry.giveBack();
      auditFailedSignIn(ctx, user.id);
      throw new HttpError(403, "this account is blocked");
    }
    const old = cookieToken(ctx, req);
    // A right password for an account with a second factor (or one that must set it up) starts no session: it asks for a
    // code. The counters stay as they are; only a finished sign-in clears them.
    const step = secondStepOf(user);
    if (step) {
      if (user.passwordHash === undefined) throw new HttpError(401, BAD_LOGIN);
      let enrolment: { secret: string } | undefined;
      if (step === "enroll") {
        try {
          enrolment = startEnrollment(user.id);
        } catch (e) {
          if (e instanceof SecondFactorError) throw new HttpError(409, "the second factor changed; sign in again");
          throw e;
        }
      }
      const challenge = throttlesOf(ctx).challenges.add({
        userId: user.id, email, verifiedHash: user.passwordHash, breakGlass: glass, mode: step, replaces: old ? sessionId(old) : undefined, passwordTry: clientTry,
      });
      return void send(res, 200, { secondFactor: step, challenge, ...(enrolment ? { secret: enrolment.secret, uri: otpauthUri(enrolment.secret, user.email) } : {}) });
    }
    const started = startSession(user.id, user.passwordHash, old ? sessionId(old) : undefined, { audit: !glass, breakGlass: glass });
    if (!started) {
      auditFailedSignIn(ctx, user.id);
      throw new HttpError(401, BAD_LOGIN);
    }
    if (glass) ctx.opts.log?.(`! auth: break-glass sign-in by local admin ${user.id} while an identity provider is active`);
    if (started.auditFailed) auditLost(ctx);
    accounts.clear(email);
    clientTry.giveBack();
    setCookie(ctx, req, res, started.token);
    send(res, 200, sessionBody({ token: started.token, user: started.user }));
  });
}

const DIRECTORY_DOWN = "the directory is not answering; a directory account cannot sign in now — try again in a moment";
const NO_DIRECTORY_ACCESS = "your directory groups give no access here; ask an admin";

/**
 * The directory step of POST /api/session (#1708), after the local check failed. The directory gets the name as typed; the
 * throttles keep the lower-cased e-mail. A right password gives the counters back, like a local sign-in.
 */
async function finishDirectorySignIn(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  who: { typed: string; email: string; password: string },
  clientTry: { giveBack: () => void },
): Promise<void> {
  const { accounts } = throttlesOf(ctx);
  const old = cookieToken(ctx, req);
  const r = await directorySignIn(who.typed, who.password, old ? sessionId(old) : undefined, groupRowsOf(ctx));
  if (r.kind === "error") throw new HttpError(503, DIRECTORY_DOWN);
  if (r.kind === "none") {
    auditFailedSignIn(ctx, findUserByEmail(who.email)?.id);
    throw new HttpError(401, BAD_LOGIN);
  }
  // the password was right
  accounts.clear(who.email);
  clientTry.giveBack();
  if (r.kind === "blocked") {
    auditFailedSignIn(ctx, r.id);
    throw new HttpError(403, "this account is blocked");
  }
  if (r.kind === "no-access") {
    auditFailedSignIn(ctx, r.id);
    throw new HttpError(403, NO_DIRECTORY_ACCESS);
  }
  if (r.auditFailed) auditLost(ctx);
  setCookie(ctx, req, res, r.token);
  send(res, 200, sessionBody({ token: r.token, user: r.user }));
}

/** Ends a session by id. Best effort: a failure is logged, never thrown. */
function endSession(ctx: ApiContext, id: string): void {
  try {
    revokeSession(id);
  } catch {
    ctx.opts.log?.("auth: sessions.json cannot-write");
  }
}

const WRONG_CODE = "wrong code";

/**
 * POST /api/session/second-factor { challenge, code } (#1704): the second step of a sign-in. The order is fixed:
 * check the code read-only, save the session, use the code up (or turn the factor on), then send the cookie. If using
 * the code up fails or finds it used, the new session is revoked and no cookie is sent. If it committed but the lock could
 * not be released, the sign-in still succeeds. The session the browser came with is dropped only after the code is used
 * up (best effort) and is kept on every failure.
 */
async function secondFactorSignIn(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  notMoved();
  const body = await readJson(req);
  const { accounts, clients, challenges } = throttlesOf(ctx);
  const client = clientKey(req);
  refuse(clients.check(client));
  const token = body.challenge;
  const c = challenges.find(token);
  if (!c) {
    clients.count(client);
    throw new HttpError(401, "the sign-in took too long; sign in again");
  }
  const code = body.code;
  if (typeof code !== "string" || code.length > 32) throw new HttpError(400, `"code" must be a text of at most 32 characters`);
  if (hasIdentityProvider() !== c.breakGlass) {
    challenges.drop(token);
    throw new HttpError(401, BAD_LOGIN);
  }
  refuse(worst(clients.check(client), accounts.check(c.email)));
  const clientTry = clients.count(client);
  accounts.count(c.email, { keep: true });
  await guarded(ctx, () => {
    const enroll = c.mode === "enroll";
    const fits = enroll ? enrollmentCodeFits(c.userId, code) : secondFactorCodeFits(c.userId, code) !== undefined;
    if (!fits) {
      auditFailedSignIn(ctx, c.userId);
      throw new HttpError(401, WRONG_CODE);
    }
    const started = startSession(c.userId, c.verifiedHash, undefined, { audit: !c.breakGlass, breakGlass: c.breakGlass });
    if (!started) {
      challenges.drop(token);
      auditFailedSignIn(ctx, c.userId);
      throw new HttpError(401, BAD_LOGIN);
    }
    let unlockFailed = false;
    const onUnlockFailed = () => {
      unlockFailed = true;
    };
    let recoveryCodes: string[] | undefined;
    let recoveryLeft: number | undefined;
    let committed = false;
    try {
      if (enroll) {
        const r = confirmEnrollment(c.userId, code, c.userId, c.verifiedHash, undefined, onUnlockFailed);
        recoveryCodes = r?.recoveryCodes;
        committed = r !== undefined;
      } else {
        const r = useSecondFactorCode(c.userId, code, c.verifiedHash, undefined, onUnlockFailed);
        recoveryLeft = r?.kind === "recovery" ? r.recoveryLeft : undefined;
        committed = r !== undefined;
      }
    } catch (e) {
      endSession(ctx, sessionId(started.token));
      auditFailedSignIn(ctx, c.userId);
      throw e;
    }
    if (!committed) {
      endSession(ctx, sessionId(started.token));
      auditFailedSignIn(ctx, c.userId);
      throw new HttpError(401, WRONG_CODE);
    }
    // committed: the code is used up, so the sign-in stands even if the lock could not be released
    if (unlockFailed) ctx.opts.log?.("auth: second-factors.json cannot-unlock");
    if (c.breakGlass) ctx.opts.log?.(`! auth: break-glass sign-in by local admin ${c.userId} while an identity provider is active`);
    if (started.auditFailed) auditLost(ctx);
    // the session the browser came with is dropped only now; every failure above keeps it
    if (c.replaces) endSession(ctx, c.replaces);
    challenges.drop(token);
    accounts.clear(c.email);
    clientTry.giveBack();
    c.passwordTry.giveBack();
    setCookie(ctx, req, res, started.token);
    send(res, 200, { ...sessionBody({ token: started.token, user: started.user }), ...(recoveryCodes ? { recoveryCodes } : {}), ...(recoveryLeft !== undefined ? { recoveryLeft } : {}) });
  });
}

const DEAD_LINK = "this link is not valid any more; ask your admin for a new one";

/** Sets the first password with a one-time link. No session. Every token that is not a live link gets the same answer. */
async function setPasswordWithLink(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  notMoved();
  const body = await readJson(req);
  const password = passwordOf(body);
  const token = typeof body.token === "string" ? body.token : "";
  const { accounts, clients } = throttlesOf(ctx);
  const client = clientKey(req);
  refuse(clients.check(client));
  if (checking >= MAX_CHECKS) throw new HttpError(429, BUSY);
  const clientTry = clients.count(client);
  checking++;
  await guarded(ctx, async () => {
    let user;
    try {
      user = await redeemPasswordLink(token, password).finally(() => checking--);
    } catch (e) {
      // a live link with a refused password is not a guess at a token: the try is given back
      if (e instanceof UserError) {
        clientTry.giveBack();
        throw new HttpError(400, e.message);
      }
      throw e;
    }
    if (!user) throw new HttpError(400, DEAD_LINK);
    clientTry.giveBack();
    accounts.clear(user.email); // the wrong tries before the first password must not lock out the first sign-in
    // an invited Simple account that has never signed in: the sign-in page then opens the Get started guide
    send(res, 200, { ok: true, ...(viewOf(user) === "simple" && user.lastSignIn === null ? { guide: true } : {}) });
  });
}

async function setup(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  notMoved();
  if (hasIdentityProvider()) throw new HttpError(409, "an identity provider is in charge of sign-in");
  if (!accessOf(ctx, req).local) throw new HttpError(403, "the first account can only be created on the Mac itself");
  const body = await readJson(req);
  const name = str(body, "name");
  const email = str(body, "email");
  const password = passwordOf(body);
  const taken = new HttpError(409, "an admin account exists already");
  await guarded(ctx, async () => {
    if (hasAdmin()) throw taken;
    let user: User;
    try {
      user = await createUser({ name, email, password, role: "admin" }, { onlyIfNoAdmin: true, bySelf: true });
    } catch (e) {
      if (e instanceof UserError) throw e.code === "admin-exists" ? taken : new HttpError(400, e.message);
      throw e;
    }
    const started = startSession(user.id, user.passwordHash);
    if (!started) throw new Error("no session after setup");
    setCookie(ctx, req, res, started.token);
    try {
      adoptRuns(ctx.opts.runsDir, ctx.opts.log); // runs of older versions have no owner: the first admin takes them
    } catch {
      ctx.opts.log?.("! could not give runs to the first admin; the server tries again later"); // the account exists: setup succeeded
    }
    send(res, 201, sessionBody({ token: started.token, user: started.user }));
  });
}

/** The routes that need no session: POST /api/identity/finish (#2055), GET /api/live and /api/ready, GET/POST/DELETE /api/session, POST /api/setup, POST /api/set-password and POST /api/forgot-password. */
export async function authRoutes(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string): Promise<boolean> {
  // POST /api/session/second-factor (#1704) finishes a sign-in that asked for a code; it needs no session
  if (seg.length === 2 && seg[0] === "session" && seg[1] === "second-factor" && method === "POST") return await secondFactorSignIn(ctx, req, res), true;
  // GET /api/identity/start and /callback (#1706): an identity provider that signs in at another site; no session
  if (seg.length === 2 && seg[0] === "identity" && method === "GET" && (seg[1] === "start" || seg[1] === "callback")) {
    notMoved();
    const step = seg[1];
    await guarded(ctx, () => identityRedirectRoute(ctx, req, res, step, cookieName(ctx)));
    return true;
  }
  // POST /api/identity/finish (#2055): the sign-in answer that the provider's site posts as a form; no session
  if (seg.length === 2 && seg[0] === "identity" && seg[1] === "finish" && method === "POST") {
    notMoved();
    await guarded(ctx, () => identityFinishRoute(ctx, req, res, cookieName(ctx)));
    return true;
  }
  if (seg.length !== 1) return false;
  // Liveness for a container's health check (#1369): no session, from anywhere, says nothing.
  if (seg[0] === "live" && method === "GET") return send(res, 200, { ok: true }), true;
  // Readiness for the supervisor after an update: no session, answered only to a program on this machine, says nothing.
  if (seg[0] === "ready" && method === "GET") {
    if (!isLoopback(req.socket.remoteAddress) || req.headers["x-forwarded-for"] !== undefined) throw new HttpError(404, "not found");
    return send(res, 200, { ok: true }), true;
  }
  if (seg[0] === "setup" && method === "POST") return await setup(ctx, req, res), true;
  if (seg[0] === "set-password" && method === "POST") return await setPasswordWithLink(ctx, req, res), true;
  if (seg[0] === "forgot-password" && method === "POST") {
    notMoved();
    return await forgotPasswordRoute(ctx, req, res, throttlesOf(ctx), clientKey(req)), true;
  }
  if (seg[0] !== "session") return false;
  if (method === "GET") {
    if (hasIdentityProvider()) return await providerSessionView(ctx, req, res), true;
    await guarded(ctx, async () => {
      let cur = currentSession(ctx, req);
      const passwordReset = resetMailReady(ctx.config()) ? { passwordReset: true } : {};
      const directory = hasDirectory() ? { directory: true } : {};
      // a directory session is rechecked here too (#1708): an expired check never gives a signed-in answer
      const recheck = cur ? recheckOf(ctx, req, cur) : undefined;
      if (cur && recheck) {
        const check = await recheck;
        // the directory does not answer: nobody is shown as signed in, the cookie stays, and the sign-in form can still be used for local accounts
        if (check.kind === "error") return void send(res, 200, { user: null, directoryError: true, setupNeeded: false, ...passwordReset, ...directory });
        if (check.kind === "ok") cur = { token: cur.token, user: check.user };
        else {
          clearCookie(ctx, req, res);
          cur = undefined;
        }
      }
      send(res, 200, { user: cur ? publicFields(cur.user) : null, ...(cur ? { csrfToken: csrfToken(cur.token) } : {}), setupNeeded: !hasAdmin(), ...passwordReset, ...directory });
    });
    return true;
  }
  if (method === "POST") return await signIn(ctx, req, res), true;
  if (method === "DELETE") {
    notMoved();
    await guarded(ctx, async () => {
      const cur = currentSession(ctx, req);
      if (cur) {
        const sent = req.headers["x-csrf-token"];
        if (typeof sent !== "string" || !sameToken(sent, csrfToken(cur.token))) throw new HttpError(403, "bad CSRF token");
        revokeSession(sessionId(cur.token));
      }
      // an identity provider with its own session ends it too (#1706); the local session is revoked and its cookie cleared in any case
      const lines = [`${cookieName(ctx)}=; ${COOKIE_ATTRS}; Max-Age=0${secure(ctx, req)}`];
      let providerEnded = true;
      if (hasIdentityRedirect()) {
        // the provider ends its own session and names the cookies to clear; a failure is told, not hidden (the local session is gone anyway)
        const out = await redirectIdentity("logout", identityRequest(req, cookieName(ctx)));
        if (out.kind === "ok") lines.push(...providerCookieLines(out.redirect.cookies ?? [], accessOf(ctx, req).https));
        else providerEnded = false;
      }
      res.setHeader("set-cookie", lines);
      if (!providerEnded) throw new HttpError(503, "you are signed out here, but the account system did not end its session; try again");
      send(res, 200, { ok: true });
    });
    return true;
  }
  return false;
}

export const SHARING_NOT_IN_PREVIEW = "the sharing answer of another account is not shown or changed";
export const SHARING_OFF = "metrics sharing is switched off by an admin";

const sharingFields = (u: User, allowed: boolean) => ({ allowed, answer: sharingAnswer(u), changed: u.metricsSharing?.changed ?? null });

/**
 * GET and PUT /api/account/metrics-sharing (#887): the caller's own answer to "may the metrics of my runs be shared?".
 * There is no account id: an admin's preview of another account (`?as=`) is refused for both methods.
 */
async function metricsSharingRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, method: string, user: User): Promise<boolean> {
  if (method !== "GET" && method !== "PUT") return false;
  if (asParam(req) !== undefined) throw new HttpError(403, SHARING_NOT_IN_PREVIEW);
  const allowed = ctx.config().metrics_sharing.allowed;
  if (method === "GET") return send(res, 200, sharingFields(user, allowed)), true;
  const body = await readJson(req);
  const answer = body.answer;
  if (answer !== "yes" && answer !== "no") throw new HttpError(400, '"answer" must be "yes" or "no"');
  if (!allowed) throw new HttpError(409, SHARING_OFF);
  await guarded(ctx, () => {
    try {
      send(res, 200, sharingFields(setMetricsSharing(user.id, answer), true));
    } catch (e) {
      if (e instanceof UserError) throw new HttpError(e.code === "not-found" ? 404 : 403, e.message);
      throw e;
    }
  });
  return true;
}

const SECOND_FACTOR_SUB = new Set(["confirm", "off", "recovery-codes"]);

/** A SecondFactorError as the 4xx the caller sees. */
function factorHttpError(e: SecondFactorError): HttpError {
  if (e.code === "gone") return new HttpError(401, "sign in first");
  return new HttpError(409, e.code === "on" ? "the second factor is on already" : e.code === "off" ? "the second factor is not on" : "an admin requires a second factor");
}

/**
 * GET/POST /api/account/second-factor and its confirm, off and recovery-codes calls (#1704): the signed-in account's own
 * second factor. The key and the recovery codes are shown once, in the answer that makes them; GET never has them.
 */
async function secondFactorRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, user: User): Promise<boolean> {
  const sub = seg[2];
  const known = sub === undefined ? method === "GET" || method === "POST" : method === "POST" && SECOND_FACTOR_SUB.has(sub);
  if (!known) return false;
  if (asParam(req) !== undefined) throw new HttpError(403, "the second factor of another account is not shown or changed");
  if (user.source === "provider") {
    if (method === "GET") {
      // the requirement is an install setting: the Users page of a provider admin reads it here
      await guarded(ctx, () => send(res, 200, { available: false, on: false, recoveryLeft: 0, required: secondFactorStatus(user.id).required }));
      return true;
    }
    throw new HttpError(409, PROVIDER_ACCOUNT);
  }
  if (method === "GET") {
    await guarded(ctx, () => send(res, 200, { available: true, ...secondFactorStatus(user.id) }));
    return true;
  }
  notMoved();
  const body = sub === undefined || sub === "recovery-codes" ? await readOptionalJson(req) : await readJson(req);
  const code = body.code;
  if ((sub === "confirm" || sub === "off") && (typeof code !== "string" || code === "" || code.length > 32)) throw new HttpError(400, `"code" must be the code from your authenticator app`);
  const codeText = typeof code === "string" ? code : "";
  await guarded(ctx, () => {
    try {
      if (sub === undefined) {
        const { secret } = startEnrollment(user.id);
        return send(res, 200, { secret, uri: otpauthUri(secret, user.email) });
      }
      if (sub === "confirm") {
        const r = confirmEnrollment(user.id, codeText, user.id);
        if (!r) throw new HttpError(400, "wrong code, or the set-up ran out; start again");
        return send(res, 200, { on: true, recoveryCodes: r.recoveryCodes });
      }
      if (sub === "recovery-codes") return send(res, 200, { recoveryCodes: newRecoveryCodes(user.id) });
      // off: counted like a password change (one counter per e-mail, shared with sign-in); a right code gives the tries back
      const { accounts, clients } = throttlesOf(ctx);
      const client = clientKey(req);
      refuse(worst(clients.check(client), accounts.check(user.email)));
      const clientTry = clients.count(client);
      accounts.count(user.email, { keep: true });
      if (!disableSecondFactor(user.id, codeText)) throw new HttpError(403, WRONG_CODE);
      accounts.clear(user.email);
      clientTry.giveBack();
      return send(res, 200, { on: false });
    } catch (e) {
      if (e instanceof SecondFactorError) throw factorHttpError(e);
      throw e;
    }
  });
  return true;
}

/** GET and PUT /api/me/view: the account's own view (GET also carries the contact text of the Help page). It changes what the display shows, never what the server allows. */
export const meRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] === "account" && seg[1] === "metrics-sharing" && seg.length === 2) return metricsSharingRoute(ctx, req, res, method, user);
  if (seg[0] === "account" && seg[1] === "second-factor" && seg.length <= 3) return secondFactorRoute(ctx, req, res, seg, method, user);
  if (seg[0] !== "me" || seg[1] !== "view" || seg.length !== 2) return false;
  if (method === "GET") return send(res, 200, { ...viewFields(user), helpContact: ctx.config().simple.help_contact ?? "" }), true;
  if (method !== "PUT") return false;
  const body = await readJson(req);
  const view = body.view;
  if (!isView(view)) throw new HttpError(400, '"view" must be simple, advanced or admin');
  if (!viewsFor(user.role).includes(view)) throw new HttpError(403, "this view is not open to your role");
  await guarded(ctx, () => {
    try {
      send(res, 200, viewFields(setView(user.id, view)));
    } catch (e) {
      if (e instanceof UserError) throw new HttpError(e.code === "not-found" ? 404 : 403, e.message);
      throw e;
    }
  });
  return true;
};

/**
 * POST /api/password: the signed-in account changes its own password. The current password counts as a sign-in try
 * for the e-mail and the client address (one counter per e-mail, shared with sign-in); a right one gives them back.
 * The caller's session stays, the account's other sessions end.
 */
export const passwordRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg.length !== 1 || seg[0] !== "password" || method !== "POST") return false;
  notMoved();
  if (user.source === "provider") throw new HttpError(409, PROVIDER_ACCOUNT);
  const body = await readJson(req);
  if (typeof body.current !== "string" || body.current === "") throw new HttpError(400, `"current" must be the current password`);
  const password = passwordOf(body);
  try {
    checkPassword(password);
  } catch (e) {
    if (e instanceof UserError) throw new HttpError(400, e.message);
    throw e;
  }
  const current = body.current;
  const { accounts, clients } = throttlesOf(ctx);
  const client = clientKey(req);
  refuse(worst(clients.check(client), accounts.check(user.email)));
  if (checking >= MAX_CHECKS) throw new HttpError(429, BUSY);
  const clientTry = clients.count(client);
  accounts.count(user.email, { keep: true });
  checking++;
  await guarded(ctx, async () => {
    const token = cookieToken(ctx, req);
    try {
      await changePassword(user.id, current, password, { keepSession: token ? sessionId(token) : undefined }).finally(() => checking--);
    } catch (e) {
      if (e instanceof UserError) throw new HttpError(e.code === "wrong-password" ? 403 : 400, e.message);
      throw e;
    }
    accounts.clear(user.email);
    clientTry.giveBack();
    send(res, 200, { ok: true });
  });
  return true;
};
