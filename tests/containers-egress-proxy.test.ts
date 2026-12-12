// The egress proxy of a run container (#1468): the CONNECT rules, the address rules, and that it stays equal to src/engine/egress.ts.
// A local server on 127.0.0.1 port 0 with injected `lookup` and `connect`: no network. One test starts the real program on a free port.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { blockedAddress as tsBlocked, hostAllowed as tsAllowed } from "../src/engine/egress.js";
import { blockedAddress, hostAllowed, isEgressHost, parseServeArgs, startProxy } from "../tools/containers/egress-proxy.mjs";
import { isEgressHost as tsIsEgressHost } from "../src/containers/requests.js";

const PUBLIC = "93.184.216.34";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

interface Proxy {
  port: number;
  refused(): string[];
  close(): Promise<void>;
}

async function proxy(o: Record<string, unknown> = {}): Promise<Proxy> {
  const p = (await startProxy({ port: 0, listenHost: "127.0.0.1", allow: ["good.example", "other.example:8443", "*.cdn.example"], lookup: async () => [PUBLIC], ...o })) as Proxy;
  cleanup.push(() => p.close());
  return p;
}

/** A server that echoes what it gets; returns its port. */
async function echo(): Promise<number> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((s) => {
    sockets.add(s);
    s.on("error", () => undefined);
    s.on("close", () => sockets.delete(s));
    s.pipe(s);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  );
  return (server.address() as { port: number }).port;
}

/** Sends one raw request and reads up to the end of the response head. */
function ask(port: number, raw: string): Promise<{ status: string; socket: Socket; rest: string }> {
  return new Promise((resolve, reject) => {
    const s = netConnect({ port, host: "127.0.0.1" });
    cleanup.push(() => void s.destroy());
    let buf = "";
    s.setEncoding("utf8");
    s.on("error", reject);
    s.on("close", () => resolve({ status: "closed", socket: s, rest: "" })); // no answer at all: the test's expectation fails, it does not hang
    s.on("data", function onData(chunk: string) {
      buf += chunk;
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData);
      resolve({ status: buf.slice(0, buf.indexOf("\r\n")), socket: s, rest: buf.slice(end + 4) });
    });
    s.write(raw);
  });
}
const connectTo = (port: number, target: string) => ask(port, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);

describe("the proxy's answers", () => {
  it("tunnels a listed public host, to the address it checked", async () => {
    const upstream = await echo();
    const asked: [number, string][] = [];
    const p = await proxy({
      connect: (port: number, address: string) => {
        asked.push([port, address]);
        return netConnect({ port: upstream, host: "127.0.0.1" });
      },
    });
    const r = await connectTo(p.port, "good.example:443");
    expect(r.status).toBe("HTTP/1.1 200 Connection Established");
    const echoed = new Promise<string>((resolve) => r.socket.once("data", (d) => resolve(String(d))));
    r.socket.write("hello");
    expect(await echoed).toBe("hello");
    expect(asked).toEqual([[443, PUBLIC]]);
    expect(p.refused()).toEqual([]);
  });

  it("answers 403 for an unlisted host and for a listed host on another port, and remembers each once", async () => {
    const p = await proxy();
    expect((await connectTo(p.port, "evil.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connectTo(p.port, "evil.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connectTo(p.port, "good.example:8443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect(p.refused()).toEqual(["evil.example:443", "good.example:8443"]);
  });

  it("calls onRefused once for each refused target", async () => {
    const seen: string[] = [];
    const p = await proxy({ onRefused: (w: string) => seen.push(w) });
    await connectTo(p.port, "evil.example:443");
    await connectTo(p.port, "evil.example:443");
    await connectTo(p.port, "evil2.example:443");
    expect(seen).toEqual(["evil.example:443", "evil2.example:443"]);
  });

  it.each(["192.168.65.254", "172.17.0.1", "127.0.0.1", "::ffff:10.0.0.1", "fd00::1", "169.254.169.254"])("answers 403 for a listed host that resolves to %s", async (address) => {
    let connected = false;
    const p = await proxy({
      lookup: async () => [address],
      connect: () => {
        connected = true;
        return netConnect({ port: 1, host: "127.0.0.1" });
      },
    });
    expect((await connectTo(p.port, "good.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect(connected).toBe(false);
    expect(p.refused()).toEqual(["good.example:443"]);
  });

  it("refuses when one of several addresses is not public", async () => {
    const p = await proxy({ lookup: async () => [PUBLIC, "10.0.0.5"] });
    expect((await connectTo(p.port, "good.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
  });

  it("answers 403 to a plain GET and a POST, 400 to a bad CONNECT target, 502 to a failed or empty lookup", async () => {
    const p = await proxy();
    expect((await ask(p.port, "GET http://good.example/ HTTP/1.1\r\nHost: good.example\r\nConnection: close\r\n\r\n")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await ask(p.port, "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")).status).toBe("HTTP/1.1 403 Forbidden");
    for (const target of ["good.example", "good.example:0", "good.example:70000", "good.example:1:2"]) expect((await connectTo(p.port, target)).status).toBe("HTTP/1.1 400 Bad Request");
    const down = await proxy({ lookup: async () => Promise.reject(new Error("no such host")) });
    expect((await connectTo(down.port, "good.example:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
    const none = await proxy({ lookup: async () => [] });
    expect((await connectTo(none.port, "good.example:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
  });

  it("answers 502 when the upstream does not connect", async () => {
    const p = await proxy({ connect: () => netConnect({ port: 1, host: "127.0.0.1" }) });
    expect((await connectTo(p.port, "good.example:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
  });

  it("answers 503 beyond maxTunnels, and takes a subdomain of a listed *. entry", async () => {
    const upstream = await echo();
    const p = await proxy({ maxTunnels: 1, connect: () => netConnect({ port: upstream, host: "127.0.0.1" }) });
    expect((await connectTo(p.port, "a.cdn.example:443")).status).toBe("HTTP/1.1 200 Connection Established");
    expect((await connectTo(p.port, "b.cdn.example:443")).status).toBe("HTTP/1.1 503 Service Unavailable");
    expect((await connectTo(p.port, "cdn.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
  });

  it("answers 503 beyond maxLookups while a lookup is slow", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const p = await proxy({ maxLookups: 1, lookup: async () => (await slow, [PUBLIC]), connect: () => netConnect({ port: 1, host: "127.0.0.1" }) });
    const first = connectTo(p.port, "good.example:443");
    // the second request arrives while the first still waits for its lookup
    expect((await connectTo(p.port, "good.example:443")).status).toBe("HTTP/1.1 503 Service Unavailable");
    release();
    expect((await first).status).toBe("HTTP/1.1 502 Bad Gateway");
  });
});

describe("the same rules as src/engine/egress.ts", () => {
  const addresses = [
    "8.8.8.8", "93.184.216.34", "1.1.1.1", "0.0.0.0", "10.1.2.3", "127.0.0.1", "100.64.0.1", "100.128.0.1", "169.254.169.254", "172.15.0.1", "172.16.0.1", "172.31.255.255", "172.32.0.1",
    "192.168.65.254", "192.168.1.1", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "fd00::1", "fe80::1", "ff02::1", "2001:4860:4860::8888", "64:ff9b::a00:1",
    "64:ff9b::808:808", "2002:a00:1::", "2002:808:808::", "not an address", "", "1.2.3", "999.1.1.1", "::1::2",
  ];
  it.each(addresses)("blockedAddress(%j) gives the same answer", (a) => {
    expect(blockedAddress(a)).toBe(tsBlocked(a));
  });

  const allow = ["github.com", "api.example:8443", "*.example.org", "*.cdn.example:8080", "UPPER.example"];
  const asks: [string, number][] = [
    ["github.com", 443], ["github.com", 80], ["GITHUB.COM", 443], ["api.example", 8443], ["api.example", 443], ["example.org", 443], ["a.example.org", 443], ["a.b.example.org", 443],
    ["a.cdn.example", 8080], ["a.cdn.example", 443], ["upper.example", 443], ["evil-github.com", 443], ["github.com.evil", 443], ["", 443],
  ];
  it.each(asks)("hostAllowed(%j, %i) gives the same answer", (h, port) => {
    expect(hostAllowed(allow, h, port)).toBe(tsAllowed(allow, h, port));
  });

  const entries = ["github.com", "a.b-c.d:443", "*.x.org", "Upper.com", "a b", "x;y", "h:0", "h:65536", "", "-a.com", "a..com", "*.", "a:b:c", "x".repeat(261)];
  it.each(entries)("isEgressHost(%j) gives the same answer as the server's", (h) => {
    expect(isEgressHost(h)).toBe(tsIsEgressHost(h));
  });
});

describe("parseServeArgs", () => {
  it("reads the port and the hosts", () => {
    expect(parseServeArgs(["serve", "3128", "github.com", "*.d.org:8443"])).toEqual({ port: 3128, allow: ["github.com", "*.d.org:8443"] });
    expect(parseServeArgs(["serve", "1"])).toEqual({ port: 1, allow: [] });
  });

  it("refuses a bad mode, port or host, and no arguments", () => {
    for (const argv of [[], ["serve"], ["listen", "3128"], ["serve", "0"], ["serve", "65536"], ["serve", "x"], ["serve", "-1"], ["serve", "3128", "Bad Host"], ["serve", "3128", "ok.com", "x;y"], ["serve", "3128", "--network=host"]]) {
      expect(() => parseServeArgs(argv)).toThrow();
    }
  });
});

describe("the program", () => {
  it("prints `listening <port>` once its server listens, prints each refused target once, and stops on SIGTERM", async () => {
    const free = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port;
        s.close(() => resolve(port));
      });
    });
    const child: ChildProcess = spawn(process.execPath, [join(import.meta.dirname, "..", "tools", "containers", "egress-proxy.mjs"), "serve", String(free), "good.example"], { stdio: ["ignore", "pipe", "pipe"] });
    cleanup.push(() => void child.kill("SIGKILL"));
    let out = "";
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const waitFor = (re: RegExp) =>
      new Promise<void>((resolve) => {
        const check = () => re.test(out) && resolve();
        child.stdout?.on("data", (d) => {
          out += String(d);
          check();
        });
        check();
      });
    const listening = waitFor(/^listening \d+$/m);
    await listening;
    expect(out).toBe(`listening ${free}\n`);
    expect((await connectTo(free, "evil.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connectTo(free, "evil.example:443")).status).toBe("HTTP/1.1 403 Forbidden");
    await waitFor(/refused evil\.example:443\n/);
    expect(out.match(/refused evil\.example:443/g)).toHaveLength(1);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });

  it("exits with 2 and a message on a bad argument", async () => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "tools", "containers", "egress-proxy.mjs"), "serve", "3128", "Bad Host"], { stdio: ["ignore", "pipe", "pipe"] });
    cleanup.push(() => void child.kill("SIGKILL"));
    let err = "";
    child.stderr?.on("data", (d) => (err += String(d)));
    const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(code).toBe(2);
    expect(err).toMatch(/not a valid host/);
  });
});
