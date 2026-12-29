import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { disposeIdentity, supplyIdentity, type IdentityProvider } from "../src/auth/identity.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

// POST /api/identity/finish through a real server (#2055), with fake providers only. One server serves the whole file.

const FIXED_503 = "The account system is not answering right now. Go back and try again.";
const FORM = "application/x-www-form-urlencoded";
const IDP = "https://idp.example.invalid";
const GOOD = { location: "/api/identity/callback?x=1", cookies: [{ name: "scf_idp_flow", value: "abc", maxAgeSeconds: 60 }] };

let tmp: string;
let srv: Awaited<ReturnType<typeof startTestServer>>;
const logs: string[] = [];
let problems: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-idfinish-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), "");
  srv = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => logs.push(m) });
});
beforeEach(() => {
  logs.length = 0;
  problems = [];
});
afterEach(() => disposeIdentity("test"));
afterAll(() => {
  srv?.close();
  rmSync(tmp, { recursive: true, force: true });
});

function supply(provider: IdentityProvider) {
  expect(supplyIdentity({ owner: "test", plugin: "test", provider, report: (r) => problems.push(r) })).toBe("ok");
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
/** A request with node:http, so that the origin header can be set. */
function send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((ok, fail) => {
    const url = new URL(srv.base);
    const req = request({ host: url.hostname, port: Number(url.port), method, path, headers: { ...headers, ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const finish = (body: string, headers: Record<string, string> = {}) => send("POST", "/api/identity/finish", { "content-type": FORM, origin: IDP, ...headers }, body);

describe("without a provider that takes posted answers", () => {
  it("answers 404 with no provider, and password sign-in still works", async () => {
    expect((await finish("a=b")).status).toBe(404);
    const me = await signInAs(srv.base);
    const s = await fetch(`${srv.base}/api/session`, { headers: me.headers() });
    expect(((await s.json()) as Record<string, unknown>).user).toMatchObject({ role: "admin" });
  });
  it("answers 404 for a provider without finish()", async () => {
    supply({ resolve: () => null, redirect: () => ({ location: "/" }) });
    expect((await finish("a=b")).status).toBe(404);
  });
});

describe("a provider with finish()", () => {
  it("answers 303 with the location, no-store, no-referrer and the cookies; the provider gets the posted fields", async () => {
    const seen: Record<string, string>[] = [];
    supply({
      resolve: () => null,
      finish: (_r, form) => {
        seen.push({ ...form });
        expect(Object.isFrozen(form)).toBe(true);
        return GOOD;
      },
    });
    const r = await finish("SAMLResponse=abc&RelayState=x%20y");
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe("/api/identity/callback?x=1");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    const line = (r.headers["set-cookie"] as string[]).find((l) => l.startsWith("scf_idp_flow="))!;
    for (const a of ["scf_idp_flow=abc", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=60"]) expect(line).toContain(a);
    expect(line).not.toContain("Secure"); // plain http on this computer
    expect(seen).toEqual([{ SAMLResponse: "abc", RelayState: "x y" }]);
  });

  it("answers the fixed 503 for a throw, once in the problems, and shows no error text", async () => {
    supply({
      resolve: () => null,
      finish: () => {
        throw new Error("SECRET-TEXT");
      },
    });
    for (let i = 0; i < 2; i++) {
      const r = await finish("a=b");
      expect(r.status).toBe(503);
      expect(r.body).toBe(FIXED_503);
    }
    expect(problems.filter((p) => p.includes("finish() failed"))).toHaveLength(1);
    expect(logs.join("\n") + problems.join("\n")).not.toContain("SECRET-TEXT");
  });

  it("answers the fixed 503 for an absolute URL", async () => {
    supply({ resolve: () => null, finish: () => ({ location: "https://idp.example.invalid/a" }) });
    const r = await finish("a=b");
    expect(r.status).toBe(503);
    expect(r.body).toBe(FIXED_503);
    expect(problems.filter((p) => p.includes("finish() gave an answer that is not valid"))).toHaveLength(1);
  });

  it("answers the fixed 503 for a location that is not ASCII, instead of a 500 from Node's header check", async () => {
    supply({ resolve: () => null, finish: () => ({ location: "/\u2713" }) });
    const r = await finish("a=b");
    expect(r.status).toBe(503);
    expect(r.body).toBe(FIXED_503);
    expect(problems.filter((p) => p.includes("finish() gave an answer that is not valid"))).toHaveLength(1);
  });

  it("answers the fixed 503 for /\u4f60\u597d and reports the bad answer once", async () => {
    supply({ resolve: () => null, finish: () => ({ location: "/\u4f60\u597d" }) });
    const r = await finish("a=b");
    expect(r.status).toBe(503);
    expect(r.body).toBe(FIXED_503);
    expect(problems.filter((p) => p.includes("finish() gave an answer that is not valid"))).toHaveLength(1);
  });

  it("answers 413 for a body over 64 KiB and for 21 fields", async () => {
    supply({ resolve: () => null, finish: () => GOOD });
    expect((await finish(`a=${"x".repeat(64 * 1024)}`)).status).toBe(413);
    const many = Array.from({ length: 21 }, (_, i) => `f${i}=v`).join("&");
    expect((await finish(many)).status).toBe(413);
  });

  it("answers 400 for a field named twice", async () => {
    supply({ resolve: () => null, finish: () => GOOD });
    expect((await finish("a=1&a=2")).status).toBe(400);
  });

  it("answers 415 for another content type", async () => {
    supply({ resolve: () => null, finish: () => GOOD });
    expect((await finish("{}", { "content-type": "application/json" })).status).toBe(415);
    expect((await finish("a=b", { "content-type": "text/plain" })).status).toBe(415);
  });

  it("passes the network guard with an Origin of another site, and only on this path", async () => {
    supply({ resolve: () => null, finish: () => GOOD });
    expect((await finish("a=b")).status).toBe(303);
    const other = await send("POST", "/api/forgot-password", { "content-type": "application/json", origin: IDP }, JSON.stringify({ email: "nobody@example.invalid" }));
    expect(other.status).toBe(403);
    expect(other.body).toContain("forbidden origin");
  });

  it("refuses a service token with 403", async () => {
    supply({ resolve: () => null, finish: () => GOOD });
    const token = `scf_svc_${"A".repeat(43)}`;
    expect((await finish("a=b", { authorization: `Bearer ${token}` })).status).toBe(403);
  });
});
