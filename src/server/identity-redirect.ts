import type { IncomingMessage, ServerResponse } from "node:http";
import { hasIdentityRedirect, redirectIdentity, type IdentityCookie, type RedirectStep } from "../auth/identity.js";
import { HttpError } from "./http.js";
import { identityRequest } from "./identity-session.js";
import { requestAccess } from "./net.js";
import type { ApiContext } from "./server.js";

/**
 * GET /api/identity/start and /api/identity/callback (#1706): the routes of an identity provider that signs people in at another
 * site (OIDC). They need no session. The provider's `redirect()` says where the browser goes and which `scf_idp_*` cookies to set;
 * this file owns the HTTP side: the status, the headers and the cookie attributes. Nothing the provider says is shown to the browser
 * as text: a failure answers one fixed sentence.
 */

const FAILED = "The account system is not answering right now. Go back and try again.";

/** HttpOnly, SameSite=Lax (the browser comes back from the provider by a link), Path=/; `Secure` when the browser used https. */
const attrs = (secure: boolean, maxAge: number): string => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

/** The `set-cookie` lines of the cookies a provider asked for. */
export const providerCookieLines = (cookies: readonly IdentityCookie[], secure: boolean): string[] =>
  cookies.map((c) => `${c.name}=${c.value}; ${attrs(secure, c.maxAgeSeconds)}`);

export async function identityRedirectRoute(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  step: Exclude<RedirectStep, "logout">,
  sessionCookie: string,
): Promise<void> {
  if (!hasIdentityRedirect()) throw new HttpError(404, "no identity provider with its own sign-in page is set up");
  const r = await redirectIdentity(step, identityRequest(req, sessionCookie));
  if (r.kind !== "ok") {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(FAILED);
    return;
  }
  const secure = requestAccess(req, ctx.config().server, ctx.opts.port).https;
  res.writeHead(302, {
    location: r.redirect.location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    ...(r.redirect.cookies?.length ? { "set-cookie": providerCookieLines(r.redirect.cookies, secure) } : {}),
  });
  res.end();
}
