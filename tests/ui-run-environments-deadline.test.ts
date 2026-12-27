import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ANCESTRY_MS, ANCESTRY_WAIT_MS } from "../src/environments/deployed.js";
import { REPO_MS } from "../src/environments/read.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

interface ApiModule {
  api: { runEnvironments(id: string): Promise<unknown> };
  RUN_ENVIRONMENTS_TIMEOUT_MS: number;
  RUN_ENVIRONMENTS_LATE_TEXT: string;
}
interface TabsModule {
  deployedSection(opts: { load: () => Promise<unknown>; refreshMs: number }): { build(): FakeElement };
}
interface Reply {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get: () => null };
  json: () => Promise<unknown>;
}
type Answer = (signal: AbortSignal) => Promise<Reply>;

let restore: () => void;
let api: ApiModule["api"];
let tabs: TabsModule;
let LIMIT: number;
let LATE: string;
beforeAll(async () => {
  restore = installFakeDom();
  // the module is loaded without a type, so its shape is declared above
  const apiModule: ApiModule = await import("../ui/api.js" as string);
  api = apiModule.api;
  LIMIT = apiModule.RUN_ENVIRONMENTS_TIMEOUT_MS;
  LATE = apiModule.RUN_ENVIRONMENTS_LATE_TEXT;
  tabs = await import("../ui/run-tabs.js" as string);
  await startServer();
});
afterAll(async () => {
  restore();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

// fake clocks for the timers the code and the section use; intervals too, so no real one is left running
const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;
const realFetch = globalThis.fetch;
const view = { commit: "a".repeat(40), environments: [{ name: "prod", deployed: true, reason: "r" }] };
const headers = { get: () => null };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Runs a call and records whether it has settled, and with what message. */
function track(p: Promise<unknown>) {
  const t = { settled: false, message: "" };
  const done = p.then(
    () => { t.message = "answered"; t.settled = true; },
    (e: Error) => { t.message = e.message; t.settled = true; },
  );
  return { t, done };
}

// ---- fake fetch: the request is answered by the test's function ----
let signals: AbortSignal[] = [];
let urls: string[] = [];
function stubFetch(answer: Answer) {
  vi.stubGlobal("fetch", async (url: string, init: { signal: AbortSignal }) => {
    urls.push(url);
    signals.push(init.signal);
    return answer(init.signal);
  });
}
const stalledHeaders: Answer = (signal) =>
  new Promise<Reply>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }));
const stalledBody =
  (fail: (signal: AbortSignal) => unknown): Answer =>
  async (signal) => ({
    ok: true, status: 200, statusText: "OK", headers,
    json: () => new Promise<unknown>((_, rej) => signal.addEventListener("abort", () => rej(fail(signal)), { once: true })),
  });
const okReply: Answer = async () => ({ ok: true, status: 200, statusText: "OK", headers, json: async () => view });

// ---- a real local server: the real fetch and the real abort ----
let server: Server;
let base = "";
let reply: (res: ServerResponse) => void = () => {};
let requested = deferred();
let closed = deferred();
const openResponses: ServerResponse[] = [];

async function startServer() {
  server = createServer((req, res) => {
    openResponses.push(res);
    res.on("close", () => closed.resolve());
    requested.resolve();
    reply(res);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
}

beforeEach(() => {
  signals = [];
  urls = [];
  requested = deferred();
  closed = deferred();
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
});
afterEach(() => {
  for (const res of openResponses.splice(0)) res.destroy();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("runEnvironments deadline (fake fetch)", () => {
  it("answers as before and leaves no timer", async () => {
    stubFetch(okReply);
    expect(await api.runEnvironments("r1")).toEqual(view);
    expect(urls).toEqual(["/api/runs/r1/environments"]);
    expect(signals[0]?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a request whose headers never come, at the deadline and not before", async () => {
    stubFetch(stalledHeaders);
    const { t, done } = track(api.runEnvironments("r1"));
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(t.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.message).toBe(LATE);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a request whose body never ends", async () => {
    stubFetch(stalledBody((s) => s.reason));
    const { t, done } = track(api.runEnvironments("r1"));
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(t.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.message).toBe(LATE);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("counts a plain AbortError from the body read as late too", async () => {
    stubFetch(stalledBody(() => new DOMException("aborted", "AbortError")));
    const { t, done } = track(api.runEnvironments("r1"));
    await vi.advanceTimersByTimeAsync(LIMIT);
    await done;
    expect(t.message).toBe(LATE);
  });

  it("keeps an HTTP error as it is, and leaves no timer", async () => {
    stubFetch(async () => ({ ok: false, status: 500, statusText: "x", headers, json: async () => ({ error: "boom" }) }));
    const { t, done } = track(api.runEnvironments("r1"));
    await done;
    expect(t.message).toBe("boom");
    expect(t.message).not.toBe(LATE);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("makes the section show the error with Retry, and Retry recovers", async () => {
    stubFetch(stalledHeaders);
    const node = tabs.deployedSection({ load: () => api.runEnvironments("r1"), refreshMs: 10_000_000 }).build();
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(node.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(2);
    expect(node.hidden).toBe(false);
    expect(node.textContent).toContain("Could not load the environments.");
    expect(node.textContent).toContain(LATE);
    const retry = node.all("button").find((b) => b.textContent === "Retry");
    expect(retry).toBeDefined();
    stubFetch(okReply);
    retry?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(node.textContent).toContain("Deployed to prod");
  });

  it("is longer than the server's own worst case for the route", () => {
    expect(LIMIT).toBe(60000);
    expect(LIMIT).toBeGreaterThan(REPO_MS + ANCESTRY_WAIT_MS + ANCESTRY_MS);
  });
});

describe("runEnvironments over a real connection", () => {
  beforeEach(() => {
    // the real fetch, pointed at the local server; the test's own fake clock still runs the deadline
    vi.stubGlobal("fetch", (url: string, init: RequestInit | undefined) => realFetch(new URL(url, base), init));
  });

  it("cuts a request whose headers never come, at the deadline, and recovers on the next call", async () => {
    reply = () => {}; // never answers
    const { t, done } = track(api.runEnvironments("r1"));
    await requested.promise; // the request reached the server
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(t.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(t.message).toBe(LATE);
    await closed.promise; // the server saw the connection cut: the request really stopped
    reply = (res) => res.end(JSON.stringify(view));
    expect(await api.runEnvironments("r1")).toEqual(view);
  });

  it("cuts a request whose body never ends, at the deadline", async () => {
    const headersSent = deferred();
    reply = (res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('{"commit":');
      headersSent.resolve();
    };
    const { t, done } = track(api.runEnvironments("r1"));
    await requested.promise;
    await headersSent.promise; // the headers and part of the body are on the client
    await vi.advanceTimersByTimeAsync(LIMIT);
    await done;
    expect(t.message).toBe(LATE);
    await closed.promise;
  });
});
