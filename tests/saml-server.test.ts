import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { disposeIdentity } from "../src/auth/identity.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";
import { ENTITY_ID, FINISH_URL, answerXml, makeTestIdp, requestIdOf, signAnswer } from "./fixtures/saml-answer.js";

// The SAML plugin (#2056) through a real server: start, finish, callback, and the session. One server serves the file; the
// answers are signed at test time with a key made by node:crypto.

const FIXED_503 = "The account system is not answering right now. Go back and try again.";
const IDP = "https://idp.example.invalid";
const idp = makeTestIdp();
const wrongIdp = makeTestIdp();

let tmp: string;
let srv: Awaited<ReturnType<typeof startTestServer>>;
let reg: PluginRegistry | undefined;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-saml-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), ["identity:", "  group_roles:", "    - { group: admins, role: admin }", ""].join("\n"));
  srv = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: () => undefined });
});
afterEach(() => {
  reg?.dispose?.();
  reg = undefined;
  disposeIdentity("test");
});
afterAll(() => {
  srv?.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function loadSaml() {
  reg = await loadPlugins(
    [{ module: resolve("plugins/saml/saml-plugin.js"), options: { sign_in_url: `${IDP}/sso`, idp_certificate: idp.publicKey, entity_id: ENTITY_ID, finish_url: FINISH_URL, groups_attribute: "groups" } }],
    { blockedDirs: [], log: () => undefined },
  );
  expect(reg.problems).toEqual([]);
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
/** A request with node:http, so that the origin header can be set (the identity provider's site posts the form). */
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
const setCookies = (r: Reply): string[] => {
  const v = r.headers["set-cookie"];
  return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
};
const named = (r: Reply, name: string) => setCookies(r).find((l) => l.startsWith(`${name}=`));
const pair = (line: string) => line.split(";")[0]!;

async function signIn(groups: string[], key = idp) {
  const start = await send("GET", "/api/identity/start", {});
  expect(start.status).toBe(302);
  const location = String(start.headers.location);
  const relay = new URL(location).searchParams.get("RelayState")!;
  const flow = pair(named(start, "scf_idp_saml_flow")!);
  const xml = answerXml(idp, { inResponseTo: requestIdOf(location), nameId: `person-${groups.join("-")}`, attributes: { groups, displayName: ["Pat Example"] } });
  const body = new URLSearchParams({ SAMLResponse: signAnswer(xml, key), RelayState: relay }).toString();
  const fin = await send("POST", "/api/identity/finish", { "content-type": "application/x-www-form-urlencoded", origin: IDP }, body);
  return { start, fin, flow };
}
const sessionOf = async (cookie: string) => (await (await fetch(`${srv.base}/api/session`, { headers: { cookie } })).json()) as { user: { role: string } | null };

describe("without the plugin", () => {
  it("POST /api/identity/finish answers 404 and password sign-in works", async () => {
    const r = await send("POST", "/api/identity/finish", { "content-type": "application/x-www-form-urlencoded", origin: IDP }, "a=b");
    expect(r.status).toBe(404);
    const me = await signInAs(srv.base);
    expect(((await (await fetch(`${srv.base}/api/session`, { headers: me.headers() })).json()) as Record<string, unknown>)).toMatchObject({ user: { role: "admin" } });
  });
});

describe("with the SAML plugin", () => {
  it("signs a person in through start, finish and callback, and the admins group becomes the role admin", async () => {
    await loadSaml();
    const { start, fin, flow } = await signIn(["admins"]);
    expect(pair(named(start, "scf_idp_saml_flow")!)).toMatch(/^scf_idp_saml_flow=[A-Za-z0-9_-]{32}$/);
    expect(fin.status).toBe(303);
    const location = String(fin.headers.location);
    expect(location.startsWith("/api/identity/callback?code=")).toBe(true);
    const cb = await send("GET", location, { cookie: flow });
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("/");
    const line = named(cb, "scf_idp_saml_session")!;
    for (const a of ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=28800"]) expect(line).toContain(a);
    expect(await sessionOf(pair(line))).toMatchObject({ user: { role: "admin" } });
    // the code is used up
    expect((await send("GET", location, { cookie: flow })).status).toBe(503);
  });

  it("gives a person in another group no access", async () => {
    await loadSaml();
    const { fin, flow } = await signIn(["strangers"]);
    const cb = await send("GET", String(fin.headers.location), { cookie: flow });
    expect(cb.status).toBe(302);
    expect((await sessionOf(pair(named(cb, "scf_idp_saml_session")!))).user).toBeNull();
  });

  it("answers the fixed 503 and sets no session for an answer signed with the wrong key", async () => {
    await loadSaml();
    const { fin } = await signIn(["admins"], wrongIdp);
    expect(fin.status).toBe(503);
    expect(fin.body).toBe(FIXED_503);
    expect(setCookies(fin)).toEqual([]);
  });
});
