import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BLOCKED, hideValueSource, liveRedactor, type Redactor } from "../credentials/redact.js";
import { pluginHostLookup } from "../plugins/needs.js";
import { pluginConnectorFor, type PluginConnector } from "./plugin-contract.js";
import type { Connector } from "./schema.js";
import type { ConnectorServer } from "./session.js";

/**
 * The plugin endpoint (#1942): one small HTTP server per run, on 127.0.0.1, that speaks MCP JSON-RPC for the plugin connectors a
 * step was granted and calls `PluginConnector.call()`. The run's connector broker forwards to it, so grants, refusals, the run log
 * and the evidence work as for an `http` connector. Plugin answers are untrusted data: redacted field by field, with the live
 * secret redactor, before they leave. Plugin code runs in this process: the limits here guard the Foundry against a slow or
 * misbehaving plugin, not against a malicious one.
 */

export const MAX_ENDPOINT_BODY_BYTES = 1024 * 1024;
export const CALL_TIMEOUT_MS = 60_000;
export const MAX_ANSWER_CHARS = 1_000_000;
export const MAX_INFLIGHT_CALLS = 4;
const MAX_ERROR_CHARS = 300;
const MAX_ERROR_READ = 10_000;
const KEEP_HIDDEN = 2000;
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const BLOCKED_MESSAGE = "the stored credentials cannot be read, so the answer cannot be shown";

export interface PluginEndpointRoute {
  connectorId: string;
  connector: PluginConnector;
  /** The tool parts (after `<id>/`) the step was granted. */
  tools: readonly string[];
}

export interface PluginEndpoint {
  readonly port: number;
  open(route: PluginEndpointRoute): { url: string; close(): void };
  close(): Promise<void>;
}

interface RouteState {
  id: string;
  route: PluginEndpointRoute;
  /** Invocations that have not settled: a slot is held until the plugin itself is done, whatever the HTTP answer did. */
  inflight: number;
  controllers: Set<AbortController>;
  incoming: Map<http.IncomingMessage, http.ServerResponse>;
  closed: boolean;
}

const hidden = new Set<string>();
function hide(value: string): void {
  hidden.add(value);
  const oldest = hidden.values().next();
  if (hidden.size > KEEP_HIDDEN && !oldest.done) hidden.delete(oldest.value);
  hideValueSource("connector-plugin-endpoint", () => hidden);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Freezes a parsed JSON value with a stack, not recursion: a deeply nested body below the size limit cannot overflow the call stack. */
function deepFreeze<T>(v: T): T {
  const todo: unknown[] = [v];
  while (todo.length > 0) {
    const x = todo.pop();
    if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
      Object.freeze(x);
      for (const k of Object.keys(x)) todo.push((x as Record<string, unknown>)[k]);
    }
  }
  return v;
}

const errorCode = (e: unknown): string => {
  const c = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "";
  return /^[A-Z0-9_]{1,40}$/.test(c) ? c : "error";
};

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

type Id = string | number | null;
interface Answer {
  status: number;
  body: string;
}
const rpcError = (id: Id, code: number, message: string, status = 200): Answer => ({ status, body: JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) });
const rpcResult = (id: Id, result: unknown): Answer => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id, result }) });
const toolResult = (id: Id, text: string, isError = false): Answer => rpcResult(id, { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

const send = (res: http.ServerResponse, a: Answer, extra: Record<string, string> = {}): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(a.status, { ...extra, ...(a.body ? { "content-type": "application/json" } : {}), "content-length": Buffer.byteLength(a.body) });
  res.end(a.body);
};

/** What the agent gets for what the plugin returned: the text redacted whole, before any cut. */
function answerOf(id: Id, answer: unknown, r: Redactor): Answer {
  if (r === BLOCKED) return rpcError(id, -32603, BLOCKED_MESSAGE);
  if (typeof answer !== "string") return toolResult(id, "the connector gave no text", true);
  if (answer.length > MAX_ANSWER_CHARS) return toolResult(id, "the answer is too large", true);
  return toolResult(id, r.redact(answer));
}

/** What the agent gets for a thrown error: the message redacted whole, then its first line, cut and cleaned. */
function failureOf(id: Id, e: unknown, r: Redactor): Answer {
  if (r === BLOCKED) return rpcError(id, -32603, BLOCKED_MESSAGE);
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const first = (r.redact(String(raw).slice(0, MAX_ERROR_READ)).split("\n")[0] ?? "").slice(0, MAX_ERROR_CHARS).replaceAll(CONTROL_RE, " ").trim();
  return toolResult(id, first || "the connector failed", true);
}

export function startPluginEndpoint(o: { log: (m: string) => void; maxBodyBytes?: number; callTimeoutMs?: number; redactor?: () => Redactor }): Promise<PluginEndpoint> {
  const maxBody = o.maxBodyBytes ?? MAX_ENDPOINT_BODY_BYTES;
  const timeoutMs = o.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const redactor = o.redactor ?? liveRedactor;
  const token = randomBytes(32).toString("base64url");
  hide(token);
  const routes = new Map<string, RouteState>();

  /** One `tools/call`. The HTTP answer is sent once: by the plugin, the timeout, or never when the client left. */
  const call = (state: RouteState, id: Id, name: string, args: Readonly<Record<string, unknown>>, res: http.ServerResponse): void => {
    if (state.inflight >= MAX_INFLIGHT_CALLS) return send(res, toolResult(id, "too many calls at once", true));
    const ac = new AbortController();
    state.controllers.add(ac);
    state.inflight++;
    let answered = false;
    let timer: NodeJS.Timeout | undefined;
    const onClose = (): void => {
      answered = true;
      clearTimeout(timer);
      ac.abort();
    };
    const settle = (make: () => Answer): void => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      res.off("close", onClose);
      send(res, make());
    };
    timer = setTimeout(() => {
      ac.abort();
      settle(() => toolResult(id, "the connector did not answer in time", true));
    }, timeoutMs);
    res.once("close", onClose);
    const failed = (e: unknown): void => {
      o.log(`connectors: plugin connector ${state.route.connectorId} failed (${errorCode(e)})`);
      settle(() => failureOf(id, e, redactor()));
    };
    Promise.resolve()
      .then(() => state.route.connector.call(name, args, ac.signal))
      .then(
        (answer) => settle(() => answerOf(id, answer, redactor())),
        (e: unknown) => failed(e),
      )
      .catch((e: unknown) => failed(e))
      .finally(() => {
        state.inflight--;
        state.controllers.delete(ac);
      })
      .catch(() => undefined);
  };

  const dispatch = (state: RouteState, msg: unknown, res: http.ServerResponse): void => {
    if (Array.isArray(msg)) return send(res, rpcError(null, -32600, "batches are not supported", 400));
    if (!isRecord(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return send(res, rpcError(null, -32600, "not a JSON-RPC request", 400));
    if (!("id" in msg)) return send(res, { status: 202, body: "" }); // a notification
    const id = msg.id;
    if (id !== null && typeof id !== "string" && typeof id !== "number") return send(res, rpcError(null, -32600, "the id must be a string, a number or null", 400));
    const params = isRecord(msg.params) ? msg.params : {};
    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return send(res, rpcResult(id, { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "scf-plugin-connector", version: "1" } }));
      }
      case "ping":
        return send(res, rpcResult(id, {}));
      case "tools/list": {
        const granted = new Set(state.route.tools);
        const tools = state.route.connector.tools.filter((t) => granted.has(t.name)).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema ?? { type: "object" } }));
        return send(res, rpcResult(id, { tools }));
      }
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string" || !state.route.tools.includes(name)) return send(res, rpcError(id, -32602, "this tool is not granted to the step"));
        if (params.arguments !== undefined && !isRecord(params.arguments)) return send(res, rpcError(id, -32602, "the arguments must be an object"));
        return call(state, id, name, deepFreeze(params.arguments ?? {}), res);
      }
      default:
        return send(res, rpcError(id, -32601, "method not found"));
    }
  };

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const url = req.url ?? "";
    const parts = url.split("/");
    const state = !url.includes("?") && parts.length === 3 && parts[0] === "" && same(parts[1] ?? "", token) ? routes.get(parts[2] ?? "") : undefined;
    if (!state) return send(res, { status: 404, body: "" });
    if (req.method !== "POST") {
      req.resume();
      return send(res, { status: 405, body: "" }, { allow: "POST" });
    }
    state.incoming.set(req, res);
    res.on("close", () => state.incoming.delete(req));
    const tooBig = (): void => {
      res.writeHead(413, { connection: "close", "content-length": 0 });
      res.end(() => req.destroy());
    };
    if (Number.parseInt(req.headers["content-length"] ?? "", 10) > maxBody) return tooBig();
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
      if (over || state.closed) return;
      let json: unknown;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(res, rpcError(null, -32700, "the body is not JSON", 400));
      }
      try {
        dispatch(state, json, res);
      } catch {
        // this callback is not under the server's catch: a failure here must never reach the process
        send(res, rpcError(null, -32603, "internal error", 500));
      }
    });
  };

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      send(res, { status: 500, body: "" });
    }
  });
  server.on("clientError", (_e, socket) => socket.destroy());

  const closeRoute = (state: RouteState): void => {
    state.closed = true;
    routes.delete(state.id);
    for (const ac of state.controllers) ac.abort();
    for (const [req, res] of state.incoming) {
      req.destroy();
      res.destroy();
    }
    state.incoming.clear();
  };

  return new Promise<PluginEndpoint>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      server.on("error", (e) => o.log(`connectors: the plugin endpoint failed (${errorCode(e)})`));
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        open(route) {
          const id = randomBytes(16).toString("base64url");
          hide(id);
          const state: RouteState = { id, route, inflight: 0, controllers: new Set(), incoming: new Map(), closed: false };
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

// ---- one endpoint per run ---------------------------------------------------------------------------------

const endpoints = new Map<string, Promise<PluginEndpoint>>();

/** The plugin endpoint of a run: started by the first call, shared by every step of the run. */
export function runPluginEndpoint(runId: string, log: (m: string) => void): Promise<PluginEndpoint> {
  let e = endpoints.get(runId);
  if (!e) {
    e = startPluginEndpoint({ log });
    endpoints.set(runId, e);
    // a failed start is not kept: the next try starts again
    void e.catch(() => void (endpoints.get(runId) === e && endpoints.delete(runId)));
  }
  return e;
}

/** Closes the plugin endpoint of a run, if there is one: every call in flight is aborted. Never throws. */
export async function closeRunPluginEndpoint(runId: string): Promise<void> {
  const e = endpoints.get(runId);
  if (!e) return;
  endpoints.delete(runId);
  try {
    await (await e).close();
  } catch {
    // an endpoint that did not start has nothing to close
  }
}

const shown = (ids: readonly string[]): string => `${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ` (+${ids.length - 10} more)` : ""}`;

/**
 * Opens one route on the run's endpoint for each granted plugin connector, and gives the address of each (for the broker to
 * forward to). A connector whose plugin is not loaded, or is shared by two plugins, refuses the step. No plugin connector: an
 * empty map, and nothing is started.
 */
export async function openPluginUpstreams(o: {
  runId: string;
  servers: readonly ConnectorServer[];
  approved: readonly Connector[];
  log: (m: string) => void;
}): Promise<{ upstreams: ReadonlyMap<string, string>; close(): void } | { refused: string }> {
  const wanted: { s: ConnectorServer; connector: PluginConnector }[] = [];
  const missing: string[] = [];
  for (const s of o.servers) {
    const c = o.approved.find((a) => a.id === s.id);
    if (!c || c.transport.type !== "plugin") continue;
    const connector = pluginConnectorFor(c);
    if (connector && pluginHostLookup(c.transport.plugin).kind === "ok") wanted.push({ s, connector });
    else missing.push(s.id);
  }
  if (missing.length) return { refused: `connectors: ${shown(missing)} is supplied by a plugin that is not loaded [connector-plugin]` };
  if (!wanted.length) return { upstreams: new Map(), close: () => undefined };
  let endpoint: PluginEndpoint;
  try {
    endpoint = await runPluginEndpoint(o.runId, o.log);
  } catch (e) {
    o.log(`connectors: the plugin endpoint could not start (${errorCode(e)})`);
    return { refused: "connectors: the plugin endpoint could not start [connector-plugin]" };
  }
  const opened = wanted.map((w) => ({ id: w.s.id, route: endpoint.open({ connectorId: w.s.id, connector: w.connector, tools: w.s.tools }) }));
  return {
    upstreams: new Map(opened.map((r) => [r.id, r.route.url])),
    close() {
      for (const r of opened) r.route.close();
    },
  };
}
