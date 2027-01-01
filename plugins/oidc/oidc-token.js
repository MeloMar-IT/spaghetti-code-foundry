import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";

/**
 * The checks of the OIDC plugin (#1706): discovery, the key set, the ID token and the PKCE pair. Only node:crypto and fetch.
 * This is the part that decides who is signed in, so it is small and every refusal has its own test. An error holds a fixed
 * reason word only: never a token, a code, an address or text from the provider.
 */

export class OidcError extends Error {
  /** With `{ refused: true }` the error says "the request was refused" (an own `signInRefused`): the core does not report it (#2150). */
  constructor(reason, o = undefined) {
    super(`oidc: ${reason}`);
    this.name = "OidcError";
    if (o?.refused === true) this.signInRefused = true;
  }
}

export const MAX_BODY = 1_048_576;
export const MAX_TOKEN = 16_384;
export const SKEW_SECONDS = 60;
export const CACHE_MS = 3_600_000;
export const REFETCH_MS = 60_000;
export const ALGORITHMS = ["RS256", "ES256"];

/** https, or http only to this computer. */
export function addressOk(value) {
  if (typeof value !== "string") return false;
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost");
}

/** The body of a response as JSON, at most MAX_BODY bytes. */
export async function readJson(res) {
  const body = res?.body;
  // every early refusal also cancels the body, so no connection stays open
  const drop = async () => {
    try {
      await body?.cancel?.();
    } catch {
      /* the body is dropped anyway */
    }
  };
  if (!res || typeof res.ok !== "boolean" || !res.ok) {
    await drop();
    throw new OidcError("the provider refused the request");
  }
  return parseBody(res);
}

/**
 * The token endpoint answered 400 (#2150). Always rejects. A body with `error: "invalid_grant"` (a made-up, used or expired code) is a
 * refused sign-in, marked so that the core does not report it. Anything else is a fault. The `error` value is only compared, never shown.
 */
export async function readTokenRefusal(res) {
  let body;
  try {
    body = await parseBody(res);
  } catch {
    throw new OidcError("the provider refused the request");
  }
  if (body.error === "invalid_grant") throw new OidcError("the provider refused the sign-in code", { refused: true });
  throw new OidcError("the provider refused the request");
}

/** The JSON body of a response, at most MAX_BODY bytes; the body is cancelled on every path. */
async function parseBody(res) {
  const body = res?.body;
  const drop = async () => {
    try {
      await body?.cancel?.();
    } catch {
      /* the body is dropped anyway */
    }
  };
  const length = Number.parseInt(res.headers?.get?.("content-length") ?? "0", 10);
  if (Number.isFinite(length) && length > MAX_BODY) {
    await drop();
    throw new OidcError("the answer is too large");
  }
  const chunks = [];
  let size = 0;
  const reader = body?.getReader?.();
  if (!reader) throw new OidcError("the answer is not valid");
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      size += chunk.value.byteLength;
      if (size > MAX_BODY) throw new OidcError("the answer is too large");
      chunks.push(chunk.value);
      chunk = await reader.read();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
    return parsed;
  } catch {
    throw new OidcError("the answer is not valid");
  }
}

/** One fetch with the rules for every call to the provider: no redirect is followed, and a failure to connect is one fixed error. */
export async function callProvider(fetchFn, url, init) {
  try {
    return await fetchFn(url, { ...init, redirect: "error" });
  } catch {
    throw new OidcError("the provider cannot be reached");
  }
}

/**
 * The discovery document of the issuer. The issuer is compared exactly as configured; only the request address drops one
 * trailing "/". Returns { authorization_endpoint, token_endpoint, jwks_uri }.
 */
export async function discover(issuer, fetchFn, signal) {
  const base = issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
  const res = await callProvider(fetchFn, `${base}/.well-known/openid-configuration`, { signal, headers: { accept: "application/json" } });
  const doc = await readJson(res);
  if (doc.issuer !== issuer) throw new OidcError("the issuer of the provider is not the configured one");
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
    if (!addressOk(doc[k])) throw new OidcError("the provider has an address that is not allowed");
  }
  return { authorization_endpoint: doc.authorization_endpoint, token_endpoint: doc.token_endpoint, jwks_uri: doc.jwks_uri };
}

function keyOf(jwk, alg) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return undefined;
  if (jwk.use !== undefined && jwk.use !== "sig") return undefined;
  if (jwk.alg !== undefined && jwk.alg !== alg) return undefined;
  try {
    if (alg === "RS256") {
      if (jwk.kty !== "RSA") return undefined;
      const key = createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" });
      return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : undefined;
    }
    if (jwk.kty !== "EC" || jwk.crv !== "P-256") return undefined;
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, format: "jwk" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The signing keys of the provider, cached for an hour. An unknown `kid` fetches the set again, at most once a minute.
 * `key(kid, alg, signal)` gives a public key object or throws OidcError.
 */
export function createKeyStore(jwksUri, fetchFn, now) {
  let keys = [];
  let fetchedAt = -Infinity;
  let attemptedAt = -Infinity;
  const load = async (signal) => {
    attemptedAt = now();
    const res = await callProvider(fetchFn, jwksUri, { signal, headers: { accept: "application/json" } });
    const doc = await readJson(res);
    if (!Array.isArray(doc.keys)) throw new OidcError("the key set is not valid");
    keys = doc.keys.slice(0, 50);
    fetchedAt = now();
  };
  const find = (kid, alg) => {
    const fits = keys.filter((k) => k && typeof k === "object" && (kid === undefined ? true : k.kid === kid));
    if (kid === undefined && fits.length !== 1) return undefined;
    for (const jwk of fits) {
      const key = keyOf(jwk, alg);
      if (key) return key;
    }
    return undefined;
  };
  return {
    async key(kid, alg, signal) {
      if (now() - fetchedAt > CACHE_MS) await load(signal);
      let found = find(kid, alg);
      if (!found && now() - attemptedAt >= REFETCH_MS) {
        await load(signal);
        found = find(kid, alg);
      }
      if (!found) throw new OidcError("no key fits the token");
      return found;
    },
  };
}

const PART_RE = /^[A-Za-z0-9_-]+$/;

function decode(part) {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const isText = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max;

/**
 * Checks an ID token and gives its claims. `key(kid, alg)` gives the public key (it may be async); `now()` is in milliseconds.
 * The types of the claims are checked before any value is compared. Throws OidcError.
 */
export async function verifyIdToken(jwt, { issuer, clientId, nonce, now, key }) {
  if (typeof jwt !== "string" || jwt.length > MAX_TOKEN) throw new OidcError("the token is not valid");
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts.every((p) => PART_RE.test(p))) throw new OidcError("the token is not valid");
  const header = decode(parts[0]);
  if (!header || typeof header.alg !== "string" || !ALGORITHMS.includes(header.alg)) throw new OidcError("the token algorithm is not allowed");
  if (header.kid !== undefined && !isText(header.kid, 512)) throw new OidcError("the token is not valid");
  const publicKey = await key(header.kid, header.alg);
  let good = false;
  try {
    const sig = Buffer.from(parts[2], "base64url");
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    good =
      header.alg === "ES256"
        ? sig.length === 64 && verify("sha256", data, { key: publicKey, dsaEncoding: "ieee-p1363" }, sig)
        : verify("sha256", data, publicKey, sig);
  } catch {
    good = false;
  }
  if (!good) throw new OidcError("the token signature is not valid");
  const claims = decode(parts[1]);
  if (!claims) throw new OidcError("the token is not valid");
  if (typeof claims.iss !== "string" || claims.iss !== issuer) throw new OidcError("the token issuer is wrong");
  const aud = claims.aud;
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) && aud.length > 0 && aud.every((a) => typeof a === "string") ? aud : undefined;
  if (!audiences) throw new OidcError("the token audience is not valid");
  if (!audiences.includes(clientId)) throw new OidcError("the token audience is wrong");
  if (claims.azp !== undefined && typeof claims.azp !== "string") throw new OidcError("the token authorized party is not valid");
  if (audiences.length > 1 && claims.azp === undefined) throw new OidcError("the token authorized party is missing");
  if (claims.azp !== undefined && claims.azp !== clientId) throw new OidcError("the token authorized party is wrong");
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) throw new OidcError("the token expiry is not valid");
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) throw new OidcError("the token issue time is not valid");
  const seconds = now() / 1000;
  if (!(claims.exp > seconds - SKEW_SECONDS)) throw new OidcError("the token has expired");
  if (!(claims.iat <= seconds + SKEW_SECONDS)) throw new OidcError("the token was issued in the future");
  if (typeof claims.nonce !== "string" || typeof nonce !== "string" || claims.nonce !== nonce) throw new OidcError("the token nonce is wrong");
  if (!isText(claims.sub, 255)) throw new OidcError("the token subject is not valid");
  return claims;
}

/** A random verifier of 32 bytes and its S256 challenge. */
export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The account id of a person: a UUID v8 made from the first 16 bytes of SHA-256(issuer + "\n" + sub). */
export function subjectId(issuer, sub) {
  const b = createHash("sha256").update(`${issuer}\n${sub}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
