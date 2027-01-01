import { createHash, randomBytes } from "node:crypto";
import { OidcError, addressOk, callProvider, createKeyStore, discover, pkcePair, readJson, readTokenRefusal, subjectId, verifyIdToken, CACHE_MS } from "./oidc-token.js";

export { OidcError };

/**
 * Marks a redirect "this call did not reach the provider" (#2150), so the core does not clear a listed fault on it. The property is
 * not enumerable: a Foundry that does not know the mark and checks the keys of the answer strictly still accepts it.
 */
function unproven(answer) {
  return Object.defineProperty(answer, "unproven", { value: true, enumerable: false });
}

/**
 * OIDC sign-in (#1706): the authorization-code flow with PKCE, for the identity-provider slot (plugin API 0.12). The client
 * secret is a stored token credential named in `client_secret_name`, read with api.secret() each time it is used. Sessions and
 * pending sign-ins live in memory only: a restart signs people out. Errors hold fixed words only.
 */

const ALLOWED = ["issuer", "client_id", "client_secret_name", "redirect_url", "groups_claim", "scopes", "session_hours"];
/** What the plugin needs: its options and the stored token named in client_secret_name. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "client_secret_name" }] };
export const apiVersion = "0.12";
export const kind = "identity";

/**
 * The cookie names of one installation. A cookie name is per host, not per port, so the names carry 8 hex characters made from
 * the origin of redirect_url: two Foundry servers on one host do not overwrite or clear each other's cookies.
 */
export function cookieNames(redirectUrl) {
  const h = createHash("sha256").update(new URL(redirectUrl).origin).digest("hex").slice(0, 8);
  return { flow: `scf_idp_flow_${h}`, session: `scf_idp_session_${h}` };
}
const FLOW_SECONDS = 600;
const MAX_FLOWS = 1_000;
const MAX_SESSIONS = 10_000;
const MAX_GROUPS = 200;
const CLAIM_RE = /^[A-Za-z0-9_.:/-]{1,100}$/;
const SCOPE_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const DEFAULT_SCOPES = ["openid", "profile", "email"];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason) => new Error(`oidc plugin: ${reason}`);
const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max && v === v.trim() && !CONTROL.test(v);

function plainAddress(v, what) {
  if (typeof v !== "string" || v.length > 500 || /\s/.test(v) || !addressOk(v)) throw fail(`${what} must be an https address (http only to this computer)`);
  const u = new URL(v);
  if (u.search || u.hash) throw fail(`${what} must have no query or fragment`);
  return u;
}

/**
 * Checks the options. The errors name option keys only, never a value. The issuer is kept exactly as configured: the provider's
 * own `issuer` and every token must equal it.
 */
export function parseOidcOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) {
      throw fail("the client secret is not an option: save it on the Credentials page as a token and name it with client_secret_name");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  plainAddress(o.issuer, "issuer");
  if (!text(o.client_id, 255)) throw fail("client_id must be 1 to 255 characters");
  if (!text(o.client_secret_name, 100) || o.client_secret_name.toLowerCase().startsWith("repo:")) {
    throw fail("client_secret_name must be the name of a stored token (1 to 100 characters)");
  }
  const redirect = plainAddress(o.redirect_url, "redirect_url");
  if (redirect.pathname !== "/api/identity/callback") throw fail("redirect_url must end with /api/identity/callback");
  if (o.groups_claim !== undefined && (typeof o.groups_claim !== "string" || !CLAIM_RE.test(o.groups_claim))) {
    throw fail("groups_claim must be a claim name of 1 to 100 letters, digits and . _ : / -");
  }
  let extra = [];
  if (o.scopes !== undefined) {
    if (!Array.isArray(o.scopes) || o.scopes.length > 10 || !o.scopes.every((s) => typeof s === "string" && SCOPE_RE.test(s))) {
      throw fail("scopes must be a list of at most 10 scope names");
    }
    extra = o.scopes;
  }
  let hours = 8;
  if (o.session_hours !== undefined) {
    if (!Number.isInteger(o.session_hours) || o.session_hours < 1 || o.session_hours > 24) throw fail("session_hours must be a whole number from 1 to 24");
    hours = o.session_hours;
  }
  return {
    issuer: o.issuer,
    clientId: o.client_id,
    secretName: o.client_secret_name,
    redirectUrl: o.redirect_url,
    ...(o.groups_claim !== undefined ? { groupsClaim: o.groups_claim } : {}),
    scopes: [...new Set([...DEFAULT_SCOPES, ...extra])],
    sessionHours: hours,
  };
}

/** The value of a cookie of the request, or undefined. */
function cookieOf(request, name) {
  for (const part of (request.headers?.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** The claim at a name, or a dotted path (`realm_access.roles`). Own properties only. */
function claimAt(claims, path) {
  if (Object.hasOwn(claims, path)) return claims[path];
  let cur = claims;
  for (const step of path.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, step)) return undefined;
    cur = cur[step];
  }
  return cur;
}

/** The group names of a claim: valid, unique, at most 200. `dropped` tells that something was left out. */
export function groupsOf(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const seen = new Set();
  let dropped = value !== undefined && !Array.isArray(value) && typeof value !== "string";
  for (const g of list) {
    const ok = typeof g === "string" && g.length >= 1 && g.length <= 256 && g === g.trim() && !CONTROL.test(g);
    if (!ok || (!seen.has(g) && seen.size >= MAX_GROUPS)) dropped = true;
    else if (seen.size < MAX_GROUPS) seen.add(g);
  }
  return { groups: [...seen], dropped };
}

function nameOf(claims) {
  for (const k of ["name", "preferred_username", "email"]) {
    const v = claims[k];
    if (typeof v !== "string") continue;
    const clean = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 100).trim();
    if (clean) return clean;
  }
  return "OIDC user";
}

const forget = (map, max) => {
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
};

/**
 * The provider for the identity slot. `deps.secret()` gives the stored client secret (read for each use); `deps.fetch` and
 * `deps.now` (milliseconds) are for tests.
 */
export function createOidcProvider(opts, deps) {
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const warn = deps.warn ?? ((m) => console.warn(m));
  const flows = new Map(); // state -> { nonce, verifier, at }
  const sessions = new Map(); // id -> { answer, until }
  let discovered; // { doc, keys, at }
  let warnedGroups = false;

  async function provider(signal) {
    if (discovered && now() - discovered.at < CACHE_MS) return discovered;
    const doc = await discover(opts.issuer, fetchFn, signal);
    discovered = { doc, keys: createKeyStore(doc.jwks_uri, fetchFn, now), at: now() };
    return discovered;
  }

  const names = cookieNames(opts.redirectUrl);
  const clearFlow = { name: names.flow, value: "", maxAgeSeconds: 0 };
  const clearSession = { name: names.session, value: "", maxAgeSeconds: 0 };

  /** Drops the flows that are older than 10 minutes (the map is in the order of their start). */
  function dropExpiredFlows() {
    for (const [state, f] of flows) {
      if (now() - f.at <= FLOW_SECONDS * 1000) return;
      flows.delete(state);
    }
  }

  async function start(signal) {
    const p = await provider(signal);
    dropExpiredFlows();
    // at the limit a new start is refused: a flood of starts never pushes out a person who is signing in
    if (flows.size >= MAX_FLOWS) throw new OidcError("too many sign-ins are waiting");
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    flows.set(state, { nonce, verifier, at: now() });
    const url = new URL(p.doc.authorization_endpoint);
    const q = url.searchParams;
    q.set("response_type", "code");
    q.set("client_id", opts.clientId);
    q.set("redirect_uri", opts.redirectUrl);
    q.set("scope", opts.scopes.join(" "));
    q.set("state", state);
    q.set("nonce", nonce);
    q.set("code_challenge", challenge);
    q.set("code_challenge_method", "S256");
    // a start proves nothing about a fault: its discovery may be fresh while the token endpoint still fails, so only a callback clears (#2150)
    return unproven({ location: url.toString(), cookies: [{ name: names.flow, value: state, maxAgeSeconds: FLOW_SECONDS }] });
  }

  async function exchange(p, code, verifier, signal) {
    const secret = deps.secret();
    if (typeof secret !== "string" || secret === "") throw new OidcError("no client secret is stored");
    const basic = Buffer.from(`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(secret)}`).toString("base64");
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: opts.redirectUrl, code_verifier: verifier });
    const res = await callProvider(fetchFn, p.doc.token_endpoint, {
      method: "POST",
      signal,
      headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    const answer = res?.status === 400 ? await readTokenRefusal(res) : await readJson(res);
    if (typeof answer.id_token !== "string") throw new OidcError("the provider gave no ID token");
    return answer.id_token;
  }

  function answerOf(claims) {
    const answer = { id: subjectId(opts.issuer, claims.sub), name: nameOf(claims), roles: ["user"] };
    if (opts.groupsClaim !== undefined) {
      const g = groupsOf(claimAt(claims, opts.groupsClaim));
      if (g.dropped && !warnedGroups) {
        warnedGroups = true;
        warn("oidc plugin: some group names were left out (not valid, or more than 200)");
      }
      answer.groups = g.groups;
    }
    return answer;
  }

  async function callback(request, signal) {
    const url = new URL(request.url, "http://localhost");
    const cookie = cookieOf(request, names.flow);
    const state = url.searchParams.get("state");
    if (url.searchParams.has("error")) {
      // the person said no at the provider (for example access_denied): back to the Foundry, signed in as nobody
      if (cookie !== undefined) flows.delete(cookie);
      // no call reached the provider, so this proves nothing about a fault (#2150)
      return unproven({ location: "/", cookies: [clearFlow] });
    }
    const code = url.searchParams.get("code");
    if (cookie === undefined || state === null || state !== cookie || code === null || code === "" || code.length > 2048) throw new OidcError("the sign-in cannot be matched", { refused: true });
    const flow = flows.get(state);
    flows.delete(state); // one use only
    if (!flow || now() - flow.at > FLOW_SECONDS * 1000) throw new OidcError("the sign-in expired", { refused: true });
    const p = await provider(signal);
    const idToken = await exchange(p, code, flow.verifier, signal);
    const claims = await verifyIdToken(idToken, {
      issuer: opts.issuer,
      clientId: opts.clientId,
      nonce: flow.nonce,
      now,
      key: (kid, alg) => p.keys.key(kid, alg, signal),
    });
    const id = randomBytes(32).toString("base64url");
    sessions.set(id, { answer: answerOf(claims), until: now() + opts.sessionHours * 3_600_000 });
    forget(sessions, MAX_SESSIONS);
    return { location: "/", cookies: [{ name: names.session, value: id, maxAgeSeconds: opts.sessionHours * 3600 }, clearFlow] };
  }

  return {
    resolve(request) {
      const id = cookieOf(request, names.session);
      const s = id === undefined ? undefined : sessions.get(id);
      if (!s) return null;
      if (s.until <= now()) {
        sessions.delete(id);
        return null;
      }
      return { ...s.answer, roles: [...s.answer.roles], ...(s.answer.groups ? { groups: [...s.answer.groups] } : {}) };
    },
    async redirect(step, request, signal) {
      try {
        if (step === "start") return await start(signal);
        if (step === "callback") return await callback(request, signal);
        const id = cookieOf(request, names.session);
        if (id !== undefined) sessions.delete(id);
        // a local sign-out never reaches the provider, so it proves nothing about a fault (#2150)
        return unproven({ location: "/", cookies: [clearSession, clearFlow] });
      } catch (e) {
        throw e instanceof OidcError ? e : new OidcError("the sign-in failed");
      }
    },
  };
}

export function register(api) {
  if (typeof api?.identityProvider !== "function" || typeof api?.secret !== "function") throw fail("needs plugin API 0.12 or later");
  const opts = parseOidcOptions(api.options);
  let present = false;
  try {
    present = api.secret(opts.secretName) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("oidc plugin: no client secret is stored under the name given in client_secret_name; sign-in fails until an admin saves it on the Credentials page");
  api.identityProvider(createOidcProvider(opts, { secret: () => api.secret(opts.secretName) }));
}
