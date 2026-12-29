import type { IncomingMessage, ServerResponse } from "node:http";
import {
  finishIdentity,
  hasIdentityFinish,
  hasIdentityRedirect,
  redirectIdentity,
  type IdentityCookie,
  type RedirectOutcome,
  type RedirectStep,
} from "../auth/identity.js";
import { readRawBody } from "./api-product-faults.js";
import { HttpError } from "./http.js";
import { identityRequest } from "./identity-session.js";
import { requestAccess } from "./net.js";
import type { ApiContext } from "./server.js";

/**
 * GET /api/identity/start and /api/identity/callback (#1706): the routes of an identity provider that signs people in at another
 * site (OIDC). They need no session. The provider's `redirect()` says where the browser goes and which `scf_idp_*` cookies to set;
 * this file owns the HTTP side: the status, the headers and the cookie attributes. Nothing the provider says is shown to the browser
 * as text: a failure answers one fixed sentence.
 *
 * POST /api/identity/finish (#2055) is the same for a provider whose site posts the sign-in answer as a form (SAML): needs no
 * session, takes only application/x-www-form-urlencoded (at most 64 KiB and 20 fields), and answers 303 to a path on this server.
 */

const FAILED = "The account system is not answering right now. Go back and try again.";

/** The most bytes and fields of a posted sign-in answer. */
export const MAX_FINISH_BYTES = 64 * 1024;
export const MAX_FINISH_FIELDS = 20;

/** HttpOnly, SameSite=Lax (the browser comes back from the provider by a link), Path=/; `Secure` when the browser used https. */
const attrs = (secure: boolean, maxAge: number): string => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

/** The `set-cookie` lines of the cookies a provider asked for. */
export const providerCookieLines = (cookies: readonly IdentityCookie[], secure: boolean): string[] =>
  cookies.map((c) => `${c.name}=${c.value}; ${attrs(secure, c.maxAgeSeconds)}`);

/** Writes the fixed 503, or `status` with the location, no-store, no-referrer and the provider's cookies. */
function answerRedirect(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, r: RedirectOutcome, status: 302 | 303): void {
  if (r.kind !== "ok") {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(FAILED);
    return;
  }
  const secure = requestAccess(req, ctx.config().server, ctx.opts.port).https;
  res.writeHead(status, {
    location: r.redirect.location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    ...(r.redirect.cookies?.length ? { "set-cookie": providerCookieLines(r.redirect.cookies, secure) } : {}),
  });
  res.end();
}

export async function identityRedirectRoute(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  step: Exclude<RedirectStep, "logout">,
  sessionCookie: string,
): Promise<void> {
  if (!hasIdentityRedirect()) throw new HttpError(404, "no identity provider with its own sign-in page is set up");
  const r = await redirectIdentity(step, identityRequest(req, sessionCookie));
  answerRedirect(ctx, req, res, r, 302);
}

/**
 * The posted fields of a form, as a frozen object without a prototype. Linear (URLSearchParams, no regular expression). Stops at the
 * first field over the limit; a name that comes twice is refused.
 */
export function readPostedForm(raw: Buffer): { kind: "ok"; form: Readonly<Record<string, string>> } | { kind: "too-many" } | { kind: "twice" } {
  const form: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const [k, v] of new URLSearchParams(raw.toString("utf8"))) {
    if (k in form) return { kind: "twice" };
    if (++count > MAX_FINISH_FIELDS) return { kind: "too-many" };
    form[k] = v;
  }
  return { kind: "ok", form: Object.freeze(form) };
}

const FORM_TYPE = /^application\/x-www-form-urlencoded(?:;|\s|$)/i;
const CLOSE = { connection: "close" };

export async function identityFinishRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, sessionCookie: string): Promise<void> {
  if (!hasIdentityFinish()) throw new HttpError(404, "no identity provider that takes a posted sign-in answer is set up", CLOSE);
  const type = req.headers["content-type"];
  if (typeof type !== "string" || !FORM_TYPE.test(type)) throw new HttpError(415, "expected application/x-www-form-urlencoded", CLOSE);
  const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (declared > MAX_FINISH_BYTES) throw new HttpError(413, "the sign-in answer is too large", CLOSE);
  const raw = await readRawBody(req, MAX_FINISH_BYTES, "the sign-in answer is too large");
  const parsed = readPostedForm(raw);
  if (parsed.kind === "too-many") throw new HttpError(413, "the sign-in answer has too many fields", CLOSE);
  if (parsed.kind === "twice") throw new HttpError(400, "a field is named twice");
  const r = await finishIdentity(identityRequest(req, sessionCookie), parsed.form);
  answerRedirect(ctx, req, res, r, 303);
}
