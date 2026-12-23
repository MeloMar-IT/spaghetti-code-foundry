import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { admitSession, closeRunBroker, isolationRefusal, openSessionRoutes, runBroker, startConnectorBroker, type BrokerRoute, type ConnectorBroker } from "../src/connectors/broker.js";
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

  it("gives an empty map and starts no broker for a connector without a credential", async () => {
    const c = connector({ credential: undefined });
    const r = await openSessionRoutes({ runId: "run-routes", servers: servers(c, ["jira/search"]), approved: [c], log });
    expect(r).toMatchObject({ urls: new Map() });
    expect("port" in r).toBe(false);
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
