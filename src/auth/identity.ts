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
}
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

interface Supplier {
  owner: string;
  plugin: string;
  provider: IdentityProvider;
  report: (reason: string) => void;
}
interface Slot extends Supplier {
  reported: Set<string>;
  pending: number;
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
  slot = { ...s, reported: new Set(), pending: 0 };
  return "ok";
}

export function disposeIdentity(owner: string): void {
  if (slot?.owner === owner) {
    slot = undefined;
    platformLogins.clear();
  }
}

export const hasIdentityProvider = (): boolean => slot !== undefined;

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
  if (s.pending >= MAX_RESOLVING) {
    problem(s, REASON_BUSY);
    return { kind: "error" };
  }
  const timeoutMs = o.timeoutMs ?? IDENTITY_TIMEOUT_MS;
  const copy = frozenIdentityRequest(request);
  const controller = new AbortController();
  s.pending++;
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
    call = Promise.resolve(s.provider.resolve(copy, controller.signal));
  } catch (e) {
    call = Promise.reject(e);
  }
  // the call keeps counting as pending until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void call.then(
    () => void s.pending--,
    () => void s.pending--,
  );
  try {
    const r = await Promise.race([call.then((v) => ({ v })), limit]);
    if (r === "timeout" || performance.now() - started > timeoutMs) {
      problem(s, REASON_TIMEOUT);
      return { kind: "error" };
    }
    const a = readIdentityAnswer(r.v);
    // an answer that arrives after the supplier was disposed or replaced stores nothing
    if (slot === s && a.kind === "user") rememberLogin(a.id, a.platformLogin);
    if (a.kind === "error") problem(s, REASON_BAD);
    return a;
  } catch {
    problem(s, REASON_THREW);
    return { kind: "error" };
  } finally {
    clearTimeout(timer);
  }
}
