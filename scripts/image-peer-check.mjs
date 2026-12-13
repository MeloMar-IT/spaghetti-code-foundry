// Release image smoke test: a peer that is not the gateway must be refused (#1416).
// Usage: node image-peer-check.mjs <IPv4 address of the server> [port, default 4777]
// Sends GET /api/session with `Host: localhost:<port>` and expects 403 with "HTTPS required".
// Exit code: 0 refused as expected, 1 any other answer, 2 bad arguments, no answer, or the deadline passed.
import { get } from "node:http";
import { isIPv4 } from "node:net";
import { fileURLToPath } from "node:url";

export const TIMEOUT_MS = 10_000;
export const MAX_BODY = 64 * 1024;
const DEFAULT_PORT = 4777;

/** The command line to `{ address, port }`, or undefined when it is not valid. */
export function peerArgs(argv) {
  const address = argv[0];
  if (typeof address !== "string" || !isIPv4(address)) return undefined;
  const arg = argv[1];
  if (arg === undefined) return { address, port: DEFAULT_PORT };
  const port = Number.parseInt(arg, 10);
  if (String(port) !== arg || port < 1 || port > 65535) return undefined;
  return { address, port };
}

/** What the answer means: code 0 only for 403 "HTTPS required". */
export function peerVerdict(status, body) {
  if (status === 403 && String(body).includes("HTTPS required")) return { code: 0, message: "refused with HTTPS required, as expected" };
  return { code: 1, message: `expected 403 with "HTTPS required", got status ${status}: ${String(body).slice(0, 200)}` };
}

/** One GET with an overall deadline. Resolves `{ status, body }`; rejects once, after it destroys the request and response. */
export function httpRequest(address, port, deps = {}) {
  const doGet = deps.get ?? get;
  const setT = deps.setTimeout ?? setTimeout;
  const clearT = deps.clearTimeout ?? clearTimeout;
  const deadline = deps.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let res;
    let req;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearT(timer);
      if (error) {
        res?.destroy();
        req?.destroy();
        reject(error);
      } else resolve(value);
    };
    timer = setT(() => finish(new Error(`no complete answer within ${deadline / 1000} s`)), deadline);
    req = doGet({ host: address, port, path: "/api/session", headers: { host: `localhost:${port}` } }, (r) => {
      res = r;
      const chunks = [];
      let size = 0;
      r.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          finish(new Error("answer is too long"));
          return;
        }
        chunks.push(c);
      });
      r.on("end", () => finish(undefined, { status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      r.on("error", (e) => finish(e));
      r.on("close", () => finish(new Error("connection closed before the end of the answer")));
    });
    req.on("error", (e) => finish(e));
  });
}

/** Runs the check. `o` holds argv, request (default: httpRequest), out and err. Returns the exit code. */
export async function main(o) {
  const args = peerArgs(o.argv);
  if (!args) {
    o.err("bad arguments: usage: image-peer-check.mjs <IPv4 address> [port]\n");
    return 2;
  }
  let answer;
  try {
    answer = await (o.request ?? httpRequest)(args.address, args.port);
  } catch (e) {
    o.err(`no answer from ${args.address}:${args.port}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const v = peerVerdict(answer.status, answer.body);
  (v.code === 0 ? o.out : o.err)(`${args.address}:${args.port}: ${v.message}\n`);
  return v.code;
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await main({
    argv: process.argv.slice(2),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}
