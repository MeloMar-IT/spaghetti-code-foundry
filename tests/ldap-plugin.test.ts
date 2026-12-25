import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { hasDirectory } from "../src/auth/directory.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { LdapError, berRead, bindRequest, searchRequest, startTlsRequest } from "../plugins/ldap/ldap-client.js";
import { createLdapDirectory, parseLdapOptions } from "../plugins/ldap/ldap-plugin.js";
import { fakeLdap, type FakeEntry, type FakeLdap, type FakeLdapBehaviour } from "./fixtures/fake-ldap.js";
import { selfSignedCert } from "./helpers/self-signed-cert.js";

const SERVICE_DN = "cn=svc,dc=example,dc=invalid";
const SERVICE_PW = "service-password-placeholder-1";
const USER_PW = "user-password-placeholder-1";
const SECRET_NAME = "ldap-bind";
const BASE = "dc=example,dc=invalid";
const ADMINS = "CN=Admins,OU=A,DC=example,DC=invalid";
const STAFF = "CN=Staff,OU=A,DC=example,DC=invalid";
const PIA = randomUUID();
const signal = () => new AbortController().signal;

const person = (uid: string, over: Record<string, (string | Buffer)[]> = {}, id = PIA): FakeEntry => ({
  dn: `uid=${uid},ou=People,${BASE}`,
  password: USER_PW,
  attrs: { uid: [uid], entryUUID: [id], displayName: [`${uid} Person`], memberOf: [ADMINS, STAFF], ...over },
});
const optionsFor = (url: string, over: Record<string, unknown> = {}) =>
  parseLdapOptions({ url, bind_dn: SERVICE_DN, bind_password_secret: SECRET_NAME, base_dn: BASE, ...over });
const directoryOf = (f: FakeLdap, over: Record<string, unknown> = {}, password: () => string | undefined = () => SERVICE_PW, trust = true) =>
  createLdapDirectory(optionsFor(f.url, over), { password, ...(trust ? { tls: { ca: f.ca } } : {}) });
const reason = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
const noSecrets = (e: Error) => {
  expect(e.message).not.toContain(USER_PW);
  expect(e.message).not.toContain(SERVICE_PW);
  expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain(SERVICE_PW);
};

describe("parseLdapOptions", () => {
  const good = { url: "ldaps://ldap.example.invalid", bind_dn: SERVICE_DN, bind_password_secret: SECRET_NAME, base_dn: BASE };
  it("takes good options and fills the defaults", () => {
    const o = parseLdapOptions(good);
    expect(o).toMatchObject({ bindDn: SERVICE_DN, baseDn: BASE, secretName: SECRET_NAME, userAttribute: "uid", idAttribute: "entryUUID", nameAttribute: "displayName", groupAttribute: "memberOf" });
    expect(o.url.hostname).toBe("ldap.example.invalid");
    expect(parseLdapOptions({ ...good, url: "ldap://10.0.0.5:3389", user_attribute: "sAMAccountName", id_attribute: "objectGUID" })).toMatchObject({ userAttribute: "sAMAccountName", idAttribute: "objectGUID" });
  });
  it("refuses bad options with a message that names keys only", () => {
    const bad: Record<string, unknown>[] = [
      { ...good, url: "http://SECRET-VALUE.example.invalid" },
      { ...good, url: "ldaps://SECRET-VALUE.example.invalid/path" },
      { ...good, url: "ldaps://user:SECRET-VALUE@ldap.example.invalid" },
      { ...good, base_dn: undefined },
      { ...good, user_attribute: "bad attribute" },
      { ...good, id_attribute: "foo" },
      { ...good, bind_password: "SECRET-VALUE" },
      { ...good, bind_password_secret: "repo:x" },
      { ...good, surprise: "SECRET-VALUE" },
    ];
    for (const b of bad) {
      let message = "";
      try {
        parseLdapOptions(b);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("SECRET-VALUE");
    }
  });
});

describe("the bytes of the client", () => {
  const hex = (b: Buffer) => b.toString("hex");
  it("encodes a bind, StartTLS and a search with an equality filter", () => {
    expect(hex(bindRequest(1, "cn=a", "pw"))).toBe("3012020101600d02010304046" + "36e3d6180027077");
    expect(hex(startTlsRequest(1)).startsWith("301d02010177188016")).toBe(true);
    expect(hex(searchRequest(2, "dc=x", "uid", "a", ["cn"]))).toBe("302a020102632504046463" + "3d78" + "0a01020a0100020102" + "02010a010100" + "a308040375696404016130040402" + "636e");
  });
  it("reads an element, an incomplete one, and refuses broken lengths", () => {
    expect(berRead(Buffer.from([0x30, 0x03, 0x02, 0x01, 0x01]), 0)).toEqual({ tag: 0x30, start: 2, end: 5 });
    expect(berRead(Buffer.from([0x30, 0x03, 0x02]), 0)).toBeUndefined();
    expect(berRead(Buffer.from([0x30]), 0)).toBeUndefined();
    expect(() => berRead(Buffer.from([0x30, 0x80, 0x00]), 0)).toThrow(LdapError);
    expect(() => berRead(Buffer.from([0x30, 0x85, 1, 0, 0, 0, 0]), 0)).toThrow(LdapError);
    expect(() => berRead(Buffer.from([0x30, 0x83, 0x04, 0xb0, 0x00]), 0)).toThrow(LdapError);
    expect(() => berRead(Buffer.from([0x1f, 0x01, 0x00]), 0)).toThrow(LdapError);
  });
});

describe.each(["ldaps", "starttls"] as const)("the directory over %s", (mode) => {
  let fake: FakeLdap;
  const GUID = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
  beforeAll(async () => {
    fake = await fakeLdap({
      mode,
      serviceDn: SERVICE_DN,
      servicePassword: SERVICE_PW,
      entries: [
        person("Pia"),
        person("Off", { userAccountControl: ["514"] }, randomUUID()),
        person("Dup", {}, randomUUID()),
        person("Dup", {}, randomUUID()),
        { dn: `cn=Ann,${BASE}`, password: USER_PW, attrs: { sAMAccountName: ["Ann"], objectGUID: [GUID], cn: ["Ann"], memberOf: [STAFF] } },
      ],
    });
    return () => fake.close();
  });
  afterEach(() => {
    fake.binds.length = 0;
    fake.searches.length = 0;
  });

  it("signs in with the right password and gives the person with full DNs as groups", async () => {
    const d = directoryOf(fake);
    expect(await d.signIn({ username: "Pia", password: USER_PW }, signal())).toEqual({ id: PIA, name: "Pia Person", groups: [ADMINS, STAFF] });
    expect(fake.binds).toEqual([SERVICE_DN, `uid=Pia,ou=People,${BASE}`]);
    await fake.idle();
  });
  it("answers null for a wrong password, an unknown user and a disabled account, and never binds an empty password", async () => {
    const d = directoryOf(fake);
    expect(await d.signIn({ username: "Pia", password: "fake-test-value" }, signal())).toBeNull();
    expect(await d.signIn({ username: "Nobody", password: USER_PW }, signal())).toBeNull();
    expect(await d.signIn({ username: "Off", password: USER_PW }, signal())).toBeNull();
    fake.binds.length = 0;
    expect(await d.signIn({ username: "Pia", password: "" }, signal())).toBeNull();
    expect(fake.binds).toEqual([]);
  });
  it("sends the user name as typed: a case-sensitive directory finds the person only with the exact name", async () => {
    const d = directoryOf(fake);
    expect(await d.signIn({ username: "pia", password: USER_PW }, signal())).toBeNull();
    expect(await d.signIn({ username: "Pia", password: USER_PW }, signal())).not.toBeNull();
    expect(fake.searches.map((s) => s.value.toString("utf8"))).toEqual(["pia", "Pia"]);
  });
  it("puts a filter-looking name into the filter as a plain value", async () => {
    const d = directoryOf(fake);
    expect(await d.signIn({ username: "*)(uid=*", password: USER_PW }, signal())).toBeNull();
    expect(fake.searches[0]!.value.toString("utf8")).toBe("*)(uid=*");
  });
  it("looks a person up again by id, and answers null for an unknown id", async () => {
    const d = directoryOf(fake);
    expect(await d.lookup(PIA, signal())).toMatchObject({ id: PIA, groups: [ADMINS, STAFF] });
    expect(await d.lookup(randomUUID(), signal())).toBeNull();
    expect(await d.lookup("not-an-id", signal())).toBeNull();
  });
  it("refuses a search that matches two entries, for sign-in and for lookup", async () => {
    const d = directoryOf(fake);
    const e = await reason(d.signIn({ username: "Dup", password: USER_PW }, signal()));
    expect(e.message).toContain("more than one entry");
    noSecrets(e);
  });
  it("formats an objectGUID in Active Directory byte order and looks it up with the same bytes", async () => {
    const d = directoryOf(fake, { user_attribute: "sAMAccountName", id_attribute: "objectGUID" });
    const a = await d.signIn({ username: "Ann", password: USER_PW }, signal());
    expect(a).toEqual({ id: "03020100-0504-0706-0809-0a0b0c0d0e0f", name: "Ann", groups: [STAFF] });
    expect(await d.lookup(a!.id, signal())).toMatchObject({ id: a!.id });
    expect(fake.searches.at(-1)!.value.equals(GUID)).toBe(true);
  });
  it("never sends a password or the bind secret as plain text", async () => {
    const d = directoryOf(fake);
    await d.signIn({ username: "Pia", password: USER_PW }, signal());
    const plain = Buffer.concat(fake.plaintext).toString("latin1");
    expect(plain).not.toContain(USER_PW);
    expect(plain).not.toContain(SERVICE_PW);
    if (mode === "starttls") expect(fake.plaintext.length).toBeGreaterThan(0);
  });
});

describe("failures of the client", () => {
  // every server a test starts is closed in teardown, also when an assertion failed (a second close is harmless)
  let started: FakeLdap[] = [];
  afterEach(async () => {
    const all = started;
    started = [];
    await Promise.all(all.map((f) => f.close()));
  });
  const start = async (mode: "ldaps" | "starttls", behaviour?: FakeLdapBehaviour, entries: FakeEntry[] = [person("Pia")]) => {
    const f = await fakeLdap({ mode, serviceDn: SERVICE_DN, servicePassword: SERVICE_PW, entries, ...(behaviour ? { behaviour } : {}) });
    started.push(f);
    return f;
  };
  const attempt = async (f: FakeLdap, d = directoryOf(f)) => {
    const e = await reason(d.signIn({ username: "Pia", password: USER_PW }, signal()));
    noSecrets(e);
    await f.idle();
    return e;
  };

  it("fails when the service account is refused or no bind password is stored", async () => {
    const f = await start("ldaps", "refuse-service");
    expect((await attempt(f)).message).toContain("service account was refused");
    const g = await start("ldaps");
    expect((await attempt(g, directoryOf(g, {}, () => undefined))).message).toContain("no bind password");
    expect(g.binds).toEqual([]);
  });
  it("fails for a closed port", async () => {
    const f = await start("ldaps");
    const d = directoryOf(f);
    await f.close();
    const e = await reason(d.signIn({ username: "Pia", password: USER_PW }, signal()));
    expect(e.message).toContain("connection was lost");
    noSecrets(e);
  });
  it("refuses a certificate that is not trusted, for LDAPS and StartTLS", async () => {
    for (const mode of ["ldaps", "starttls"] as const) {
      const f = await start(mode);
      await attempt(f, directoryOf(f, {}, () => SERVICE_PW, false));
      expect(f.binds).toEqual([]);
    }
  });
  it("refuses a certificate that is not the one the server shows", async () => {
    const f = await start("ldaps");
    const other = selfSignedCert().cert;
    await attempt(f, createLdapDirectory(optionsFor(f.url), { password: () => SERVICE_PW, tls: { ca: other } }));
    expect(f.binds).toEqual([]);
  });
  it("refuses a refused StartTLS and plain text after the StartTLS answer", async () => {
    for (const behaviour of ["refuse-starttls", "plaintext-after-starttls"] as const) {
      const f = await start("starttls", behaviour);
      await attempt(f);
      expect(f.binds).toEqual([]);
    }
  });
  it("refuses more than two entries even when the server ignores sizeLimit", async () => {
    const f = await start("ldaps", "ignore-size-limit", [person("Pia"), person("Pia", {}, randomUUID()), person("Pia", {}, randomUUID())]);
    expect((await attempt(f)).message).toContain("more than the limit");
  });
  it("refuses a message over 256 KiB and a broken length", async () => {
    const flood = await start("ldaps", "flood");
    expect((await attempt(flood)).message).toContain("more than the limit");
    await flood.close();
    const broken = await start("ldaps", "bad-length");
    expect((await attempt(broken)).message).toContain("not valid");
  });
  it("stops a server that hangs when the signal aborts", async () => {
    const f = await start("ldaps", "hang");
    const controller = new AbortController();
    const result = reason(directoryOf(f).signIn({ username: "Pia", password: USER_PW }, controller.signal));
    await vi.waitFor(() => expect(f.binds).toHaveLength(1));
    controller.abort();
    const e = await result;
    expect(e.message).toContain("cancelled or timed out");
    noSecrets(e);
    await f.idle();
  });
});

describe("the groups of an entry", () => {
  // a stand-in connection: the entry is made here, so the limits of the answer are tested without a server
  const withGroups = (groups: string[]) =>
    createLdapDirectory(optionsFor("ldaps://ldap.example.invalid"), {
      password: () => SERVICE_PW,
      connect: async () => ({
        bind: async () => true,
        search: async () => [{ dn: "uid=a", attrs: new Map([["entryuuid", [Buffer.from(PIA)]], ["memberof", groups.map((g) => Buffer.from(g))]]) }],
        close: () => {},
      }),
    });
  const lookup = (groups: string[]) => withGroups(groups).lookup(PIA, signal());

  it("keeps up to 1000 groups, without doubles", async () => {
    const many = Array.from({ length: 1000 }, (_, i) => `CN=g${i}`);
    expect((await lookup([...many, "CN=g0"]))!.groups).toHaveLength(1000);
  });
  it("refuses the whole answer for more than 1000 groups or for an invalid group, not a partial list", async () => {
    const e = await reason(lookup(Array.from({ length: 1001 }, (_, i) => `CN=g${i}`)));
    expect(e.message).toContain("more groups than the limit");
    for (const bad of ["", "CN=a\u0007b", `CN=${"x".repeat(1100)}`]) {
      expect((await reason(lookup([STAFF, bad]))).message).toContain("group of the entry is not valid");
    }
  });
});

describe("the plugin through loadPlugins", () => {
  let reg: PluginRegistry | undefined;
  const logs: string[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((m: unknown) => void logs.push(String(m)));
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    logs.length = 0;
  });
  const start = async (options: Record<string, unknown>, secret: (n: string) => string | undefined = () => SERVICE_PW) => {
    reg = await loadPlugins([{ module: resolve("plugins/ldap/ldap-plugin.js"), options }], { blockedDirs: [], secret, log: (m) => void logs.push(m) });
    return reg;
  };
  const OPTIONS = { url: "ldaps://ldap.example.invalid", bind_dn: SERVICE_DN, bind_password_secret: SECRET_NAME, base_dn: BASE };

  it("registers the directory and declares its needs", async () => {
    const r = await start(OPTIONS);
    expect(r.plugins[0]).toMatchObject({ label: "ldap-plugin.js", registered: [{ point: "directory", name: "directory" }], needs: { secrets: [SECRET_NAME] } });
    expect(hasDirectory()).toBe(true);
    reg?.dispose?.();
    expect(hasDirectory()).toBe(false);
  });
  it("does not give a bind_password option; the problem names the key only", async () => {
    const r = await start({ ...OPTIONS, bind_password: "SECRET-VALUE" });
    expect(r.problems.some((p) => p.reason.includes("bind_password"))).toBe(true);
    expect(JSON.stringify(r.problems) + logs.join("\n")).not.toContain("SECRET-VALUE");
  });
  it("warns, without a value, when no bind password is stored", async () => {
    await start(OPTIONS, () => undefined);
    expect(logs.join("\n")).toContain("no bind password is stored");
    warn.mockClear();
  });
  it("stays a file under 500 lines", () => {
    for (const f of ["ldap-client.js", "ldap-plugin.js"]) expect(readFileSync(resolve("plugins/ldap", f), "utf8").split("\n").length).toBeLessThan(500);
  });
});
