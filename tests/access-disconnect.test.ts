import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { auditPath } from "../src/auth/audit.js";
import { createServiceAccount } from "../src/auth/service-accounts.js";
import { tmpdir } from "node:os";
import { ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeAccessDecider, supplyAccessDecider } from "../src/auth/access-decider.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

// A request that disconnects stops its checks (#2017): during the platform step, and during a call to the access decider.
// One real server on localhost; the platform step and the decider are controlled by the test.

const prep = vi.hoisted(() => ({ entered: 0, wait: Promise.resolve() as Promise<void> }));
vi.mock("../src/server/platform-access.js", async (orig) => ({
  ...(await orig<object>()),
  preparePlatformAccess: async () => {
    prep.entered++;
    await prep.wait;
  },
}));

let decided: { signal: AbortSignal }[] = [];
let release: (() => void)[] = [];
let home: string;
let saved: string | undefined;

const WATCHED = "/api/plugins/ui";
const WATCHED_LIST = "/api/runs";
type Listener = (...args: unknown[]) => void;
let closed: Promise<void>;
let done: Promise<void>;

/**
 * Watches the real responses of the in-process server, for the watched request only: `closed` resolves once the server has run
 * its own disconnect listener (so the decider signal is aborted), `done` once the request has left its handler (it took off
 * its listener in the `finally`). No fixed waits: the tests wait for these events.
 */
function watchWatchedResponse(): void {
  let markClosed = (): void => undefined;
  let markDone = (): void => undefined;
  closed = new Promise<void>((r) => (markClosed = r));
  done = new Promise<void>((r) => (markDone = r));
  const realOn = ServerResponse.prototype.on;
  const realOff = ServerResponse.prototype.off;
  const wrappers = new Map<Listener, Listener>();
  vi.spyOn(ServerResponse.prototype, "on").mockImplementation(function (this: ServerResponse, event, fn) {
    if (event !== "close") return Reflect.apply(realOn, this, [event, fn]);
    const wrapper: Listener = (...args) => {
      Reflect.apply(fn, this, args);
      if (this.req.url === WATCHED || this.req.url === WATCHED_LIST) markClosed();
    };
    wrappers.set(fn, wrapper);
    return Reflect.apply(realOn, this, [event, wrapper]);
  });
  vi.spyOn(ServerResponse.prototype, "off").mockImplementation(function (this: ServerResponse, event, fn) {
    if (event === "close" && (this.req.url === WATCHED || this.req.url === WATCHED_LIST)) markDone();
    return Reflect.apply(realOff, this, [event, wrappers.get(fn) ?? fn]);
  });
}

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "access-disconnect-"));
  process.env.FACTORY_HOME = join(home, "home");
  prep.entered = 0;
  prep.wait = Promise.resolve();
  decided = [];
  release = [];
  watchWatchedResponse();
});
afterEach(() => {
  vi.restoreAllMocks();
  disposeAccessDecider("t");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

async function withServer(fn: (base: string, cookie: Record<string, string>) => Promise<void>): Promise<void> {
  const srv = await startTestServer({
    repo: home,
    runsDir: join(home, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: () => undefined,
  });
  try {
    const session = await signInAs(srv.base);
    await fn(srv.base, session.headers());
  } finally {
    for (const r of release) r();
    prep.wait = Promise.resolve();
    await srv.close();
  }
}

describe("a request that disconnects", () => {
  it("does not reach authorization when it goes during the platform step", async () => {
    supplyAccessDecider({
      owner: "t",
      plugin: "p",
      decider: { decide: (_q, signal) => (decided.push({ signal }), { decision: "allow" as const }) },
      report: () => undefined,
    });
    await withServer(async (base, headers) => {
      let open!: () => void;
      prep.wait = new Promise<void>((r) => (open = r));
      release.push(open);
      const gone = new AbortController();
      const call = fetch(`${base}${WATCHED}`, { headers, signal: gone.signal }).catch(() => undefined);
      await vi.waitFor(() => expect(prep.entered).toBe(1));
      gone.abort();
      await call;
      await closed; // the server has seen the disconnect while the platform step waits
      open();
      await done; // the request has left its handler
      expect(decided).toHaveLength(0);
    });
  });

  it("aborts the call to the decider and goes no further when it goes during authorization", async () => {
    supplyAccessDecider({
      owner: "t",
      plugin: "p",
      decider: {
        decide: (_q, signal) => {
          decided.push({ signal });
          return new Promise((resolveAnswer) => release.push(() => resolveAnswer({ decision: "allow" as const })));
        },
      },
      report: () => undefined,
    });
    await withServer(async (base, headers) => {
      const gone = new AbortController();
      const call = fetch(`${base}${WATCHED}`, { headers, signal: gone.signal }).catch(() => undefined);
      await vi.waitFor(() => expect(decided).toHaveLength(1));
      expect(decided[0]!.signal.aborted).toBe(false);
      gone.abort();
      await call;
      await closed; // the server's listener has aborted the decider's signal
      expect(decided[0]!.signal.aborted).toBe(true);
      for (const r of release) r();
      await done; // the request has left its handler: no further decider call came from it
      expect(decided).toHaveLength(1);
    });
  });
});

/** The service-request lines of the audit log. */
const serviceLines = (): { result: string; target: string; detail?: string }[] =>
  existsSync(auditPath())
    ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.action === "service-request")
    : [];

describe("a service request that disconnects", () => {
  it("writes one closed-early audit line when it goes during the platform step", async () => {
    await withServer(async (base) => {
      const { token } = createServiceAccount({ name: "Robot", scope: ["GET runs"] });
      let open!: () => void;
      prep.wait = new Promise<void>((r) => (open = r));
      release.push(open);
      const gone = new AbortController();
      const call = fetch(`${base}${WATCHED_LIST}`, { headers: { authorization: `Bearer ${token}` }, signal: gone.signal }).catch(() => undefined);
      await vi.waitFor(() => expect(prep.entered).toBe(1));
      gone.abort();
      await call;
      await closed;
      open();
      await done;
      await vi.waitFor(() => expect(serviceLines()).toHaveLength(1));
      expect(serviceLines()[0]).toMatchObject({ result: "failed", target: "GET runs", detail: expect.stringMatching(/^the connection closed early/) });
    });
  });

  it("writes one closed-early line and goes no further when it goes during authorization", async () => {
    supplyAccessDecider({
      owner: "t",
      plugin: "p",
      decider: {
        decide: (_q, signal) => {
          decided.push({ signal });
          return new Promise((resolveAnswer) => release.push(() => resolveAnswer({ decision: "allow" as const })));
        },
      },
      report: () => undefined,
    });
    await withServer(async (base) => {
      const { token } = createServiceAccount({ name: "Robot", scope: ["GET runs"] });
      const gone = new AbortController();
      const call = fetch(`${base}${WATCHED_LIST}`, { headers: { authorization: `Bearer ${token}` }, signal: gone.signal }).catch(() => undefined);
      await vi.waitFor(() => expect(decided).toHaveLength(1));
      gone.abort();
      await call;
      await closed;
      for (const r of release) r();
      await done;
      await vi.waitFor(() => expect(serviceLines()).toHaveLength(1));
      expect(serviceLines()[0]).toMatchObject({ result: "failed", target: "GET runs", detail: expect.stringMatching(/^the connection closed early/) });
      expect(decided).toHaveLength(1);
    });
  });
});
