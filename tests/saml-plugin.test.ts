import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { disposeIdentity, hasIdentityFinish, readIdentityAnswer, readIdentityRedirect, type IdentityRequest } from "../src/auth/identity.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { COOKIES, REASONS, SamlError, createSamlProvider, groupsOf, parseSamlOptions } from "../plugins/saml/saml-plugin.js";
import { createSamlCache } from "../plugins/saml/saml-cache.js";
import { ENTITY_ID, FINISH_URL, answerXml, makeTestIdp, requestIdOf, signAnswer, tamper, wrap, type AnswerParts } from "./fixtures/saml-answer.js";

// The SAML plugin (#2056): the real node-saml path, answers signed at test time with a key made by node:crypto. Nothing is a real
// service. node-saml reads the real clock, so the timestamps of the answers are relative to Date.now(); only the plugin's own expiry
// (codes, flows) uses the injected clock. Helpers only return what happened; every assertion is written in the test body.

const idp = makeTestIdp();
const wrongIdp = makeTestIdp();
const signal = new AbortController().signal;
const NAME_ID = "person-secret-id-1";
const BASE = { sign_in_url: "https://idp.example.invalid/sso", idp_certificate: idp.publicKey, entity_id: ENTITY_ID, finish_url: FINISH_URL, groups_attribute: "groups" };

const req = (url: string, cookie?: string): IdentityRequest => ({ method: "GET", url, headers: cookie ? { cookie } : {}, remoteAddress: "127.0.0.1" });
let offset = 0;
const now = () => Date.now() + offset;

function make(extra: Record<string, unknown> = {}, limits: Record<string, number> = {}) {
  const warnings: string[] = [];
  const provider = createSamlProvider(parseSamlOptions({ ...BASE, ...extra }), { now, warn: (m: string) => void warnings.push(m), limits });
  return { provider, warnings };
}
type Provider = ReturnType<typeof make>["provider"];

async function begin(p: Provider) {
  const start = await p.redirect("start", req("/api/identity/start"), signal);
  const relay = start.cookies[0].value as string;
  return { location: start.location as string, relay, requestId: requestIdOf(start.location), cookies: start.cookies };
}
const post = (p: Provider, relay: string, b64: string) => p.finish(req("/api/identity/finish"), { RelayState: relay, SAMLResponse: b64 }, signal);
const GROUPS = { groups: ["admins", "devs"], displayName: ["Pat Example"] };
const answer = (flow: { requestId: string }, parts: Partial<AnswerParts> = {}, signer: typeof idp = idp, o: { response?: boolean } = {}) =>
  signAnswer(answerXml(idp, { inResponseTo: flow.requestId, nameId: NAME_ID, attributes: GROUPS, ...parts }), signer, o);
const callbackReq = (location: string, relay: string | undefined) => req(location, relay === undefined ? undefined : `${COOKIES.flow}=${relay}`);

/** A complete sign-in; gives the session cookie header. */
async function signIn(p: Provider, parts: Partial<AnswerParts> = {}) {
  const flow = await begin(p);
  const fin = await post(p, flow.relay, answer(flow, parts));
  const cb = await p.redirect("callback", callbackReq(fin.location, flow.relay), signal);
  return { flow, fin, cb, cookie: `${COOKIES.session}=${cb.cookies[0].value as string}` };
}
/** The fixed message of what `run` refused with, or "no refusal". */
async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "no refusal";
  } catch (e) {
    return e instanceof SamlError ? e.message : `not a SamlError: ${String(e)}`;
  }
}
const finishRefusal = (p: Provider, relay: string, b64: string) => refusalOf(() => post(p, relay, b64));
const callbackRefusal = (p: Provider, r: IdentityRequest) => refusalOf(() => p.redirect("callback", r, signal));

describe("options", () => {
  it("accepts good options with the defaults, and a list of certificates", () => {
    const o = parseSamlOptions(BASE);
    expect(o).toMatchObject({ signInUrl: BASE.sign_in_url, entityId: ENTITY_ID, finishUrl: FINISH_URL, groupsAttribute: "groups", skewSeconds: 60 });
    expect(o.certs).toHaveLength(1);
    expect(parseSamlOptions({ ...BASE, idp_certificate: [idp.publicKey, wrongIdp.publicKey], clock_skew_seconds: 0 }).certs).toHaveLength(2);
    expect(parseSamlOptions({ ...BASE, groups_attribute: undefined })).not.toHaveProperty("groupsAttribute");
  });

  const bad: [string, Record<string, unknown>, string][] = [
    ["sign_in_url over http to a remote host", { sign_in_url: "http://idp.example.invalid/sso" }, "sign_in_url"],
    ["sign_in_url with a fragment", { sign_in_url: "https://idp.example.invalid/sso#x" }, "sign_in_url"],
    ["a certificate that does not load", { idp_certificate: "not a certificate!" }, "idp_certificate"],
    ["a bare base64 value that is no certificate", { idp_certificate: "QUJDREVGRw==" }, "idp_certificate"],
    ["four certificates", { idp_certificate: [idp.publicKey, idp.publicKey, idp.publicKey, idp.publicKey] }, "idp_certificate"],
    ["a bundle of two blocks", { idp_certificate: idp.publicKey + idp.publicKey }, "idp_certificate"],
    ["an empty entity_id", { entity_id: "" }, "entity_id"],
    ["an entity_id with a control character", { entity_id: "a\u0001b" }, "entity_id"],
    ["a finish_url with another path", { finish_url: "http://127.0.0.1:8080/api/identity/callback" }, "finish_url"],
    ["a bad groups_attribute", { groups_attribute: "bad name!" }, "groups_attribute"],
    ["a skew of -1", { clock_skew_seconds: -1 }, "clock_skew_seconds"],
    ["a skew of 601", { clock_skew_seconds: 601 }, "clock_skew_seconds"],
    ["a skew of 1.5", { clock_skew_seconds: 1.5 }, "clock_skew_seconds"],
    ["an unknown key", { surprise: "x" }, "surprise"],
  ];
  for (const [name, extra, key] of bad) {
    it(`refuses ${name}, naming the key and not the value`, () => {
      let msg = "";
      try {
        parseSamlOptions({ ...BASE, ...extra });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(key);
      expect(msg).not.toContain("example.invalid");
    });
  }

  it("refuses a private key and a mixed bundle with a fixed message that holds no key material", () => {
    const body = idp.privateKey.split("\n")[1]!;
    for (const value of [idp.privateKey, idp.publicKey + idp.privateKey, [idp.privateKey]]) {
      let msg = "";
      try {
        parseSamlOptions({ ...BASE, idp_certificate: value });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toBe(REASONS.keyMaterial);
      expect(msg).not.toContain(body);
    }
  });

  it("refuses a key like private_key with a hint, never with its value", () => {
    expect(() => parseSamlOptions({ ...BASE, private_key: "placeholder" })).toThrow(/public certificate/);
  });

  it("refuses to start when NODE_DEBUG enables node-saml logging", () => {
    const before = process.env.NODE_DEBUG;
    try {
      for (const v of ["node-saml", "http,node-saml", "*", "NODE-*"]) {
        process.env.NODE_DEBUG = v;
        expect(() => createSamlProvider(parseSamlOptions(BASE))).toThrow(REASONS.debugLog);
      }
      process.env.NODE_DEBUG = "http";
      expect(() => createSamlProvider(parseSamlOptions(BASE))).not.toThrow();
    } finally {
      if (before === undefined) delete process.env.NODE_DEBUG;
      else process.env.NODE_DEBUG = before;
    }
  });

  it("cleans group values", () => {
    expect(groupsOf(["a", "a", " b", "c"])).toEqual({ groups: ["a", "c"], dropped: true });
    expect(groupsOf(undefined)).toEqual({ groups: [], dropped: false });
  });
});

describe("cache", () => {
  const mk = (extra: Record<string, number> = {}) => {
    let t = 1_000_000;
    const cache = createSamlCache({ now: () => t, maxRequests: 2, maxAssertions: 2, requestMs: 1000, maxRememberMs: 10_000, onFull: () => new SamlError(REASONS.busy), ...extra });
    return { cache, tick: (ms: number) => (t += ms), at: () => t };
  };
  it("consumes a request ID once", async () => {
    const { cache } = mk();
    await cache.saveAsync("a", "v");
    expect(await cache.consumeAsync("a")).toBe("v");
    expect(await cache.consumeAsync("a")).toBeNull();
  });
  it("forgets a request ID after requestMs and refuses at the cap", async () => {
    const { cache, tick } = mk();
    await cache.saveAsync("a", "v");
    tick(1001);
    expect(await cache.getAsync("a")).toBeNull();
    await cache.saveAsync("b", "v");
    await cache.saveAsync("c", "v");
    await expect(cache.saveAsync("d", "v")).rejects.toMatchObject({ message: REASONS.busy });
    expect(await cache.getAsync("b")).toBe("v");
  });
  it("saveIfAbsentAsync answers true, then false", async () => {
    const { cache, at } = mk();
    expect(await cache.saveIfAbsentAsync("x", "v", at() + 500)).toBe(true);
    expect(await cache.saveIfAbsentAsync("x", "v", at() + 500)).toBe(false);
  });
  it("drops an expired assertion ID, and refuses at the cap without pushing anything out", async () => {
    const { cache, tick, at } = mk();
    await cache.saveIfAbsentAsync("x", "v", at() + 100);
    tick(200);
    expect(await cache.saveIfAbsentAsync("y", "v", at() + 5000)).toBe(true);
    expect(cache.sizes().assertions).toBe(1);
    await cache.saveIfAbsentAsync("z", "v", at() + 5000);
    await expect(cache.saveIfAbsentAsync("w", "v", at() + 5000)).rejects.toMatchObject({ message: REASONS.busy });
    expect(await cache.saveIfAbsentAsync("y", "v", at() + 5000)).toBe(false);
  });
  it("refuses an expiry beyond maxRememberMs", async () => {
    const { cache, at } = mk();
    await expect(cache.saveIfAbsentAsync("x", "v", at() + 10_001)).rejects.toMatchObject({ message: REASONS.busy });
  });
});

describe("start", () => {
  afterEach(() => {
    offset = 0;
  });
  it("answers a location on sign_in_url with SAMLRequest and RelayState, and the flow cookie", async () => {
    const { provider } = make();
    const flow = await begin(provider);
    const u = new URL(flow.location);
    expect(`${u.origin}${u.pathname}`).toBe("https://idp.example.invalid/sso");
    expect(u.searchParams.get("RelayState")).toBe(flow.relay);
    expect(flow.requestId).toMatch(/^_/);
    expect(flow.cookies).toEqual([{ name: "scf_idp_saml_flow", value: flow.relay, maxAgeSeconds: 600 }]);
    expect((await begin(provider)).relay).not.toBe(flow.relay);
  });
  it("refuses at the cap of flows", async () => {
    const { provider } = make({}, { flows: 1 });
    await begin(provider);
    await expect(provider.redirect("start", req("/"), signal)).rejects.toMatchObject({ message: REASONS.busy });
  });
  it("forgets a flow after 10 minutes", async () => {
    const { provider } = make();
    const flow = await begin(provider);
    offset = 601_000;
    expect(await finishRefusal(provider, flow.relay, answer(flow))).toBe(REASONS.unknownFlow);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
});

describe("a valid answer", () => {
  it("passes finish and callback, and resolve gives an answer with the groups", async () => {
    const { provider } = make();
    const { fin, cb, cookie, flow } = await signIn(provider);
    expect(fin.cookies).toBeUndefined();
    expect(readIdentityRedirect(fin, { sameSite: true })).toBeTruthy();
    expect(fin.location.startsWith("/api/identity/callback?code=")).toBe(true);
    expect(fin.location.endsWith(`&RelayState=${flow.relay}`)).toBe(true);
    expect(cb.location).toBe("/");
    expect(cb.cookies).toEqual([{ name: COOKIES.session, value: cb.cookies[0].value, maxAgeSeconds: 28_800 }, { name: COOKIES.flow, value: "", maxAgeSeconds: 0 }]);
    const a = await provider.resolve(req("/", cookie), signal);
    expect(readIdentityAnswer(a)).toMatchObject({ kind: "user", name: "Pat Example", role: "user", groups: ["admins", "devs"] });
    expect((a as { id: string }).id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const again = await signIn(provider);
    expect((await provider.resolve(req("/", again.cookie), signal) as { id: string }).id).toBe((a as { id: string }).id);
  });
  it("accepts an answer whose Response is signed as well", async () => {
    const { provider } = make();
    const flow = await begin(provider);
    const fin = await post(provider, flow.relay, answer(flow, {}, idp, { response: true }));
    expect(fin.location).toContain("code=");
  });
  it("gives groups [] when the attribute is missing", async () => {
    const { provider } = make();
    const s = await signIn(provider, { attributes: { displayName: ["Pat"] } });
    expect(await provider.resolve(req("/", s.cookie), signal)).toMatchObject({ groups: [] });
  });
  it("has no groups key without groups_attribute", async () => {
    const { provider } = make({ groups_attribute: undefined });
    const t = await signIn(provider);
    expect(await provider.resolve(req("/", t.cookie), signal)).not.toHaveProperty("groups");
  });
  it("falls back to a fixed name", async () => {
    const { provider } = make();
    const s = await signIn(provider, { attributes: {} });
    expect(await provider.resolve(req("/", s.cookie), signal)).toMatchObject({ name: "SAML user" });
  });
});

describe("refusals", () => {
  it("refuses a tampered answer as signature, and nobody is signed in", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, tamper(answer(f), NAME_ID, "someone-else"))).toBe(REASONS.signature);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an answer signed with the wrong key as signature", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, {}, wrongIdp))).toBe(REASONS.signature);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an unsigned answer as signature", async () => {
    const { provider } = make();
    const f = await begin(provider);
    const unsigned = signAnswer(answerXml(idp, { inResponseTo: f.requestId }), idp, { assertion: false });
    expect(await finishRefusal(provider, f.relay, unsigned)).toBe(REASONS.signature);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses a wrapped answer as signature", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, wrap(answer(f)))).toBe(REASONS.signature);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an answer that has expired, as time", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { notOnOrAfterMs: -600_000 }))).toBe(REASONS.time);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an answer that is not yet valid, as time", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { notBeforeMs: 600_000 }))).toBe(REASONS.time);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an expired SubjectConfirmation, as time", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { subjectNotOnOrAfterMs: -600_000 }))).toBe(REASONS.time);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("accepts just inside the skew and refuses just outside it", async () => {
    const { provider } = make({ clock_skew_seconds: 60 });
    for (const parts of [{ subjectNotOnOrAfterMs: -30_000 }, { notOnOrAfterMs: -30_000 }, { notBeforeMs: 30_000 }]) {
      const f = await begin(provider);
      expect((await post(provider, f.relay, answer(f, parts))).location).toContain("code=");
    }
    for (const parts of [{ subjectNotOnOrAfterMs: -90_000 }, { notOnOrAfterMs: -90_000 }, { notBeforeMs: 90_000 }]) {
      const f = await begin(provider);
      expect(await finishRefusal(provider, f.relay, answer(f, parts))).toBe(REASONS.time);
    }
  });
  it("refuses a wrong audience as audience", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { audience: "https://other.example.invalid/" }))).toBe(REASONS.audience);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an InResponseTo of another request as request", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { inResponseTo: "_not-ours" }))).toBe(REASONS.request);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses crossed responses of two outstanding flows as request", async () => {
    const { provider } = make();
    const a = await begin(provider);
    const b = await begin(provider);
    expect(await finishRefusal(provider, b.relay, answer(a))).toBe(REASONS.request);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("uses a flow up: the same form twice gives unknownFlow", async () => {
    const { provider } = make();
    const f = await begin(provider);
    const b64 = answer(f);
    expect((await post(provider, f.relay, b64)).location).toContain("code=");
    expect(await finishRefusal(provider, f.relay, b64)).toBe(REASONS.unknownFlow);
  });
  it("refuses an unknown RelayState, or one of the wrong shape, as unknownFlow", async () => {
    const { provider } = make();
    const f = await begin(provider);
    const b64 = answer(f);
    expect(await finishRefusal(provider, "A".repeat(32), b64)).toBe(REASONS.unknownFlow);
    expect(await finishRefusal(provider, "short", b64)).toBe(REASONS.unknownFlow);
  });
  it("refuses a missing Issuer as invalid", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { issuer: "" }))).toBe(REASONS.invalid);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses a missing NameID as invalid", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { nameId: null }))).toBe(REASONS.invalid);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses an empty NameID as invalid", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f, { nameId: "" }))).toBe(REASONS.invalid);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses a new flow answered with an assertion ID that was used before, as replayed", async () => {
    const { provider } = make();
    const first = await begin(provider);
    expect((await post(provider, first.relay, answer(first, { assertionId: "_reused1" }))).location).toContain("code=");
    const second = await begin(provider);
    expect(await finishRefusal(provider, second.relay, answer(second, { assertionId: "_reused1" }))).toBe(REASONS.replayed);
    expect(provider.resolve(req("/"), signal)).toBeNull();
  });
  it("refuses a body that is not base64 as invalid", async () => {
    const { provider } = make();
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, "<not base64>")).toBe(REASONS.invalid);
  });
  it("no refusal reason holds the NameID", () => {
    for (const reason of Object.values(REASONS)) expect(reason).not.toContain(NAME_ID);
  });
});

describe("callback", () => {
  afterEach(() => {
    offset = 0;
  });
  async function finished(p: Provider) {
    const flow = await begin(p);
    const fin = await p.finish(req("/"), { RelayState: flow.relay, SAMLResponse: answer(flow) }, signal);
    return { flow, fin };
  }

  it("refuses a wrong flow cookie as unmatched, and uses the code up", async () => {
    const { provider } = make();
    const a = await finished(provider);
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, "B".repeat(32)))).toBe(REASONS.unmatched);
    expect(provider.sizes()).toMatchObject({ codes: 0, sessions: 0 });
  });
  it("refuses a missing flow cookie as unmatched", async () => {
    const { provider } = make();
    const a = await finished(provider);
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, undefined))).toBe(REASONS.unmatched);
  });
  it("refuses a code that a refusal already used up as expired", async () => {
    const { provider } = make();
    const a = await finished(provider);
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, "B".repeat(32)))).toBe(REASONS.unmatched);
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, a.flow.relay))).toBe(REASONS.expired);
  });
  it("refuses a code used twice as expired", async () => {
    const { provider } = make();
    const a = await finished(provider);
    await provider.redirect("callback", callbackReq(a.fin.location, a.flow.relay), signal);
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, a.flow.relay))).toBe(REASONS.expired);
  });
  it("refuses a code older than 60 s as expired", async () => {
    const { provider } = make();
    const a = await finished(provider);
    offset = 61_000;
    expect(await callbackRefusal(provider, callbackReq(a.fin.location, a.flow.relay))).toBe(REASONS.expired);
    expect(provider.sizes().sessions).toBe(0);
  });
  it("refuses a code made for another RelayState as expired", async () => {
    const { provider } = make();
    const a = await finished(provider);
    const b = await begin(provider);
    const code = new URL(a.fin.location, "http://x").searchParams.get("code")!;
    expect(await callbackRefusal(provider, callbackReq(`/api/identity/callback?code=${code}&RelayState=${b.relay}`, b.relay))).toBe(REASONS.expired);
  });
  it("refuses new codes at the cap as busy, and leaves an existing session alone", async () => {
    const { provider } = make({}, { codes: 1 });
    const first = await signIn(provider);
    const a = await finished(provider);
    expect(a.fin.location).toContain("code=");
    const f = await begin(provider);
    expect(await finishRefusal(provider, f.relay, answer(f))).toBe(REASONS.busy);
    expect(await provider.resolve(req("/", first.cookie), signal)).not.toBeNull();
  });
  it("drops the oldest session at the cap", async () => {
    const { provider } = make({}, { sessions: 1 });
    const one = await signIn(provider);
    const two = await signIn(provider);
    expect(await provider.resolve(req("/", one.cookie), signal)).toBeNull();
    expect(await provider.resolve(req("/", two.cookie), signal)).not.toBeNull();
  });
});

describe("logs and logout", () => {
  it("never warns with the NameID or an attribute value, and warns once about a transient NameID", async () => {
    const { provider, warnings } = make();
    await signIn(provider, { nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" });
    await signIn(provider, { nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" });
    expect(warnings).toHaveLength(1);
    expect(warnings.join("\n")).not.toContain(NAME_ID);
    expect(warnings.join("\n")).not.toContain("admins");
  });
  it("logout ends the session and clears both cookies", async () => {
    const { provider } = make();
    const s = await signIn(provider);
    const out = await provider.redirect("logout", req("/", s.cookie), signal);
    expect(out.cookies.map((c: { name: string; maxAgeSeconds: number }) => [c.name, c.maxAgeSeconds])).toEqual([[COOKIES.session, 0], [COOKIES.flow, 0]]);
    expect(provider.resolve(req("/", s.cookie), signal)).toBeNull();
  });
});

describe("register and package", () => {
  let reg: PluginRegistry | undefined;
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    disposeIdentity("none");
  });
  it("loadPlugins() registers the identity provider with finish()", async () => {
    reg = await loadPlugins([{ module: resolve("plugins/saml/saml-plugin.js"), options: BASE }], { blockedDirs: [], log: () => undefined });
    expect(reg.problems).toEqual([]);
    expect(reg.plugins[0]).toMatchObject({ registered: [{ point: "identity", name: "identityProvider" }] });
    expect(hasIdentityFinish()).toBe(true);
  });
  it("register without identityProvider says it needs plugin API 0.15", async () => {
    const { register } = await import("../plugins/saml/saml-plugin.js");
    expect(() => register({ options: BASE })).toThrow("needs plugin API 0.15");
  });
  it("is listed in the root files, keeps its files short and its exports real", () => {
    const root = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
    expect(root.files).toContain("plugins/saml");
    const pkg = JSON.parse(readFileSync("plugins/saml/package.json", "utf8")) as { exports: Record<string, string> };
    for (const target of Object.values(pkg.exports)) expect(existsSync(resolve("plugins/saml", target))).toBe(true);
    for (const f of ["saml-plugin.js", "saml-cache.js"]) expect(readFileSync(`plugins/saml/${f}`, "utf8").split("\n").length).toBeLessThan(500);
  });
});
