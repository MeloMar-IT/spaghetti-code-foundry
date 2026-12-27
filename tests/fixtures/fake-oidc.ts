import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake OIDC provider on this computer (#1706): discovery, a key set and a token endpoint, and nothing else. The token endpoint
 * checks the Basic client login, the one-use code and the S256 code_verifier. `mode()` picks how the next ID tokens are made.
 */

export type FakeMode =
  | "good"
  | "bad-signature"
  | "wrong-audience"
  | "expired"
  | "wrong-nonce"
  | "wrong-issuer"
  | "alg-none"
  | "hs256"
  | "exp-string"
  | "iat-null"
  | "aud-number"
  | "aud-many-no-azp"
  | "unknown-kid";

export const BAD_CLAIM_MODES: readonly FakeMode[] = ["exp-string", "iat-null", "aud-number", "aud-many-no-azp"];

export interface FakeOidcOptions {
  clientId: string;
  secret: string;
  alg?: "RS256" | "ES256";
  /** The path of the issuer: "" (default), "/" (a trailing slash) or "/realms/x". */
  path?: string;
  /** The `issuer` the discovery document claims, when it should not equal the real address. */
  discoveryIssuer?: string;
}

export interface FakeOidc {
  issuer: string;
  close(): Promise<void>;
  mode(m: FakeMode): void;
  /** Gives a one-use code for a sign-in that started with this nonce and PKCE challenge. */
  issueCode(o: { nonce: string; challenge: string; sub?: string; claims?: Record<string, unknown> }): string;
  /** Adds a new signing key (kid "k2"); tokens made afterwards use it. */
  rotate(): void;
  jwksFetches(): number;
  tokenCalls(): number;
}

interface Pair {
  kid: string;
  priv: KeyObject;
  jwk: Record<string, unknown>;
}

const make = (alg: "RS256" | "ES256", kid: string): Pair => {
  const { privateKey, publicKey } =
    alg === "RS256" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { kid, priv: privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg } };
};

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function startFakeOidc(o: FakeOidcOptions): Promise<FakeOidc> {
  const alg = o.alg ?? "RS256";
  const keys: Pair[] = [make(alg, "k1")];
  const stranger = make(alg, "k1"); // the same kid, another key: a bad signature
  let current: FakeMode = "good";
  let jwks = 0;
  let tokens = 0;
  const codes = new Map<string, { nonce: string; challenge: string; sub: string; claims: Record<string, unknown> }>();
  const base = (o.path ?? "").replace(/\/$/, "");
  let issuer = "";

  const idToken = (c: { nonce: string; sub: string; claims: Record<string, unknown> }): string => {
    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      iss: issuer,
      aud: o.clientId,
      sub: c.sub,
      nonce: c.nonce,
      iat: now,
      exp: now + 300,
      name: "Test Person",
      ...c.claims,
    };
    let signer = keys[keys.length - 1]!;
    let header: Record<string, unknown> = { alg, typ: "JWT", kid: signer.kid };
    if (current === "wrong-audience") payload.aud = "someone-else";
    if (current === "expired") payload.exp = now - 3600;
    if (current === "wrong-nonce") payload.nonce = "not-the-nonce";
    if (current === "wrong-issuer") payload.iss = "https://elsewhere.example.invalid";
    if (current === "exp-string") payload.exp = String(now + 300);
    if (current === "iat-null") payload.iat = null;
    if (current === "aud-number") payload.aud = 42;
    if (current === "aud-many-no-azp") payload.aud = [o.clientId, "another-client"];
    if (current === "unknown-kid") header = { ...header, kid: "nobody-has-this" };
    if (current === "bad-signature") signer = { ...signer, priv: stranger.priv };
    const data = `${b64(header)}.${b64(payload)}`;
    if (current === "alg-none") return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.`;
    if (current === "hs256") {
      const h = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}`;
      return `${h}.${createHmac("sha256", o.secret).update(h).digest("base64url")}`;
    }
    const sig = alg === "ES256" ? sign("sha256", Buffer.from(data), { key: signer.priv, dsaEncoding: "ieee-p1363" }) : sign("sha256", Buffer.from(data), signer.priv);
    return `${data}.${sig.toString("base64url")}`;
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (req.method === "GET" && path === `${base}/.well-known/openid-configuration`) {
        return json(200, {
          issuer: o.discoveryIssuer ?? issuer,
          authorization_endpoint: `${origin()}/authorize`,
          token_endpoint: `${origin()}/token`,
          jwks_uri: `${origin()}/jwks`,
        });
      }
      if (req.method === "GET" && path === "/jwks") {
        jwks++;
        return json(200, { keys: keys.map((k) => k.jwk) });
      }
      if (req.method === "POST" && path === "/token") {
        tokens++;
        const auth = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const [id, secret] = Buffer.from(auth ?? "", "base64").toString("utf8").split(":").map((s) => decodeURIComponent(s));
        if (id !== o.clientId || secret !== o.secret) return json(401, { error: "invalid_client" });
        const form = new URLSearchParams(await readBody(req));
        const code = form.get("code") ?? "";
        const c = codes.get(code);
        codes.delete(code); // one use
        const verifier = form.get("code_verifier") ?? "";
        if (!c || form.get("grant_type") !== "authorization_code" || !form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
        if (createHash("sha256").update(verifier).digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
        return json(200, { token_type: "Bearer", access_token: randomBytes(8).toString("hex"), id_token: idToken(c) });
      }
      json(404, { error: "not_found" });
    })();
  });
  const origin = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  issuer = `${origin()}${o.path ?? ""}`;

  return {
    issuer,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
    mode: (m) => {
      current = m;
    },
    issueCode: ({ nonce, challenge, sub = "subject-1", claims = {} }) => {
      const code = randomBytes(12).toString("base64url");
      codes.set(code, { nonce, challenge, sub, claims });
      return code;
    },
    rotate: () => {
      keys.push(make(alg, "k2"));
    },
    jwksFetches: () => jwks,
    tokenCalls: () => tokens,
  };
}
