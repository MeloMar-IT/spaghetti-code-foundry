import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeAnswer {
  status?: number;
  body?: string;
  /** Never answers. */
  hang?: boolean;
  location?: string;
  /** A chunked answer without Content-Length. */
  chunks?: { count: number; size: number };
  /** Declares this length, sends nothing. */
  declared?: number;
  /** Sends 200 headers and this text, flushes it, then never ends. */
  partialThenHang?: string;
}

export interface FakeSonar {
  base: string;
  hits: Record<string, number>;
  headers: Record<string, IncomingHttpHeaders>;
  set(path: string, answer: FakeAnswer): void;
  close(): Promise<void>;
}

const DEFAULTS: Record<string, FakeAnswer> = {
  "/api/system/status": { body: '{"status":"UP","version":"10.7.0.96327"}' },
  "/api/users/current": { body: '{"isLoggedIn":true,"permissions":{"global":["scan","provisioning"]}}' },
};

/** An in-process SonarQube on 127.0.0.1 that records what it was asked. */
export async function startFakeSonar(): Promise<FakeSonar> {
  const answers: Record<string, FakeAnswer> = { ...DEFAULTS };
  const hits: Record<string, number> = {};
  const headers: Record<string, IncomingHttpHeaders> = {};
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    hits[path] = (hits[path] ?? 0) + 1;
    headers[path] = req.headers;
    const a = answers[path] ?? { status: 404, body: "{}" };
    if (a.hang) return;
    if (a.location) {
      res.writeHead(a.status ?? 302, { location: a.location });
      res.end();
      return;
    }
    if (a.partialThenHang !== undefined) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(a.partialThenHang);
      return;
    }
    if (a.declared !== undefined) {
      res.writeHead(a.status ?? 200, { "content-type": "application/json", "content-length": String(a.declared) });
      res.flushHeaders();
      return;
    }
    if (a.chunks) {
      res.writeHead(a.status ?? 200, { "content-type": "application/json" });
      let sent = 0;
      const next = () => {
        if (res.destroyed || sent >= a.chunks!.count) return void res.end();
        sent++;
        res.write(" ".repeat(a.chunks!.size), next);
      };
      next();
      return;
    }
    res.writeHead(a.status ?? 200, { "content-type": "application/json" });
    res.end(a.body ?? "{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    hits,
    headers,
    set: (path, answer) => void (answers[path] = answer),
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}
