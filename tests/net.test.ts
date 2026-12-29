import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigSchema, type ServerConfig } from "../src/config.js";
import { access, clientAddress, effectiveListen, hostAllowed, isLoopback, listenChangeProblem, listenCovers, listenProblem, listenWarning, localUrl, sameOrigin } from "../src/server/net.js";

const PORT = 4777;

describe("isLoopback", () => {
  it.each(["127.0.0.1", "127.5.5.5", "::1", "::ffff:127.0.0.1"])("%s is local", (a) => expect(isLoopback(a)).toBe(true));
  it.each(["0.0.0.0", "::", "192.168.1.5", "::ffff:10.0.0.1", undefined, "", "0:0:0:0:0:0:0:1", "::ffff:7f00:1"])("%s is not", (a) =>
    expect(isLoopback(a as string | undefined)).toBe(false));
});

describe("hostAllowed", () => {
  it("accepts the published port of a container (SCF_PUBLISHED_PORT) as the Foundry's own name, and nothing else", () => {
    const old = process.env.SCF_PUBLISHED_PORT;
    try {
      process.env.SCF_PUBLISHED_PORT = "4790";
      for (const h of ["localhost:4790", "127.0.0.1:4790", "[::1]:4790", "localhost:4777"]) expect(hostAllowed(h, [], PORT), h).toBe(true);
      for (const h of ["localhost:4791", "evil.example:4790"]) expect(hostAllowed(h, [], PORT), h).toBe(false);
      for (const bad of ["0", "70000", "47x", "-1", " 4790", ""]) {
        process.env.SCF_PUBLISHED_PORT = bad;
        expect(hostAllowed("localhost:4790", [], PORT), bad).toBe(false);
      }
    } finally {
      if (old === undefined) delete process.env.SCF_PUBLISHED_PORT;
      else process.env.SCF_PUBLISHED_PORT = old;
    }
  });
  it.each(["localhost:4777", "127.0.0.1:4777", "[::1]:4777"])("%s passes with no settings", (h) => expect(hostAllowed(h, [], PORT)).toBe(true));
  it.each(["localhost:4778", "localhost", "127.0.0.2:4777", ""])("%s fails with no settings", (h) => expect(hostAllowed(h, [], PORT)).toBe(false));
  it("matches a name without port on the server port or no port", () => {
    expect(hostAllowed("mymac.local", ["mymac.local"], PORT)).toBe(true);
    expect(hostAllowed("mymac.local:4777", ["mymac.local"], PORT)).toBe(true);
    expect(hostAllowed("mymac.local:8443", ["mymac.local"], PORT)).toBe(false);
    expect(hostAllowed("evil.mymac.local", ["mymac.local"], PORT)).toBe(false);
  });
  it("matches an entry with a port only exactly", () => {
    expect(hostAllowed("mymac.local:8443", ["mymac.local:8443"], PORT)).toBe(true);
    expect(hostAllowed("mymac.local", ["mymac.local:8443"], PORT)).toBe(false);
    expect(hostAllowed("mymac.local:4777", ["mymac.local:8443"], PORT)).toBe(false);
  });
  it("handles addresses", () => {
    expect(hostAllowed("192.168.1.20:4777", ["192.168.1.20"], PORT)).toBe(true);
    expect(hostAllowed("[fe80::1]:4777", ["[fe80::1]"], PORT)).toBe(true);
  });
});

describe("sameOrigin", () => {
  it("https without port", () => {
    for (const o of ["https://foundry.test", "https://foundry.test:443", "HTTPS://Foundry.Test"]) expect(sameOrigin(o, "https", "foundry.test"), o).toBe(true);
    for (const o of ["http://foundry.test", "https://foundry.test:8443"]) expect(sameOrigin(o, "https", "foundry.test"), o).toBe(false);
  });
  it("https with port", () => {
    expect(sameOrigin("https://foundry.test:8443", "https", "foundry.test:8443")).toBe(true);
    expect(sameOrigin("https://foundry.test", "https", "foundry.test:8443")).toBe(false);
  });
  it("http", () => {
    expect(sameOrigin("http://mymac.local", "http", "mymac.local")).toBe(true);
    expect(sameOrigin("http://mymac.local:80", "http", "mymac.local")).toBe(true);
    expect(sameOrigin("http://localhost:4777", "http", "localhost:4777")).toBe(true);
    for (const o of ["http://127.0.0.1:4777", "http://localhost:4778", "http://localhost", "https://localhost:4777"]) expect(sameOrigin(o, "http", "localhost:4777"), o).toBe(false);
  });
  it.each([undefined, "null", "foundry.test", "https://foundry.test/x", "https://u@foundry.test", "ftp://foundry.test", "https://"])("%s is refused", (o) =>
    expect(sameOrigin(o, "https", "foundry.test")).toBe(false));
});

const cfg = (over: Partial<ServerConfig> = {}): ServerConfig => ({ listen: "127.0.0.1", allowed_hosts: [], allow_insecure_http: false, memory_limit_mb: 2048, ...over });
const req = (peer: string, host: string, headers: Record<string, string> = {}, method = "GET") => ({ peer, method, headers: { host, ...headers } });

describe("access", () => {
  const proxied = { "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.5" };
  const listed = cfg({ allowed_hosts: ["foundry.test"] });

  it("a direct local request is local", () => {
    expect(access(req("127.0.0.1", "localhost:4777"), cfg(), PORT)).toEqual({ local: true, https: false });
    expect(access(req("::ffff:127.0.0.1", "127.0.0.1:4777"), cfg(), PORT)).toEqual({ local: true, https: false });
  });
  it("proxied HTTPS", () => {
    expect(access(req("127.0.0.1", "foundry.test", proxied), listed, PORT)).toEqual({ local: false, https: true });
    expect(access(req("127.0.0.1", "foundry.test", proxied), cfg(), PORT).refusal).toBe("forbidden host");
  });
  it("proxied plain HTTP", () => {
    const r = req("127.0.0.1", "foundry.test", { "x-forwarded-proto": "http" });
    expect(access(r, listed, PORT).refusal).toBe("HTTPS required");
    expect(access(r, { ...listed, allow_insecure_http: true }, PORT)).toEqual({ local: false, https: false });
  });
  it("a remote peer", () => {
    const r = req("192.168.1.50", "mymac.local:4777");
    const c = cfg({ allowed_hosts: ["mymac.local"] });
    expect(access(r, c, PORT).refusal).toBe("HTTPS required");
    expect(access(r, { ...c, allow_insecure_http: true }, PORT)).toEqual({ local: false, https: false });
  });
  it("a remote peer cannot fake the forwarded protocol", () => {
    const c = cfg({ allowed_hosts: ["mymac.local"], allow_insecure_http: true });
    const r = req("192.168.1.50", "mymac.local:4777", { "x-forwarded-proto": "https", origin: "https://mymac.local:4777" }, "POST");
    expect(access(r, c, PORT)).toMatchObject({ https: false, refusal: "forbidden origin" });
  });
  it("a local peer with forwarded headers is not local", () => {
    const a = access(req("127.0.0.1", "localhost:4777", { "x-forwarded-for": "10.0.0.5" }), cfg(), PORT);
    expect(a).toMatchObject({ local: false, refusal: "HTTPS required" });
  });
  it("a loopback peer on a listed name without forwarded headers needs HTTPS", () => {
    expect(access(req("127.0.0.1", "foundry.test"), listed, PORT).refusal).toBe("HTTPS required");
  });
  it("reads x-forwarded-proto strictly", () => {
    expect(access(req("127.0.0.1", "foundry.test", { "x-forwarded-proto": "https, http" }), listed, PORT).https).toBe(false);
    expect(access(req("127.0.0.1", "foundry.test", { "x-forwarded-proto": " HTTPS " }), listed, PORT).https).toBe(true);
  });
  it("checks the exact origin of a change", () => {
    const post = (origin: string) => access(req("127.0.0.1", "foundry.test", { ...proxied, origin }, "POST"), listed, PORT);
    expect(post("https://foundry.test").refusal).toBeUndefined();
    expect(post("http://foundry.test").refusal).toBe("forbidden origin");
    expect(post("http://evil.example").refusal).toBe("forbidden origin");
    expect(access(req("127.0.0.1", "foundry.test", { ...proxied, origin: "http://evil.example" }), listed, PORT).refusal).toBeUndefined();
  });
  describe("the posted sign-in answer (#2055)", () => {
    const IDP = "https://idp.example.invalid";
    const send = (method: string, url: string | undefined, host = "foundry.test") =>
      access({ ...req("127.0.0.1", host, { ...proxied, origin: IDP }, method), ...(url !== undefined ? { url } : {}) }, listed, PORT);

    it("lets a POST from another site pass the origin check on that path only", () => {
      expect(send("POST", "/api/identity/finish").refusal).toBeUndefined();
      expect(send("POST", "/api/identity/finish?x=1").refusal).toBeUndefined();
    });
    it("keeps the origin check for every other path, spelling and method", () => {
      for (const url of ["/api/forgot-password", "/api/identity/finish/x", "/api/identity/%66inish", "//api/identity/finish", "/api/identity/finish2", undefined]) {
        expect(send("POST", url).refusal, String(url)).toBe("forbidden origin");
      }
      expect(send("PUT", "/api/identity/finish").refusal).toBe("forbidden origin");
      expect(send("DELETE", "/api/identity/finish").refusal).toBe("forbidden origin");
    });
    it("keeps the host check and the HTTPS check on that path", () => {
      expect(send("POST", "/api/identity/finish", "evil.example").refusal).toBe("forbidden host");
      const plain = access({ ...req("192.168.1.50", "foundry.test", { origin: IDP }, "POST"), url: "/api/identity/finish" }, listed, PORT);
      expect(plain.refusal).toBe("HTTPS required");
    });
  });
  it("an origin of another listed host is refused", () => {
    const c = cfg({ allowed_hosts: ["a.test", "b.test"] });
    const r = req("127.0.0.1", "a.test", { ...proxied, origin: "https://b.test" }, "POST");
    expect(access(r, c, PORT).refusal).toBe("forbidden origin");
  });
});

describe("access in a container with a trusted gateway", () => {
  const GATEWAY = "172.17.0.1";
  const listed = cfg({ allowed_hosts: ["foundry.example"] });
  const proxied = { "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.5" };

  it.each([GATEWAY, `::ffff:${GATEWAY}`])("%s counts as this computer", (peer) => {
    expect(access(req(peer, "localhost:4777"), cfg(), PORT, GATEWAY)).toEqual({ local: true, https: false });
  });
  it("trusts a proxy on the host", () => {
    expect(access(req(GATEWAY, "foundry.example", proxied), listed, PORT, GATEWAY)).toEqual({ local: false, https: true });
  });
  it("a forwarded request without the protocol needs HTTPS", () => {
    expect(access(req(GATEWAY, "localhost:4777", { "x-forwarded-for": "10.0.0.5" }), cfg(), PORT, GATEWAY).refusal).toBe("HTTPS required");
  });
  it("another container is remote, also when it claims HTTPS", () => {
    expect(access(req("172.17.0.5", "localhost:4777"), cfg(), PORT, GATEWAY).refusal).toBe("HTTPS required");
    expect(access(req("172.17.0.5", "foundry.example", proxied), listed, PORT, GATEWAY).refusal).toBe("HTTPS required");
  });
  it("without the trust the gateway is remote", () => {
    expect(access(req(GATEWAY, "localhost:4777"), cfg(), PORT).refusal).toBe("HTTPS required");
  });
  it("keeps the host and origin checks", () => {
    expect(access(req(GATEWAY, "evil.test"), cfg(), PORT, GATEWAY).refusal).toBe("forbidden host");
    const post = req(GATEWAY, "localhost:4777", { origin: "http://evil.example" }, "POST");
    expect(access(post, cfg(), PORT, GATEWAY).refusal).toBe("forbidden origin");
  });
});

describe("clientAddress", () => {
  const GATEWAY = "172.17.0.1";
  it("gives two clients behind a proxy on the host two keys", () => {
    expect(clientAddress(GATEWAY, "10.0.0.5", GATEWAY)).toBe("10.0.0.5");
    expect(clientAddress(`::ffff:${GATEWAY}`, "10.0.0.6", GATEWAY)).toBe("10.0.0.6");
  });
  it("takes the last entry from a trusted peer", () => {
    expect(clientAddress("127.0.0.1", "1.1.1.1, 10.0.0.7")).toBe("10.0.0.7");
    expect(clientAddress("127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(clientAddress("127.0.0.1", " ")).toBe("127.0.0.1");
  });
  it("ignores the header from any other peer", () => {
    expect(clientAddress("172.17.0.5", "10.0.0.5", GATEWAY)).toBe("172.17.0.5");
    expect(clientAddress(GATEWAY, "10.0.0.5")).toBe(GATEWAY);
  });
});

describe("effectiveListen", () => {
  it.each([["127.0.0.1", "0.0.0.0"], ["::1", "0.0.0.0"], ["0.0.0.0", "0.0.0.0"], ["::", "::"]])("%s in a container is %s, and unchanged outside", (listen, inside) => {
    expect(effectiveListen(listen, true)).toBe(inside);
    expect(effectiveListen(listen, false)).toBe(listen);
  });
});

describe("listenChangeProblem", () => {
  const admin = () => true;
  const none = () => false;
  it("in a container, saving a loopback listen works for a request on the container's address", () => {
    expect(listenChangeProblem("127.0.0.1", "::ffff:172.17.0.2", admin, true)).toBeUndefined();
    expect(listenChangeProblem("::1", "172.17.0.2", none, true)).toBeUndefined();
  });
  it("outside a container it is refused as before", () => {
    expect(listenChangeProblem("127.0.0.1", "::ffff:172.17.0.2", admin, false)).toContain("would not answer on");
    expect(listenChangeProblem("0.0.0.0", "127.0.0.1", none, false)).toContain("without an account");
  });
});

describe("listenProblem", () => {
  const boom = () => {
    throw new Error("must not be called");
  };
  it("local addresses need no admin and never look", () => {
    expect(listenProblem("127.0.0.1", boom)).toBeUndefined();
    expect(listenProblem("::1", boom)).toBeUndefined();
  });
  it("non-local with an admin is fine", () => {
    expect(listenProblem("0.0.0.0", () => true)).toBeUndefined();
    expect(listenProblem("::", () => true)).toBeUndefined();
  });
  it("non-local without an admin names the fix", () => {
    expect(listenProblem("0.0.0.0", () => false)).toContain("scf user create --admin");
  });
  it("in a container needs no admin and never looks", () => {
    expect(listenProblem("0.0.0.0", boom, true)).toBeUndefined();
  });
  it("says so when the accounts cannot be read", () => {
    expect(listenProblem("::", boom)).toContain("cannot be read");
  });
});

describe("listenCovers", () => {
  it.each([["::", "192.168.1.20", true], ["::", "::1", true], ["::", "::ffff:127.0.0.1", true],
    ["0.0.0.0", "127.0.0.1", true], ["0.0.0.0", "192.168.1.20", true], ["0.0.0.0", "::ffff:192.168.1.20", true], ["0.0.0.0", "::1", false],
    ["127.0.0.1", "127.0.0.1", true], ["127.0.0.1", "::ffff:127.0.0.1", true], ["127.0.0.1", "192.168.1.20", false], ["127.0.0.1", "::1", false],
    ["::1", "::1", true], ["::1", "127.0.0.1", false]] as const)("%s covers %s: %s", (l, a, want) => expect(listenCovers(l, a)).toBe(want));
  it("an unknown local address counts as covered", () => expect(listenCovers("::1", undefined)).toBe(true));
});

describe("localUrl", () => {
  it.each(["127.0.0.1", "0.0.0.0", "::"])("%s", (l) => expect(localUrl(l, PORT)).toBe("http://localhost:4777"));
  it("::1", () => expect(localUrl("::1", PORT)).toBe("http://[::1]:4777"));
});

describe("server settings schema", () => {
  const parse = (server: unknown) => ConfigSchema.safeParse({ server });
  it("has defaults", () => expect(ConfigSchema.parse({}).server).toEqual({ listen: "127.0.0.1", allowed_hosts: [], allow_insecure_http: false, memory_limit_mb: 2048 }));
  it("accepts an https public_url", () => expect(parse({ public_url: "https://foundry.example.com" }).success).toBe(true));
  it.each(["http://foundry.example.com", "ftp://x", "https://u:p@x.example.com", "https://x.example.com/?a=1", "https://x.example.com/#/a", "foundry.example.com", "https://x.example.com/a b", "https://x.example.com/(a)"])(
    "refuses public_url %s", (public_url) => {
      const r = parse({ public_url });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]).toMatchObject({ path: ["server", "public_url"], message: "must be an https address without user, password, ? or #" });
    });
  it.each(["127.0.0.1", "::1", "0.0.0.0", "::"])("accepts listen %s", (listen) => expect(parse({ listen }).success).toBe(true));
  it.each(["localhost", "example.com", "", "127.0.0.2", "192.168.1.20", "0:0:0:0:0:0:0:1", "::ffff:7f00:1"])("rejects listen %j", (listen) =>
    expect(parse({ listen }).success).toBe(false));
  it.each(["mymac.local", "a.test:8443", "192.168.1.20", "[fe80::1]:4777"])("accepts host %s", (h) => expect(parse({ allowed_hosts: [h] }).success).toBe(true));
  it("lower-cases hosts", () => expect(ConfigSchema.parse({ server: { allowed_hosts: ["MyMac.Local"] } }).server.allowed_hosts).toEqual(["mymac.local"]));
  it.each(["http://x", "a b", "x/y", "*.x", "a..b", "-a.test", "a.test.", "[:::]", "::1", "a.test:0", "a.test:65536", `${"a".repeat(64)}.test`,
    Array.from({ length: 5 }, () => "a".repeat(62)).join(".")])("rejects host %s", (h) => expect(parse({ allowed_hosts: [h] }).success).toBe(false));
  it("rejects an unknown key", () => expect(parse({ nope: 1 }).success).toBe(false));
});

describe("the UI under the Content-Security-Policy", () => {
  it.each(["index.html", "user/index.html", "accessibility.html", "privacy.html"])("%s has only external scripts, no inline style and no event attributes", (f) => {
    const html = readFileSync(`ui/${f}`, "utf8");
    expect(html.match(/<script\b[^>]*>/g)?.length ?? 0).toBeGreaterThan(0);
    for (const tag of html.match(/<script\b[^>]*>/g) ?? []) expect(tag).toContain("src=");
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toContain("importmap");
  });
  const files = [...readdirSync("ui").filter((f) => f.endsWith(".js")), ...readdirSync("ui/user").filter((f) => f.endsWith(".js")).map((f) => `user/${f}`)];
  it.each(files)("%s has no inline-code patterns", (f) => {
    const src = readFileSync(`ui/${f}`, "utf8");
    for (const bad of ["innerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", 'setAttribute("style"']) expect(src, bad).not.toContain(bad);
    expect(src).not.toMatch(/style:\s*["'`]/);
  });
  it("flow-page.js and library.js import yaml by its path", () => {
    for (const f of ["flow-page.js", "library.js"]) {
      const src = readFileSync(`ui/${f}`, "utf8");
      expect(src).not.toMatch(/from\s+["']yaml["']/);
      expect(src).toContain('from "/vendor/yaml/index.js"');
    }
  });
});

describe("listenWarning", () => {
  it("warns only for a network address that takes plain HTTP", () => {
    expect(listenWarning("0.0.0.0", true)).toMatch(/unencrypted.*HTTPS reverse proxy/);
    expect(listenWarning("0.0.0.0", false)).toBeUndefined();
    expect(listenWarning("127.0.0.1", true)).toBeUndefined();
    expect(listenWarning("::1", true)).toBeUndefined();
    expect(listenWarning("0.0.0.0", true, true)).toBeUndefined();
  });
});
