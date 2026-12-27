import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { CONNECTOR_DATA_NOTE } from "../src/connectors/calls.js";
import { closeRunBroker } from "../src/connectors/broker.js";
import { MAX_INFLIGHT_CALLS, runPluginEndpoint, startPluginEndpoint, type PluginEndpoint } from "../src/connectors/plugin-endpoint.js";
import type { PluginConnector } from "../src/connectors/plugin-contract.js";
import { setConnectorSecret } from "../src/connectors/credentials.js";
import { BLOCKED, makeRedactor, type Redactor } from "../src/credentials/redact.js";
import { runFlow, type RunSummary } from "../src/engine/runner.js";
import { verifyRunEvidence } from "../src/evidence/verify.js";
import { parseFlow } from "../src/flow/load.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { createDocsSite, fetchPage, htmlToText, pageUrl, parseDocsSiteOptions, register, safeLookup } from "../plugins/docs-site/docs-site-plugin.mjs";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { FACT, startFakeDocsServer, type FakeDocs } from "./fixtures/fake-docs-server.js";

// test-budget: two real runs with the fake claude, one per file; everything else is a unit test on the plugin or the endpoint, with local fakes

const PLUGIN = resolve("plugins/docs-site/docs-site-plugin.mjs");
const TOKEN = 'placeholder"token\\with/chars+0001';
const signal = (): AbortSignal => new AbortController().signal;
const forms = (t: string): string[] => [t, JSON.stringify(t).slice(1, -1), encodeURIComponent(t)];
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a rejection");
};

describe("parseDocsSiteOptions", () => {
  it("accepts an https site and a plain http site on this computer, and ends the base with a slash", () => {
    expect(parseDocsSiteOptions({ site: "https://docs.example.com/guide" })).toEqual({ base: "https://docs.example.com/guide/", loopback: false });
    expect(parseDocsSiteOptions({ site: "http://127.0.0.1:8080/docs/", token_secret: "docs-token" })).toEqual({ base: "http://127.0.0.1:8080/docs/", loopback: true, tokenSecret: "docs-token" });
  });

  it.each([
    ["plain http to another host", { site: "http://docs.example.com/" }],
    ["https to localhost", { site: "https://localhost/" }],
    ["https to a private address", { site: "https://10.0.0.1/" }],
    ["https to the IPv6 loopback", { site: "https://[::1]/" }],
    ["user info", { site: "https://user:pw@docs.example.com/" }],
    ["a query", { site: "https://docs.example.com/?a=1" }],
    ["a fragment", { site: "https://docs.example.com/#top" }],
    ["a site that is not text", { site: 42 }],
    ["an unknown key", { site: "https://docs.example.com/", extra: 1 }],
    ["a token as an option", { site: "https://docs.example.com/", token: "x" }],
    ["a bad token_secret", { site: "https://docs.example.com/", token_secret: " bad " }],
    ["a repo: token_secret", { site: "https://docs.example.com/", token_secret: "repo:x" }],
  ])("refuses %s, and the message holds no value", (_n, options) => {
    let message = "";
    try {
      parseDocsSiteOptions(options);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^docs-site plugin: /);
    for (const v of Object.values(options)) if (typeof v === "string") expect(message).not.toContain(v);
  });
});

describe("pageUrl", () => {
  const base = "https://docs.example.com/docs/";
  it("accepts a relative path and an absolute address inside the site, and drops the fragment", () => {
    expect(pageUrl(base, "fact.html")?.href).toBe("https://docs.example.com/docs/fact.html");
    expect(pageUrl(base, "/docs/a/b")?.href).toBe("https://docs.example.com/docs/a/b");
    expect(pageUrl(base, "https://docs.example.com/docs/x?y=1#top")?.href).toBe("https://docs.example.com/docs/x?y=1");
  });

  it.each([
    "https://other.example.com/docs/x",
    "https://docs.example.com:8443/docs/x",
    "http://docs.example.com/docs/x",
    "/docs-private/x",
    "/docs/../admin",
    "/docs/%2e%2e/admin",
    "/docs%2fadmin",
    "/docs/a%5cb",
    "/docs/a%00b",
    "\\\\evil.example",
    "/docs/a\\b",
    "//evil.example/docs/",
    "https://user@docs.example.com/docs/x",
    "javascript:x",
    "",
    `/docs/${"a".repeat(2100)}`,
  ])("refuses %j", (raw) => {
    expect(pageUrl(base, raw)).toBeUndefined();
  });

  it("refuses a value that is not text", () => {
    expect(pageUrl(base, 42)).toBeUndefined();
    expect(pageUrl(base, undefined)).toBeUndefined();
  });
});

describe("htmlToText", () => {
  it("drops scripts, styles and comments, turns block tags into line breaks and decodes entities once", () => {
    const t = htmlToText("<style>a{}</style><script>SCRIPT</script><!-- NOTE --><h1>Title</h1><p>A &amp; B &lt;x&gt; &#65;&#x42; &#0; &#1114112; &amp;lt;</p><div>next</div>");
    expect(t).toBe("Title\n\nA & B <x> AB &lt;\n\nnext");
  });

  it("handles unclosed tags, comments and scripts", () => {
    expect(htmlToText("text<b")).toBe("text");
    expect(htmlToText("a<!-- open")).toBe("a");
    expect(htmlToText("a<script>never closed")).toBe("a");
    expect(htmlToText("1 < 2 and 3 > 2")).toBe("1 < 2 and 3 > 2");
  });

  it("is linear on long hostile input", () => {
    expect(htmlToText("<".repeat(200_000))).toHaveLength(200_000);
    expect(htmlToText("<!--".repeat(50_000))).toBe("");
    expect(htmlToText("<a ".repeat(50_000))).toBe("");
  });
});

describe("safeLookup", () => {
  const resolver = (...addresses: string[]) => (_h: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) =>
    cb(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  const run = (lookup: ReturnType<typeof safeLookup>, all: boolean) =>
    new Promise<{ err: (Error & { code?: string }) | null; value: unknown }>((done) => {
      (lookup as unknown as (h: string, o: object, cb: (e: (Error & { code?: string }) | null, a?: unknown, f?: number) => void) => void)("docs.example.com", { all }, (err, a, f) => done({ err, value: all ? a : [a, f] }));
    });

  it.each(["10.0.0.1", "127.0.0.1", "::ffff:127.0.0.1", "fe80::1"])("refuses %s in public mode with EPRIVATE", async (address) => {
    expect((await run(safeLookup(resolver(address) as never, "public"), true)).err?.code).toBe("EPRIVATE");
  });

  it("lets a public address through in both answer shapes, and passes a resolver error on", async () => {
    expect((await run(safeLookup(resolver("93.184.216.34") as never), true)).value).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect((await run(safeLookup(resolver("93.184.216.34") as never), false)).value).toEqual(["93.184.216.34", 4]);
    const broken = (_h: string, _o: unknown, cb: (e: Error) => void) => cb(Object.assign(new Error("x"), { code: "ENOTFOUND" }));
    expect((await run(safeLookup(broken as never), true)).err?.code).toBe("ENOTFOUND");
  });

  it("accepts only loopback addresses in loopback mode", async () => {
    expect((await run(safeLookup(resolver("127.0.0.1") as never, "loopback"), true)).err).toBeNull();
    expect((await run(safeLookup(resolver("::1") as never, "loopback"), true)).err).toBeNull();
    expect((await run(safeLookup(resolver("10.0.0.5") as never, "loopback"), true)).err?.code).toBe("ENOTLOOPBACK");
  });
});

describe("the plugin against a fake docs site", () => {
  let fake: FakeDocs;
  beforeAll(async () => {
    fake = await startFakeDocsServer();
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(() => {
    fake.seen.length = 0;
  });
  const site = (over: { token?: string; tokenSecret?: string; maxPageBytes?: number; lookup?: unknown } = {}) =>
    createDocsSite(
      { base: fake.url, loopback: true, ...(over.tokenSecret ? { tokenSecret: over.tokenSecret } : {}) },
      { ...(over.token ? { token: () => over.token } : {}), ...(over.maxPageBytes ? { maxPageBytes: over.maxPageBytes } : {}), ...(over.lookup ? { lookup: over.lookup } : {}) },
    );

  it("reads a page as text without its script or comments, and searches with the query encoded", async () => {
    const s = site();
    const page = await s.call("read_page", { url: "fact.html" }, signal());
    expect(page).toContain(FACT);
    expect(page).not.toContain("SCRIPT-TEXT");
    expect(page).not.toContain("COMMENT-TEXT");
    const found = await s.call("search", { query: " a b&c " }, signal());
    expect(fake.seen.at(-1)?.url).toBe("/docs/search?q=a%20b%26c");
    expect(found).toContain(`results for a b&c: ${FACT}`);
    expect(s.tools.map((t) => [t.name, t.access])).toEqual([["search", "read"], ["read_page", "read"]]);
  });

  it.each([
    ["a url that is not text", "read_page", { url: 42 }],
    ["an empty query", "search", { query: "" }],
    ["a blank query", "search", { query: "   " }],
    ["a long query", "search", { query: "q".repeat(201) }],
    ["a query that is not text", "search", { query: 7 }],
    ["an unknown tool", "edit_page", { url: "fact.html" }],
    ["an address outside the site", "read_page", { url: "https://evil.example/x" }],
    ["no arguments", "read_page", undefined],
  ])("makes no request for %s", async (_n, tool, args) => {
    await expect(site().call(tool, args as never, signal())).rejects.toThrow();
    expect(fake.seen).toEqual([]);
  });

  it.each([
    ["error", "the site answered HTTP 500"],
    ["image.png", "the page is not text"],
    ["moved", "the page redirects (HTTP 302)"],
    ["cut", "the page was cut off"],
    ["gzip", "the page is compressed"],
  ])("gives an error, not a fact, for %s", async (path, why) => {
    expect(await reasonOf(site().call("read_page", { url: path }, signal()))).toBe(why);
    // a redirect is not followed
    if (path === "moved") expect(fake.seen.map((r) => r.url)).toEqual(["/docs/moved"]);
  });

  it("refuses a page over the size limit, declared or streamed", async () => {
    expect(await reasonOf(site({ maxPageBytes: 1024 }).call("read_page", { url: "big?n=5000" }, signal()))).toBe("the page is too large");
    expect(await reasonOf(fetchPage(new URL("big?n=5000", fake.url), { signal: signal(), maxBytes: 100, timeoutMs: 5000, loopback: true, lookup: safeLookup(undefined, "loopback") }))).toBe("the page is too large");
  });

  it("sends the token only when one is stored, and hides its raw, JSON and URL forms in the answer", async () => {
    const s = site({ token: TOKEN, tokenSecret: "docs-token" });
    const echoed = await s.call("read_page", { url: "echo" }, signal());
    expect(fake.seen.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    for (const f of forms(TOKEN)) expect(echoed).not.toContain(f);
    expect(echoed).toContain("[redacted]");
    // a name in token_secret with nothing stored: an error, and no request
    fake.seen.length = 0;
    expect(await reasonOf(site({ tokenSecret: "docs-token" }).call("read_page", { url: "fact.html" }, signal()))).toContain("no token is stored");
    expect(fake.seen).toEqual([]);
  });

  it("makes no request and no unhandled rejection for a signal that is already aborted", async () => {
    const c = new AbortController();
    c.abort();
    expect(await reasonOf(site().call("read_page", { url: "fact.html" }, c.signal))).toBe("the call was stopped");
    expect(fake.seen).toEqual([]);
  });

  it("registers one connector with two read tools, and refuses an api without connector()", () => {
    const got: PluginConnector[] = [];
    register({ options: { site: fake.url }, connector: (c: PluginConnector) => got.push(c), secret: () => undefined });
    expect(got.map((c) => [c.name, c.tools.map((t) => t.name)])).toEqual([["docs-site", ["search", "read_page"]]]);
    expect(() => register({ options: { site: fake.url } })).toThrow(/needs plugin API 0\.13/);
  });
});

describe("the connect-time address check, through the real request path", () => {
  let fake: FakeDocs;
  beforeAll(async () => {
    fake = await startFakeDocsServer();
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(() => {
    fake.seen.length = 0;
  });
  const resolveTo = (address: string) => (_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address, family: 4 }]);

  it("sends nothing, and no token, when a loopback http name resolves elsewhere", async () => {
    const s = createDocsSite({ base: `http://localhost:${fake.port}/docs/`, loopback: true, tokenSecret: "t" }, { token: () => TOKEN, lookup: resolveTo("10.0.0.5") });
    expect(await reasonOf(s.call("read_page", { url: "fact.html" }, signal()))).toBe("the site address is not on this computer");
    expect(fake.seen).toEqual([]);
  });

  it("reaches the site when the name resolves to loopback", async () => {
    const s = createDocsSite({ base: `http://localhost:${fake.port}/docs/`, loopback: true }, { lookup: resolveTo("127.0.0.1") });
    expect(await s.call("read_page", { url: "fact.html" }, signal())).toContain(FACT);
  });

  it("sends nothing when an https name resolves to a private address", async () => {
    const s = createDocsSite({ base: "https://docs.example.com/docs/", loopback: false }, { lookup: resolveTo("10.0.0.5") });
    expect(await reasonOf(s.call("read_page", { url: "fact.html" }, signal()))).toBe("the site address is not a public address");
    expect(fake.seen).toEqual([]);
  });

  it("cancels the body of a rejected response whose body never ends", async () => {
    const hang = await startFakeDocsServer();
    try {
      const s = createDocsSite({ base: hang.url, loopback: true });
      expect(await reasonOf(s.call("read_page", { url: "hang" }, signal()))).toBe("the site answered HTTP 500");
      await hang.aborted;
    } finally {
      await hang.close();
    }
  });
});

// ---- the endpoint ----

/** The JSON-RPC answer as the tests read it. */
// A field a test reads that is not there makes the read throw, and the test fails: that is the check.
interface Rpc {
  error: { code: number; message: string };
  result: { content: { text: string }[]; isError?: boolean; tools: { name: string }[]; protocolVersion: string };
}
interface Reply {
  status: number;
  text: string;
  json: Rpc;
  headers: Headers;
}
async function post(url: string, body: unknown, method = "POST"): Promise<Reply> {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : {}) as Rpc, headers: r.headers };
}
const call = (url: string, name: string, args: unknown = {}, id: number = 1): Promise<Reply> => post(url, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const answerText = (r: Reply): string => r.json.result.content[0]!.text;
const stub = (fn: PluginConnector["call"], names = ["search", "read_page"]): PluginConnector => ({ name: "docs-site", tools: names.map((name) => ({ name, access: "read" as const })), call: fn });

describe("the plugin endpoint", () => {
  const live: PluginEndpoint[] = [];
  afterEach(async () => {
    for (const e of live.splice(0)) await e.close();
  });
  const start = async (o: { callTimeoutMs?: number; maxBodyBytes?: number; redactor?: () => Redactor } = {}) => {
    const logs: string[] = [];
    const ep = await startPluginEndpoint({ log: (m) => logs.push(m), ...o });
    live.push(ep);
    return { ep, logs };
  };
  const open = async (connector: PluginConnector, tools = ["search", "read_page"], o: Parameters<typeof start>[0] = {}) => {
    const { ep, logs } = await start(o);
    const route = ep.open({ connectorId: "docs-site", connector, tools });
    return { ep, route, logs, url: route.url };
  };

  it("answers only POST on the exact path: a wrong token, route or a query is 404, GET is 405", async () => {
    const { url } = await open(stub(() => "ok"));
    const parts = url.split("/");
    expect((await post([...parts.slice(0, 3), "x".repeat(43), parts[4]].join("/"), {})).status).toBe(404);
    expect((await post([...parts.slice(0, 4), "nope"].join("/"), {})).status).toBe(404);
    expect((await post(`${url}?a=1`, {})).status).toBe(404);
    const get = await post(url, "", "GET");
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  it("refuses a body over the limit, declared or streamed, with 413", async () => {
    const { url } = await open(stub(() => "ok"), ["search"], { maxBodyBytes: 100 });
    expect((await post(url, "x".repeat(300))).status).toBe(413);
    const streamed = await new Promise<number>((done, fail) => {
      const req = http.request(new URL(url), { method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      });
      req.on("error", fail);
      req.write("x".repeat(60));
      req.write("x".repeat(60));
      req.end();
    });
    expect(streamed).toBe(413);
  });

  it("answers bad JSON with -32700 and a batch or a non-request with -32600, all valid JSON", async () => {
    const { url } = await open(stub(() => "ok"));
    const bad = await post(url, "{nope");
    expect([bad.status, bad.json.error.code]).toEqual([400, -32700]);
    const batch = await post(url, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect([batch.status, batch.json.error.code]).toEqual([400, -32600]);
    expect((await post(url, { jsonrpc: "1.0", id: 1, method: "ping" })).json.error.code).toBe(-32600);
    expect((await post(url, { jsonrpc: "2.0", id: {}, method: "ping" })).json.error.code).toBe(-32600);
  });

  it("speaks the small MCP subset: initialize, a notification, ping, tools/list and an unknown method", async () => {
    const { url } = await open(stub(() => "ok"), ["search"]);
    const init = (v: unknown) => post(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v } });
    expect((await init("2025-03-26")).json.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    expect((await init("1999-01-01")).json.result.protocolVersion).toBe("2025-06-18");
    const note = await post(url, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect([note.status, note.text]).toEqual([202, ""]);
    expect((await post(url, { jsonrpc: "2.0", id: 2, method: "ping" })).json.result).toEqual({});
    // only the granted tool is listed
    const list = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.json.result.tools.map((t) => t.name)).toEqual(["search"]);
    expect((await post(url, { jsonrpc: "2.0", id: 4, method: "resources/list" })).json.error.code).toBe(-32601);
  });

  it("passes a granted call its name, a frozen copy of the arguments and a signal; refuses the rest", async () => {
    const seen: { tool: string; args: Readonly<Record<string, unknown>>; signal: AbortSignal }[] = [];
    const { url } = await open(stub((tool, args, s) => (seen.push({ tool, args, signal: s }), "fine")), ["search"]);
    expect(answerText(await call(url, "search", { query: "x" }))).toBe("fine");
    expect(answerText(await post(url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search" } }))).toBe("fine");
    expect(seen.map((s) => [s.tool, s.args])).toEqual([["search", { query: "x" }], ["search", {}]]);
    expect(Object.isFrozen(seen[0]!.args)).toBe(true);
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    // not granted (offered but not in the route), and arguments that are not an object: no call
    expect((await call(url, "read_page", {})).json.error.code).toBe(-32602);
    expect((await call(url, "search", [1])).json.error.code).toBe(-32602);
    expect(seen).toHaveLength(2);
  });

  it("redacts the raw, JSON-escaped and URL-encoded forms in the text, and the body stays valid JSON", async () => {
    const { url } = await open(stub(() => `raw ${TOKEN} json ${forms(TOKEN)[1]} url ${forms(TOKEN)[2]}`), ["search"], { redactor: () => makeRedactor([TOKEN]) });
    const r = await call(url, "search", {});
    for (const f of forms(TOKEN)) expect(r.text).not.toContain(f);
    expect(answerText(r)).toBe("raw [redacted] json [redacted] url [redacted]");
  });

  it("gives an error's first line only, and hides a token inside it, also one that straddles the 300-character cut", async () => {
    const redactor = (): Redactor => makeRedactor([TOKEN]);
    const a = await open(stub(() => { throw new Error(`bad\nsecond line ${TOKEN}`); }), ["search"], { redactor });
    const r1 = await call(a.url, "search");
    expect(r1.json.result.isError).toBe(true);
    expect(answerText(r1)).toBe("bad");
    expect(a.logs.join("\n")).not.toContain(TOKEN);
    const b = await open(stub(() => { throw new Error(`${"x".repeat(295)}${TOKEN}`); }), ["search"], { redactor });
    const text = answerText(await call(b.url, "search"));
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text).not.toContain(TOKEN.slice(0, 5));
    expect(text.startsWith("x".repeat(295))).toBe(true);
  });

  it("survives a deeply nested argument object below the size limit", async () => {
    const { url } = await open(stub(() => "fine"), ["search"]);
    const depth = 100_000;
    const nested = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":${"[".repeat(depth)}${"]".repeat(depth)}}}`;
    // an array is not an object: refused, not crashed; then a nested object is frozen without recursion
    expect((await post(url, nested)).json.error.code).toBe(-32602);
    const deepObject = `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;
    const r = await post(url, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":${deepObject}}}`);
    expect([r.status, answerText(r)]).toEqual([200, "fine"]);
    expect(answerText(await call(url, "search"))).toBe("fine");
  });

  it("gives an error result for an answer that is not text or is too large", async () => {
    const a = await open(stub(() => 42 as never), ["search"]);
    expect(answerText(await call(a.url, "search"))).toBe("the connector gave no text");
    const b = await open(stub(() => "y".repeat(1_000_001)), ["search"]);
    const r = await call(b.url, "search");
    expect([r.json.result.isError, answerText(r)]).toEqual([true, "the answer is too large"]);
  });

  it("gives a fixed, valid JSON-RPC error when the stored credentials cannot be read", async () => {
    const { url } = await open(stub(() => "a secret"), ["search"], { redactor: () => BLOCKED });
    const r = await call(url, "search");
    expect(r.text).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"the stored credentials cannot be read, so the answer cannot be shown"}}');
    const failing = await open(stub(() => { throw new Error("x"); }), ["search"], { redactor: () => BLOCKED });
    expect((await call(failing.url, "search")).json.error.code).toBe(-32603);
  });

  it("answers by its timeout when the plugin ignores the signal, and a late rejection is caught", async () => {
    let reject: (e: Error) => void = () => undefined;
    let seenSignal: AbortSignal | undefined;
    const late = new Promise<string>((_, rej) => (reject = rej));
    const handled = late.catch(() => undefined);
    const spy = vi.fn();
    process.on("unhandledRejection", spy);
    try {
      const { url } = await open(stub((_t, _a, s) => ((seenSignal = s), late)), ["search"], { callTimeoutMs: 50 });
      const r = await call(url, "search");
      expect([r.json.result.isError, answerText(r)]).toEqual([true, "the connector did not answer in time"]);
      expect(seenSignal?.aborted).toBe(true);
      reject(new Error("late"));
      await handled;
      await new Promise((done) => setImmediate(done));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", spy);
    }
  });

  it("holds a slot until the plugin settles, so repeated timeouts cannot push a route past its limit", async () => {
    const release: (() => void)[] = [];
    const { url } = await open(stub(() => new Promise<string>((done) => release.push(() => done("late")))), ["search"], { callTimeoutMs: 40 });
    for (let i = 0; i < MAX_INFLIGHT_CALLS; i++) expect(answerText(await call(url, "search"))).toBe("the connector did not answer in time");
    expect(answerText(await call(url, "search"))).toBe("too many calls at once");
    release.splice(0).forEach((r) => r());
    await vi.waitFor(async () => expect(answerText(await call(url, "search"))).not.toBe("too many calls at once"), { timeout: 5000 });
    release.splice(0).forEach((r) => r());
  });

  it("limits the calls at once to four on a route", async () => {
    const release: (() => void)[] = [];
    const { url } = await open(stub(() => new Promise<string>((done) => release.push(() => done("done")))), ["search"]);
    const started = Array.from({ length: MAX_INFLIGHT_CALLS }, (_, i) => call(url, "search", {}, i + 1));
    await vi.waitFor(() => expect(release).toHaveLength(MAX_INFLIGHT_CALLS));
    expect(answerText(await call(url, "search", {}, 9))).toBe("too many calls at once");
    release.splice(0).forEach((r) => r());
    expect((await Promise.all(started)).map(answerText)).toEqual(Array(MAX_INFLIGHT_CALLS).fill("done"));
  });

  it("aborts the signal when the client leaves, and when the route closes", async () => {
    let seen: AbortSignal | undefined;
    let started: () => void = () => undefined;
    const running = new Promise<void>((r) => (started = r));
    const { url, route } = await open(stub((_t, _a, s) => { seen = s; started(); return new Promise<string>(() => undefined); }), ["search"]);
    const c = new AbortController();
    const pending = fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search" } }), signal: c.signal }).catch(() => undefined);
    await running;
    c.abort();
    await pending;
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
    // a second call, aborted by closing the route
    let second: AbortSignal | undefined;
    const b = await open(stub((_t, _a, s) => { second = s; return new Promise<string>(() => undefined); }), ["search"]);
    const waiting = call(b.url, "search").catch(() => undefined);
    await vi.waitFor(() => expect(second).toBeDefined());
    b.route.close();
    await waiting;
    expect(second?.aborted).toBe(true);
    route.close();
  });
});

// ---- the run ----

let tmp: string;
let repo: string;
let saved: string | undefined;
let kc: FakeKeychain;
let docs: FakeDocs | undefined;
let reg: PluginRegistry | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "docs-site-run-"));
  repo = join(tmp, "repo");
  mkdirSync(repo);
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
});
afterEach(async () => {
  reg?.dispose?.();
  reg = undefined;
  await docs?.close();
  docs = undefined;
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
const calledEvents = (runDir: string): Record<string, unknown>[] =>
  readFileSync(join(runDir, "evidence.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.type === "connector.called");

async function startRun(prompt: string, tools: [string, "read" | "write"][], withToken: boolean): Promise<RunSummary> {
  docs = await startFakeDocsServer();
  reg = await loadPlugins([{ module: PLUGIN, options: { site: docs.url, ...(withToken ? { token_secret: "docs-token" } : {}) } }], { blockedDirs: [], secret: () => TOKEN });
  if (withToken) setConnectorSecret("docs-token", TOKEN);
  const config = ConfigSchema.parse({
    protected_branches: [],
    isolate_agents: true,
    connectors: [{ id: "docs-site", title: "Docs", transport: { type: "plugin", plugin: "docs-site-plugin.mjs" }, hosts: [], tools: tools.map(([t, access]) => ({ name: `docs-site/${t}`, access })) }],
  });
  const flow = parseFlow(`name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: claude, connectors: [docs-site], skills: "off", prompt: ${JSON.stringify(prompt)}}\n`);
  return runFlow(flow, { task: "t", repo, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config, connectors: ["docs-site"] });
}

describe("a step with the docs-site connector", () => {
  it("reads a fact through the broker, records the calls, and keeps the token out of every file", async () => {
    const dump = join(tmp, "dump.json");
    const s = await startRun(`MCP_CALL docs-site read_page {"url":"fact.html"}\nMCP_CALL docs-site read_page {"url":"echo"}\nMCP_DUMP ${dump}`, [["search", "read"], ["read_page", "read"]], true);
    expect(s.status, s.reason).toBe("succeeded");
    const output = s.history.find((h) => h.id === "a")!.output;
    expect(output).toContain("mcp=200");
    expect(output).toContain(FACT);
    expect(output).toContain("[redacted]");
    for (const f of forms(TOKEN)) expect(output).not.toContain(f);
    expect(docs!.seen.map((r) => r.url)).toEqual(["/docs/fact.html", "/docs/echo"]);

    const log = readFileSync(join(s.runDir, "live.log"), "utf8");
    expect(log.match(/connector call: docs-site\/read_page \(read, broker\) ok/g)).toHaveLength(2);
    expect(calledEvents(s.runDir)).toMatchObject([{ connector: "docs-site", tool: "read_page", source: "broker", outcome: "ok" }, { connector: "docs-site", tool: "read_page", source: "broker", outcome: "ok" }]);
    expect(verifyRunEvidence(s.runDir, s.runId).status).toBe("verified");

    for (const f of files(s.runDir)) {
      const text = readFileSync(f).toString("utf8");
      if (f.includes(`${join("connectors")}`)) continue; // the agent's own config file holds the broker address only
      for (const form of forms(TOKEN)) expect(text.includes(form), f).toBe(false);
    }
    const given = JSON.parse(readFileSync(dump, "utf8")) as { args: string[] };
    expect(given.args[given.args.indexOf("--append-system-prompt") + 1]).toContain(CONNECTOR_DATA_NOTE);
  });

  it("refuses a write tool and a tool the plugin does not offer, and an address outside the site makes no request", async () => {
    const s = await startRun(
      `MCP_CALL docs-site edit_page\nMCP_CALL docs-site delete_page\nMCP_CALL docs-site read_page {"url":"https://evil.example/x"}`,
      [["search", "read"], ["read_page", "read"], ["edit_page", "write"], ["delete_page", "read"]],
      false,
    );
    expect(s.status, s.reason).toBe("succeeded");
    const output = s.history.find((h) => h.id === "a")!.output;
    expect(output.match(/mcp=403/g)).toHaveLength(2);
    expect(output).toContain('"isError":true');
    expect(calledEvents(s.runDir).map((e) => e.outcome)).toEqual(["refused", "refused", "error"]);
    expect(docs!.seen).toEqual([]);
    expect(verifyRunEvidence(s.runDir, s.runId).status).toBe("verified");
  });
});

describe("closing the run", () => {
  it("aborts a search in flight and closes the endpoint", async () => {
    const stalled = await startFakeDocsServer({ stallSearch: true });
    try {
      const ep = await runPluginEndpoint("run-close-1", () => undefined);
      const route = ep.open({ connectorId: "docs-site", connector: createDocsSite({ base: stalled.url, loopback: true }) as PluginConnector, tools: ["search"] });
      const arrived = stalled.nextRequest();
      const pending = call(route.url, "search", { query: "x" }).then(() => "answered", () => "dropped");
      await arrived;
      await closeRunBroker("run-close-1");
      await stalled.aborted;
      expect(await pending).toBe("dropped");
      await expect(post(route.url, {})).rejects.toThrow();
    } finally {
      await stalled.close();
    }
  });
});
