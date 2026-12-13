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
  /** What `GET /api/issues/search` holds, by upper-case impact severity (BLOCKER, HIGH, …): the server total and the issues it lists, page by page (`p`, `ps`). `ALL` is the unfiltered total. */
  findings: Record<string, { total?: number; issues: unknown[] }>;
  /** The analysis state: the current task, and the queue of pending and running tasks (`/api/ce/component`). */
  ce: { current: { id: string; status: string }; queue: { id: string; status: string }[] };
  /** Runs before each request is answered, with its path: a test may change the server state here. Cleared by `reset`. */
  beforeRequest(fn: (path: string) => void): void;
  /** `path` is the full URL (with query) or the path alone; the full URL wins. */
  set(path: string, answer: FakeAnswer): void;
  /** Back to the start: default answers, no requests, no projects. */
  reset(): void;
  close(): Promise<void>;
}

const DEFAULTS: Record<string, FakeAnswer> = {
  "/api/system/status": { body: '{"status":"UP","version":"10.7.0.96327"}' },
  "/api/ce/task": { body: '{"task":{"status":"SUCCESS"}}' },
  "/api/users/current": { body: '{"isLoggedIn":true,"permissions":{"global":["scan","provisioning"]}}' },
};

/** An in-process SonarQube on 127.0.0.1 that records what it was asked. */
export async function startFakeSonar(): Promise<FakeSonar> {
  const answers: Record<string, FakeAnswer> = { ...DEFAULTS };
  const hits: Record<string, number> = {};
  const headers: Record<string, IncomingHttpHeaders> = {};
  const requests: FakeSonar["requests"] = [];
  const projects = new Set<string>();
  const findings: FakeSonar["findings"] = {};
  const ce: FakeSonar["ce"] = { current: { id: "T1", status: "SUCCESS" }, queue: [] };
  const hooks: ((path: string) => void)[] = [];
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
    if (method === "GET" && bare === "/api/ce/component") {
      // the real parameter is `component`; the old `componentKey` is refused, as the server refuses it
      const q = new URLSearchParams(path.split("?")[1] ?? "");
      if (q.has("componentKey") || !q.has("component")) return { status: 400, body: '{"errors":[{"msg":"Unknown parameter"}]}' };
      return { body: JSON.stringify({ current: ce.current, queue: ce.queue }) };
    }
    // A rule of the server (#1482): its name and an HTML description, unless a test set the path.
    if (method === "GET" && bare === "/api/rules/show") {
      const key = new URLSearchParams(path.split("?")[1] ?? "").get("key") ?? "";
      if (key === "") return { status: 400, body: '{"errors":[{"msg":"The \'key\' parameter is missing"}]}' };
      return { body: JSON.stringify({ rule: { key, name: `Rule ${key}`, htmlDesc: `<p>Why <code>${key}</code> matters &amp; how to fix it.</p>` } }) };
    }
    // Like the server for a user who is not a project admin.
    if (method === "GET" && bare === "/api/ce/activity") return { status: 403, body: '{"errors":[{"msg":"Insufficient privileges"}]}' };
    if (method === "GET" && bare === "/api/issues/search") {
      // Like the server: a filter with several severities matches a finding with any of them; each finding counts once.
      const q = new URLSearchParams(path.split("?")[1] ?? "");
      const legacy: Record<string, string> = { CRITICAL: "HIGH", MAJOR: "MEDIUM", MINOR: "LOW" };
      const filter = q.get("impactSeverities") ?? q.get("severities");
      const sevs = filter === null ? undefined : filter.split(",").map((s) => legacy[s] ?? s);
      const names = sevs ?? Object.keys(findings).filter((k) => k !== "ALL");
      const distinct = new Map<string, unknown>();
      for (const s of names) for (const issue of findings[s]?.issues ?? []) distinct.set(String((issue as { key?: unknown }).key ?? ""), issue);
      const unique = [...distinct.values()];
      const explicit = sevs === undefined ? findings.ALL?.total : sevs.length === 1 ? findings[sevs[0]!]?.total : undefined;
      const ps = Number.parseInt(q.get("ps") ?? "100", 10);
      const p = Number.parseInt(q.get("p") ?? "1", 10);
      return { body: JSON.stringify({ paging: { pageIndex: p, pageSize: ps, total: explicit ?? unique.length }, issues: unique.slice((p - 1) * ps, p * ps) }) };
    }
    return undefined;
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => answer(req, res, req.url ?? "", Buffer.concat(chunks).toString("utf8")));
  });
  const answer = (req: IncomingMessage, res: ServerResponse, path: string, body: string): void => {
    for (const h of hooks) h(path);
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
    findings,
    ce,
    beforeRequest: (fn) => void hooks.push(fn),
    set: (path, answer) => void (answers[path] = answer),
    reset: () => {
      for (const k of Object.keys(answers)) delete answers[k];
      Object.assign(answers, DEFAULTS);
      for (const k of Object.keys(hits)) delete hits[k];
      requests.length = 0;
      projects.clear();
      for (const k of Object.keys(findings)) delete findings[k];
      ce.current = { id: "T1", status: "SUCCESS" };
      ce.queue.length = 0;
      hooks.length = 0;
    },
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}
