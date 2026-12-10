import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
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
  /** Every request in order, with its body. */
  requests: { method: string; path: string; body: string }[];
  /** The project keys the fake holds (made by `POST /api/projects/create`). */
  projects: Set<string>;
  headers: Record<string, IncomingHttpHeaders>;
  /** `path` is the full URL (with query) or the path alone; the full URL wins. */
  set(path: string, answer: FakeAnswer): void;
  /** Back to the start: default answers, no requests, no projects. */
  reset(): void;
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
  const requests: FakeSonar["requests"] = [];
  const projects = new Set<string>();
  /** Project creation and lookup, unless a test set the path. */
  const stateful = (method: string, bare: string, path: string, body: string): FakeAnswer | undefined => {
    if (method === "POST" && bare === "/api/projects/create") {
      const key = new URLSearchParams(body).get("project") ?? "";
      if (projects.has(key)) return { status: 400, body: '{"errors":[{"msg":"key already exists"}]}' };
      projects.add(key);
      return { body: JSON.stringify({ project: { key } }) };
    }
    if (method === "GET" && bare === "/api/components/show") {
      const key = new URLSearchParams(path.split("?")[1] ?? "").get("component") ?? "";
      return projects.has(key) ? { body: JSON.stringify({ component: { key } }) } : { status: 404, body: "{}" };
    }
    return undefined;
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => answer(req, res, req.url ?? "", Buffer.concat(chunks).toString("utf8")));
  });
  const answer = (req: IncomingMessage, res: ServerResponse, path: string, body: string): void => {
    hits[path] = (hits[path] ?? 0) + 1;
    headers[path] = req.headers;
    requests.push({ method: req.method ?? "", path, body });
    const bare = path.split("?")[0] ?? path;
    const a = answers[path] ?? answers[bare] ?? stateful(req.method ?? "", bare, path, body) ?? { status: 404, body: "{}" };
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
  };
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    hits,
    requests,
    projects,
    headers,
    set: (path, answer) => void (answers[path] = answer),
    reset: () => {
      for (const k of Object.keys(answers)) delete answers[k];
      Object.assign(answers, DEFAULTS);
      for (const k of Object.keys(hits)) delete hits[k];
      requests.length = 0;
      projects.clear();
    },
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}
