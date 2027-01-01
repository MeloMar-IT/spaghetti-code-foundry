// The connector relay of a run container (#2126). Plain JavaScript, Node built-ins only: it runs inside the container, started by
// `step-runner.mjs` for one step that loads connectors, from the read-only tools mount.
//
// The agent's MCP address is `http://127.0.0.1:<port>/<path>/<connector id>`. The relay holds no secret, no broker token and no address
// of the server. It writes each call as a file `<rid>.json` into `<resultsDir>/connector-<dir>/`, and waits for the server's answer file
// `<rid>.json` in `<requestsDir>/connector-<dir>/` (the container can only read that folder). It then writes `<rid>.done`, so the server
// removes the answer. The bridge on the server (src/connectors/container-bridge.ts) checks the grant by sending the call to the run's broker.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

/** A copy of CONNECTOR_ID_RE in src/workspaces/list.ts (a test compares them). */
export const CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const DIR_RE = /^[0-9a-f]{32}$/;
const PATH_RE = /^[A-Za-z0-9_-]{16,64}$/;
const HEADER_VALUE_RE = /^[\x20-\x7e]{0,1024}$/;
const REQUEST_HEADERS = Object.freeze(["content-type", "accept", "mcp-session-id", "mcp-protocol-version"]);
const RESPONSE_HEADERS = Object.freeze(["content-type", "mcp-session-id", "cache-control"]);
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The most of an answer file the relay reads: 32 MiB of body as base64, and its envelope. */
const MAX_ANSWER_FILE_BYTES = 48 * 1024 * 1024;
const MAX_CONNECTORS = 32;

/** Checks the relay spec of a step request: exactly `{ dir, port, path, connectors }`. */
export function validateRelaySpec(x) {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return { ok: false, error: "the connector relay is not valid" };
  const keys = Object.keys(x).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const same = keys.length === 4 && keys.join(",") === "connectors,dir,path,port";
  const ids = x.connectors;
  const good =
    same &&
    typeof x.dir === "string" &&
    DIR_RE.test(x.dir) &&
    typeof x.path === "string" &&
    PATH_RE.test(x.path) &&
    Number.isInteger(x.port) &&
    x.port >= 1024 &&
    x.port <= 65535 &&
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= MAX_CONNECTORS &&
    ids.every((id) => typeof id === "string" && CONNECTOR_ID_RE.test(id)) &&
    new Set(ids).size === ids.length;
  if (!good) return { ok: false, error: "the connector relay is not valid" };
  return { ok: true, spec: { dir: x.dir, port: x.port, path: x.path, connectors: [...ids] } };
}

/** A plain file of at most `max` bytes, or undefined (not there, a link, too big, not a file). Never follows a link. */
function readPlainFile(file, max) {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > max) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev || fst.size > max) return undefined;
      const buf = Buffer.alloc(fst.size);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (n <= 0) break;
        got += n;
      }
      return buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The answer file of the server, checked: `{ status, headers, body }` or undefined. */
export function checkAnswer(buf, rid) {
  let a;
  try {
    a = JSON.parse(buf.toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof a !== "object" || a === null || Array.isArray(a) || a.v !== 1 || a.id !== rid) return undefined;
  if (!Number.isInteger(a.status) || a.status < 200 || a.status > 599) return undefined;
  // a 204 or 304 answer has no body (a session deletion is a 204): it is passed on without one
  const bodyless = a.status === 204 || a.status === 304;
  if (typeof a.headers !== "object" || a.headers === null || Array.isArray(a.headers) || typeof a.body !== "string") return undefined;
  if (bodyless && a.body !== "") return undefined;
  const headers = {};
  for (const name of RESPONSE_HEADERS) {
    const v = a.headers[name];
    if (typeof v === "string" && HEADER_VALUE_RE.test(v)) headers[name] = v;
  }
  return { status: a.status, headers, body: Buffer.from(a.body, "base64"), bodyless };
}

/**
 * Starts the relay of one step. Resolves when it listens: `{ port, close() }`. Rejects when the port is taken or the folder exists.
 * `close()` stops the server and the calls waiting, and removes the relay's folder; it never throws.
 */
export function startConnectorRelay(o) {
  const { requestsDir, resultsDir, spec } = o;
  const pollMs = o.pollMs ?? 50;
  const waitMs = o.waitMs ?? 7 * 60_000;
  const maxBody = o.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxPending = o.maxPending ?? 16;
  const outDir = join(resultsDir, `connector-${spec.dir}`);
  const inDir = join(requestsDir, `connector-${spec.dir}`);
  const allowed = new Set(spec.connectors);
  // the folder is ours alone: a folder that exists was made by someone else
  mkdirSync(outDir, { mode: 0o700 });
  const waiting = new Set();

  const reply = (res, status, text = "") => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, text ? { "content-type": "text/plain", "content-length": Buffer.byteLength(text) } : { "content-length": 0 });
    res.end(text);
  };

  const handle = (req, res) => {
    const url = req.url ?? "";
    const parts = url.split("/");
    if (url.includes("?") || parts.length !== 3 || parts[0] !== "" || parts[1] !== spec.path || !allowed.has(parts[2] ?? "")) return reply(res, 404);
    const connector = parts[2];
    if (req.method !== "POST" && req.method !== "DELETE") return reply(res, 405);
    if (waiting.size >= maxPending) return reply(res, 503);
    const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
    const tooBig = () => {
      res.writeHead(413, { connection: "close", "content-length": 0 });
      res.end(() => req.destroy());
    };
    if (declared > maxBody) return tooBig();
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (c) => {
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
      if (waiting.size >= maxPending) return reply(res, 503);
      const rid = randomBytes(8).toString("hex");
      const headers = {};
      for (const name of REQUEST_HEADERS) {
        const v = req.headers[name];
        if (typeof v === "string" && HEADER_VALUE_RE.test(v)) headers[name] = v;
      }
      const envelope = { v: 1, id: rid, connector, method: req.method, headers, body: Buffer.concat(chunks).toString("base64") };
      try {
        writeAtomic(join(outDir, `${rid}.json`), JSON.stringify(envelope));
      } catch {
        return reply(res, 502, "the call could not be handed over");
      }
      let timer;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        waiting.delete(finish);
        res.off("close", onClose);
        try {
          writeAtomic(join(outDir, `${rid}.done`), "{}");
        } catch {
          // the server removes what it handled when the step ends
        }
      };
      const onClose = () => finish();
      res.on("close", onClose);
      waiting.add(finish);
      const until = Date.now() + waitMs;
      const look = () => {
        if (finished) return;
        const buf = readPlainFile(join(inDir, `${rid}.json`), MAX_ANSWER_FILE_BYTES);
        if (buf) {
          const answer = checkAnswer(buf, rid);
          finish();
          if (!answer) return reply(res, 502, "the answer is not valid");
          if (answer.bodyless) {
            res.writeHead(answer.status, answer.headers);
            res.end();
            return;
          }
          res.writeHead(answer.status, { ...answer.headers, "content-length": answer.body.length });
          res.end(answer.body);
          return;
        }
        if (Date.now() >= until) {
          finish();
          return reply(res, 504, "no answer in time");
        }
        timer = setTimeout(look, pollMs);
      };
      timer = setTimeout(look, pollMs);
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
  const remove = () => rmSync(outDir, { recursive: true, force: true });
  return new Promise((resolve, reject) => {
    server.once("error", (e) => {
      remove();
      reject(e);
    });
    server.listen(spec.port, "127.0.0.1", () => {
      server.on("error", () => {});
      resolve({
        port: spec.port,
        close() {
          for (const finish of [...waiting]) finish();
          return new Promise((done) => {
            server.close(() => {
              try {
                remove();
              } catch {
                // nothing more can be done
              }
              done();
            });
            server.closeAllConnections();
          });
        },
      });
    });
  });
}
