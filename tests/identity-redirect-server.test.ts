import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cookieNames } from "../plugins/oidc/oidc-plugin.js";
import { disposeIdentity, supplyIdentity, type IdentityProvider } from "../src/auth/identity.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { startFakeOidc, type FakeOidc } from "./fixtures/fake-oidc.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

// GET /api/identity/start and /callback through a real server (#1706), with a fake provider and with the real OIDC plugin
// against the fake OIDC provider. The secret is a placeholder. One server serves the whole file; each case swaps the provider.

const CLIENT = "foundry-client";
const SECRET = "placeholder-client-value-0002";
const REDIRECT = "http://127.0.0.1:8080/api/identity/callback";
const NAMES = cookieNames(REDIRECT);
const FIXED_503 = "The account system is not answering right now. Go back and try again.";
const CONFIG = ["identity:", "  group_roles:", "    - { group: admins, role: admin }", ""].join("\n");

let tmp: string;
let srv: Awaited<ReturnType<typeof startTestServer>>;
let reg: PluginRegistry | undefined;
let oidc: FakeOidc | undefined;
const logs: string[] = [];
let problems: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-idredirect-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), CONFIG);
  srv = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => logs.push(m) });
});
beforeEach(() => {
  logs.length = 0;
  problems = [];
});
afterEach(async () => {
  reg?.dispose?.();
  reg = undefined;
  disposeIdentity("test");
  await oidc?.close();
  oidc = undefined;
});
afterAll(() => {
  srv?.close();
  rmSync(tmp, { recursive: true, force: true });
});

function supply(provider: IdentityProvider) {
  expect(supplyIdentity({ owner: "test", plugin: "test", provider, report: (r) => problems.push(r) })).toBe("ok");
}
/** The real plugin, loaded the way config.yaml does it. */
async function loadOidc(issuer: string) {
  reg = await loadPlugins(
    [{ module: resolve("plugins/oidc/oidc-plugin.js"), options: { issuer, client_id: CLIENT, client_secret_name: "oidc-secret", redirect_url: REDIRECT, groups_claim: "groups" } }],
    { blockedDirs: [], secret: () => SECRET, log: (m) => void logs.push(m) },
  );
  problems = reg.problems.map((p) => p.reason);
}

const get = (path: string, headers: Record<string, string> = {}) => fetch(srv.base + path, { redirect: "manual", headers });
const cookiesOf = (r: Response) => r.headers.getSetCookie();
const pair = (line: string) => line.split(";")[0]!;
const named = (r: Response, name: string) => cookiesOf(r).find((l) => l.startsWith(`${name}=`));

describe("without a provider", () => {
  it("both routes answer 404, the session has no identitySignIn, and password sign-in works", async () => {
    expect((await get("/api/identity/start")).status).toBe(404);
    expect((await get("/api/identity/callback?code=x&state=y")).status).toBe(404);
    const me = await signInAs(srv.base);
    const s = await fetch(`${srv.base}/api/session`, { headers: me.headers() });
    const body = (await s.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ user: { role: "admin" } });
    expect(body).not.toHaveProperty("identitySignIn");
  });

  it("a provider without redirect() does the same: 404 and no identitySignIn", async () => {
    supply({ resolve: () => null });
    expect((await get("/api/identity/start")).status).toBe(404);
    const body = (await (await fetch(`${srv.base}/api/session`)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ identityProvider: true, user: null });
    expect(body).not.toHaveProperty("identitySignIn");
  });
});

describe("a provider with redirect()", () => {
  it("start: 302 with the location, a safe cookie and no-store, no-referrer", async () => {
    supply({
      resolve: () => null,
      redirect: () => ({ location: "https://idp.example.invalid/auth?x=1", cookies: [{ name: "scf_idp_flow", value: "abc", maxAgeSeconds: 600 }] }),
    });
    const r = await get("/api/identity/start");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("https://idp.example.invalid/auth?x=1");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const line = named(r, "scf_idp_flow")!;
    expect(line).toMatch(/^scf_idp_flow=abc; /);
    for (const a of ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"]) expect(line).toContain(a);
    expect(line).not.toContain("Secure"); // plain http on this computer
    const session = (await (await fetch(`${srv.base}/api/session`)).json()) as Record<string, unknown>;
    expect(session).toMatchObject({ identityProvider: true, identitySignIn: true, user: null });
  });

  it("a throwing provider answers 503 with fixed text, once in the problems, and nothing from the error", async () => {
    supply({
      resolve: () => null,
      redirect: () => {
        throw new Error("SECRET-TEXT");
      },
    });
    for (let i = 0; i < 2; i++) {
      const r = await get("/api/identity/start");
      expect(r.status).toBe(503);
      expect(await r.text()).toBe(FIXED_503);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    expect(problems.filter((p) => p.includes("redirect() failed"))).toHaveLength(1);
    expect(logs.join("\n") + problems.join("\n")).not.toContain("SECRET-TEXT");
  });

  it("start: a location that is not ASCII answers the fixed 503 and reports the bad answer once, not a 500", async () => {
    supply({ resolve: () => null, redirect: () => ({ location: "/\u4f60\u597d" }) });
    const r = await get("/api/identity/start");
    expect(r.status).toBe(503);
    expect(await r.text()).toBe(FIXED_503);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(problems.filter((p) => p.includes("redirect() gave an answer that is not valid"))).toHaveLength(1);
  });

  it("refuses a service token on the identity routes with 403", async () => {
    supply({ resolve: () => null, redirect: () => ({ location: "/" }) });
    const token = `scf_svc_${"A".repeat(43)}`;
    for (const path of ["/api/identity/start", "/api/identity/callback"]) {
      expect((await get(path, { authorization: `Bearer ${token}` })).status).toBe(403);
    }
  });

  it("sign-out: when the provider cannot end its session the answer is 503, and the local cookie is cleared anyway", async () => {
    const person = { id: "00000000-0000-4000-8000-000000000001", name: "Pat", roles: ["admin" as const] };
    let failLogout = false;
    supply({
      resolve: () => person,
      redirect: (step) => {
        if (step === "logout" && failLogout) throw new Error("SECRET-TEXT");
        return { location: "/", cookies: [{ name: "scf_idp_mine", value: "", maxAgeSeconds: 0 }] };
      },
    });
    const first = await fetch(`${srv.base}/api/session`);
    const body = (await first.json()) as { csrfToken: string };
    const own = pair(first.headers.getSetCookie().find((l) => l.startsWith("scf_session_"))!);
    const headers = { cookie: own, "x-csrf-token": body.csrfToken };
    failLogout = true;
    const bad = await fetch(`${srv.base}/api/session`, { method: "DELETE", headers });
    expect(bad.status).toBe(503);
    expect(await bad.text()).not.toContain("SECRET-TEXT");
    expect(bad.headers.getSetCookie().some((l) => l.startsWith("scf_session_") && l.includes("Max-Age=0"))).toBe(true);
    // the provider names its own cookies: only those are cleared
    failLogout = false;
    const again = await fetch(`${srv.base}/api/session`, { method: "DELETE", headers: { cookie: `${own}; scf_idp_other=1` } });
    expect(again.status).toBe(200);
    const lines = again.headers.getSetCookie();
    expect(lines.some((l) => l.startsWith("scf_idp_mine=;") && l.includes("Max-Age=0"))).toBe(true);
    expect(lines.some((l) => l.startsWith("scf_idp_other="))).toBe(false);
  });
});

describe("the OIDC plugin over HTTP", () => {
  const signIn = async (claims: Record<string, unknown> = { groups: ["admins"] }) => {
    const start = await get("/api/identity/start");
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location")!);
    const flow = pair(named(start, NAMES.flow)!);
    const state = loc.searchParams.get("state")!;
    const code = oidc!.issueCode({ nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")!, sub: "dana", claims: { name: "Dana", ...claims } });
    const back = await get(`/api/identity/callback?code=${code}&state=${state}`, { cookie: flow });
    return { start, loc, back };
  };

  it("start → callback → GET /api/session signs the person in as admin through the group mapping; sign-out ends the session", async () => {
    oidc = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    await loadOidc(oidc.issuer);
    const { start, loc, back } = await signIn();
    expect(`${loc.origin}${loc.pathname}`).toBe(`${new URL(oidc.issuer).origin}/authorize`);
    expect(start.headers.get("referrer-policy")).toBe("no-referrer");
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/");
    expect(named(back, NAMES.flow)).toContain("Max-Age=0");
    const idp = named(back, NAMES.session)!;
    for (const a of ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=28800"]) expect(idp).toContain(a);

    const first = await fetch(`${srv.base}/api/session`, { headers: { cookie: pair(idp) } });
    const body = (await first.json()) as { user: { name: string; role: string }; csrfToken: string; identitySignIn: boolean };
    expect(body).toMatchObject({ user: { name: "Dana", role: "admin" }, identitySignIn: true });
    const own = pair(first.headers.getSetCookie().find((l) => l.startsWith("scf_session_"))!);

    // sign out: the plugin session ends on the server, and the browser's cookies are cleared
    const out = await fetch(`${srv.base}/api/session`, { method: "DELETE", headers: { cookie: `${own}; ${pair(idp)}`, "x-csrf-token": body.csrfToken } });
    expect(out.status).toBe(200);
    const cleared = out.headers.getSetCookie();
    expect(cleared.some((l) => l.startsWith("scf_session_") && l.includes("Max-Age=0"))).toBe(true);
    expect(cleared.some((l) => l.startsWith(`${NAMES.session}=;`) && l.includes("Max-Age=0"))).toBe(true);

    // a copy of the old cookie signs nobody in
    const replay = (await (await fetch(`${srv.base}/api/session`, { headers: { cookie: pair(idp) } })).json()) as { user: unknown };
    expect(replay.user).toBeNull();
  });

  it("a person whose group has no row has no access", async () => {
    oidc = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    await loadOidc(oidc.issuer);
    const { back } = await signIn({ groups: ["strangers"] });
    const idp = pair(named(back, NAMES.session)!);
    const body = (await (await fetch(`${srv.base}/api/session`, { headers: { cookie: idp } })).json()) as { user: unknown };
    expect(body.user).toBeNull();
  });

  it("a bad token answers 503 with fixed text and signs nobody in", async () => {
    oidc = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    await loadOidc(oidc.issuer);
    oidc.mode("bad-signature");
    const start = await get("/api/identity/start");
    const loc = new URL(start.headers.get("location")!);
    const code = oidc.issueCode({ nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")! });
    const flow = pair(named(start, NAMES.flow)!);
    const back = await get(`/api/identity/callback?code=${code}&state=${loc.searchParams.get("state")}`, { cookie: flow });
    expect(back.status).toBe(503);
    const text = await back.text();
    expect(text).toBe(FIXED_503);
    expect(text).not.toContain(code);
    expect(named(back, NAMES.session)).toBeUndefined();
    expect(problems.concat(logs).join("\n")).not.toContain(SECRET);
  });

  it("an unreachable provider: start answers 503, the session answers user null, and no body holds the secret", async () => {
    oidc = await startFakeOidc({ clientId: CLIENT, secret: SECRET });
    const issuer = oidc.issuer;
    await oidc.close();
    oidc = undefined;
    await loadOidc(issuer);
    const r = await get("/api/identity/start");
    expect(r.status).toBe(503);
    const text = await r.text();
    expect(text).toBe(FIXED_503);
    const s = await fetch(`${srv.base}/api/session`);
    const sessionText = await s.text();
    expect(JSON.parse(sessionText)).toMatchObject({ user: null, identityProvider: true });
    expect(text + sessionText + logs.join("\n")).not.toContain(SECRET);
    expect(text + sessionText + logs.join("\n")).not.toContain(issuer);
  });
});
