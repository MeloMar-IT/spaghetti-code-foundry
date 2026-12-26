import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createUser } from "../src/auth/users.js";
import { addCredential } from "../src/credentials/store.js";
import { loadPlugins, type PluginApi, type PluginRegistry } from "../src/plugins/load.js";
import { forgetDirectoryChecks } from "../src/server/identity-session.js";
import * as ldapPlugin from "../plugins/ldap/ldap-plugin.js";
import { fakeLdap, type FakeLdap } from "./fixtures/fake-ldap.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD, signInAs } from "./helpers/session.js";

// The chain of #1708 end to end: the real plugin module through the real loader, the stored bind password, the real LDAP client
// over TLS against the fake directory, and POST /api/session on a real server. Details are in ldap-plugin.test.ts and directory*.test.ts.

const BASE = "dc=example,dc=invalid";
const SERVICE_DN = `cn=svc,${BASE}`;
const SERVICE_PW = "service-password-placeholder-1";
const USER_PW = "user-password-placeholder-1";
const STAFF = `CN=Staff,OU=A,${BASE}`;
const PIA = randomUUID();
const person = (uid: string, id: string) => ({ dn: `uid=${uid},ou=People,${BASE}`, password: USER_PW, attrs: { uid: [uid], entryUUID: [id], displayName: [uid], memberOf: [STAFF] } });

let tmp: string;
let kc: FakeKeychain;
let srv: Awaited<ReturnType<typeof startTestServer>>;
let fake: FakeLdap;
let reg: PluginRegistry | undefined;
let logs: string[];

async function boot(entries = [person("Pia", PIA)]) {
  logs = [];
  fake = await fakeLdap({ mode: "starttls", serviceDn: SERVICE_DN, servicePassword: SERVICE_PW, entries });
  // the fake's certificate is trusted for this plugin only, through a wrapper of the real module (the process-wide CA list is not touched)
  const wrapped = {
    ...ldapPlugin,
    register: (api: PluginApi) =>
      api.directory(ldapPlugin.createLdapDirectory(ldapPlugin.parseLdapOptions(api.options), { password: () => api.secret("ldap-bind"), tls: { ca: fake.ca } })),
  };
  reg = await loadPlugins(
    [{ module: resolve("plugins/ldap/ldap-plugin.js"), options: { url: fake.url, bind_dn: SERVICE_DN, bind_password_secret: "ldap-bind", base_dn: BASE } }],
    { blockedDirs: [], log: (m) => void logs.push(m), importModule: async () => wrapped },
  );
  srv = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => logs.push(m) });
}
const signIn = (email: string, password: string) =>
  fetch(`${srv.base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });

beforeAll(async () => {
  kc = fakeKeychain();
  tmp = mkdtempSync(join(tmpdir(), "factory-ldap-chain-"));
  writeFileSync(join(process.env.FACTORY_HOME!, "config.yaml"), `identity:\n  group_roles:\n    - group: "${STAFF}"\n      role: user\n      workspace: default\n`);
  const admin = await createUser({ name: "Root", email: "root@example.com", password: TEST_PASSWORD, role: "admin" });
  addCredential({ userId: admin.id, type: "token", name: "ldap-bind", secret: SERVICE_PW });
});
afterEach(async () => {
  srv?.close();
  reg?.dispose?.();
  reg = undefined;
  forgetDirectoryChecks();
  await fake?.close();
});
afterAll(() => {
  kc.remove();
  rmSync(tmp, { recursive: true, force: true });
});

describe("LDAP sign-in end to end", () => {
  it("signs a person in with the role of the row, over StartTLS, and keeps every secret out of the answers and logs", async () => {
    await boot();
    const res = await signIn("Pia", USER_PW);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ user: { id: PIA, role: "user", provider: true } });
    expect(fake.binds).toEqual([SERVICE_DN, `uid=Pia,ou=People,${BASE}`]);
    const everything = text + logs.join("\n") + JSON.stringify(reg?.problems) + Buffer.concat(fake.plaintext).toString("latin1");
    expect(everything).not.toContain(USER_PW);
    expect(everything).not.toContain(SERVICE_PW);
  });

  it("answers 503 when the directory does not answer, while the local admin still signs in", async () => {
    await boot();
    await fake.close();
    const res = await signIn("Pia", USER_PW);
    expect(res.status).toBe(503);
    expect((await res.text()) + logs.join("\n")).not.toContain(USER_PW);
    const local = await signInAs(srv.base, { email: "root@example.com", password: TEST_PASSWORD });
    expect(local.user.email).toBe("root@example.com");
  });

  it("answers 503 and signs nobody in when two entries match, although one would match a row", async () => {
    await boot([person("Pia", PIA), person("Pia", randomUUID())]);
    const res = await signIn("Pia", USER_PW);
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});
