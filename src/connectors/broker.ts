import { randomBytes, timingSafeEqual } from "node:crypto";
import { createHiddenValues } from "./hidden-values.js";
import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type AddressInfo, type LookupFunction } from "node:net";
import { blockedAddress } from "../engine/egress.js";
import { createHash } from "node:crypto";
import { pipeline, Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { hideValueSource, makeRedactor, redactStream, type Redactor } from "../credentials/redact.js";
import { accessOf, answerDigest, callAnswers, safeToolName, type BrokerCall, type ConnectorCallSink } from "./calls.js";
import { readConnectorSecret } from "./credentials.js";
import { closeRunPluginEndpoint } from "./plugin-endpoint.js";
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
  /** The connector's secret; empty for a connector without a credential (then no authorization header is added). */
  secret: string;
  /** The tool parts (after `<id>/`) a call may name: the approved tools of the connector that the step was granted. */
  tools: readonly string[];
  /** Called once for each `tools/call` message in a POST, when its answer is over (#1742). Never given the answer, only its size and hash. */
  onCall?: (c: BrokerCall) => void;
  /**
   * The upstream may be reached only at a public address (#2126): a host name that resolves to a loopback, private or host
   * address, and an IP literal of that kind, are refused. Set for the routes of a run container's session.
   */
  publicOnly?: boolean;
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

/**
 * The run tokens and route ids this process made: hidden in every log, record and answer. Values of open brokers and routes
 * are kept until they close, however many there are; only the retired (closed) ones are limited to the newest KEEP_HIDDEN (#1855).
 */
const hiddenValues = createHiddenValues(KEEP_HIDDEN);
function hide(value: string): void {
  hiddenValues.hide(value);
  hideValueSource("connector-broker", hiddenValues.values);
}
function retire(value: string): void {
  hiddenValues.retire(value);
  hideValueSource("connector-broker", hiddenValues.values);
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

/**
 * The `tools/call` messages of a JSON-RPC body (one message or a batch): the name of each, as a record may hold it (`?` for a
 * name that fails the check), and the id of the first one that names a tool outside `allowed` (undefined when all are fine).
 */
function callsOf(body: unknown, allowed: ReadonlySet<string>): { calls: CallRef[]; refused?: { id: unknown } } {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  const calls: CallRef[] = [];
  let refused: { id: unknown } | undefined;
  for (const m of messages) {
    if (typeof m !== "object" || m === null || (m as { method?: unknown }).method !== "tools/call") continue;
    const params = (m as { params?: unknown }).params;
    const name = typeof params === "object" && params !== null ? (params as { name?: unknown }).name : undefined;
    const id = (m as { id?: unknown }).id ?? null;
    calls.push({ tool: safeToolName(name), id });
    if (!refused && (typeof name !== "string" || !allowed.has(name))) refused = { id };
  }
  return { calls, ...(refused ? { refused } : {}) };
}

/** The most of one `tools/call` answer that is kept to read its outcome. A bigger one is not read: its calls are `error`. */
export const RESULT_READ_BYTES = 8 * 1024 * 1024;

/**
 * Passes the bytes through and hashes them: the answer as the agent receives it. With `keep`, it also keeps the bytes (up to
 * `keep`) so the reply can be read; `text()` is undefined when they were not kept.
 */
function digestTap(keep = 0): Transform & {
  /** The whole answer: always with its hash, also an empty one. */
  whole(): { answerBytes: number; answerSha256: string };
  /** A cut-off answer: the bytes sent, with a hash only when some were sent. */
  partial(): { answerBytes: number; answerSha256?: string };
  text(): string | undefined;
} {
  const hash = createHash("sha256");
  let bytes = 0;
  let kept: Buffer[] | undefined = keep > 0 ? [] : undefined;
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      if (kept) {
        if (bytes > keep) kept = undefined;
        else kept.push(chunk);
      }
      cb(null, chunk);
    },
  });
  return Object.assign(t, {
    whole: () => ({ answerBytes: bytes, answerSha256: hash.copy().digest("hex") }),
    partial: () => (bytes ? { answerBytes: bytes, answerSha256: hash.copy().digest("hex") } : { answerBytes: 0 }),
    text: () => (kept ? Buffer.concat(kept).toString("utf8") : undefined),
  });
}

/** One `tools/call` of a POST: its tool as a record may hold it, and its request id. */
interface CallRef {
  tool: string;
  id: unknown;
}

/** The outcome and answer of one call, as the broker records them. */
type CallOutcome = Pick<BrokerCall, "outcome" | "answerBytes" | "answerSha256">;

/** The addresses of a host name, as the system resolver gives them. */
const resolveAll = async (host: string): Promise<string[]> => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * A `lookup` for `http.request` that answers only public addresses (#2126): an empty answer, or any blocked address among
 * them, is an error with the code `EADDRBLOCKED`. The connection then uses only the addresses that were checked.
 */
export function publicLookup(resolve: (host: string) => Promise<string[]> = resolveAll): LookupFunction {
  return (host, options, callback) => {
    resolve(host).then(
      (addresses) => {
        if (addresses.length === 0 || addresses.some(blockedAddress)) {
          callback(Object.assign(new Error("the address is not public"), { code: "EADDRBLOCKED" }), "", 4);
          return;
        }
        const list = addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
        if (options.all) (callback as unknown as (e: null, a: typeof list) => void)(null, list);
        else callback(null, list[0]!.address, list[0]!.family);
      },
      (e: unknown) => callback(e instanceof Error ? Object.assign(e, { code: code(e) }) : new Error("lookup failed"), "", 4),
    );
  };
}

export function startConnectorBroker(o: { log: (m: string) => void; maxBodyBytes?: number; idleMs?: number; onIncoming?: () => void; /** Only tests give another resolver. */ lookup?: (host: string) => Promise<string[]> }): Promise<ConnectorBroker> {
  const maxBody = o.maxBodyBytes ?? MAX_BODY_BYTES;
  const idleMs = o.idleMs ?? IDLE_MS;
  const token = randomBytes(32).toString("base64url");
  const routes = new Map<string, RouteState>();

  /**
   * Tells the route about each call of one POST, once: `answer(i)` gives the outcome of call `i`. A failing callback never
   * reaches the request.
   */
  const reporter = (route: BrokerRoute, calls: readonly CallRef[]) => {
    const startedAt = Date.now();
    let done = false;
    return (answer: (i: number) => CallOutcome): void => {
      if (done || !calls.length || !route.onCall) return;
      done = true;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const onCall = route.onCall;
      calls.forEach((c, i) => {
        try {
          onCall({ connector: route.connectorId, tool: c.tool, startedAt: new Date(startedAt).toISOString(), durationMs, ...answer(i) });
        } catch {
          // a record that cannot be made never stops the call
        }
      });
    };
  };

  const forward = (state: RouteState, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer | undefined, calls: readonly CallRef[] = []): void => {
    // the route may have closed while the body was arriving: nothing is sent upstream then
    if (state.closed) return reply(res, 404);
    const { route, redactor } = state;
    const report = reporter(route, calls);
    const headers: Record<string, string> = {};
    for (const name of REQUEST_HEADERS) {
      const v = req.headers[name];
      if (typeof v === "string") headers[name] = v;
    }
    if (route.secret) headers.authorization = `Bearer ${route.secret}`;
    if (body) headers["content-length"] = String(body.length);
    const target = new URL(route.upstream);
    const lib = target.protocol === "https:" ? https : http;
    let entry: Inflight | undefined;
    let answerTap: ReturnType<typeof digestTap> | undefined;
    const forget = (): void => void (entry && state.inflight.delete(entry));
    const failedUpstream = (e: unknown): void => {
      o.log(`connectors: the upstream of ${route.connectorId} failed (${code(e)})`);
      // the generated answer reached the agent only when its connection is still there; a cut-off stream is reported by its pipeline
      if (!res.headersSent) report(() => ({ outcome: "failed", ...(res.destroyed ? { answerBytes: 0 } : answerDigest("connector unreachable")) }));
      reply(res, 502, "connector unreachable");
      forget();
    };
    // a run container's route never reaches a loopback, private or host address (#2126); a host name is checked after its lookup
    const literal = target.hostname.startsWith("[") ? target.hostname.slice(1, -1) : target.hostname;
    if (route.publicOnly && isIP(literal) !== 0 && blockedAddress(literal)) {
      failedUpstream(Object.assign(new Error("the address is not public"), { code: "EADDRBLOCKED" }));
      return;
    }
    const up = lib.request(target, { method: req.method, headers, timeout: idleMs, // no pooled connection: a socket opened earlier to the same host name skips the lookup, so a public-only call uses its own, checked connection
    ...(route.publicOnly ? { lookup: publicLookup(o.lookup), agent: false } : {}) }, (ur) => {
      const out: Record<string, string> = {};
      for (const name of RESPONSE_HEADERS) {
        const v = ur.headers[name];
        // a header that echoes the secret or the run token does not reach the agent
        if (typeof v === "string" && !redactor.find(v).length) out[name] = v;
      }
      const status = ur.statusCode ?? 502;
      res.writeHead(status, out);
      const tap = (answerTap = digestTap(calls.length ? RESULT_READ_BYTES : 0));
      pipeline(ur, redactingTransform(redactor), tap, res, (err) => {
        if (err) {
          // cut off: the bytes already sent are the answer the agent got
          const partial = tap.partial();
          report(() => ({ outcome: "failed", ...partial }));
          res.destroy();
          up.destroy();
        } else if (calls.length) {
          // the outcome comes from the reply itself, not from the HTTP status alone (JSON-RPC errors come with 200)
          const contentType = typeof ur.headers["content-type"] === "string" ? ur.headers["content-type"] : undefined;
          const answers = callAnswers({ status, text: tap.text(), contentType, ids: calls.map((c) => c.id), whole: tap.whole() });
          report((i) => answers[i]!);
        }
        forget();
      });
    });
    entry = { up, res };
    state.inflight.add(entry);
    up.on("timeout", () => up.destroy(Object.assign(new Error("idle"), { code: "ETIMEDOUT" })));
    up.on("error", failedUpstream);
    // the agent went away: stop the upstream work
    res.on("close", () => {
      // the session ended or the agent left before the answer was whole: what was sent is the answer
      if (!res.writableFinished) {
        const partial = answerTap ? answerTap.partial() : { answerBytes: 0 };
        report(() => ({ outcome: "failed", ...partial }));
      }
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
      const found = callsOf(json, new Set(state.route.tools));
      if (found.refused) {
        o.log(`connectors: the broker refused a tool the step was not granted (${state.route.connectorId})`);
        const answer = JSON.stringify({ jsonrpc: "2.0", id: found.refused.id, error: { code: -32602, message: "this tool is not granted to the step" } });
        // every call of a refused batch was attempted, so each one is recorded as refused; the answer is the 403 body
        const digest = answerDigest(answer);
        reporter(state.route, found.calls)(() => ({ outcome: "refused", ...digest }));
        return reply(res, 403, answer, "application/json");
      }
      forward(state, req, res, body, found.calls);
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
    retire(state.id);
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
      hide(token); // only once listening: a failed start leaves nothing active
      resolve({
        port,
        open(route) {
          const id = randomBytes(16).toString("base64url");
          hide(id);
          const state: RouteState = { id, route, redactor: makeRedactor([route.secret, token, id].filter((v) => v !== "")), inflight: new Set(), incoming: new Map(), closed: false };
          routes.set(id, state);
          return { url: `http://127.0.0.1:${port}/${token}/${id}`, close: () => closeRoute(state) };
        },
        close() {
          for (const s of [...routes.values()]) closeRoute(s);
          retire(token);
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
  await closeRunPluginEndpoint(runId); // also aborts the plugin calls in flight (#1942)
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
  /** The broker address of each granted `http` connector, by connector id. */
  urls: ReadonlyMap<string, string>;
  /** The broker's port; absent when the session has no granted `http` connector. */
  port?: number;
  close(): void;
}

/**
 * Opens one route for each granted `http` connector, with a credential or without (#1742: the broker sees every call, and
 * `onCall` records it). Reads the secrets first, so a missing or locked one stops the step before the broker starts. A route
 * without a credential holds no secret. A step with no granted `http` connector gets an empty map and no broker.
 */
export async function openSessionRoutes(o: {
  runId: string;
  servers: readonly ConnectorServer[];
  approved: readonly Connector[];
  log: (m: string) => void;
  /** The plugin endpoint address of each granted plugin connector (#1942). */
  pluginUpstreams?: ReadonlyMap<string, string>;
  /** Each call the broker carried, with its access and `source: "broker"`. */
  onCall?: ConnectorCallSink;
  /** The session is a run container's: an `http` upstream must resolve to a public address (#2126). Plugin routes are not limited by it. */
  publicOnly?: boolean;
}): Promise<SessionRoutes | { refused: string; busy?: true }> {
  const wanted = o.servers.flatMap((s) => {
    const c = o.approved.find((a) => a.id === s.id);
    const upstream = c?.transport.type === "http" ? c.transport.url : c?.transport.type === "plugin" ? o.pluginUpstreams?.get(s.id) : undefined;
    return c && upstream ? [{ s, name: c.credential, upstream }] : [];
  });
  if (!wanted.length) return { urls: new Map(), close: () => undefined };
  const secrets: string[] = [];
  for (const w of wanted) {
    if (w.name === undefined) {
      secrets.push("");
      continue;
    }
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
  const sink = o.onCall;
  const opened = wanted.map((w, i) => ({
    id: w.s.id,
    route: broker.open({
      connectorId: w.s.id,
      upstream: w.upstream,
      secret: secrets[i]!,
      tools: w.s.tools,
      ...(o.publicOnly && o.approved.find((a) => a.id === w.s.id)?.transport.type === "http" ? { publicOnly: true } : {}),
      ...(sink ? { onCall: (c: BrokerCall) => sink({ ...c, access: accessOf(o.approved, w.s.id, c.tool), source: "broker" }) } : {}),
    }),
  }));
  return {
    urls: new Map(opened.map((r) => [r.id, r.route.url])),
    port: broker.port,
    close() {
      for (const r of opened) r.route.close();
    },
  };
}
