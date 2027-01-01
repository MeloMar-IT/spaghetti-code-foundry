import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { admitSession, closeRunBroker, isolationRefusal, openSessionRoutes, publicLookup, RESULT_READ_BYTES, runBroker, startConnectorBroker, type BrokerRoute, type ConnectorBroker } from "../src/connectors/broker.js";
import { createHash } from "node:crypto";
import type { BrokerCall, ConnectorCall } from "../src/connectors/calls.js";
import { setConnectorSecret } from "../src/connectors/credentials.js";
import { ConnectorSchema, type Connector } from "../src/connectors/schema.js";
import { grantedServers } from "../src/connectors/session.js";
import { redactText } from "../src/credentials/redact.js";
import { sandboxProfile, stepSandboxPaths } from "../src/engine/os-sandbox.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startFakeMcpServer, type FakeMcp, type FakeMcpOptions } from "./fixtures/fake-mcp-server.js";

// test-budget: the routes are checked through one broker per file; the run cases are in connector-broker-run.test.ts

const SECRET = "placeholder-secret-one";
const CALL = (name: string, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;
let fake: FakeMcp | undefined;
let broker: ConnectorBroker | undefined;
const logs: string[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "connector-broker-"));
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  logs.length = 0;
});
afterEach(async () => {
  await broker?.close();
  await fake?.close();
  broker = fake = undefined;
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const log = (m: string): void => void logs.push(m);

async function setUp(fakeOptions: FakeMcpOptions = {}, brokerOptions: { maxBodyBytes?: number; idleMs?: number; onIncoming?: () => void } = {}, tools: string[] = ["search"]) {
  fake = await startFakeMcpServer(fakeOptions);
  broker = await startConnectorBroker({ log, ...brokerOptions });
  const route: BrokerRoute = { connectorId: "jira", upstream: fake.url, secret: SECRET, tools };
  const opened = broker.open(route);
  return { url: opened.url, route: opened, fake, broker };
}

const post = (url: string, body: string, headers: Record<string, string> = JSON_HEADERS) => fetch(url, { method: "POST", headers, body });
/** Waits for an event by yielding to the event loop; the test's own timeout is the limit. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise<void>((r) => setImmediate(r));
}

describe("the broker's routes", () => {
  it("listens on 127.0.0.1 and gives an address with a run token and a route id", async () => {
    const s = await setUp();
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]+$/);
    expect(s.url).not.toContain(SECRET);
    expect(s.url).not.toContain(s.fake.url);
  });

  it("adds the secret to a granted call, passes only the listed headers, and passes the session id both ways", async () => {
    const s = await setUp({ echoAuth: true });
    const r = await post(s.url, CALL("search"), { ...JSON_HEADERS, authorization: "Bearer from-the-agent", cookie: "a=b", "mcp-session-id": "mine", "x-other": "1" });
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBe("s1");
    const seen = s.fake.seen[0]!;
    expect(seen.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers["x-other"]).toBeUndefined();
    expect(seen.headers["mcp-session-id"]).toBe("mine");
    expect(seen.url).toBe("/mcp");
  });

  it("hides a secret the upstream echoes in the body, and drops a header that carries the secret", async () => {
    const s = await setUp({ echoAuth: true, echoHeader: true });
    const r = await post(s.url, CALL("search"));
    const text = await r.text();
    expect(text).toContain("auth=Bearer [redacted]");
    expect(text).not.toContain(SECRET);
    expect(r.headers.get("cache-control")).toBeNull();
    expect(r.headers.get("content-type")).toContain("application/json");
  });

  it("passes a big answer through whole", async () => {
    const s = await setUp({ bigBytes: 2 * 1024 * 1024 });
    const r = await post(s.url, CALL("search"));
    expect((await r.text()).length).toBeGreaterThan(2 * 1024 * 1024);
  });

  it("answers 404 with an empty body for a wrong token, route, query, sub-path or closed route, and the upstream sees nothing", async () => {
    const s = await setUp();
    const [base, token, route] = [s.url.split("/").slice(0, 3).join("/"), s.url.split("/")[3]!, s.url.split("/")[4]!];
    const urls = [`${base}/${"x".repeat(43)}/${route}`, `${base}/${token}/nope`, `${s.url}?x=1`, `${s.url}/more`, `${base}/${token}`, `${base}/`];
    for (const u of urls) {
      const r = await post(u, CALL("search"));
      expect([r.status, await r.text()], u.replace(token, "T")).toEqual([404, ""]);
    }
    s.route.close();
    expect((await post(s.url, CALL("search"))).status).toBe(404);
    expect(s.fake.seen).toEqual([]);
  });

  it("accepts only POST, GET and DELETE", async () => {
    const s = await setUp();
    expect((await fetch(s.url, { method: "PUT", body: "{}" })).status).toBe(405);
    expect((await fetch(s.url, { method: "DELETE" })).status).toBe(200);
    expect(s.fake.seen.map((r) => r.method)).toEqual(["DELETE"]);
  });

  it("refuses a tool outside the list, alone or in a batch, with a 403 and nothing upstream", async () => {
    const s = await setUp({}, {}, ["search"]);
    const one = await post(s.url, CALL("create_issue", 7));
    expect(one.status).toBe(403);
    expect(await one.json()).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32602 } });
    const batch = await post(s.url, `[${CALL("search", 1)},${CALL("create_issue", 2)}]`);
    expect(batch.status).toBe(403);
    expect((await post(s.url, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} }))).status).toBe(403);
    expect(s.fake.seen).toEqual([]);
    expect(logs.join("\n")).toContain("refused a tool the step was not granted (jira)");
    expect(logs.join("\n")).not.toContain("create_issue");
    // a call that is not a tool call, and a granted tool, pass
    expect((await post(s.url, JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }))).status).toBe(200);
    expect((await post(s.url, CALL("search"))).status).toBe(200);
  });

  it("refuses a tool the connector never listed, also when the route has every listed tool", async () => {
    const s = await setUp({}, {}, ["search", "create_issue"]);
    expect((await post(s.url, CALL("drop_database"))).status).toBe(403);
    expect(s.fake.seen).toEqual([]);
  });

  it("answers 400 for a body that is not JSON and 413 for one over the limit", async () => {
    const s = await setUp({}, { maxBodyBytes: 1024 });
    expect((await post(s.url, "not json")).status).toBe(400);
    expect((await post(s.url, JSON.stringify({ pad: "x".repeat(4096) }))).status).toBe(413);
    expect(s.fake.seen).toEqual([]);
  });

  it("answers 502 with a fixed text when the upstream is gone, without its address", async () => {
    const s = await setUp();
    await s.fake.close();
    const r = await post(s.url, CALL("search"));
    const text = await r.text();
    expect([r.status, text]).toEqual([502, "connector unreachable"]);
    expect(text).not.toContain("/mcp");
    expect(logs.join("\n")).toMatch(/the upstream of jira failed \(ECONNREFUSED\)/);
    fake = undefined;
  });
});

describe("stopping work", () => {
  it("closing a route cuts a request the upstream does not answer", async () => {
    const s = await setUp({ stall: true });
    const pending = post(s.url, CALL("search")).then(
      (r) => r.status,
      () => "cut",
    );
    await until(() => s.fake.seen.length > 0);
    s.route.close();
    expect(await pending).toBe("cut");
    await s.fake.aborted;
  });

  it("closing a route cuts a request whose body is still arriving, and nothing reaches the upstream", async () => {
    let arrive!: () => void;
    const arrived = new Promise<void>((r) => (arrive = r));
    const s = await setUp({}, { onIncoming: arrive });
    const url = new URL(s.url);
    const req = http.request({ host: "127.0.0.1", port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": "100" } });
    const outcome = new Promise<number | string>((resolve) => {
      req.on("response", (r) => {
        r.resume();
        resolve(r.statusCode ?? "no status");
      });
      req.on("error", () => resolve("cut"));
    });
    req.write('{"jsonrpc":');
    await arrived; // the route has the request, with its headers and part of the body
    s.route.close();
    req.end('"2.0"}');
    expect(await outcome).toBe("cut");
    expect(s.fake.seen).toEqual([]);
  });

  it("closing the broker cuts an open event stream", async () => {
    const s = await setUp({ stream: true });
    const r = await fetch(s.url, { headers: { accept: "text/event-stream" } });
    const reader = r.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("data: hello");
    await s.broker.close();
    // cut, not ended: the agent must not take it for a complete answer
    await expect(reader.read()).rejects.toThrow();
    await s.fake.aborted;
  });

  it("ends a request the upstream never answers at the idle time", async () => {
    const s = await setUp({ stall: true }, { idleMs: 50 });
    const r = await post(s.url, CALL("search"));
    expect(r.status).toBe(502);
    expect(logs.join("\n")).toMatch(/failed \(ETIMEDOUT\)/);
  });

  it("refuses new connections after close", async () => {
    const s = await setUp();
    await s.broker.close();
    await expect(post(s.url, CALL("search"))).rejects.toThrow();
  });

  it("shares one broker per run, closes it once, and closing again does nothing", async () => {
    const a = await runBroker("run-1", log);
    expect(await runBroker("run-1", log)).toBe(a);
    const url = a.open({ connectorId: "jira", upstream: "http://127.0.0.1:1/mcp", secret: SECRET, tools: [] }).url;
    await closeRunBroker("run-1");
    await closeRunBroker("run-1");
    await expect(post(url, CALL("search"))).rejects.toThrow();
  });
});

describe("what is hidden", () => {
  it("hides the run token and the route id in any text", async () => {
    const s = await setUp();
    const [, , , token, route] = s.url.split("/");
    expect(redactText(`url ${token} and ${route}`)).toBe("url [redacted] and [redacted]");
  });

  it("keeps hiding a closed route and the token after the broker closes; a second close changes nothing", async () => {
    const s = await setUp();
    const [, , , token, id] = s.url.split("/");
    s.route.close();
    s.route.close();
    await s.broker.close();
    broker = undefined;
    expect(redactText(`${id} ${token}`)).toBe("[redacted] [redacted]");
  });
});

const connector = (over: Partial<Connector> = {}): Connector =>
  ConnectorSchema.parse({
    id: "jira",
    title: "Jira",
    transport: { type: "http", url: "http://127.0.0.1:9/mcp" },
    hosts: [],
    tools: [
      { name: "jira/search", access: "read" },
      { name: "jira/create_issue", access: "write" },
    ],
    credential: "jira-token",
    ...over,
  });
const servers = (c: Connector, mcp: string[]) => grantedServers({ connectors: [c.id], mcp, withheld: [] }, [c]);

describe("admitSession (which sessions of a run may be open together)", () => {
  const RUN = "run-admit";
  it("lets sandboxed sessions run together, and a plain unsandboxed one too when nothing is brokered", () => {
    const a = admitSession(RUN, { sandboxed: true, brokered: false });
    const b = admitSession(RUN, { sandboxed: true, brokered: false });
    const c = admitSession(RUN, { sandboxed: false, brokered: false });
    expect([a, b, c].map((x) => ("refused" in x ? "refused" : "ok"))).toEqual(["ok", "ok", "ok"]);
    for (const x of [a, b, c]) if ("release" in x) x.release();
  });

  it("refuses a brokered session beside an unsandboxed one, in either order", () => {
    const plain = admitSession(RUN, { sandboxed: false, brokered: false });
    expect(admitSession(RUN, { sandboxed: true, brokered: true })).toEqual({ refused: isolationRefusal });
    if ("release" in plain) plain.release();
    const brokered = admitSession(RUN, { sandboxed: true, brokered: true });
    expect(admitSession(RUN, { sandboxed: false, brokered: false })).toEqual({ refused: isolationRefusal });
    if ("release" in brokered) brokered.release();
  });

  it("refuses an unsandboxed brokered session beside any other session, and an unsandboxed session beside a brokered one", () => {
    const sandboxed = admitSession(RUN, { sandboxed: true, brokered: false });
    expect(admitSession(RUN, { sandboxed: false, brokered: true })).toEqual({ refused: isolationRefusal });
    if ("release" in sandboxed) sandboxed.release();
    const brokered = admitSession(RUN, { sandboxed: true, brokered: true });
    expect(admitSession(RUN, { sandboxed: false, brokered: false })).toEqual({ refused: isolationRefusal });
    if ("release" in brokered) brokered.release();
  });

  it("frees the run when every session is released", () => {
    const a = admitSession(RUN, { sandboxed: true, brokered: true });
    if (!("release" in a)) throw new Error("refused");
    a.release();
    const b = admitSession(RUN, { sandboxed: false, brokered: false });
    expect("refused" in b).toBe(false);
    if ("release" in b) b.release();
  });
});

describe("openSessionRoutes", () => {
  afterEach(async () => {
    await closeRunBroker("run-routes");
  });

  it("gives an empty map and starts no broker when no http connector is granted", async () => {
    const c = connector({ transport: { type: "stdio", command: "jira-mcp", args: [] }, credential: undefined });
    const r = await openSessionRoutes({ runId: "run-routes", servers: servers(c, ["jira/search"]), approved: [c], log });
    expect(r).toMatchObject({ urls: new Map() });
    expect("port" in r).toBe(false);
  });

  it("opens a route for a connector without a credential, which adds no authorization header, and records its calls as broker calls", async () => {
    fake = await startFakeMcpServer();
    const c = connector({ credential: undefined, transport: { type: "http", url: fake.url } });
    const calls: ConnectorCall[] = [];
    const r = await openSessionRoutes({ runId: "run-routes", servers: servers(c, ["jira/search"]), approved: [c], log, onCall: (x) => void calls.push(x) });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.urls.has("jira")).toBe(true);
    expect(r.port).toBeGreaterThan(0);
    expect((await post(r.urls.get("jira")!, CALL("search"))).status).toBe(200);
    expect((await post(r.urls.get("jira")!, CALL("create_issue"))).status).toBe(403);
    await until(() => calls.length === 2);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]!.headers.authorization).toBeUndefined();
    // a withheld write tool is still `write` by the approved list
    const seen = calls.map((x) => `${x.tool} ${x.access} ${x.source} ${x.outcome}`).sort((a, b) => a.localeCompare(b));
    expect(seen).toEqual(["create_issue write broker refused", "search read broker ok"]);
    r.close();
  });

  it("refuses with [connector-credential] when the secret is not stored, before any broker starts", async () => {
    const r = await openSessionRoutes({ runId: "run-routes", servers: servers(connector(), ["jira/search"]), approved: [connector()], log });
    expect(r).toMatchObject({ refused: expect.stringContaining("[connector-credential]") });
    expect("busy" in r).toBe(false);
  });

  it("opens a route that holds only the granted tools", async () => {
    setConnectorSecret("jira-token", SECRET);
    fake = await startFakeMcpServer();
    const c = connector({ transport: { type: "http", url: fake.url } });
    const r = await openSessionRoutes({ runId: "run-routes", servers: servers(c, ["jira/search"]), approved: [c], log });
    if ("refused" in r) throw new Error(r.refused);
    const url = r.urls.get("jira")!;
    expect((await post(url, CALL("create_issue"))).status).toBe(403);
    const ok = await post(url, CALL("search"));
    expect(ok.status).toBe(200);
    expect(fake.seen[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    r.close();
    expect((await post(url, CALL("search"))).status).toBe(404);
  });
});

describe("the sandbox profile of a step", () => {
  // a fixed path: the profile is made with an identity realpath, so no folder has to exist
  const runDir = "/scf-test/runs/run-1";
  const base = { runDir, learnings: join(runDir, "learn.md") };
  const deny = `(deny file-read* (subpath "${join(runDir, "connectors")}"))`;
  const denyWrite = `(deny file-write* (subpath "${join(runDir, "connectors")}"))`;

  it("closes the connectors folder of every sandboxed step, not only a brokered one", () => {
    const plain = sandboxProfile(stepSandboxPaths({ ...base, connectorFolder: { all: join(runDir, "connectors") } }), (p) => p);
    expect(plain).toContain(deny);
    expect(plain).toContain(denyWrite);
  });

  it("keeps the step's own config folder readable, after the deny", () => {
    const own = join(runDir, "connectors", "abc");
    const text = sandboxProfile(stepSandboxPaths({ ...base, connectorFolder: { all: join(runDir, "connectors"), own } }), (p) => p);
    expect(text.indexOf(`(allow file-read* (subpath "${own}"))`)).toBeGreaterThan(text.indexOf(deny));
    expect(text).toContain(deny);
  });

  it("does not close the folder when the step has no connectors folder entry (the shape of an older profile)", () => {
    const text = sandboxProfile(stepSandboxPaths(base), (p) => p);
    expect(text).not.toContain(deny);
  });
});

describe("the call record of the broker (#1742)", () => {
  const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

  /** A broker with one route that records its calls. */
  async function recorded(fakeOptions: FakeMcpOptions = {}, tools: string[] = ["search"], secret = SECRET) {
    fake = await startFakeMcpServer(fakeOptions);
    broker = await startConnectorBroker({ log });
    const calls: BrokerCall[] = [];
    const opened = broker.open({ connectorId: "jira", upstream: fake.url, secret, tools, onCall: (c) => void calls.push(c) });
    return { url: opened.url, route: opened, fake, calls };
  }

  it("records the answer the agent received, with the secret already hidden, once per call", async () => {
    const s = await recorded({ echoAuth: true });
    const r = await post(s.url, CALL("search"));
    const text = await r.text();
    await until(() => s.calls.length > 0);
    expect(text).toContain("[redacted]");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ connector: "jira", tool: "search", outcome: "ok", answerBytes: Buffer.byteLength(text), answerSha256: sha(text) });
    expect(s.calls[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(s.calls[0]!.startedAt)).not.toBeNaN();
    expect(JSON.stringify(s.calls)).not.toContain(SECRET);
  });

  it("records an upstream status other than 2xx as error", async () => {
    const s = await recorded({ status: 500 });
    await (await post(s.url, CALL("search"))).text();
    await until(() => s.calls.length > 0);
    expect(s.calls[0]).toMatchObject({ outcome: "error" });
    expect(s.calls[0]!.answerSha256).toBeDefined();
  });

  it("records a refused call with the hash of the 403 body, and every call of a refused batch", async () => {
    const s = await recorded({}, ["search"]);
    const one = await post(s.url, CALL("create_issue", 7));
    const body = await one.text();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ tool: "create_issue", outcome: "refused", durationMs: 0, answerBytes: Buffer.byteLength(body), answerSha256: sha(body) });
    await post(s.url, `[${CALL("search", 1)},${CALL("create_issue", 2)}]`);
    expect(s.calls.slice(1).map((c) => [c.tool, c.outcome])).toEqual([["search", "refused"], ["create_issue", "refused"]]);
    // a tool name that fails the check is recorded as ?
    await post(s.url, CALL("bad name\u0007$(id)", 3));
    expect(s.calls.at(-1)).toMatchObject({ tool: "?", outcome: "refused" });
    expect(s.fake.seen).toEqual([]);
  });

  it("records a generated 502 as failed, with the hash of the generated text", async () => {
    const s = await recorded();
    await s.fake.close();
    const r = await post(s.url, CALL("search"));
    expect(await r.text()).toBe("connector unreachable");
    await until(() => s.calls.length > 0);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ outcome: "failed", answerBytes: 21, answerSha256: sha("connector unreachable") });
    fake = undefined;
  });

  it("records an answer cut off half way as failed, with the hash of the bytes sent", async () => {
    // a long answer: the redactor holds back an unfinished line (up to 70 000 characters), so a short one would not have reached the agent at all
    const s = await recorded({ cutOff: true, answerText: "y".repeat(300_000) });
    const r = await post(s.url, CALL("search")).then(
      (x) => x.text().then(() => "whole", () => "cut"),
      () => "cut",
    );
    await until(() => s.calls.length > 0);
    expect(r).toBe("cut");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ outcome: "failed" });
    expect(s.calls[0]!.answerBytes).toBeGreaterThan(0);
    expect(s.calls[0]!.answerSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records no call for initialize, tools/list, GET or DELETE", async () => {
    const s = await recorded();
    await (await post(s.url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }))).text();
    await (await post(s.url, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).text();
    await (await fetch(s.url, { method: "DELETE" })).text();
    await (await post(s.url, CALL("search", 3))).text();
    await until(() => s.calls.length > 0);
    expect(s.calls.map((c) => c.tool)).toEqual(["search"]);
  });

  it("records each call of a batch with the hash of its own answer, matched by id, also when the answers come back reversed", async () => {
    const s = await recorded({ numbered: true, reverse: true }, ["search", "create_issue"]);
    const text = await (await post(s.url, `[${CALL("search", 1)},${CALL("create_issue", 2)}]`)).text();
    await until(() => s.calls.length > 1);
    const [first, second] = JSON.parse(text).reverse() as [unknown, unknown];
    expect(s.calls.map((c) => [c.tool, c.outcome])).toEqual([["search", "ok"], ["create_issue", "ok"]]);
    expect(s.calls[0]!.answerSha256).toBe(sha(JSON.stringify(first)));
    expect(s.calls[1]!.answerSha256).toBe(sha(JSON.stringify(second)));
    expect(s.calls[0]!.answerSha256).not.toBe(s.calls[1]!.answerSha256);
  });

  it("records a JSON-RPC error that comes with HTTP 200 as error, not ok", async () => {
    const s = await recorded({ failWith: "rpc" });
    const text = await (await post(s.url, CALL("search"))).text();
    await until(() => s.calls.length > 0);
    expect(text).toContain('"error"');
    expect(s.calls[0]).toMatchObject({ tool: "search", outcome: "error", answerSha256: sha(text) });
  });

  it("records a tool result that says isError, with HTTP 200, as error", async () => {
    const s = await recorded({ failWith: "tool" });
    await (await post(s.url, CALL("search"))).text();
    await until(() => s.calls.length > 0);
    expect(s.calls[0]).toMatchObject({ outcome: "error" });
    expect(s.calls[0]!.answerSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records an answer too big to read as error, with the hash of the whole answer the agent got", async () => {
    const s = await recorded({ bigBytes: RESULT_READ_BYTES + 1024 });
    const text = await (await post(s.url, CALL("search"))).text();
    await until(() => s.calls.length > 0);
    expect(s.calls[0]).toMatchObject({ outcome: "error", answerBytes: Buffer.byteLength(text), answerSha256: sha(text) });
  });

  it("records a call in progress as failed, with no hash, when its route is closed", async () => {
    const s = await recorded({ stall: true });
    const pending = post(s.url, CALL("search")).then(
      (r) => r.status,
      () => "cut",
    );
    await until(() => s.fake.seen.length > 0);
    s.route.close();
    expect(await pending).toBe("cut");
    await until(() => s.calls.length > 0);
    expect(s.calls).toEqual([expect.objectContaining({ tool: "search", outcome: "failed", answerBytes: 0 })]);
    expect(s.calls[0]!.answerSha256).toBeUndefined();
  });

  it("sends no authorization header for a route without a secret, and a failing callback does not stop the call", async () => {
    fake = await startFakeMcpServer();
    broker = await startConnectorBroker({ log });
    const opened = broker.open({
      connectorId: "jira",
      upstream: fake.url,
      secret: "",
      tools: ["search"],
      onCall: () => {
        throw new Error("record");
      },
    });
    const r = await post(opened.url, CALL("search"));
    expect(r.status).toBe(200);
    await r.text();
    expect(fake.seen[0]!.headers.authorization).toBeUndefined();
  });
});

describe("a route that may reach public addresses only (#2126)", () => {
  const calls: BrokerCall[] = [];
  /** A broker with a resolver that answers `addresses` for every host name. */
  async function publicRoute(addresses: string[], upstream?: string) {
    fake = await startFakeMcpServer();
    broker = await startConnectorBroker({ log, lookup: () => Promise.resolve(addresses) });
    calls.length = 0;
    const opened = broker.open({ connectorId: "jira", upstream: upstream ?? `http://upstream.example.invalid:${fake.port}/mcp`, secret: SECRET, tools: ["search"], publicOnly: true, onCall: (c) => calls.push(c) });
    return opened.url;
  }

  it("refuses a host name that resolves to a loopback or private address: 502, a failed record, EADDRBLOCKED in the log", async () => {
    for (const addresses of [["127.0.0.1"], ["93.184.216.34", "10.0.0.1"], []]) {
      logs.length = 0;
      await broker?.close();
      await fake?.close();
      const url = await publicRoute(addresses);
      const r = await post(url, CALL("search"));
      expect([r.status, await r.text()], addresses.join()).toEqual([502, "connector unreachable"]);
      await until(() => calls.length > 0);
      expect(calls[0]!.outcome).toBe("failed");
      expect(logs.join("\n")).toContain("(EADDRBLOCKED)");
      expect(fake!.seen).toEqual([]);
    }
  });

  it("refuses an IP literal of a private or loopback address without a lookup", async () => {
    const url = await publicRoute(["93.184.216.34"], "http://127.0.0.1:1/mcp");
    expect((await post(url, CALL("search"))).status).toBe(502);
    await until(() => calls.length > 0);
    expect(calls[0]!.outcome).toBe("failed");
    expect(logs.join("\n")).toContain("(EADDRBLOCKED)");
  });

  it("does not reuse a connection an unrestricted route opened to the same host name: the lookup is checked again (#2126)", async () => {
    fake = await startFakeMcpServer();
    broker = await startConnectorBroker({ log, lookup: () => Promise.resolve(["10.0.0.1"]) });
    const open = broker.open({ connectorId: "a", upstream: `http://localhost:${fake.port}/mcp`, secret: "", tools: ["search"] });
    const first = await post(open.url, CALL("search"));
    expect(first.status).toBe(200);
    await first.text();
    const checked = broker.open({ connectorId: "jira", upstream: `http://localhost:${fake.port}/mcp`, secret: SECRET, tools: ["search"], publicOnly: true });
    expect((await post(checked.url, CALL("search"))).status).toBe(502);
    // the one call the unrestricted route made is all the upstream saw
    expect(fake.seen).toHaveLength(1);
    expect(logs.join("\n")).toContain("(EADDRBLOCKED)");
  });

  it("does not limit a route that is not marked, as before", async () => {
    const s = await setUp();
    expect((await post(s.url, CALL("search"))).status).toBe(200);
  });

  it("marks the http routes of a session as public-only", async () => {
    fake = await startFakeMcpServer();
    const approved = [ConnectorSchema.parse({ id: "jira", title: "Jira", transport: { type: "http", url: fake.url }, hosts: [], tools: [{ name: "jira/search", access: "read" }] })];
    const servers = grantedServers({ connectors: ["jira"], mcp: ["jira/search"], withheld: [] }, approved);
    const opened = await openSessionRoutes({ runId: "r-public", servers, approved, log, publicOnly: true });
    if ("refused" in opened) throw new Error(opened.refused);
    // the fake server is on 127.0.0.1, so a route that is public-only cannot reach it
    expect((await post(opened.urls.get("jira")!, CALL("search"))).status).toBe(502);
    expect(fake.seen).toEqual([]);
    opened.close();
    await closeRunBroker("r-public");
  });

  it("publicLookup gives only checked addresses, with and without `all`, and an error code for the rest", async () => {
    const lookup = publicLookup(() => Promise.resolve(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]));
    const one = await new Promise<unknown[]>((resolve) => lookup("h.example.invalid", {}, (e, a, f) => resolve([e, a, f])));
    expect(one).toEqual([null, "93.184.216.34", 4]);
    const all = await new Promise<unknown[]>((resolve) => lookup("h.example.invalid", { all: true }, (e, a) => resolve([e, a])));
    expect(all).toEqual([null, [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]]);
    const blocked = publicLookup(() => Promise.resolve(["::1"]));
    const err = await new Promise<{ code?: string } | null>((resolve) => blocked("h.example.invalid", {}, (e) => resolve(e as { code?: string } | null)));
    expect(err?.code).toBe("EADDRBLOCKED");
  });
});
