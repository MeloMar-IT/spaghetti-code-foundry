import { types } from "node:util";
import { z } from "zod";
import { WORKSPACE_ID_RE } from "../workspaces/list.js";
import { GroupNameSchema, MAX_GROUPS } from "./group-roles.js";

/**
 * The identity provider (#833): the slot for the one plugin that says who is signing in, and the strict check of its answer.
 * It knows nothing about HTTP or files. It imports only zod, workspaces/list.ts and group-roles.ts (which imports only those), so plugins/load.ts can use it without
 * an import cycle. This is also the access-system contract (#1775): `workspace` and `groups` are its optional parts, and
 * `identityProviderContract()` (identity-contract.ts) tests a provider against it. Nothing the provider says (an error, an answer) is ever passed on as text: only the fixed reasons below.
 */

export const IDENTITY_TIMEOUT_MS = 5_000;
export const MAX_RESOLVING = 8;

/** What the provider sees of a request. A deeply frozen copy; the session cookie is removed. */
export interface IdentityRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly remoteAddress: string;
}
export interface IdentityAnswer {
  id: string;
  name: string;
  roles: ("admin" | "user")[];
  workspace?: string;
  /** The groups of the person (#1705), at most 200. They decide the access when `identity.group_roles` has rows. */
  groups?: string[];
  /** The GitHub login of the person (#1711). Kept in memory only; used by `platform_access`. */
  platformLogin?: string;
}
/** What a plugin gives `api.identityProvider`. `resolve` may be synchronous or return a promise. */
export interface IdentityProvider {
  resolve(request: Readonly<IdentityRequest>, signal: AbortSignal): IdentityAnswer | null | PromiseLike<IdentityAnswer | null>;
  /**
   * Optional (#1706): answers a redirect for a provider that signs in at another site. `start` and `callback` are the routes
   * GET /api/identity/start and /callback; `logout` is DELETE /api/session (end the provider's session, and name the cookies to clear
   * with `maxAgeSeconds: 0`; a failure makes the sign-out answer 503, with the local session ended).
   */
  redirect?(step: RedirectStep, request: Readonly<IdentityRequest>, signal: AbortSignal): IdentityRedirect | PromiseLike<IdentityRedirect>;
  /**
   * Optional (#2055): takes the sign-in answer that the provider's own site posts as a form to POST /api/identity/finish (no session
   * needed; the route is open to a POST from another site, so the provider must verify the answer itself). `form` is a frozen copy of
   * the posted fields. The location must be a path on this server. A cross-site POST does not carry the `SameSite=Lax` cookies set at
   * `start`, so the location is usually GET /api/identity/callback, where the Lax flow cookie is sent again.
   */
  finish?(request: Readonly<IdentityRequest>, form: Readonly<Record<string, string>>, signal: AbortSignal): IdentityRedirect | PromiseLike<IdentityRedirect>;
}
export type RedirectStep = "start" | "callback" | "logout";
export interface IdentityCookie {
  name: string;
  value: string;
  maxAgeSeconds: number;
}
export interface IdentityRedirect {
  location: string;
  cookies?: IdentityCookie[];
}
/** The only cookie names a provider may set. The session cookie (`scf_session_<port>`) can never match. */
export const IDENTITY_COOKIE_RE = /^scf_idp_[a-z0-9_]{1,32}$/;
export const MAX_REDIRECTING = 8;
/** Extra places only `logout` may use, so that waiting start and callback calls can never stop a sign-out from ending a session. */
export const LOGOUT_RESERVE = 4;
export type Resolution =
  | { kind: "user"; id: string; name: string; role: "admin" | "user"; workspace?: string; groups?: string[]; platformLogin?: string }
  | { kind: "none" }
  | { kind: "error" };

export const REASON_THREW = "identityProvider resolve() failed; nobody is signed in";
export const REASON_TIMEOUT = "identityProvider resolve() did not answer within 5 s; nobody is signed in";
export const REASON_BAD = "identityProvider resolve() gave an answer that is not valid; nobody is signed in";
export const REASON_BUSY = "identityProvider resolve() has 8 calls waiting; nobody is signed in";
export const REASON_TAKEN = "identityProvider resolve() named a local account; nobody is signed in";
export const REASON_GROUPS = "identityProvider groups give more than 20 roles; nobody is signed in";

export const REASON_REDIRECT_THREW = "identityProvider redirect() failed; nobody is signed in";
export const REASON_REDIRECT_TIMEOUT = "identityProvider redirect() did not answer within 5 s; nobody is signed in";
export const REASON_REDIRECT_BAD = "identityProvider redirect() gave an answer that is not valid; nobody is signed in";
export const REASON_REDIRECT_BUSY = "identityProvider redirect() has 8 calls waiting; nobody is signed in";

export const REASON_FINISH_THREW = "identityProvider finish() failed; nobody is signed in";
export const REASON_FINISH_TIMEOUT = "identityProvider finish() did not answer within 5 s; nobody is signed in";
export const REASON_FINISH_BAD = "identityProvider finish() gave an answer that is not valid; nobody is signed in";
export const REASON_FINISH_BUSY = "identityProvider finish() has 8 calls waiting; nobody is signed in";

/** The result of asking the provider for a redirect. */
export type RedirectOutcome = { kind: "ok"; redirect: IdentityRedirect } | { kind: "error" };

interface Supplier {
  owner: string;
  plugin: string;
  provider: IdentityProvider;
  report: (reason: string) => void;
}
interface Slot extends Supplier {
  reported: Set<string>;
  pending: number;
  redirecting: number;
  finishing: number;
}
let slot: Slot | undefined;

/** A GitHub login: 1 to 39 letters, digits and single dashes, not starting or ending with a dash. No overlapping quantifiers. */
export const GITHUB_LOGIN_RE = /^[A-Za-z\d](?:[A-Za-z\d]|-(?=[A-Za-z\d])){0,38}$/;
const MAX_LOGINS = 10_000;
// The GitHub login each signed-in provider account named last, by account id. Memory only, oldest dropped first.
const platformLogins = new Map<string, string>();

/** The GitHub login the identity provider gave for a provider account (#1711), or undefined. */
export const providerPlatformLogin = (id: string): string | undefined => platformLogins.get(id);

function rememberLogin(id: string, login: string | undefined): void {
  platformLogins.delete(id);
  if (login === undefined) return;
  platformLogins.set(id, login);
  if (platformLogins.size > MAX_LOGINS) {
    const oldest = platformLogins.keys().next();
    if (!oldest.done) platformLogins.delete(oldest.value);
  }
}

/** Takes the one supplier slot. */
export function supplyIdentity(s: Supplier): "ok" | { taken: string } {
  if (slot) return { taken: slot.plugin };
  slot = { ...s, reported: new Set(), pending: 0, redirecting: 0, finishing: 0 };
  return "ok";
}

export function disposeIdentity(owner: string): void {
  if (slot?.owner === owner) {
    slot = undefined;
    platformLogins.clear();
  }
}

export const hasIdentityProvider = (): boolean => slot !== undefined;
/** True when the provider has a `redirect()` function (#1706). */
export const hasIdentityRedirect = (): boolean => typeof slot?.provider.redirect === "function";

/** True when the provider has a `finish()` function (#2055). */
export const hasIdentityFinish = (): boolean => typeof slot?.provider.finish === "function";

function problem(s: Slot, reason: string): void {
  if (s.reported.has(reason)) return;
  s.reported.add(reason);
  try {
    s.report(reason);
  } catch {
    /* a failing report must not reach the caller */
  }
}

/** Reports a fixed reason once per supplier. A throwing report is swallowed. */
export function reportIdentityProblem(reason: string): void {
  if (slot) problem(slot, reason);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const ANSWER_FIELDS: readonly string[] = ["id", "name", "roles", "workspace", "groups", "platformLogin"];

const AnswerSchema = z
  .object({
    id: z.uuid(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((s) => !CONTROL.test(s), { message: "has a control character" }),
    roles: z
      .array(z.enum(["admin", "user"]))
      .min(1)
      .max(2)
      .refine((l) => new Set(l).size === l.length, { message: "names a role twice" }),
    workspace: z.string().regex(WORKSPACE_ID_RE).optional(),
    groups: z
      .array(GroupNameSchema)
      .max(MAX_GROUPS)
      .refine((l) => new Set(l).size === l.length, { message: "names a group twice" })
      .optional(),
    platformLogin: z.string().regex(GITHUB_LOGIN_RE).optional(),
  })
  .strict();

/**
 * Why an answer is not valid, as "<field path>: <fixed reason>", or undefined when it is valid. For the contract tests only
 * (`identityProviderContract`): the runtime never uses it. It never shows a value or a key name, and never throws.
 */
export function identityAnswerProblem(value: unknown): string | undefined {
  if (value === null) return "the answer is null, not a person";
  try {
    const p = AnswerSchema.safeParse(value);
    if (p.success) return undefined;
    const issue = p.error.issues[0];
    if (!issue) return "the value is not valid";
    // a key name comes from the provider: only the field names we know are shown
    const where =
      issue.path.length > 0
        ? issue.path.map((x) => (typeof x === "number" ? String(x) : typeof x === "string" && ANSWER_FIELDS.includes(x) ? x : "field")).join(".")
        : "the value";
    const reason = issue.code === "unrecognized_keys" ? "has a key that is not allowed" : issue.message;
    return `${where}: ${reason}`;
  } catch {
    return "the value is not valid";
  }
}

/** null is "nobody"; a valid answer is a user (id lower-cased, name trimmed); anything else is an error. Never throws. */
export function readIdentityAnswer(value: unknown): Resolution {
  if (value === null) return { kind: "none" };
  try {
    const p = AnswerSchema.safeParse(value);
    if (!p.success) return { kind: "error" };
    const a = p.data;
    return {
      kind: "user",
      id: a.id.toLowerCase(),
      name: a.name,
      role: a.roles.includes("admin") ? "admin" : "user",
      ...(a.workspace !== undefined ? { workspace: a.workspace } : {}),
      ...(a.groups !== undefined ? { groups: a.groups } : {}),
      ...(a.platformLogin !== undefined ? { platformLogin: a.platformLogin } : {}),
    };
  } catch {
    return { kind: "error" };
  }
}

function deepFreeze<T extends object>(o: T): Readonly<T> {
  return Object.freeze(o);
}

/** The deeply frozen copy of a request that the provider gets. The runtime and the contract tests use the same one. */
export function frozenIdentityRequest(request: IdentityRequest): IdentityRequest {
  return deepFreeze({
    method: request.method,
    url: request.url,
    headers: deepFreeze({ ...request.headers }),
    remoteAddress: request.remoteAddress,
  });
}

/**
 * Asks the provider who the request is. Never throws or rejects. No supplier gives an error. The deadline starts before the
 * call; a synchronous answer that took longer is refused too. A slot is freed only when the call settles.
 */
export async function resolveIdentity(request: IdentityRequest, o: { timeoutMs?: number } = {}): Promise<Resolution> {
  const s = slot;
  if (!s) return { kind: "error" };
  const done = await callWithDeadline(s, "pending", MAX_RESOLVING, (signal) => s.provider.resolve(frozenIdentityRequest(request), signal), o.timeoutMs ?? IDENTITY_TIMEOUT_MS);
  if (done.kind === "busy") problem(s, REASON_BUSY);
  else if (done.kind === "timeout") problem(s, REASON_TIMEOUT);
  else if (done.kind === "threw") problem(s, REASON_THREW);
  if (done.kind !== "ok") return { kind: "error" };
  const a = readIdentityAnswer(done.value);
  // an answer that arrives after the supplier was disposed or replaced stores nothing
  if (slot === s && a.kind === "user") rememberLogin(a.id, a.platformLogin);
  if (a.kind === "error") problem(s, REASON_BAD);
  else cleared(s, RESOLVE_REASONS);
  return a;
}

const RESOLVE_REASONS: readonly string[] = [REASON_THREW, REASON_TIMEOUT, REASON_BAD, REASON_BUSY];

/** A function that works again removes its own reasons, so they are reported again if the fault comes back. */
function cleared(s: Slot, reasons: readonly string[]): void {
  for (const r of reasons) s.reported.delete(r);
}

/**
 * True when a provider marked a thrown value "the request was refused" (an own data property `signInRefused: true`). A Proxy is
 * never looked into (no trap runs) and counts as a fault; no getter is called. Never throws.
 */
function markOf(e: unknown, name: string): boolean {
  try {
    if (typeof e !== "object" || e === null || types.isProxy(e)) return false;
    return Object.getOwnPropertyDescriptor(e, name)?.value === true;
  } catch {
    return false;
  }
}

export const isSignInRefusal = (e: unknown): boolean => markOf(e, "signInRefused");
const isUnproven = (v: unknown): boolean => markOf(v, "unproven");

/** The problems of the identity provider as they are now: fixed reasons with the plugin label. Empty with no provider. */
export function identityProblems(): { plugin: string; reason: string }[] {
  if (!slot) return [];
  const plugin = slot.plugin;
  return [...slot.reported].map((reason) => ({ plugin, reason }));
}

type Deadline = { kind: "ok"; value: unknown } | { kind: "busy" } | { kind: "timeout" } | { kind: "threw" } | { kind: "refused" };

/**
 * Runs one provider call with the shared rules: at most `max` calls waiting (counted in `counter` until each settles, also after the
 * deadline), a deadline that starts before the call (a synchronous answer that took longer is refused too), and an abort signal.
 */
async function callWithDeadline(
  s: Slot,
  counter: "pending" | "redirecting" | "finishing",
  max: number,
  fn: (signal: AbortSignal) => unknown,
  timeoutMs: number,
): Promise<Deadline> {
  if (s[counter] >= max) return { kind: "busy" };
  const controller = new AbortController();
  s[counter]++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  let call: Promise<unknown>;
  try {
    call = Promise.resolve(fn(controller.signal));
  } catch (e) {
    call = Promise.reject(e);
  }
  // the call keeps counting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void call.then(
    () => void s[counter]--,
    () => void s[counter]--,
  );
  try {
    const r = await Promise.race([call.then((v) => ({ v })), limit]);
    if (r === "timeout" || performance.now() - started > timeoutMs) return { kind: "timeout" };
    return { kind: "ok", value: r.v };
  } catch (e) {
    return isSignInRefusal(e) ? { kind: "refused" } : { kind: "threw" };
  } finally {
    clearTimeout(timer);
  }
}

const COOKIE_VALUE_RE = /^[A-Za-z0-9_-]{0,512}$/;
const MAX_LOCATION = 2_048;
const MAX_COOKIES = 4;
const MAX_COOKIE_AGE = 86_400;
// eslint-disable-next-line no-control-regex
const LOCATION_BAD = /[\s\u0000-\u001f\u007f-\u009f]/;
// Only printable ASCII: Node refuses any other character in a Location header, which would turn a valid-looking answer into a 500.
const LOCATION_NOT_ASCII = /[^\u0021-\u007e]/;

function locationOk(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_LOCATION || LOCATION_BAD.test(v) || LOCATION_NOT_ASCII.test(v)) return false;
  if (v.startsWith("/")) return v[1] !== "/" && v[1] !== "\\";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost");
}

const RedirectSchema = z
  .object({
    location: z.string().refine(locationOk, { message: "is not a valid location" }),
    // the mark "this call did not reach the provider" (#2150): read by isUnproven(), never part of the answer
    unproven: z.boolean().optional(),
    cookies: z
      .array(
        z
          .object({
            name: z.string().regex(IDENTITY_COOKIE_RE),
            value: z.string().regex(COOKIE_VALUE_RE),
            maxAgeSeconds: z.number().int().min(0).max(MAX_COOKIE_AGE),
          })
          .strict(),
      )
      .max(MAX_COOKIES)
      .refine((l) => new Set(l.map((c) => c.name)).size === l.length, { message: "names a cookie twice" })
      .optional(),
  })
  .strict();

/**
 * A valid redirect answer, or undefined. Never throws. With `sameSite`, the location must be a path on this server (an absolute
 * URL is refused): `finish` answers a route that other sites can post to, so it must not be an open redirect.
 */
export function readIdentityRedirect(value: unknown, o?: { sameSite?: boolean }): IdentityRedirect | undefined {
  try {
    const p = RedirectSchema.safeParse(value);
    if (!p.success) return undefined;
    const d = p.data;
    if (o?.sameSite === true && !d.location.startsWith("/")) return undefined;
    return { location: d.location, ...(d.cookies !== undefined ? { cookies: d.cookies.map((c) => ({ name: c.name, value: c.value, maxAgeSeconds: c.maxAgeSeconds })) } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Asks the provider for a redirect (#1706). Never throws or rejects. No provider, or one without `redirect`, gives an error.
 * Same deadline and counting rules as resolveIdentity, with its own counter.
 */
export async function redirectIdentity(step: RedirectStep, request: IdentityRequest, o?: { timeoutMs?: number }): Promise<RedirectOutcome> {
  const s = slot;
  const redirect = s?.provider.redirect;
  if (!s || typeof redirect !== "function") return { kind: "error" };
  const copy = frozenIdentityRequest(request);
  return askRedirect(
    s,
    (signal) => redirect.call(s.provider, step, copy, signal),
    {
      counter: "redirecting",
      max: step === "logout" ? MAX_REDIRECTING + LOGOUT_RESERVE : MAX_REDIRECTING,
      reasons: { threw: REASON_REDIRECT_THREW, timeout: REASON_REDIRECT_TIMEOUT, bad: REASON_REDIRECT_BAD, busy: REASON_REDIRECT_BUSY },
      sameSite: false,
      timeoutMs: o?.timeoutMs ?? IDENTITY_TIMEOUT_MS,
    },
  );
}

interface AskHow {
  counter: "redirecting" | "finishing";
  max: number;
  reasons: { threw: string; timeout: string; bad: string; busy: string };
  sameSite: boolean;
  timeoutMs: number;
}

/** One redirect-shaped provider call with the shared deadline, counting and checking; reports the fixed reasons once each. */
async function askRedirect(s: Slot, fn: (signal: AbortSignal) => unknown, how: AskHow): Promise<RedirectOutcome> {
  const done = await callWithDeadline(s, how.counter, how.max, fn, how.timeoutMs);
  if (done.kind === "busy") problem(s, how.reasons.busy);
  else if (done.kind === "timeout") problem(s, how.reasons.timeout);
  else if (done.kind === "threw") problem(s, how.reasons.threw);
  if (done.kind !== "ok") return { kind: "error" };
  const r = readIdentityRedirect(done.value, { sameSite: how.sameSite });
  if (!r) {
    problem(s, how.reasons.bad);
    return { kind: "error" };
  }
  // a redirect that did not reach the provider (marked `unproven`) proves nothing, so it clears nothing
  if (!isUnproven(done.value)) cleared(s, Object.values(how.reasons));
  return { kind: "ok", redirect: r };
}

/**
 * Gives the provider the sign-in answer that its site posted (#2055). Never throws or rejects. No provider, or one without `finish`,
 * gives an error. The form is copied into a frozen object without a prototype. Own counter, so other sites cannot use up the
 * places of start and callback. The location of the answer must be a path on this server.
 */
export async function finishIdentity(request: IdentityRequest, form: Readonly<Record<string, string>>, o?: { timeoutMs?: number }): Promise<RedirectOutcome> {
  const s = slot;
  const finish = s?.provider.finish;
  if (!s || typeof finish !== "function") return { kind: "error" };
  const copy = frozenIdentityRequest(request);
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(form)) if (typeof v === "string") fields[k] = v;
  const frozen = Object.freeze(fields);
  return askRedirect(s, (signal) => finish.call(s.provider, copy, frozen, signal), {
    counter: "finishing",
    max: MAX_REDIRECTING,
    reasons: { threw: REASON_FINISH_THREW, timeout: REASON_FINISH_TIMEOUT, bad: REASON_FINISH_BAD, busy: REASON_FINISH_BUSY },
    sameSite: true,
    timeoutMs: o?.timeoutMs ?? IDENTITY_TIMEOUT_MS,
  });
}
