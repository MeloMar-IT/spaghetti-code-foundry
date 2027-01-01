import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAuditDelivery } from "../src/audit-sinks/contract.js";
import { auditPath, prepareAuditBatchLocked, writeAudit } from "../src/auth/audit.js";
import { setAuditIds } from "../src/auth/audit-ids-cli.js";
import { withAuthLock } from "../src/auth/store.js";
import { loadPlugins, pluginProblems, type PluginRegistry } from "../src/plugins/load.js";
import { createSiemSink, parseSiemOptions, register } from "../plugins/siem-https/siem-plugin.js";

const TOKEN = "fake-siem-token-for-tests";

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
  status: number | "held";
}
type Answer = (req: IncomingMessage, res: ServerResponse) => void;
const status =
  (code: number, headers: Record<string, string> = {}): Answer =>
  (_req, res) => {
    res.writeHead(code, headers);
    res.end();
  };
/** Holds the request open until the client closes it. */
const hold: Answer = () => undefined;

/** A fake receiver on 127.0.0.1: records every request (also a refused one) and answers from a scripted list; the last answer repeats. */
async function receiver(answers: Answer[]) {
  const seen: Seen[] = [];
  const waiters: (() => void)[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), status: "held" });
      waiters.splice(0).forEach((w) => w());
      const answer = answers[Math.min(seen.length - 1, answers.length - 1)]!;
      answer(req, res);
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ingest`;
  return {
    url,
    seen,
    async until(n: number): Promise<void> {
      while (seen.length < n) await new Promise<void>((w) => waiters.push(w));
    },
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
type Receiver = Awaited<ReturnType<typeof receiver>>;

let open: Receiver[] = [];
const start = async (answers: Answer[]): Promise<Receiver> => {
  const r = await receiver(answers);
  open.push(r);
  return r;
};
afterEach(async () => {
  for (const r of open) await r.close();
  open = [];
});

describe("parseSiemOptions", () => {
  const ok = { url: "https://siem.example.invalid/ingest", token_secret: "siem-token" };
  it("accepts https and http to this computer", () => {
    expect(parseSiemOptions(ok)).toEqual({ url: "https://siem.example.invalid/ingest", tokenSecret: "siem-token" });
    expect(parseSiemOptions({ ...ok, url: "http://127.0.0.1:9999/ingest" }).url).toBe("http://127.0.0.1:9999/ingest");
    expect(parseSiemOptions({ ...ok, url: "http://localhost:9999/x" }).url).toBe("http://localhost:9999/x");
    expect(parseSiemOptions({ ...ok, url: "http://[::1]:9999/x" }).url).toBe("http://[::1]:9999/x");
  });
  it("refuses other addresses, user info and a missing token name", () => {
    expect(() => parseSiemOptions({ ...ok, url: "http://siem.example.invalid/ingest" })).toThrow("url must be an https address");
    expect(() => parseSiemOptions({ ...ok, url: "https://user:pw@siem.example.invalid/" })).toThrow("url must be an https address");
    expect(() => parseSiemOptions({ ...ok, url: "not a url" })).toThrow("url must be an https address");
    expect(() => parseSiemOptions({ url: ok.url })).toThrow("token_secret must be");
    expect(() => parseSiemOptions({ ...ok, token_secret: "repo:x" })).toThrow("token_secret must be");
    expect(() => parseSiemOptions([])).toThrow("options must be an object");
  });
  it("refuses a token option without repeating its value, and an unknown key", () => {
    let message = "";
    try {
      parseSiemOptions({ ...ok, token: TOKEN });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("the token is not an option");
    expect(message).not.toContain(TOKEN);
    expect(() => parseSiemOptions({ ...ok, color: "red" })).toThrow('unknown option "color"');
  });
});

describe("createSiemSink", () => {
  const signal = () => new AbortController().signal;
  const sinkFor = (url: string, token: () => string | undefined = () => TOKEN) => createSiemSink({ url, tokenSecret: "siem-token" }, { token });

  it("posts the lines as JSON lines with the bearer header", async () => {
    const r = await start([status(200)]);
    expect(await sinkFor(r.url).send(['{"a":1}', '{"b":2}'], signal())).toBe(true);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.method).toBe("POST");
    expect(r.seen[0]!.headers["content-type"]).toBe("application/x-ndjson");
    expect(r.seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.seen[0]!.body).toBe('{"a":1}\n{"b":2}\n');
  });
  it("answers false for an error status, a redirect, a closed port and a missing token", async () => {
    const bad = await start([status(503)]);
    expect(await sinkFor(bad.url).send(["{}"], signal())).toBe(false);
    const redirect = await start([status(302, { location: "/elsewhere" })]);
    expect(await sinkFor(redirect.url).send(["{}"], signal())).toBe(false);
    expect(redirect.seen).toHaveLength(1); // the redirect was not followed, and the token went nowhere else
    const closed = await start([status(200)]);
    const url = closed.url;
    await closed.close();
    open = open.filter((o) => o !== closed);
    expect(await sinkFor(url).send(["{}"], signal())).toBe(false);
    const none = await start([status(200)]);
    expect(await sinkFor(none.url, () => undefined).send(["{}"], signal())).toBe(false);
    expect(await sinkFor(none.url, () => "").send(["{}"], signal())).toBe(false);
    expect(none.seen).toHaveLength(0);
  });
  it("answers false when the signal is aborted while the receiver holds the request, then succeeds on the next send", async () => {
    const r = await start([hold, status(200)]);
    const abort = new AbortController();
    const first = sinkFor(r.url).send(["{}"], abort.signal);
    await r.until(1);
    abort.abort();
    expect(await first).toBe(false);
    expect(await sinkFor(r.url).send(["{}"], signal())).toBe(true);
    expect(r.seen).toHaveLength(2);
  });
});

describe("createSiemSink on an early Node 20 release", () => {
  it("does not need AbortSignal.any, and sends nothing for a signal that is already aborted", async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, "any"); // missing when this test runs on such a release
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
    try {
      const r = await start([status(200)]);
      const sink = createSiemSink({ url: r.url, tokenSecret: "siem-token" }, { token: () => TOKEN });
      expect(await sink.send(["{}"], new AbortController().signal)).toBe(true);
      const aborted = new AbortController();
      aborted.abort();
      expect(await sink.send(["{}"], aborted.signal)).toBe(false);
      expect(r.seen).toHaveLength(1);
    } finally {
      if (original) Object.defineProperty(AbortSignal, "any", original);
      else Reflect.deleteProperty(AbortSignal, "any");
    }
  });
});

describe("retries and refusals", () => {
  /** Takes the request, then breaks the connection: the answer is lost. */
  const lostAnswer: Answer = (req) => void req.socket.destroy();
  it("gives a retry the same idempotency key, so a collector can drop lines it already took", async () => {
    const r = await start([lostAnswer, status(200), status(200)]);
    const sink = createSiemSink({ url: r.url, tokenSecret: "siem-token" }, { token: () => TOKEN });
    const signal = new AbortController().signal;
    expect(await sink.send(['{"a":1}'], signal)).toBe(false);
    expect(await sink.send(['{"a":1}'], signal)).toBe(true);
    expect(await sink.send(['{"a":2}'], signal)).toBe(true);
    const keys = r.seen.map((s) => s.headers["idempotency-key"]);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
  it("warns once about a refused token, without the token, and again only after a send worked", async () => {
    const r = await start([status(401), status(401), status(503), status(200), status(401)]);
    const warnings: string[] = [];
    const sink = createSiemSink({ url: r.url, tokenSecret: "siem-token" }, { token: () => TOKEN, warn: (m: string) => warnings.push(m) });
    const count: number[] = [];
    for (let i = 0; i < 5; i++) {
      await sink.send(["{}"], new AbortController().signal);
      count.push(warnings.length);
    }
    expect(count).toEqual([1, 1, 1, 1, 2]);
    expect(warnings[0]).toContain("HTTP 401");
    expect(warnings.join()).not.toContain(TOKEN);
  });
});

describe("refused or failed (fake fetch, no server)", () => {
  /** A fetch that answers the scripted statuses in order (the last one repeats) and records each call. No network. */
  function fakeFetch(statuses: number[]) {
    const calls: string[] = [];
    let i = 0;
    const fetchImpl = async (url: string) => {
      calls.push(url);
      const code = statuses[Math.min(i++, statuses.length - 1)]!;
      return new Response(null, { status: code });
    };
    return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
  }
  const signal = () => new AbortController().signal;
  const URL = "https://siem.example.invalid/ingest";

  it("answers refused for a 4xx other than 408 and 429, false for a temporary failure or a redirect, true for 200", async () => {
    const accepts = ["refused"] as const;
    for (const code of [401, 403, 404]) {
      const { fetchImpl } = fakeFetch([code]);
      expect(await createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => TOKEN, fetchImpl }).send(["{}"], signal(), accepts)).toBe("refused");
    }
    for (const code of [503, 408, 429, 302]) {
      const { fetchImpl } = fakeFetch([code]);
      expect(await createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => TOKEN, fetchImpl }).send(["{}"], signal(), accepts)).toBe(false);
    }
    const ok = fakeFetch([200]);
    expect(await createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => TOKEN, fetchImpl: ok.fetchImpl }).send(["{}"], signal(), accepts)).toBe(true);
  });
  it("answers refused for a missing or empty token without a request", async () => {
    const { fetchImpl, calls } = fakeFetch([200]);
    const none = createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => undefined, fetchImpl });
    const empty = createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => "", fetchImpl });
    expect(await none.send(["{}"], signal(), ["refused"])).toBe("refused");
    expect(await empty.send(["{}"], signal(), ["refused"])).toBe("refused");
    expect(calls).toHaveLength(0);
  });
  it("answers false on an older core that passes no answers", async () => {
    for (const code of [401, 404]) {
      const { fetchImpl } = fakeFetch([code]);
      expect(await createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => TOKEN, fetchImpl }).send(["{}"], signal())).toBe(false);
    }
    const { fetchImpl, calls } = fakeFetch([200]);
    expect(await createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => undefined, fetchImpl }).send(["{}"], signal())).toBe(false);
    expect(calls).toHaveLength(0);
  });
  it("warns only for a refusal, once per status until a send works", async () => {
    const { fetchImpl } = fakeFetch([429, 503, 401, 403, 401, 200, 401]);
    const warnings: string[] = [];
    const sink = createSiemSink({ url: URL, tokenSecret: "siem-token" }, { token: () => TOKEN, fetchImpl, warn: (m: string) => warnings.push(m) });
    const count: number[] = [];
    for (let i = 0; i < 7; i++) {
      await sink.send(["{}"], signal(), ["refused"]);
      count.push(warnings.length);
    }
    expect(count).toEqual([0, 0, 1, 2, 2, 2, 3]);
    expect(warnings.join()).not.toContain(TOKEN);
  });
});

describe("register", () => {
  it("throws a clear error when the Foundry has no api.auditSink", () => {
    expect(() => register({ options: { url: "https://siem.example.invalid/", token_secret: "siem-token" }, secret: () => undefined })).toThrow("needs a Foundry with api.auditSink");
  });
});

describe("end to end: loadPlugins, writeAudit, a fake receiver", () => {
  let home: string;
  let saved: string | undefined;
  let reg: PluginRegistry | undefined;
  beforeEach(() => {
    saved = process.env.FACTORY_HOME;
    home = mkdtempSync(join(tmpdir(), "siem-"));
    process.env.FACTORY_HOME = home;
  });
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it("retries after a 503 and the receiver accepts each line once, in file order, with no token in any message", async () => {
    const r = await start([status(503), status(200)]);
    const logs: string[] = [];
    reg = await loadPlugins([{ module: resolve("plugins/siem-https/siem-plugin.js"), options: { url: r.url, token_secret: "siem" } }], {
      blockedDirs: [],
      secret: () => TOKEN,
      log: (m) => void logs.push(m),
    });
    expect(reg.plugins[0]!.registered).toEqual([{ point: "audit-sink", name: "siem-https" }]);
    startAuditDelivery({ limits: { retryFirstMs: 5 } });
    const by = randomUUID();
    for (const target of ["a1", "a2", "a3"]) writeAudit(by, { action: "sign-in", result: "ok", target });
    await r.until(2);
    const written = readFileSync(auditPath(), "utf8").split("\n").filter((l) => l !== "");
    expect(written).toHaveLength(3);
    expect(r.seen[0]!.body).toBe(`${written.join("\n")}\n`); // the refused attempt
    expect(r.seen[1]!.body).toBe(`${written.join("\n")}\n`); // the accepted one holds each line once
    expect(r.seen[1]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const text = JSON.stringify([logs, reg.problems, reg.plugins]);
    expect(text).not.toContain(TOKEN);
    reg.dispose!();
    reg = undefined;
  });

  it("with audit ids on, each sent line carries its id, the same in the retry and in the file", async () => {
    const r = await start([status(503), status(200)]);
    reg = await loadPlugins([{ module: resolve("plugins/siem-https/siem-plugin.js"), options: { url: r.url, token_secret: "siem" } }], {
      blockedDirs: [],
      secret: () => TOKEN,
      log: () => undefined,
    });
    await setAuditIds(true);
    startAuditDelivery({ limits: { retryFirstMs: 5 } });
    const by = randomUUID();
    const twin = { action: "sign-in", result: "ok", target: "a1" } as const;
    withAuthLock(() => {
      const p = prepareAuditBatchLocked(by, [twin, twin]);
      try {
        p.write();
      } finally {
        p.close();
      }
    });
    await r.until(2);
    const idsOf = (text: string) =>
      text
        .split("\n")
        .filter((l) => l !== "")
        .filter((l) => (JSON.parse(l) as { action: string }).action === "sign-in")
        .map((l) => (JSON.parse(l) as { id: string }).id);
    const inFile = idsOf(readFileSync(auditPath(), "utf8"));
    expect(inFile).toHaveLength(2);
    expect(inFile[0]).not.toBe(inFile[1]);
    expect(idsOf(r.seen[0]!.body)).toEqual(inFile); // the refused attempt
    expect(idsOf(r.seen[1]!.body)).toEqual(inFile); // the retry
    reg.dispose!();
    reg = undefined;
  });

  it("shows a refusal at once as a plugin problem, with no token or receiver text anywhere, and clears it after a 200", async () => {
    const body = "receiver-text-xyz";
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // the first answer is a 401 with a body; the second waits until the test has read the problem
    const refuse: Answer = (_req, res) => {
      res.writeHead(401);
      res.end(body);
    };
    const accept: Answer = (_req, res) => {
      void gate.then(() => {
        res.writeHead(200);
        res.end();
      });
    };
    const r = await start([refuse, accept]);
    const logs: string[] = [];
    reg = await loadPlugins([{ module: resolve("plugins/siem-https/siem-plugin.js"), options: { url: r.url, token_secret: "siem" } }], {
      blockedDirs: [],
      secret: () => TOKEN,
      log: (m) => void logs.push(m),
    });
    startAuditDelivery({ limits: { retryFirstMs: 5 } });
    writeAudit(randomUUID(), { action: "sign-in", result: "ok", target: "a1" });
    await r.until(2); // the 401 is answered, the retry is waiting at the gate
    const active = JSON.stringify([logs, pluginProblems(reg, reg.entries), reg.plugins]);
    expect(active).toContain("the receiver refuses them");
    expect(active).not.toContain(TOKEN);
    expect(active).not.toContain(body);
    release();
    await vi.waitFor(() => expect(JSON.stringify(pluginProblems(reg!, reg!.entries))).not.toContain("the receiver refuses them"), { timeout: 10_000, interval: 5 });
    expect(JSON.stringify(logs)).not.toContain(body);
    reg.dispose!();
    reg = undefined;
  });
});
