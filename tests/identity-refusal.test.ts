import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  REASON_FINISH_THREW,
  REASON_REDIRECT_THREW,
  disposeIdentity,
  finishIdentity,
  identityProblems,
  redirectIdentity,
  supplyIdentity,
  type IdentityRequest,
} from "../src/auth/identity.js";
import { loadPlugins, pluginProblems, type PluginRegistry } from "../src/plugins/load.js";
import { CACHE_MS, MAX_BODY, OidcError, readTokenRefusal } from "../plugins/oidc/oidc-token.js";
import { COOKIES, REASONS, SamlError } from "../plugins/saml/saml-plugin.js";
import { cookieNames, createOidcProvider, parseOidcOptions } from "../plugins/oidc/oidc-plugin.js";
import { startFakeOidc, type FakeOidc } from "./fixtures/fake-oidc.js";
import { ENTITY_ID, FINISH_URL, answerXml, makeTestIdp, requestIdOf, signAnswer } from "./fixtures/saml-answer.js";

// A made-up, resent or altered sign-in answer does not change the problem list (#2150); a real fault does, and it clears again.
// Plugin level: the real plugins loaded with loadPlugins(), the fake OIDC server and the SAML test IdP. No real service.

const CLIENT = "foundry-client";
const SECRET = "placeholder-client-value-0001";
const REDIRECT = "http://127.0.0.1:8080/api/identity/callback";
const names = cookieNames(REDIRECT);
const req = (url: string, cookie?: string): IdentityRequest => ({ method: "GET", url, headers: cookie ? { cookie } : {}, remoteAddress: "127.0.0.1" });

let reg: PluginRegistry | undefined;
afterEach(() => {
  reg?.dispose?.();
  reg = undefined;
  disposeIdentity("none");
});

describe("OIDC plugin", () => {
  let f: FakeOidc;
  let current = SECRET;
  beforeAll(async () => {
    f = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
  });
  afterAll(async () => {
    await f.close();
  });
  const load = async () => {
    current = SECRET;
    const options = { issuer: f.issuer, client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: REDIRECT };
    reg = await loadPlugins([{ module: resolve("plugins/oidc/oidc-plugin.js"), options }], { blockedDirs: [], secret: () => current, log: () => undefined });
    return reg;
  };
  const problems = (r: PluginRegistry) => pluginProblems(r, r.entries);
  const start = async () => {
    const s = await redirectIdentity("start", req("/api/identity/start"));
    if (s.kind !== "ok") throw new Error("the start must work");
    const loc = new URL(s.redirect.location);
    const state = loc.searchParams.get("state") ?? "";
    const code = f.issueCode({ nonce: loc.searchParams.get("nonce") ?? "", challenge: loc.searchParams.get("code_challenge") ?? "" });
    return { state, code };
  };
  const callback = (state: string, code: string) => redirectIdentity("callback", req(`/api/identity/callback?code=${code}&state=${state}`, `${names.flow}=${state}`));

  it("a made-up state is an error and no problem", async () => {
    const r = await load();
    expect((await callback("made-up-state", "made-up-code")).kind).toBe("error");
    expect(problems(r)).toEqual([]);
  });

  it("a real state with a made-up code is an error, no problem, and the token endpoint was asked", async () => {
    const r = await load();
    const s = await start();
    const before = f.tokenCalls();
    expect((await callback(s.state, "made-up-code")).kind).toBe("error");
    expect(f.tokenCalls()).toBe(before + 1);
    expect(problems(r)).toEqual([]);
  });

  it("a wrong secret is a fault that a denied callback and a cached start keep, and a full sign-in clears", async () => {
    const r = await load();
    current = "placeholder-other-value";
    const s = await start();
    expect((await callback(s.state, s.code)).kind).toBe("error");
    expect(problems(r).filter((p) => p.reason.includes("redirect() failed"))).toHaveLength(1);
    expect(problems(r)).toHaveLength(1);

    const denied = await redirectIdentity("callback", req("/api/identity/callback?error=access_denied", `${names.flow}=x`));
    expect(denied.kind).toBe("ok");
    expect((await redirectIdentity("start", req("/api/identity/start"))).kind).toBe("ok"); // from the cached discovery
    expect(problems(r)).toHaveLength(1);

    current = SECRET;
    const good = await start();
    expect((await callback(good.state, good.code)).kind).toBe("ok");
    expect(problems(r)).toEqual([]);
  });

  it("a fault stays through a local logout (no provider call), and clears after a sign-in that works", async () => {
    const r = await load();
    current = "placeholder-other-value";
    const s = await start();
    expect((await callback(s.state, s.code)).kind).toBe("error");
    expect(problems(r)).toHaveLength(1);
    const out = await redirectIdentity("logout", req("/api/session", `${names.session}=none`));
    expect(out.kind).toBe("ok");
    expect(problems(r)).toHaveLength(1); // the logout did not reach the provider, so the fault is still there
    current = SECRET;
    const good = await start();
    expect((await callback(good.state, good.code)).kind).toBe("ok");
    expect(problems(r)).toEqual([]);
  });
});

describe("OIDC discovery expiry during a token failure (#2150)", () => {
  let f: FakeOidc;
  beforeAll(async () => {
    f = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
  });
  afterAll(async () => {
    await f.close();
  });

  it("a fresh discovery does not clear a callback fault; only a sign-in that works does", async () => {
    let t = 0; // a fake clock (the real clock moved on by t ms): the discovery cache expires when t is moved on
    let secret = "placeholder-other-value";
    const provider = createOidcProvider(parseOidcOptions({ issuer: f.issuer, client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: REDIRECT }), {
      secret: () => secret,
      now: () => Date.now() + t,
    });
    expect(supplyIdentity({ owner: "clock", plugin: "oidc", provider, report: () => undefined })).toBe("ok");
    const signIn = async () => {
      const s = await redirectIdentity("start", req("/api/identity/start"));
      if (s.kind !== "ok") throw new Error("the start must work");
      const loc = new URL(s.redirect.location);
      const state = loc.searchParams.get("state") ?? "";
      const code = f.issueCode({ nonce: loc.searchParams.get("nonce") ?? "", challenge: loc.searchParams.get("code_challenge") ?? "" });
      return redirectIdentity("callback", req(`/api/identity/callback?code=${code}&state=${state}`, `${names.flow}=${state}`));
    };
    try {
      expect((await signIn()).kind).toBe("error");
      expect(identityProblems().map((p) => p.reason)).toEqual([REASON_REDIRECT_THREW]);
      t += CACHE_MS + 1; // the next start fetches the discovery again, and that works
      expect((await redirectIdentity("start", req("/api/identity/start"))).kind).toBe("ok");
      expect(identityProblems().map((p) => p.reason)).toEqual([REASON_REDIRECT_THREW]);
      expect((await signIn()).kind).toBe("error"); // the token endpoint still refuses the client
      expect(identityProblems().map((p) => p.reason)).toEqual([REASON_REDIRECT_THREW]);
      secret = SECRET;
      t = 0; // the tokens of the fake are made at the real time: an hour ahead they would be expired
      expect((await signIn()).kind).toBe("ok");
      expect(identityProblems()).toEqual([]);
    } finally {
      disposeIdentity("clock");
    }
  });
});

describe("readTokenRefusal", () => {
  const response = (text: string, status = 400) => new Response(text, { status });
  // a body that never ends: the reader stops at MAX_BODY and must cancel it
  const endless = (state: { cancelled: number }) =>
    new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(64 * 1024));
        },
        cancel: () => void state.cancelled++,
      }),
      { status: 400 },
    );
  const failure = async (res: Response): Promise<unknown> => {
    try {
      await readTokenRefusal(res);
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it("invalid_grant is a refusal", async () => {
    const e = await failure(response('{"error":"invalid_grant"}'));
    expect(e).toBeInstanceOf(OidcError);
    expect((e as { signInRefused?: boolean }).signInRefused).toBe(true);
  });

  it.each([['{"error":"invalid_request"}'], ["not json"], [`{"error":"invalid_grant","pad":"${"a".repeat(MAX_BODY)}"}`]])("another body is a fault: %#", async (text) => {
    const e = await failure(response(text));
    expect(e).toBeInstanceOf(OidcError);
    expect((e as { signInRefused?: boolean }).signInRefused).toBeUndefined();
  });

  it("an endless body is a fault and is cancelled", async () => {
    const state = { cancelled: 0 };
    const e = await failure(endless(state));
    expect(e).toBeInstanceOf(OidcError);
    expect((e as { signInRefused?: boolean }).signInRefused).toBeUndefined();
    expect(state.cancelled).toBeGreaterThan(0);
  });
});

describe("SAML plugin", () => {
  const idp = makeTestIdp();
  const wrongIdp = makeTestIdp();
  const BASE = { sign_in_url: "https://idp.example.invalid/sso", idp_certificate: idp.publicKey, entity_id: ENTITY_ID, finish_url: FINISH_URL, groups_attribute: "groups" };
  const load = async () => {
    reg = await loadPlugins([{ module: resolve("plugins/saml/saml-plugin.js"), options: BASE }], { blockedDirs: [], log: () => undefined });
    return reg;
  };
  const problems = (r: PluginRegistry) => pluginProblems(r, r.entries);
  const fresh = async () => {
    const s = await redirectIdentity("start", req("/api/identity/start"));
    if (s.kind !== "ok") throw new Error("the start must work");
    return { relay: s.redirect.cookies?.[0]?.value ?? "", requestId: requestIdOf(s.redirect.location) };
  };
  const post = (relay: string, b64: string) => finishIdentity(req("/api/identity/finish"), { RelayState: relay, SAMLResponse: b64 });
  const signed = (flow: { requestId: string }, signer = idp, status?: string) =>
    signAnswer(answerXml(idp, { inResponseTo: flow.requestId, nameId: "person-1", attributes: { groups: ["devs"] }, status }), signer, status === undefined ? {} : { assertion: false, response: true });
  const reasons = (r: PluginRegistry) => problems(r).map((p) => p.reason);
  const RESPONDER = "urn:oasis:names:tc:SAML:2.0:status:Responder";

  it("an unsigned or wrongly signed error status is a refusal: health does not change", async () => {
    const r = await load();
    const a = await fresh();
    const unsigned = Buffer.from(answerXml(idp, { inResponseTo: a.requestId, status: RESPONDER })).toString("base64");
    expect((await post(a.relay, unsigned)).kind).toBe("error");
    expect(reasons(r)).toEqual([]);
    const b = await fresh();
    expect((await post(b.relay, signed(b, wrongIdp, RESPONDER))).kind).toBe("error");
    expect(reasons(r)).toEqual([]);
  });

  it("a provider Responder status is a fault: it stays through a made-up answer and a logout, and clears after a good sign-in", async () => {
    const r = await load();
    const a = await fresh();
    const fault = await post(a.relay, signed(a, idp, RESPONDER));
    expect(fault.kind).toBe("error");
    expect(reasons(r)).toEqual([REASON_FINISH_THREW]);
    const b = await fresh();
    expect((await post(b.relay, Buffer.from("<made-up/>").toString("base64"))).kind).toBe("error");
    expect(reasons(r)).toEqual([REASON_FINISH_THREW]);
    expect((await redirectIdentity("logout", req("/api/session"))).kind).toBe("ok");
    expect(reasons(r)).toEqual([REASON_FINISH_THREW]);
    const c = await fresh();
    const fin = await post(c.relay, signed(c));
    expect(fin.kind).toBe("ok");
    if (fin.kind !== "ok") return;
    expect((await redirectIdentity("callback", req(fin.redirect.location, `${COOKIES.flow}=${c.relay}`))).kind).toBe("ok");
    expect(reasons(r)).toEqual([]);
  });

  it("a made-up answer, a wrongly signed answer and a made-up RelayState are errors and no problem", async () => {
    const r = await load();
    const a = await fresh();
    expect((await post(a.relay, Buffer.from("<made-up/>").toString("base64"))).kind).toBe("error");
    expect(problems(r)).toEqual([]);
    const b = await fresh();
    expect((await post(b.relay, signed(b, wrongIdp))).kind).toBe("error");
    expect(problems(r)).toEqual([]);
    await fresh();
    expect((await post("made-up-relay-state", Buffer.from("<made-up/>").toString("base64"))).kind).toBe("error");
    expect(problems(r)).toEqual([]);
  });

  it("a good answer signs in", async () => {
    const r = await load();
    const a = await fresh();
    const fin = await post(a.relay, signed(a));
    expect(fin.kind).toBe("ok");
    if (fin.kind !== "ok") return;
    const cb = await redirectIdentity("callback", req(fin.redirect.location, `${COOKIES.flow}=${a.relay}`));
    expect(cb.kind).toBe("ok");
    expect(problems(r)).toEqual([]);
  });

  it("marks refusals and not faults", () => {
    expect((new SamlError(REASONS.signature) as { signInRefused?: boolean }).signInRefused).toBe(true);
    expect((new SamlError(REASONS.busy) as { signInRefused?: boolean }).signInRefused).toBeUndefined();
    expect((new SamlError(REASONS.failed) as { signInRefused?: boolean }).signInRefused).toBeUndefined();
  });
});
