// The export hold routes (#1098). One server for all cases.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { sessionHoldClient } from "../src/data/export-hold-client.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

let root: string;
let server: Awaited<ReturnType<typeof startTestServer>>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let user: Awaited<ReturnType<typeof signInAs>>;
const savedHome = process.env.FACTORY_HOME;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "data-export-hold-api-"));
  process.env.FACTORY_HOME = join(root, "home");
  mkdirSync(join(root, "repo"));
  server = await startTestServer({ repo: join(root, "repo"), runsDir: join(root, "home", "runs"), watchers: false, log: () => {} });
  admin = await signInAs(server.base);
  user = await signInAs(server.base, { email: "user@example.com", role: "user" });
});
afterAll(() => {
  server.close();
  process.env.FACTORY_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

async function call(who: typeof admin, method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(`${server.base}/api/admin/data/${path}`, {
    method,
    headers: { ...who.headers(method), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("/api/admin/data/export-hold", () => {
  it("holds, renews and releases, with an audit line for each end", async () => {
    const started = await call(admin, "POST", "export-hold", { waitMinutes: 1 });
    expect(started).toMatchObject({ status: 200, body: { pid: process.pid, waitMinutes: 1 } });
    expect(server.ctx.scheduler.draining).toBe(true);
    const { id, until } = started.body;
    await vi.waitFor(async () => expect((await call(admin, "GET", "export-hold")).body.hold.state).toBe("ready"), { timeout: 10_000 });
    expect((await call(admin, "POST", "export-hold", { waitMinutes: 1 })).status).toBe(409);
    const renewed = await call(admin, "POST", "export-hold", { id });
    expect(Date.parse(renewed.body.until)).toBeGreaterThanOrEqual(Date.parse(until));
    expect((await call(admin, "POST", "export-release", { id })).body).toMatchObject({ released: true });
    expect(server.ctx.scheduler.draining).toBe(false);
    expect((await call(admin, "POST", "export-release", { id })).body).toMatchObject({ released: false });
    expect((await call(admin, "POST", "export-hold", { id })).status).toBe(409);
    expect((await call(admin, "GET", "export-hold")).body).toEqual({ hold: null });
    const audit = readFileSync(auditPath(), "utf8");
    expect(audit).toContain('"data-export-hold"');
    expect(audit).toContain('"data-export-release"');
  });

  it("is closed to a user and refuses a bad wait", async () => {
    expect((await call(user, "POST", "export-hold", {})).status).toBe(403);
    expect((await call(user, "GET", "export-hold")).status).toBe(403);
    expect((await call(admin, "POST", "export-hold", { waitMinutes: -1 })).status).toBe(400);
    expect((await call(admin, "POST", "export-hold", { waitMinutes: "x" })).status).toBe(400);
    expect(server.ctx.scheduler.draining).toBe(false);
  });

  it("answers 409 while a restart waits", async () => {
    server.ctx.restart = { why: "settings", since: new Date().toISOString() };
    try {
      expect(await call(admin, "POST", "export-hold", {})).toMatchObject({ status: 409, body: { error: expect.stringContaining("a restart waits") } });
      expect(server.ctx.scheduler.draining).toBe(false);
    } finally {
      server.ctx.restart = undefined;
    }
  });

  it("works with the client of the command line", async () => {
    const [cookie, token] = admin.headers("GET").cookie!.split("=") as [string, string];
    const client = sessionHoldClient({ server: server.base, cookie, token, email: "admin@example.com" });
    const view = await client.hold(0);
    expect((await client.status())?.id).toBe(view.id);
    expect((await client.renew(view.id)).id).toBe(view.id);
    expect(await client.release(view.id)).toMatchObject({ released: true });
    expect(await client.status()).toBeNull();
  });
});
