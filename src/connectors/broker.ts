import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline, Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { hideValueSource, makeRedactor, redactStream, type Redactor } from "../credentials/redact.js";
import { readConnectorSecret } from "./credentials.js";
import type { Connector } from "./schema.js";
import type { ConnectorServer } from "./session.js";

/**
 * The connector broker (#1741): one small HTTP server per run, on 127.0.0.1. The agent's MCP config holds only the broker's
 * address (`/<run token>/<route>`); the broker adds the connector's secret to the request it passes on, and only for the
 * tools the step was granted. The secret never leaves this process.
 */

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const IDLE_MS = 5 * 60_000;
const REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"] as const;
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"] as const;
const METHODS = new Set(["POST", "GET", "DELETE"]);
const KEEP_HIDDEN = 2000;

export interface BrokerRoute {
  connectorId: string;
  upstream: string;
  secret: string;
  /** The tool parts (after `<id>/`) a call may name: the approved tools of the connector that the step was granted. */
  tools: readonly string[];
}

export interface ConnectorBroker {
  readonly port: number;
  open(route: BrokerRoute): { url: string; close(): void };
  close(): Promise<void>;
}

interface Inflight {
  up: http.ClientRequest;
  res: http.ServerResponse;
}

interface RouteState {
  id: string;
  route: BrokerRoute;
  redactor: Redactor;
  /** Upstream requests and streams in progress. */
  inflight: Set<Inflight>;
  /** Requests from the agent whose body is still arriving: closing the route cuts them too. */
  incoming: Map<http.IncomingMessage, http.ServerResponse>;
  closed: boolean;
}

/** The run tokens and route ids this process made: hidden in every log, record and answer. */
const hidden = new Set<string>();
function hide(value: string): void {
  hidden.add(value);
  const oldest = hidden.values().next();
  if (hidden.size > KEEP_HIDDEN && !oldest.done) hidden.delete(oldest.value);
  hideValueSource("connector-broker", () => hidden);
}

const code = (e: unknown): string => {
  const c = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "";
  return /^[A-Z0-9_]{1,40}$/.test(c) ? c : "error";
};

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function redactingTransform(r: Redactor): Transform {
  const decoder = new StringDecoder("utf8");
  let t: Transform;
  const filter = redactStream((text) => void t.push(text), () => r);
  t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      filter.write(decoder.write(chunk));
      cb();
    },
    flush(cb) {
      filter.write(decoder.end());
      filter.end();
      cb();
    },
  });
  return t;
}

const reply = (res: http.ServerResponse, status: number, body = "", type = "text/plain"): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, body ? { "content-type": type, "content-length": Buffer.byteLength(body) } : { "content-length": 0 });
  res.end(body);
};

/** The id of the first `tools/call` in the JSON-RPC body (one message or a batch) that names a tool outside `allowed`; undefined when all are fine. */
function refusedCall(body: unknown, allowed: ReadonlySet<string>): { id: unknown } | undefined {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  for (const m of messages) {
    if (typeof m !== "object" || m === null || (m as { method?: unknown }).method !== "tools/call") continue;
    const params = (m as { params?: unknown }).params;
    const name = typeof params === "object" && params !== null ? (params as { name?: unknown }).name : undefined;
    if (typeof name !== "string" || !allowed.has(name)) return { id: (m as { id?: unknown }).id ?? null };
  }
  return undefined;
}

export function startConnectorBroker(o: { log: (m: string) => void; maxBodyBytes?: number; idleMs?: number; onIncoming?: () => void }): Promise<ConnectorBroker> {
  const maxBody = o.maxBodyBytes ?? MAX_BODY_BYTES;
  const idleMs = o.idleMs ?? IDLE_MS;
  const token = randomBytes(32).toString("base64url");
  hide(token);
  const routes = new Map<string, RouteState>();

  const forward = (state: RouteState, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer | undefined): void => {
    // the route may have closed while the body was arriving: nothing is sent upstream then
    if (state.closed) return reply(res, 404);
    const { route, redactor } = state;
    const headers: Record<string, string> = {};
    for (const name of REQUEST_HEADERS) {
      const v = req.headers[name];
      if (typeof v === "string") headers[name] = v;
    }
    headers.authorization = `Bearer ${route.secret}`;
    if (body) headers["content-length"] = String(body.length);
    const target = new URL(route.upstream);
    const lib = target.protocol === "https:" ? https : http;
    let entry: Inflight | undefined;
    const forget = (): void => void (entry && state.inflight.delete(entry));
    const up = lib.request(target, { method: req.method, headers, timeout: idleMs }, (ur) => {
      const out: Record<string, string> = {};
      for (const name of RESPONSE_HEADERS) {
        const v = ur.headers[name];
        // a header that echoes the secret or the run token does not reach the agent
        if (typeof v === "string" && !redactor.find(v).length) out[name] = v;
      }
      res.writeHead(ur.statusCode ?? 502, out);
      pipeline(ur, redactingTransform(redactor), res, (err) => {
        if (err) {
          res.destroy();
          up.destroy();
        }
        forget();
      });
    });
    entry = { up, res };
    state.inflight.add(entry);
    up.on("timeout", () => up.destroy(Object.assign(new Error("idle"), { code: "ETIMEDOUT" })));
    up.on("error", (e) => {
      o.log(`connectors: the upstream of ${route.connectorId} failed (${code(e)})`);
      reply(res, 502, "connector unreachable");
      forget();
    });
    // the agent went away: stop the upstream work
    res.on("close", () => {
      if (!up.destroyed) up.destroy();
      forget();
    });
    up.end(body);
  };

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const url = req.url ?? "";
    const parts = url.split("/");
    const state = !url.includes("?") && parts.length === 3 && parts[0] === "" && same(parts[1] ?? "", token) ? routes.get(parts[2] ?? "") : undefined;
    if (!state) return reply(res, 404);
    if (!METHODS.has(req.method ?? "")) return reply(res, 405);
    o.onIncoming?.();
    state.incoming.set(req, res);
    req.on("close", () => state.incoming.delete(req));
    if (req.method !== "POST") {
      req.resume();
      return forward(state, req, res, undefined);
    }
    const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
    const tooBig = (): void => {
      res.writeHead(413, { connection: "close", "content-length": 0 });
      res.end(() => req.destroy());
    };
    if (declared > maxBody) return tooBig();
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (over) return;
      if (size > maxBody) {
        over = true;
        chunks.length = 0;
        tooBig();
        return;
      }
      chunks.push(c);
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      if (over) return;
      const body = Buffer.concat(chunks);
      let json: unknown;
      try {
        json = JSON.parse(body.toString("utf8"));
      } catch {
        return reply(res, 400, "the body is not JSON");
      }
      const refused = refusedCall(json, new Set(state.route.tools));
      if (refused) {
        o.log(`connectors: the broker refused a tool the step was not granted (${state.route.connectorId})`);
        const answer = JSON.stringify({ jsonrpc: "2.0", id: refused.id, error: { code: -32602, message: "this tool is not granted to the step" } });
        return reply(res, 403, answer, "application/json");
      }
      forward(state, req, res, body);
    });
  };

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      reply(res, 500);
    }
  });
  server.on("clientError", (_e, socket) => socket.destroy());

  const closeRoute = (state: RouteState): void => {
    state.closed = true;
    routes.delete(state.id);
    // requests whose body is still arriving, then the upstream work already under way
    for (const [req, res] of state.incoming) {
      req.destroy();
      res.destroy();
    }
    state.incoming.clear();
    for (const f of [...state.inflight]) {
      f.up.destroy();
      f.res.destroy();
    }
    state.inflight.clear();
  };

  return new Promise<ConnectorBroker>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      server.on("error", (e) => o.log(`connectors: the broker failed (${code(e)})`));
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        open(route) {
          const id = randomBytes(16).toString("base64url");
          hide(id);
          const state: RouteState = { id, route, redactor: makeRedactor([route.secret, token, id]), inflight: new Set(), incoming: new Map(), closed: false };
          routes.set(id, state);
          return { url: `http://127.0.0.1:${port}/${token}/${id}`, close: () => closeRoute(state) };
        },
        close() {
          for (const s of [...routes.values()]) closeRoute(s);
          return new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
        },
      });
    });
    server.listen(0, "127.0.0.1");
  });
}

// ---- one broker per run -----------------------------------------------------------------------------------

const brokers = new Map<string, Promise<ConnectorBroker>>();

/** The broker of a run: started by the first call, shared by every step and sub-flow of the run. */
export function runBroker(runId: string, log: (m: string) => void): Promise<ConnectorBroker> {
  let b = brokers.get(runId);
  if (!b) {
    b = startConnectorBroker({ log });
    brokers.set(runId, b);
    // a failed start is not kept: the next try starts again
    void b.catch(() => void (brokers.get(runId) === b && brokers.delete(runId)));
  }
  return b;
}

/** Closes the broker of a run, if there is one. Never throws. */
export async function closeRunBroker(runId: string): Promise<void> {
  const b = brokers.get(runId);
  if (!b) return;
  brokers.delete(runId);
  try {
    await (await b).close();
  } catch {
    // a broker that did not start has nothing to close
  }
}

// ---- which agent sessions of a run are open ---------------------------------------------------------------

export const isolationRefusal = "connectors: another step of this run is open and the two cannot be kept apart (a credentialed connector needs a sandboxed step, and no other step may run without one beside it) [connector-isolation]";

/** The agent sessions of each run that are open now: whether each has a sandbox and whether it holds a brokered connector. */
const sessions = new Map<string, Map<object, { sandboxed: boolean; brokered: boolean }>>();

/**
 * Admits one agent session of a run, or refuses it when it could read another session's MCP config (which holds a broker
 * address). Every agent session of a run is admitted, brokered or not: an unsandboxed step can read any file, a brokered
 * session's config lies in the run's folder. Check and register happen in one synchronous step. The caller releases the
 * admission when its try ends.
 */
export function admitSession(runId: string, o: { sandboxed: boolean; brokered: boolean }): { release(): void } | { refused: string } {
  const open = sessions.get(runId) ?? new Map<object, { sandboxed: boolean; brokered: boolean }>();
  const clash = [...open.values()].some((s) => (o.brokered && (!o.sandboxed || !s.sandboxed)) || (!o.sandboxed && s.brokered));
  if (clash) return { refused: isolationRefusal };
  const key = {};
  open.set(key, o);
  sessions.set(runId, open);
  return {
    release() {
      open.delete(key);
      if (!open.size && sessions.get(runId) === open) sessions.delete(runId);
    },
  };
}

// ---- the routes of one agent session ----------------------------------------------------------------------

export interface SessionRoutes {
  /** The broker address of each connector that has a credential, by connector id. */
  urls: ReadonlyMap<string, string>;
  /** The broker's port; absent when no connector of the session has a credential. */
  port?: number;
  close(): void;
}

/**
 * Opens one route for each granted connector that has a credential. Reads the secrets first, so a missing or locked one stops
 * the step before the broker starts. A step with no credentialed connector gets an empty map and no broker.
 */
export async function openSessionRoutes(o: {
  runId: string;
  servers: readonly ConnectorServer[];
  approved: readonly Connector[];
  log: (m: string) => void;
}): Promise<SessionRoutes | { refused: string; busy?: true }> {
  const wanted = o.servers.flatMap((s) => {
    const c = o.approved.find((a) => a.id === s.id);
    return c?.credential && c.transport.type === "http" ? [{ s, name: c.credential, upstream: c.transport.url }] : [];
  });
  if (!wanted.length) return { urls: new Map(), close: () => undefined };
  const secrets: string[] = [];
  for (const w of wanted) {
    const r = readConnectorSecret(w.s.id, w.name);
    if ("refused" in r) return r;
    secrets.push(r.secret);
  }
  let broker: ConnectorBroker;
  try {
    broker = await runBroker(o.runId, o.log);
  } catch (e) {
    o.log(`connectors: the broker could not start (${code(e)})`);
    return { refused: "connectors: the broker for the credentials could not start [connector-broker]" };
  }
  const opened = wanted.map((w, i) => ({ id: w.s.id, route: broker.open({ connectorId: w.s.id, upstream: w.upstream, secret: secrets[i]!, tools: w.s.tools }) }));
  return {
    urls: new Map(opened.map((r) => [r.id, r.route.url])),
    port: broker.port,
    close() {
      for (const r of opened) r.route.close();
    },
  };
}
