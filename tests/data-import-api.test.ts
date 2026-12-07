// A server on an imported install (#1042): watchers and the queue wait until an administrator confirms. One server.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { isImportPaused, writeImportPause } from "../src/data/import-pause.js";
import { writeRedoList } from "../src/data/redo-list.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

let root: string;
let server: Awaited<ReturnType<typeof startTestServer>>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let user: Awaited<ReturnType<typeof signInAs>>;
const savedHome = process.env.FACTORY_HOME;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "data-import-api-"));
  const home = join(root, "home");
  process.env.FACTORY_HOME = home;
  mkdirSync(join(root, "repo"));
  mkdirSync(home);
  // a schedule watcher that must not start
  writeFileSync(join(home, "config.yaml"), 'watchers:\n  - id: nightly\n    source: schedule\n    github_repo: acme/app\n    every: 1h\n    task: tidy\n');
  writeImportPause(home, { at: "2026-06-01T00:00:00.000Z", host: "oldmac", version: "0.1.0", todo: ["Sign in."] });
  // the tests have no machine to look at (FACTORY_NO_MACHINE_PROBE), so Git counts as missing
  writeRedoList(home, [{ id: "git", required: true }, { id: "agent-server", required: false }]);
  server = await startTestServer({ repo: join(root, "repo"), runsDir: join(home, "runs"), watchers: true, log: () => {} });
  admin = await signInAs(server.base);
  user = await signInAs(server.base, { email: "user@example.com", role: "user" });
});
afterAll(() => {
  server.close();
  process.env.FACTORY_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

async function call(who: typeof admin, method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(`${server.base}/api/${path}`, { method, headers: who.headers(method, body ? { "content-type": "application/json" } : {}), ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

describe("an imported install", () => {
  it("waits for the administrator, and starts when they confirm", async () => {
    expect(server.ctx.watchers.tracked()).toEqual([]);
    expect((await call(admin, "GET", "admin/data/import")).body.paused).toMatchObject({ host: "oldmac", todo: ["Sign in."] });
    const turn = JSON.stringify((await call(admin, "GET", "your-turn")).body);
    expect(turn).toContain("import_paused");
    expect(turn).not.toContain("monitor_silent");
    expect((await call(user, "POST", "admin/data/import-confirm")).status).toBe(403);
    expect(isImportPaused(process.env.FACTORY_HOME!)).toBe(true);

    // a required item of the redo list is missing: nothing starts without the override
    const refused = await call(admin, "POST", "admin/data/import-confirm", {});
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ canOverride: true, missing: [{ id: "git", name: "Git" }] });
    expect((await call(user, "POST", "admin/data/import-confirm", { override: true })).status).toBe(403);
    expect(isImportPaused(process.env.FACTORY_HOME!)).toBe(true);

    // the server's watcher check of the fake repository must not reach the real gh
    const sync = vi.spyOn(server.ctx.watchers, "sync").mockImplementation(() => {});
    const kick = vi.spyOn(server.ctx.scheduler, "kick");
    expect((await call(admin, "POST", "admin/data/import-confirm", { override: true })).body).toEqual({ confirmed: true });
    expect(sync).toHaveBeenCalled();
    expect(kick).toHaveBeenCalled();
    expect(isImportPaused(process.env.FACTORY_HOME!)).toBe(false);
    expect((await call(admin, "GET", "admin/data/import")).body).toEqual({ paused: null });
    expect((await call(admin, "POST", "admin/data/import-confirm")).status).toBe(409);
    expect(readFileSync(auditPath(), "utf8")).toContain('"data-import-confirm"');
    expect(readFileSync(auditPath(), "utf8")).toContain("overridden, missing: Git");
  });
});
