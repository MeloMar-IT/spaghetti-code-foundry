#!/usr/bin/env node
// The egress proxy of a run container (#1468). Plain JavaScript, Node built-ins only: it starts in a container of its own from the
// read-only tools mount, on the run's internal network and on the install's egress network.
//
//   egress-proxy.mjs serve <port> [host ...]
//
// It works like `startEgress` in src/engine/egress.ts (a table test keeps the two equal): it answers CONNECT for listed `host:port`
// entries only (a missing port means 443), resolves the name itself, refuses every address that is not public (the Docker host, the
// gateway, the LAN, loopback, link-local) and connects to the address it checked. Anything that is not CONNECT gets 403.
// It prints `listening <port>` once its server listens (the container service waits for that line) and `refused <host:port>` once
// for each refused target (at most 50), to stdout, where `docker logs` shows it.
import { promises as dns } from "node:dns";
import { createServer } from "node:http";
import { connect as netConnect, isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_REFUSED = 50;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The same rules as `isEgressHost` in src/containers/requests.ts. */
export function isEgressHost(s) {
  if (typeof s !== "string" || s.length === 0 || s.length > 260) return false;
  const colon = s.indexOf(":");
  let name = colon < 0 ? s : s.slice(0, colon);
  if (colon >= 0) {
    const port = s.slice(colon + 1);
    if (!/^\d{1,5}$/.test(port)) return false;
    const n = Number.parseInt(port, 10);
    if (n < 1 || n > 65535) return false;
  }
  if (name.startsWith("*.")) name = name.slice(2);
  if (name.length === 0 || name.length > 253) return false;
  return name.split(".").every((l) => HOST_LABEL.test(l));
}

/** Splits `name[:port]` at the last colon when only digits follow it. */
function splitEntry(raw) {
  const text = raw.toLowerCase();
  const i = text.lastIndexOf(":");
  if (i >= 0 && /^\d+$/.test(text.slice(i + 1))) return { name: text.slice(0, i), port: Number(text.slice(i + 1)) };
  return { name: text, port: 443 };
}

/** Is `host:port` on the list? Lower case; `*.d` matches subdomains of `d` only; a missing port in an entry means 443. */
export function hostAllowed(allow, host, port) {
  const h = host.toLowerCase();
  return allow.some((raw) => {
    const { name, port: p } = splitEntry(raw);
    if (p !== port) return false;
    return name.startsWith("*.") ? h.length > name.length - 1 && h.endsWith(name.slice(1)) : h === name;
  });
}

function parseV4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const n = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  return n.every((x) => x >= 0 && x <= 255) ? n : undefined;
}

function blockedV4(n) {
  const [a, b] = n;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Eight 16-bit groups of an IPv6 address, or undefined. */
function parseV6(ip) {
  let s = ip.toLowerCase();
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  const dotted = /(?<!\d)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = parseV4(dotted[1]);
    if (!v4) return undefined;
    s = `${s.slice(0, dotted.index)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const side = (t) => (t === "" ? [] : t.split(":"));
  const head = side(halves[0]);
  const tail = halves.length === 2 ? side(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < (halves.length === 2 ? 1 : 0)) return undefined;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => Number.parseInt(g, 16));
}

/** Is this address one a step must not reach: loopback, private, link-local, CGNAT, multicast, unspecified, or an IPv6 form of those? An address that cannot be read is blocked. */
export function blockedAddress(ip) {
  const kind = isIP(ip);
  if (kind === 4) return blockedV4(parseV4(ip));
  if (kind !== 6) return true;
  const g = parseV6(ip);
  if (!g) return true;
  const v4 = (hi, lo) => blockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.slice(0, 5).every((x) => x === 0)) {
    if (g[5] === 0xffff) return v4(g[6], g[7]); // ::ffff:a.b.c.d
    if (g[5] === 0) return g[6] === 0 && g[7] <= 1 ? true : v4(g[6], g[7]); // ::, ::1 and ::a.b.c.d
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(g[6], g[7]); // NAT64
  if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

/** `["serve", "<port>", ...hosts]` to `{ port, allow }`. Throws on a bad port or host. */
export function parseServeArgs(argv) {
  const [mode, portText, ...hosts] = argv;
  if (mode !== "serve" || portText === undefined) throw new Error("usage: egress-proxy.mjs serve <port> [host ...]");
  if (!/^\d{1,5}$/.test(portText)) throw new Error("not a port");
  const port = Number.parseInt(portText, 10);
  if (port < 1 || port > 65535) throw new Error("not a port");
  for (const h of hosts) if (!isEgressHost(h)) throw new Error("not a valid host");
  return { port, allow: hosts };
}

const defaultLookup = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address);

/**
 * Starts the proxy. Resolves `{ port, refused(), close() }` once the server listens.
 * `lookup(host)` gives the addresses; `connect(port, address)` opens the upstream socket (both injectable for tests).
 */
export function startProxy(o) {
  const allow = o.allow ?? [];
  const lookup = o.lookup ?? defaultLookup;
  const connect = o.connect ?? ((port, address) => netConnect({ port, host: address }));
  const deadline = o.connectTimeoutMs ?? 15_000;
  const maxTunnels = o.maxTunnels ?? 64;
  const maxLookups = o.maxLookups ?? 16;
  const refusedSet = new Set();
  const refuse = (what) => {
    if (refusedSet.size >= MAX_REFUSED || refusedSet.has(what)) return;
    refusedSet.add(what);
    o.onRefused?.(what);
  };
  const sockets = new Set();
  const jobs = new Set();
  let lookups = 0;
  let closed = false;

  const server = createServer((_req, res) => {
    res.writeHead(403, { "content-type": "text/plain", connection: "close" });
    res.end("Only CONNECT to a listed host is allowed.\n");
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
  });
  server.on("clientError", (_e, s) => s.destroy());

  const reply = (s, line) => {
    if (s.destroyed) return;
    s.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
  };

  server.on("connect", (req, client, head) => {
    const m = /^(\[[0-9a-fA-F:.]+\]|[^:[\]\s/]+):(\d{1,5})$/.exec(req.url ?? "");
    const port = m ? Number(m[2]) : 0;
    if (!m || port < 1 || port > 65535) return reply(client, "400 Bad Request");
    const host = m[1].replace(/^\[|\]$/g, "").toLowerCase();
    if (closed || !hostAllowed(allow, host, port)) {
      refuse(`${host}:${port}`);
      return reply(client, "403 Forbidden");
    }
    if (jobs.size >= maxTunnels || lookups >= maxLookups) return reply(client, "503 Service Unavailable");

    let upstream;
    const job = {
      dead: false,
      destroy() {
        if (job.dead) return;
        job.dead = true;
        clearTimeout(timer);
        jobs.delete(job);
        client.destroy();
        upstream?.destroy();
      },
    };
    const timer = setTimeout(() => job.destroy(), deadline);
    timer.unref();
    jobs.add(job);
    client.on("close", () => job.destroy());
    client.on("error", () => job.destroy());

    lookups++;
    let counted = true;
    const uncount = () => {
      if (counted) {
        counted = false;
        lookups--;
      }
    };
    const fail = (line) => {
      if (job.dead) return;
      reply(client, line);
      job.destroy();
    };
    void (async () => {
      try {
        let addresses;
        try {
          addresses = await lookup(host);
        } finally {
          uncount();
        }
        if (job.dead) return;
        if (!addresses.length) return fail("502 Bad Gateway");
        if (addresses.some(blockedAddress)) {
          refuse(`${host}:${port}`);
          return fail("403 Forbidden");
        }
        const up = connect(port, addresses[0]);
        upstream = up;
        let open = false;
        up.on("error", () => (open ? job.destroy() : fail("502 Bad Gateway")));
        up.on("close", () => job.destroy());
        up.once("connect", () => {
          if (job.dead) return up.destroy();
          open = true;
          clearTimeout(timer);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) up.write(head);
          pipeline(client, up).catch(() => job.destroy());
          pipeline(up, client).catch(() => job.destroy());
        });
      } catch {
        if (!job.dead) fail("502 Bad Gateway");
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, o.listenHost ?? "0.0.0.0", () => {
      server.off("error", reject);
      server.on("error", () => {});
      resolve({
        port: server.address().port,
        refused: () => [...refusedSet],
        close: () =>
          new Promise((done) => {
            closed = true;
            for (const j of [...jobs]) j.destroy();
            for (const s of sockets) s.destroy();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseServeArgs(argv);
  } catch (e) {
    process.stderr.write(`egress proxy: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const proxy = await startProxy({ port: parsed.port, allow: parsed.allow, onRefused: (what) => process.stdout.write(`refused ${what}\n`) });
  process.stdout.write(`listening ${proxy.port}\n`);
  await new Promise((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await proxy.close();
  return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`egress proxy: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
