import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { disposeIdentity, hasIdentityRedirect, readIdentityAnswer, redirectIdentity, readIdentityRedirect, type IdentityRequest } from "../src/auth/identity.js";
import { loadPlugins, pluginProblems, type PluginRegistry } from "../src/plugins/load.js";
import { OidcError, cookieNames, createOidcProvider, groupsOf, parseOidcOptions } from "../plugins/oidc/oidc-plugin.js";
import { MAX_BODY, pkcePair, readJson, subjectId } from "../plugins/oidc/oidc-token.js";
import { BAD_CLAIM_MODES, startFakeOidc, type FakeMode, type FakeOidc } from "./fixtures/fake-oidc.js";

// The OIDC plugin (#1706) against a fake provider on this computer. The secret below is a placeholder, not a real value.

const CLIENT = "foundry-client";
const SECRET = "placeholder-client-value-0001";
const REDIRECT = "http://127.0.0.1:8080/api/identity/callback";
const signal = new AbortController().signal;
const names = cookieNames(REDIRECT);
const fakes: FakeOidc[] = [];
let offset = 0;
const now = () => Date.now() + offset;

const req = (url: string, cookie?: string): IdentityRequest => ({ method: "GET", url, headers: cookie ? { cookie } : {}, remoteAddress: "127.0.0.1" });
const opts = (fake: { issuer: string }, extra: Record<string, unknown> = {}) =>
  parseOidcOptions({ issuer: fake.issuer, client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: REDIRECT, ...extra });

async function fake(o: Partial<Parameters<typeof startFakeOidc>[0]> = {}): Promise<FakeOidc> {
  const f = await startFakeOidc({ clientId: CLIENT, secret: SECRET, ...o });
  fakes.push(f);
  return f;
}
const make = (f: { issuer: string }, extra: Record<string, unknown> = {}, secret: () => string | undefined = () => SECRET, warn?: (m: string) => void) =>
  createOidcProvider(opts(f, extra), { secret, now, ...(warn ? { warn } : {}) });
type Provider = ReturnType<typeof make>;

/** start, then a code for that start; `finish()` makes the callback request the browser would send. */
async function begin(f: FakeOidc, p: Provider, o: { sub?: string; claims?: Record<string, unknown> } = {}) {
  const start = await p.redirect("start", req("/api/identity/start"), signal);
  const loc = new URL(start.location);
  const state = loc.searchParams.get("state")!;
  const code = f.issueCode({ nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")!, ...o });
  const finish = (over: { code?: string; state?: string; cookie?: string | null } = {}) =>
    p.redirect(
      "callback",
      req(`/api/identity/callback?code=${over.code ?? code}&state=${over.state ?? state}`, over.cookie === null ? undefined : `${names.flow}=${over.cookie ?? state}`),
      signal,
    );
  return { start, loc, state, code, finish };
}
const sessionCookie = (r: { cookies?: { name: string; value: string }[] }) => r.cookies?.find((c) => c.name === names.session)?.value;
const asCookie = (v: string | undefined) => (v === undefined ? undefined : `${names.session}=${v}`);
async function signedIn(f: FakeOidc, p: Provider, o: { sub?: string; claims?: Record<string, unknown> } = {}) {
  const b = await begin(f, p, o);
  const done = await b.finish();
  return { done, cookie: asCookie(sessionCookie(done)) };
}

afterAll(async () => {
  await Promise.all(fakes.map((f) => f.close()));
});
afterEach(() => {
  offset = 0;
});

describe("parseOidcOptions", () => {
  const ok = { issuer: "https://idp.example.invalid/realms/x", client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: "https://scf.example.invalid/api/identity/callback" };

  it("accepts good options with the defaults, and keeps the issuer exactly as given", () => {
    expect(parseOidcOptions(ok)).toEqual({
      issuer: ok.issuer,
      clientId: CLIENT,
      secretName: "oidc-secret",
      redirectUrl: ok.redirect_url,
      scopes: ["openid", "profile", "email"],
      sessionHours: 8,
    });
    expect(parseOidcOptions({ ...ok, issuer: "https://idp.example.invalid/", groups_claim: "realm_access.roles", scopes: ["groups", "email"], session_hours: 24 })).toMatchObject({
      issuer: "https://idp.example.invalid/",
      groupsClaim: "realm_access.roles",
      scopes: ["openid", "profile", "email", "groups"],
      sessionHours: 24,
    });
    expect(parseOidcOptions({ ...ok, issuer: "http://127.0.0.1:9000", redirect_url: "http://localhost:3000/api/identity/callback" }).issuer).toBe("http://127.0.0.1:9000");
  });

  it.each<[string, Record<string, unknown>]>([
    ["issuer", { issuer: "http://idp.example.invalid" }],
    ["issuer", { issuer: "https://idp.example.invalid/?a=1" }],
    ["issuer", { issuer: "https://user@idp.example.invalid" }],
    ["issuer", { issuer: 5 }],
    ["client_id", { client_id: "" }],
    ["client_secret_name", { client_secret_name: " x" }],
    ["redirect_url", { redirect_url: "https://scf.example.invalid/other" }],
    ["redirect_url", { redirect_url: "https://scf.example.invalid/api/identity/callback?x=1" }],
    ["redirect_url", { redirect_url: "http://scf.example.invalid/api/identity/callback" }],
    ["groups_claim", { groups_claim: "a b" }],
    ["scopes", { scopes: "openid" }],
    ["scopes", { scopes: Array.from({ length: 11 }, (_, i) => `s${i}`) }],
    ["session_hours", { session_hours: 0 }],
    ["session_hours", { session_hours: 25 }],
    ["session_hours", { session_hours: 1.5 }],
  ])("refuses a bad %s and never shows a value", (key, over) => {
    const bad = { ...ok, ...over };
    let message = "";
    try {
      parseOidcOptions(bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(key);
    for (const v of Object.values(over)) if (typeof v === "string" && v.length > 3) expect(message).not.toContain(v);
  });

  it("refuses an unknown option and an inline secret, naming no value", () => {
    expect(() => parseOidcOptions({ ...ok, client_secret: "leak-me-value" })).toThrow(/Credentials page/);
    expect(() => parseOidcOptions({ ...ok, extra: 1 })).toThrow(/unknown option "extra"/);
    expect(() => parseOidcOptions(null)).toThrow(/object/);
    try {
      parseOidcOptions({ ...ok, client_secret: "leak-me-value" });
    } catch (e) {
      expect((e as Error).message).not.toContain("leak-me-value");
    }
  });
});

describe("groupsOf", () => {
  it("reads a list or one string, drops what is not valid and duplicates, keeps at most 200", () => {
    expect(groupsOf(["a", "b", "a"])).toEqual({ groups: ["a", "b"], dropped: false });
    expect(groupsOf("solo")).toEqual({ groups: ["solo"], dropped: false });
    expect(groupsOf(undefined)).toEqual({ groups: [], dropped: false });
    expect(groupsOf(["ok", "", " pad", 5, "x\ny"])).toEqual({ groups: ["ok"], dropped: true });
    expect(groupsOf({ a: 1 })).toEqual({ groups: [], dropped: true });
    const many = groupsOf(Array.from({ length: 250 }, (_, i) => `g${i}`));
    expect(many.groups).toHaveLength(200);
    expect(many.dropped).toBe(true);
  });
});

describe("the token helpers", () => {
  it("makes an S256 pair and a stable UUID v8 per issuer and subject", () => {
    const { verifier, challenge } = pkcePair();
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    const id = subjectId("https://a.example.invalid", "s1");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(subjectId("https://a.example.invalid", "s1")).toBe(id);
    expect(subjectId("https://a.example.invalid", "s2")).not.toBe(id);
    expect(subjectId("https://b.example.invalid", "s1")).not.toBe(id);
  });
});

describe("the sign-in flow", () => {
  let f: FakeOidc;
  beforeAll(async () => {
    f = await fake();
  });

  it("start: a location at the provider with every parameter, and the flow cookie", async () => {
    const p = make(f);
    const r = await p.redirect("start", req("/api/identity/start"), signal);
    const loc = new URL(r.location);
    expect(`${loc.origin}${loc.pathname}`).toBe(`${new URL(f.issuer).origin}/authorize`);
    const q = loc.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(CLIENT);
    expect(q.get("redirect_uri")).toBe(REDIRECT);
    expect(q.get("scope")!.split(" ")).toContain("openid");
    expect(q.get("code_challenge_method")).toBe("S256");
    for (const k of ["state", "nonce", "code_challenge"]) expect(q.get(k)).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(r.cookies).toEqual([{ name: names.flow, value: q.get("state"), maxAgeSeconds: 600 }]);
    expect(readIdentityRedirect(r)).toBeDefined();
  });

  it("callback: signs in, sets the session cookie for 8 hours and clears the flow cookie; resolve() then names the person", async () => {
    const p = make(f, { groups_claim: "groups" });
    const { done, cookie } = await signedIn(f, p, { sub: "alice", claims: { name: "Alice A", groups: ["eng", "ops"] } });
    expect(done.location).toBe("/");
    expect(done.cookies).toEqual([
      { name: names.session, value: expect.stringMatching(/^[A-Za-z0-9_-]{40,}$/), maxAgeSeconds: 28_800 },
      { name: names.flow, value: "", maxAgeSeconds: 0 },
    ]);
    expect(readIdentityRedirect(done)).toBeDefined();
    const answer = await p.resolve(req("/api/session", cookie), signal);
    expect(answer).toEqual({ id: subjectId(f.issuer, "alice"), name: "Alice A", roles: ["user"], groups: ["eng", "ops"] });
    expect(readIdentityAnswer(answer)).toMatchObject({ kind: "user", role: "user", groups: ["eng", "ops"] });
    // the same person gets the same id on a second sign-in
    const again = await signedIn(f, p, { sub: "alice", claims: { name: "Alice A" } });
    expect(((await p.resolve(req("/", again.cookie), signal)) as { id: string }).id).toBe(subjectId(f.issuer, "alice"));
  });

  it("groups: none without groups_claim, a dotted path, a single string, and an empty list when the claim is missing", async () => {
    const plain = make(f);
    expect(await plain.resolve(req("/", (await signedIn(f, plain, { claims: { groups: ["x"] } })).cookie), signal)).not.toHaveProperty("groups");
    const dotted = make(f, { groups_claim: "realm_access.roles" });
    expect(await dotted.resolve(req("/", (await signedIn(f, dotted, { claims: { realm_access: { roles: ["admins"] } } })).cookie), signal)).toMatchObject({ groups: ["admins"] });
    const single = make(f, { groups_claim: "team" });
    expect(await single.resolve(req("/", (await signedIn(f, single, { claims: { team: "solo" } })).cookie), signal)).toMatchObject({ groups: ["solo"] });
    expect(await single.resolve(req("/", (await signedIn(f, single)).cookie), signal)).toMatchObject({ groups: [] });
  });

  it("the name falls back to preferred_username, email, then a fixed text; control characters go", async () => {
    const p = make(f);
    const nameOf = async (claims: Record<string, unknown>) => ((await p.resolve(req("/", (await signedIn(f, p, { claims })).cookie), signal)) as { name: string }).name;
    expect(await nameOf({ name: undefined, preferred_username: "ali" })).toBe("ali");
    expect(await nameOf({ name: undefined, email: "a@example.invalid" })).toBe("a@example.invalid");
    expect(await nameOf({ name: undefined })).toBe("OIDC user");
    expect(await nameOf({ name: "Bo\u0007b" })).toBe("Bob");
  });

  it("warns once, with fixed words, when group names were left out", async () => {
    const warn = vi.fn();
    const p = make(f, { groups_claim: "groups" }, () => SECRET, warn);
    await signedIn(f, p, { claims: { groups: ["ok", "", 5] } });
    await signedIn(f, p, { claims: { groups: ["ok", ""] } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).not.toContain("ok");
  });

  it("the session ends after session_hours", async () => {
    const p = make(f, { session_hours: 1 });
    const { cookie } = await signedIn(f, p);
    expect(await p.resolve(req("/", cookie), signal)).not.toBeNull();
    offset = 3_600_000 + 1;
    expect(await p.resolve(req("/", cookie), signal)).toBeNull();
  });

  it("logout removes the session on the server, so a copy of the cookie signs nobody in", async () => {
    const p = make(f);
    const { cookie } = await signedIn(f, p);
    expect(await p.resolve(req("/", cookie), signal)).not.toBeNull();
    expect(await p.redirect("logout", req("/api/session", cookie), signal)).toEqual({
      location: "/",
      cookies: [{ name: names.session, value: "", maxAgeSeconds: 0 }, { name: names.flow, value: "", maxAgeSeconds: 0 }],
    });
    expect(await p.resolve(req("/", cookie), signal)).toBeNull();
  });

  it("resolve() is null without a cookie, with an unknown one and with a bad one", async () => {
    const p = make(f);
    for (const c of [undefined, `${names.session}=nope`, "other=1", `${names.session}=`, "scf_idp_session=nope"]) expect(await p.resolve(req("/", c), signal)).toBeNull();
  });

  it("error=access_denied goes back to / with the flow cookie cleared and no session", async () => {
    const p = make(f);
    const b = await begin(f, p);
    const r = await p.redirect("callback", req(`/api/identity/callback?error=access_denied&state=${b.state}`, `${names.flow}=${b.state}`), signal);
    expect(r).toEqual({ location: "/", cookies: [{ name: names.flow, value: "", maxAgeSeconds: 0 }] });
    expect(Object.getOwnPropertyDescriptor(r, "unproven")?.value).toBe(true); // no call reached the provider (#2150); not enumerable
    await expect(b.finish()).rejects.toBeInstanceOf(OidcError); // that start is gone
  });

  it("refuses a state that does not match the cookie, a missing cookie, a reused state and a reused code", async () => {
    const p = make(f);
    const a = await begin(f, p);
    const b = await begin(f, p);
    await expect(a.finish({ cookie: b.state })).rejects.toBeInstanceOf(OidcError);
    await expect(a.finish({ cookie: null })).rejects.toBeInstanceOf(OidcError);
    await expect(a.finish({ state: "other", cookie: "other" })).rejects.toBeInstanceOf(OidcError);
    const good = await a.finish();
    expect(sessionCookie(good)).toBeDefined();
    await expect(a.finish()).rejects.toBeInstanceOf(OidcError); // the state was used
    const c = await begin(f, p);
    await c.finish();
    const d = await begin(f, p);
    await expect(d.finish({ code: c.code })).rejects.toBeInstanceOf(OidcError); // the code was used (the provider refuses it)
  });

  it("refuses a flow that is older than 10 minutes", async () => {
    const p = make(f);
    const b = await begin(f, p);
    offset = 601_000;
    await expect(b.finish()).rejects.toBeInstanceOf(OidcError);
  });

  it("two installations on one host use different cookie names, so one cannot sign in or out the other", async () => {
    const other = cookieNames("http://127.0.0.1:9090/api/identity/callback");
    expect(other.session).not.toBe(names.session);
    expect(other.flow).not.toBe(names.flow);
    for (const n of [names.flow, names.session, other.flow, other.session]) expect(n).toMatch(/^scf_idp_[a-z0-9_]{1,32}$/);
    const p = make(f);
    const { cookie } = await signedIn(f, p);
    expect(await p.resolve(req("/", cookie!.replace(names.session, other.session)), signal)).toBeNull();
  });

  it("at 1,000 waiting sign-ins a new start is refused, not an old one pushed out; expired ones make room", async () => {
    const p = make(f);
    const first = await begin(f, p);
    for (let i = 1; i < 1_000; i++) await p.redirect("start", req("/api/identity/start"), signal);
    await expect(p.redirect("start", req("/"), signal)).rejects.toThrow("oidc: too many sign-ins are waiting");
    expect(sessionCookie(await first.finish())).toBeDefined(); // the first person still finishes
    offset = 601_000;
    await expect(p.redirect("start", req("/"), signal)).resolves.toBeDefined();
  });

  it("refuses a callback without a code", async () => {
    const p = make(f);
    const b = await begin(f, p);
    await expect(p.redirect("callback", req(`/api/identity/callback?state=${b.state}`, `${names.flow}=${b.state}`), signal)).rejects.toBeInstanceOf(OidcError);
  });

  const BAD: FakeMode[] = ["bad-signature", "wrong-audience", "expired", "wrong-nonce", "wrong-issuer", "alg-none", "hs256", "unknown-kid", ...BAD_CLAIM_MODES];
  it.each(BAD)("mode %s: no session is made, and resolve() answers null", async (mode) => {
    const p = make(f);
    f.mode(mode);
    try {
      const b = await begin(f, p);
      const before = f.tokenCalls();
      await expect(b.finish()).rejects.toBeInstanceOf(OidcError);
      expect(f.tokenCalls()).toBe(before + 1);
    } finally {
      f.mode("good");
    }
    expect(await p.resolve(req("/"), signal)).toBeNull();
  });

  it("a wrong client secret is refused by the provider", async () => {
    const p = make(f, {}, () => "placeholder-other-value");
    const b = await begin(f, p);
    await expect(b.finish()).rejects.toBeInstanceOf(OidcError);
  });

  it("no stored secret gives a fixed error", async () => {
    const p = make(f, {}, () => undefined);
    const b = await begin(f, p);
    await expect(b.finish()).rejects.toThrow("oidc: no client secret is stored");
  });

  it("the secret never shows in an error message or a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const seen: string[] = [];
      f.mode("bad-signature");
      const p = make(f, { groups_claim: "g" });
      const b = await begin(f, p);
      await b.finish().catch((e: Error) => seen.push(e.message, String(e.stack)));
      f.mode("good");
      const q = make(f, {}, () => "placeholder-other-value");
      await (await begin(f, q)).finish().catch((e: Error) => seen.push(e.message));
      expect(seen.length).toBeGreaterThan(2);
      expect(seen.join("\n") + JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    } finally {
      f.mode("good");
      warn.mockRestore();
    }
  });
});

describe("issuers", () => {
  it.each([
    ["with a trailing slash", "/"],
    ["with a path", "/realms/team"],
    ["with a path and a trailing slash", "/realms/team/"],
  ])("an issuer %s signs in when discovery gives the same string", async (_n, path) => {
    const f = await fake({ path });
    expect(f.issuer.endsWith(path)).toBe(true);
    const p = make(f);
    const { cookie } = await signedIn(f, p, { sub: "carol" });
    expect(await p.resolve(req("/", cookie), signal)).toMatchObject({ id: subjectId(f.issuer, "carol") });
  });

  it("a discovery issuer that differs, even by one slash, is refused", async () => {
    const f = await fake({});
    const other = await fake({ discoveryIssuer: `${f.issuer}/` });
    await expect(make(other).redirect("start", req("/"), signal)).rejects.toBeInstanceOf(OidcError);
    const third = await fake({ path: "/", discoveryIssuer: "http://127.0.0.1:1" });
    await expect(make(third).redirect("start", req("/"), signal)).rejects.toBeInstanceOf(OidcError);
  });
});

describe("keys and an unreachable provider", () => {
  it("fetches the key set again once for an unknown key id, and not again within a minute", async () => {
    const f = await fake({ alg: "ES256" });
    const p = make(f);
    await signedIn(f, p);
    expect(f.jwksFetches()).toBe(1);
    f.rotate(); // tokens are now signed with kid k2, which the cached set does not have
    const b = await begin(f, p);
    await expect(b.finish()).rejects.toBeInstanceOf(OidcError); // too soon to ask again
    expect(f.jwksFetches()).toBe(1);
    offset = 61_000;
    const c = await begin(f, p);
    expect(sessionCookie(await c.finish())).toBeDefined();
    expect(f.jwksFetches()).toBe(2);
    await signedIn(f, p);
    expect(f.jwksFetches()).toBe(2); // cached now
  });

  it("accepts ES256", async () => {
    const f = await fake({ alg: "ES256" });
    const p = make(f);
    expect(await p.resolve(req("/", (await signedIn(f, p)).cookie), signal)).not.toBeNull();
  });

  it("an unreachable provider: start and callback reject with a fixed error, and resolve() answers null", async () => {
    const f = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    const p = make(f);
    const b = await begin(f, p); // the provider was up for this start
    await f.close();
    await expect(b.finish()).rejects.toThrow("oidc: the provider cannot be reached");
    const q = make(f);
    const e = await q.redirect("start", req("/"), signal).catch((x: Error) => x);
    expect(e).toBeInstanceOf(OidcError);
    expect((e as Error).message).not.toContain(f.issuer);
    expect(await q.resolve(req("/"), signal)).toBeNull();
  });
});

describe("loaded as a plugin", () => {
  let reg: PluginRegistry | undefined;
  const logs: string[] = [];
  let f: FakeOidc;
  beforeAll(async () => {
    f = await fake();
  });
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    disposeIdentity("none");
  });
  const load = async (options: Record<string, unknown>) => {
    reg = await loadPlugins([{ module: resolve("plugins/oidc/oidc-plugin.js"), options }], { blockedDirs: [], secret: () => SECRET, log: (m) => void logs.push(m) });
    return reg;
  };
  const OPTIONS = () => ({ issuer: f.issuer, client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: REDIRECT, groups_claim: "groups" });

  it("fills the identity slot with a provider that redirects, and signs in through redirectIdentity()", async () => {
    const r = await load(OPTIONS());
    expect(r.plugins[0]).toMatchObject({
      label: "oidc-plugin.js",
      registered: [{ point: "identity", name: "identityProvider" }],
      needs: { settings: ["issuer", "client_id", "client_secret_name", "redirect_url", "groups_claim", "scopes", "session_hours"], secrets: ["oidc-secret"] },
    });
    expect(r.problems).toEqual([]);
    expect(hasIdentityRedirect()).toBe(true);
    const start = await redirectIdentity("start", req("/api/identity/start"));
    expect(start.kind).toBe("ok");
    expect(JSON.stringify(r.plugins) + JSON.stringify(r.problems) + logs.join("\n")).not.toContain(SECRET);
  });

  it("dispose() frees the slot", async () => {
    const r = await load(OPTIONS());
    expect(hasIdentityRedirect()).toBe(true);
    r.dispose!();
    reg = undefined;
    expect(hasIdentityRedirect()).toBe(false);
  });

  it("an inline client_secret is dropped with one problem that names the key only", async () => {
    const r = await load({ ...OPTIONS(), client_secret: "leak-me-value" });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]!.reason).toContain('"client_secret"');
    expect(JSON.stringify(r.problems) + logs.join("\n") + JSON.stringify(r.plugins)).not.toContain("leak-me-value");
    expect(hasIdentityRedirect()).toBe(true); // the plugin started without it
  });

  it("an unreachable provider: redirectIdentity() is an error once and the problem is fixed text", async () => {
    const gone = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    const options = { ...OPTIONS(), issuer: gone.issuer };
    await gone.close();
    const r = await load(options);
    expect((await redirectIdentity("start", req("/"))).kind).toBe("error");
    expect((await redirectIdentity("start", req("/"))).kind).toBe("error");
    const shown = pluginProblems(r, r.entries);
    expect(shown.filter((p) => p.reason.includes("redirect() failed"))).toHaveLength(1);
    expect(JSON.stringify(shown)).not.toContain(gone.issuer);
  });
});

describe("readJson closes the body on every refusal", () => {
  const body = () => {
    let cancelled = 0;
    const stream = new ReadableStream({ cancel: () => void cancelled++ });
    return { stream, cancelled: () => cancelled };
  };
  it("a status that is not ok, and a declared size that is too large", async () => {
    const a = body();
    await expect(readJson({ ok: false, headers: new Headers(), body: a.stream })).rejects.toBeInstanceOf(OidcError);
    expect(a.cancelled()).toBe(1);
    const b = body();
    const headers = new Headers({ "content-length": String(MAX_BODY + 1) });
    await expect(readJson({ ok: true, headers, body: b.stream })).rejects.toThrow("oidc: the answer is too large");
    expect(b.cancelled()).toBe(1);
  });
});

describe("the distribution", () => {
  it("the root package ships the plugin, and the plugin package exports its entry as the package itself", () => {
    const root = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
    expect(root.files).toContain("plugins/oidc");
    const pkg = JSON.parse(readFileSync("plugins/oidc/package.json", "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports["."]).toBe("./oidc-plugin.js");
    for (const f of ["package.json", "oidc-plugin.js", "oidc-token.js"]) expect(existsSync(join("plugins/oidc", f))).toBe(true);
  });
});
