// The real chain, bounded: the loaded Linear plugin, the work-source handle, native fetch over a real loopback HTTP server, and the
// fake Linear behind that server. The server checks each GraphQL request's shape (a named operation, declared and used variables,
// balanced braces) before it answers. Only this computer is reached; the server is closed in afterAll.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { suppliedWorkSource } from "../src/work-sources/contract.js";
import { fakeLinear, fakeUuid, type FakeLinearIssue } from "./fixtures/fake-linear.js";

const TOKEN = "fake-linear-key-for-tests";
const HOST = "linear.example.invalid";
const OPTS = { token_secret: "linear-key", team: "ENG", api_url: `https://${HOST}/graphql` };
const nativeFetch = globalThis.fetch;
const user = fakeUuid(6, 2);

const issues: FakeLinearIssue[] = [
  { number: 1, title: "One", state: "Todo", labels: ["factory"], assignee: user, comments: [{ body: "old", createdAt: "2026-02-01T10:00:00.000Z", user: fakeUuid(6, 1) }] },
  { number: 2, title: "Archived", state: "Done", labels: ["factory"], archived: true },
];
// the key's own user is `user`; the old comment is by another user, so it is not `mine`
const fake = fakeLinear({ token: TOKEN, team: "ENG", viewerId: user, issues });
const invalid: string[] = [];
let server: Server;
let port = 0;

/** The checks a GraphQL server makes, for the parts the plugin uses: a named operation, every variable declared and used, balanced braces. */
export function checkQuery(query: string, operationName: string, variables: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const head = new RegExp(`^(?:query|mutation) ${operationName}\\(([^)]*)\\) \\{`).exec(query);
  if (!head) return [`${operationName}: no operation with that name`];
  const declared = [...(head[1] ?? "").matchAll(/\$(\w+):/g)].map((m) => m[1] ?? "");
  const used = [...query.slice(head[0].length).matchAll(/\$(\w+)/g)].map((m) => m[1] ?? "");
  for (const u of used) if (!declared.includes(u)) problems.push(`${operationName}: $${u} is not declared`);
  for (const d of declared) if (!used.includes(d)) problems.push(`${operationName}: $${d} is declared and not used`);
  for (const k of Object.keys(variables)) if (!declared.includes(k)) problems.push(`${operationName}: variable ${k} is not declared`);
  const opens = query.split("{").length - 1;
  const closes = query.split("}").length - 1;
  if (opens !== closes) problems.push(`${operationName}: braces do not balance`);
  return problems;
}

async function answer(req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const b = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const vars = typeof b.variables === "object" && b.variables !== null ? (b.variables as Record<string, unknown>) : {};
  invalid.push(...checkQuery(String(b.query ?? ""), String(b.operationName ?? ""), vars));
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const r = await fake.fetch(`https://${HOST}${req.url ?? ""}`, { method: req.method, headers, body: raw, redirect: "error" });
  res.writeHead(r.status, { "content-type": "application/json" });
  res.end(await r.text());
}

/** The test's fetch: the plugin's own address goes to the loopback server over native fetch; any other address is refused. */
const toLoopback = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (u.hostname !== HOST) return Promise.reject(new Error("the test reaches only its own endpoint"));
  return nativeFetch(`http://127.0.0.1:${port}${u.pathname}`, init);
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      answer(req, res, Buffer.concat(chunks).toString("utf8")).catch(() => {
        res.writeHead(500).end();
      });
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((ok) => server.close(() => ok()));
});

describe("the Linear plugin over a real HTTP round trip (#2101)", () => {
  let reg: PluginRegistry | undefined;
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    vi.unstubAllGlobals();
  });

  it("runs the work-source functions through native fetch and a loopback endpoint, with valid GraphQL requests", async () => {
    vi.stubGlobal("fetch", toLoopback);
    const logs: string[] = [];
    reg = await loadPlugins([{ module: resolve("plugins/linear/linear-plugin.mjs"), options: OPTS }], { blockedDirs: [], secret: () => TOKEN, log: (m) => void logs.push(m) });
    const h = suppliedWorkSource("linear")!;
    expect((await h.listOpen("factory", 10)).map((i) => i.id)).toEqual([1]);
    expect((await h.read(1))!.comments[0]).toMatchObject({ body: "old", mine: false, authorId: fakeUuid(6, 1) });
    expect((await h.read(2))!.item.state).toBe("closed");
    expect(await h.isClosed(2)).toBe(true);
    const id = await h.postComment(1, "hello");
    await h.editComment(1, id, "changed");
    expect(fake.issues[0]!.comments!.at(-1)!.body).toBe("changed");
    await h.addStatus(1, "In Progress");
    expect(fake.issues[0]!.state).toBe("In Progress");
    await h.removeStatus(1, "factory");
    expect(fake.issues[0]!.labels).not.toContain("factory");
    expect(invalid).toEqual([]);
    expect(fake.requests.every((r) => r.redirect === "error" && r.headers.authorization === TOKEN)).toBe(true);
    expect(logs.join("\n") + JSON.stringify(reg.problems) + JSON.stringify(reg.plugins)).not.toContain(TOKEN);
  });
});
