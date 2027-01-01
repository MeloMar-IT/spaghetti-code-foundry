import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { inflateRaw } from "node:zlib";
import { promisify } from "node:util";
import samlLib from "@node-saml/node-saml";
import { createSamlCache } from "./saml-cache.js";

const { SAML } = samlLib;
const inflate = promisify(inflateRaw);

/**
 * SAML 2.0 sign-in (#2056): the Foundry starts the sign-in (SP-initiated, HTTP-Redirect binding) and takes the identity provider's
 * answer on POST /api/identity/finish (#2055). Every answer is checked by @node-saml/node-saml (signature, audience, time,
 * InResponseTo, replay); this file has no XML or signature code. Sessions and pending sign-ins live in memory only. Every refusal is
 * a SamlError with one fixed reason: nothing of the answer or the library's message is passed on.
 */

const ALLOWED = ["sign_in_url", "idp_certificate", "entity_id", "finish_url", "groups_attribute", "clock_skew_seconds"];
/** What the plugin needs: its options. It holds no secret (the certificate is public). */
export const needs = { settings: [...ALLOWED] };
export const apiVersion = "0.15";
export const kind = "identity";

export const COOKIES = Object.freeze({ flow: "scf_idp_saml_flow", session: "scf_idp_saml_session" });

/** The fixed reasons. Every refusal of a sign-in is one of these. */
export const REASONS = Object.freeze({
  unknownFlow: "saml plugin: the sign-in is not known or has expired",
  unmatched: "saml plugin: the sign-in cannot be matched",
  expired: "saml plugin: the sign-in code is not valid or has expired",
  signature: "saml plugin: the answer is not signed by the identity provider",
  time: "saml plugin: the answer is not valid at this time",
  audience: "saml plugin: the answer is not meant for this service",
  replayed: "saml plugin: the answer was already used",
  request: "saml plugin: the answer does not belong to this sign-in",
  refused: "saml plugin: the identity provider did not sign the person in",
  invalid: "saml plugin: the answer is not valid",
  busy: "saml plugin: too many sign-ins are waiting",
  failed: "saml plugin: the sign-in failed",
  debugLog: "saml plugin: NODE_DEBUG enables node-saml logging, which can print answer content; unset it",
  keyMaterial: "saml plugin: idp_certificate must be a public certificate or public key; a private key is not accepted",
});

/** Marks a redirect "this call did not reach the provider" (#2150); not enumerable, as in the OIDC plugin. */
const unproven = (answer) => Object.defineProperty(answer, "unproven", { value: true, enumerable: false });

// A made-up, resent or altered answer looks like these, so they are "the request was refused" (#2150): the core does not report them.
// `busy`, `failed` and a provider's Responder status (mapped to `failed`) are real faults and stay reported.
const REFUSALS = new Set([
  REASONS.unknownFlow,
  REASONS.unmatched,
  REASONS.expired,
  REASONS.signature,
  REASONS.time,
  REASONS.audience,
  REASONS.replayed,
  REASONS.request,
  REASONS.refused,
  REASONS.invalid,
]);

export class SamlError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "SamlError";
    if (REFUSALS.has(reason)) this.signInRefused = true;
  }
}

const FLOW_SECONDS = 600;
const CODE_MS = 60_000;
const SESSION_HOURS = 8;
const MAX_FLOWS = 1_000;
const MAX_CODES = 1_000;
const MAX_ASSERTIONS = 10_000;
const MAX_SESSIONS = 10_000;
const MAX_REMEMBER_MS = 3_600_000;
const MAX_ASSERTION_AGE_MS = 600_000;
const MAX_GROUPS = 200;
const MAX_ID = 2_048;
const MAX_RESPONSE = 60_000;
const ATTR_RE = /^[A-Za-z0-9_.:/@#-]{1,200}$/;
const RELAY_RE = /^[A-Za-z0-9_-]{32}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const NAME_ATTRS = [
  "displayName",
  "name",
  "http://schemas.microsoft.com/identity/claims/displayname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
  "email",
  "mail",
];

const fail = (reason) => new Error(`saml plugin: ${reason}`);
const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max && v === v.trim() && !CONTROL.test(v);
const isLoopback = (h) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

function plainAddress(v, what, { query }) {
  if (typeof v !== "string" || v.length > 500 || CONTROL.test(v) || v.trim() !== v) throw fail(`${what} must be an https address (http only to this computer)`);
  let u;
  try {
    u = new URL(v);
  } catch {
    throw fail(`${what} must be an https address (http only to this computer)`);
  }
  const ok = u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname));
  if (!ok || u.username || u.password) throw fail(`${what} must be an https address (http only to this computer)`);
  if (u.hash || v.includes("#")) throw fail(`${what} must have no fragment`);
  if (!query && u.search) throw fail(`${what} must have no query`);
  return u;
}

/** One certificate item: a PEM certificate, a PEM public key, or bare base64 of a certificate. Returns PEM. Names the key only. */
function certificateOf(item) {
  if (typeof item !== "string" || item.length < 1 || item.length > 16_000) throw fail("idp_certificate must be a certificate of at most 16000 characters");
  if (item.includes("PRIVATE KEY")) throw new SamlError(REASONS.keyMaterial);
  let pem;
  if (item.includes("-----")) {
    const begins = item.split("-----BEGIN ").length - 1;
    if (begins !== 1) throw fail("idp_certificate must hold exactly one certificate or public key in each item");
    pem = item.trim();
    if (!pem.startsWith("-----BEGIN CERTIFICATE-----") && !pem.startsWith("-----BEGIN PUBLIC KEY-----")) {
      throw fail("idp_certificate must be a PEM certificate or PEM public key");
    }
  } else {
    const b64 = item.replace(/\s/g, "");
    if (!BASE64_RE.test(b64)) throw fail("idp_certificate is not a valid certificate");
    pem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END CERTIFICATE-----\n`;
  }
  try {
    createPublicKey(pem);
  } catch {
    throw fail("idp_certificate is not a valid certificate or public key");
  }
  return pem;
}

/**
 * Checks the options. The errors name option keys only, never a value. Returns
 * `{ signInUrl, certs, entityId, finishUrl, groupsAttribute?, skewSeconds }`.
 */
export function parseSamlOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/private|token|password|secret|key/i.test(key)) {
      throw fail("no secret is needed: give only the identity provider's public certificate in idp_certificate");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  plainAddress(o.sign_in_url, "sign_in_url", { query: true });
  const list = Array.isArray(o.idp_certificate) ? o.idp_certificate : [o.idp_certificate];
  if (list.length < 1 || list.length > 3) throw fail("idp_certificate must be 1 to 3 certificates");
  const certs = list.map((c) => certificateOf(c));
  if (!text(o.entity_id, 255)) throw fail("entity_id must be 1 to 255 characters");
  const finish = plainAddress(o.finish_url, "finish_url", { query: false });
  if (!finish.pathname.endsWith("/api/identity/finish")) throw fail("finish_url must end with /api/identity/finish");
  if (o.groups_attribute !== undefined && (typeof o.groups_attribute !== "string" || !ATTR_RE.test(o.groups_attribute))) {
    throw fail("groups_attribute must be an attribute name of 1 to 200 letters, digits and . _ : / @ # -");
  }
  let skewSeconds = 60;
  if (o.clock_skew_seconds !== undefined) {
    if (!Number.isInteger(o.clock_skew_seconds) || o.clock_skew_seconds < 0 || o.clock_skew_seconds > 600) {
      throw fail("clock_skew_seconds must be a whole number from 0 to 600");
    }
    skewSeconds = o.clock_skew_seconds;
  }
  return {
    signInUrl: o.sign_in_url,
    certs,
    entityId: o.entity_id,
    finishUrl: o.finish_url,
    ...(o.groups_attribute !== undefined ? { groupsAttribute: o.groups_attribute } : {}),
    skewSeconds,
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

/** The group names of an attribute value: valid, unique, at most 200. `dropped` tells that something was left out. */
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

function attributeOf(profile, name) {
  const attrs = profile.attributes;
  if (!attrs || typeof attrs !== "object" || !Object.hasOwn(attrs, name)) return undefined;
  return attrs[name];
}

function nameOf(profile) {
  for (const k of NAME_ATTRS) {
    const v = attributeOf(profile, k);
    if (typeof v !== "string") continue;
    const clean = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 100).trim();
    if (clean) return clean;
  }
  return "SAML user";
}

/** The account id: a UUID from SHA-256 of the unambiguous pair [issuer, nameID]. */
function accountId(issuer, nameId) {
  const h = createHash("sha256").update(JSON.stringify([issuer, nameId])).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Drops the oldest entries over `max`. */
const forget = (map, max) => {
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
};

/** node-saml's own error for a provider's error status (it carries the XML status). */
const isStatusError = (e) => e instanceof Error && typeof e.xmlStatus === "string";

/** Maps node-saml's error to one fixed reason, by words of its message. Unknown cases fail closed as `invalid`. */
function reasonOf(e) {
  if (e instanceof SamlError) return e.message;
  const m = e instanceof Error ? e.message : "";
  if (m.includes("already been received")) return REASONS.replayed;
  if (m.includes("InResponseTo")) return REASONS.request;
  if (m.includes("audience") || m.includes("AudienceRestriction")) return REASONS.audience;
  if (m.includes("not yet valid") || m.includes("expired") || m.includes("No valid subject confirmation")) return REASONS.time;
  if (m.toLowerCase().includes("signature")) return REASONS.signature;
  return REASONS.invalid;
}

/** True when NODE_DEBUG would make node-saml write the raw error (which can hold answer text) to stderr. */
function debugLogOn(env) {
  for (const item of env.split(/[\s,]+/)) {
    if (item === "") continue;
    const pattern = item.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*");
    if (new RegExp(`^${pattern}$`, "i").test("node-saml")) return true;
  }
  return false;
}

/** The ID of the AuthnRequest in a redirect location (HTTP-Redirect binding: raw deflate, base64). */
async function requestIdOf(location) {
  const b64 = new URL(location).searchParams.get("SAMLRequest");
  if (!b64) throw new SamlError(REASONS.failed);
  const xml = (await inflate(Buffer.from(b64, "base64"), { maxOutputLength: 65_536 })).toString("utf8");
  const at = xml.indexOf(' ID="');
  const end = at < 0 ? -1 : xml.indexOf('"', at + 5);
  const id = end < 0 ? "" : xml.slice(at + 5, end);
  if (id === "" || id.length > 200) throw new SamlError(REASONS.failed);
  return id;
}

/**
 * The provider for the identity slot. `deps` is for tests: `now` (milliseconds, for the plugin's own expiry), `warn`, and `limits`
 * (`flows`, `codes`, `assertions`, `requests`: smaller caps).
 */
export function createSamlProvider(opts, deps = undefined) {
  if (typeof process.env.NODE_DEBUG === "string" && debugLogOn(process.env.NODE_DEBUG)) throw new SamlError(REASONS.debugLog);
  const now = deps?.now ?? (() => Date.now());
  const warn = deps?.warn ?? ((m) => console.warn(m));
  const maxFlows = deps?.limits?.flows ?? MAX_FLOWS;
  const maxCodes = deps?.limits?.codes ?? MAX_CODES;
  const cache = createSamlCache({
    now,
    maxRequests: deps?.limits?.requests ?? MAX_FLOWS,
    maxAssertions: deps?.limits?.assertions ?? MAX_ASSERTIONS,
    requestMs: FLOW_SECONDS * 1000,
    maxRememberMs: MAX_REMEMBER_MS,
    onFull: () => new SamlError(REASONS.busy),
  });
  const samlConfig = {
    entryPoint: opts.signInUrl,
    callbackUrl: opts.finishUrl,
    issuer: opts.entityId,
    audience: opts.entityId,
    idpCert: opts.certs,
    wantAssertionsSigned: true,
    validateInResponseTo: "always",
    rejectReplayedAssertions: true,
    acceptedClockSkewMs: opts.skewSeconds * 1000,
    maxAssertionAgeMs: MAX_ASSERTION_AGE_MS,
    requestIdExpirationPeriodMs: FLOW_SECONDS * 1000,
    cacheProvider: cache,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
  };
  // the lenient instance reads every response; the strict one (the response itself must be signed) tells a provider's own status from a
  // made-up one (#2150). It never gives a sign-in, so it skips the InResponseTo and replay checks, which the lenient call has already used up.
  const saml = new SAML({ ...samlConfig, wantAuthnResponseSigned: false });
  const strict = new SAML({ ...samlConfig, wantAuthnResponseSigned: true, validateInResponseTo: "never", rejectReplayedAssertions: false });
  const flows = new Map(); // relayState -> { requestId, at }
  const codes = new Map(); // code -> { answer, relayState, at }
  const sessions = new Map(); // id -> { answer, until }
  let warnedTransient = false;
  let warnedGroups = false;
  const clearFlow = { name: COOKIES.flow, value: "", maxAgeSeconds: 0 };
  const clearSession = { name: COOKIES.session, value: "", maxAgeSeconds: 0 };

  function dropExpired(map, ms) {
    const t = now();
    for (const [k, v] of map) if (t - v.at > ms) map.delete(k);
  }

  async function start() {
    dropExpired(flows, FLOW_SECONDS * 1000);
    // at the limit a new start is refused: a flood of starts never pushes out a person who is signing in
    if (flows.size >= maxFlows) throw new SamlError(REASONS.busy);
    const relayState = randomBytes(24).toString("base64url");
    const location = await saml.getAuthorizeUrlAsync(relayState, {});
    const requestId = await requestIdOf(location);
    flows.set(relayState, { requestId, at: now() });
    return { location, cookies: [{ name: COOKIES.flow, value: relayState, maxAgeSeconds: FLOW_SECONDS }] };
  }

  function answerOf(profile) {
    const answer = { id: accountId(profile.issuer, profile.nameID), name: nameOf(profile), roles: ["user"] };
    if (opts.groupsAttribute !== undefined) {
      const g = groupsOf(attributeOf(profile, opts.groupsAttribute));
      if (g.dropped && !warnedGroups) {
        warnedGroups = true;
        warn("saml plugin: some group names were left out (not valid, or more than 200)");
      }
      answer.groups = g.groups;
    }
    return answer;
  }

  /**
   * The reason of a provider's own error status, or undefined for any other error (#2150). A Requester status is the person's
   * refusal. Any other status is a provider fault only when the response is signed by the identity provider (the strict instance
   * checks it); an unsigned or wrongly signed response is a refusal, whatever its status says.
   */
  async function statusReason(e, response) {
    if (!isStatusError(e)) return undefined;
    if (/returned Requester error/.test(e.message)) return REASONS.refused;
    try {
      await strict.validatePostResponseAsync({ SAMLResponse: response });
    } catch (again) {
      return isStatusError(again) ? REASONS.failed : REASONS.refused;
    }
    return REASONS.refused;
  }

  async function finish(form) {
    const relayState = form.RelayState;
    if (typeof relayState !== "string" || !RELAY_RE.test(relayState)) throw new SamlError(REASONS.unknownFlow);
    const flow = flows.get(relayState);
    flows.delete(relayState); // one use only, on every exit path
    if (!flow || now() - flow.at > FLOW_SECONDS * 1000) throw new SamlError(REASONS.unknownFlow);
    const response = form.SAMLResponse;
    if (typeof response !== "string" || response.length < 1 || response.length > MAX_RESPONSE || !BASE64_RE.test(response)) throw new SamlError(REASONS.invalid);
    let result;
    try {
      result = await saml.validatePostResponseAsync({ SAMLResponse: response });
    } catch (e) {
      throw new SamlError((await statusReason(e, response)) ?? reasonOf(e));
    }
    const profile = result?.profile;
    if (!profile || result.loggedOut) throw new SamlError(REASONS.refused);
    if (profile.inResponseTo !== flow.requestId) throw new SamlError(REASONS.request);
    if (!text(profile.issuer, MAX_ID) || !text(profile.nameID, MAX_ID)) throw new SamlError(REASONS.invalid);
    if (profile.nameIDFormat === "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" && !warnedTransient) {
      warnedTransient = true;
      warn("saml plugin: the identity provider sends a transient NameID, so the same person gets a new account at each sign-in; ask for a persistent or e-mail NameID");
    }
    dropExpired(codes, CODE_MS);
    if (codes.size >= maxCodes) throw new SamlError(REASONS.busy);
    const code = randomBytes(32).toString("base64url");
    codes.set(code, { answer: answerOf(profile), relayState, at: now() });
    return { location: `/api/identity/callback?code=${code}&RelayState=${relayState}` };
  }

  function callback(request) {
    const url = new URL(request.url, "http://localhost");
    const code = url.searchParams.get("code");
    const relayState = url.searchParams.get("RelayState");
    const entry = typeof code === "string" && CODE_RE.test(code) ? codes.get(code) : undefined;
    if (typeof code === "string") codes.delete(code); // one use only, on every exit path
    const cookie = cookieOf(request, COOKIES.flow);
    if (cookie === undefined || relayState === null || cookie !== relayState) throw new SamlError(REASONS.unmatched);
    if (!entry || entry.relayState !== relayState || now() - entry.at > CODE_MS) throw new SamlError(REASONS.expired);
    const id = randomBytes(32).toString("base64url");
    sessions.set(id, { answer: entry.answer, until: now() + SESSION_HOURS * 3_600_000 });
    forget(sessions, deps?.limits?.sessions ?? MAX_SESSIONS);
    return { location: "/", cookies: [{ name: COOKIES.session, value: id, maxAgeSeconds: SESSION_HOURS * 3600 }, clearFlow] };
  }

  const wrap = (e) => (e instanceof SamlError ? e : new SamlError(REASONS.failed));

  return {
    resolve(request) {
      const id = cookieOf(request, COOKIES.session);
      const s = id === undefined ? undefined : sessions.get(id);
      if (!s) return null;
      if (s.until <= now()) {
        sessions.delete(id);
        return null;
      }
      return { ...s.answer, roles: [...s.answer.roles], ...(s.answer.groups ? { groups: [...s.answer.groups] } : {}) };
    },
    async redirect(step, request) {
      try {
        if (step === "start") return await start();
        if (step === "callback") return callback(request);
        const id = cookieOf(request, COOKIES.session);
        if (id !== undefined) sessions.delete(id);
        // a local sign-out never reaches the provider, so it proves nothing about a fault (#2150)
        return unproven({ location: "/", cookies: [clearSession, clearFlow] });
      } catch (e) {
        throw wrap(e);
      }
    },
    async finish(_request, form) {
      try {
        return await finish(form);
      } catch (e) {
        throw wrap(e);
      }
    },
    /** For tests: how many entries each map holds. */
    sizes: () => ({ flows: flows.size, codes: codes.size, sessions: sessions.size, ...cache.sizes() }),
  };
}

export function register(api) {
  if (typeof api?.identityProvider !== "function") throw fail("needs plugin API 0.15 or later");
  const { sizes: _sizes, ...provider } = createSamlProvider(parseSamlOptions(api.options));
  api.identityProvider(provider);
}
