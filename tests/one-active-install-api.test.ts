// One active install (#1044) on a server: retiring stops the watchers and makes the data read-only. One server.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { isRetired, noteOtherInstall, readInstall } from "../src/data/install.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

let root: string;
let home: string;
let server: Awaited<ReturnType<typeof startTestServer>>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let user: Awaited<ReturnType<typeof signInAs>>;
const savedHome = process.env.FACTORY_HOME;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "one-install-api-"));
  home = join(root, "home");
  process.env.FACTORY_HOME = home;
  mkdirSync(join(root, "repo"));
  mkdirSync(home);
  writeFileSync(join(home, "config.yaml"), 'watchers:\n  - id: nightly\n    source: schedule\n    flow: quick\n    github_repo: acme/app\n    every: 1h\n    task: tidy\n    at: "03:00"\n');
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
const watching = () => server.ctx.watchers.tracked().map((t) => t.watcher.id);

describe("retiring an install", () => {
  it("takes the hand-over file of this install only, stops everything and has a way back", async () => {
    const id = readInstall(home)!.id;
    expect(watching()).toEqual(["nightly"]);
    const handover = { version: 1, kind: "foundry-handover", from: "a".repeat(32), to: "b".repeat(32), name: "newmac", at: "2026-06-02T10:00:00.000Z" };
    expect((await call(admin, "POST", "admin/install/retire", handover)).status).toBe(409);
    expect((await call(user, "POST", "admin/install/retire", { to: "newmac" })).status).toBe(403);
    expect(isRetired(home)).toBe(false);

    expect((await call(admin, "POST", "admin/install/retire", { ...handover, from: id })).body.retired).toMatchObject({ movedTo: "newmac", at: handover.at });
    expect(watching()).toEqual([]);
    expect(server.ctx.scheduler.draining).toBe(true);
    expect((await call(admin, "GET", "health")).body.summary).toBe("This Foundry is retired, moved to newmac on 2026-06-02");
    const turn = JSON.stringify((await call(admin, "GET", "your-turn")).body);
    expect(turn).toContain("install_retired");
    expect(turn).not.toContain("monitor_silent");
    // read-only
    const refused = await call(admin, "POST", "runs", { flow: "quick", task: "x" });
    expect(refused).toMatchObject({ status: 409, body: { error: "This Foundry is retired, moved to newmac on 2026-06-02. Its data is read-only." } });
    expect((await call(admin, "GET", "runs")).status).toBe(200);

    expect((await call(admin, "POST", "admin/install/activate")).body).toEqual({ active: true });
    expect(watching()).toEqual(["nightly"]);
    expect(server.ctx.scheduler.draining).toBe(false);
    expect(readFileSync(auditPath(), "utf8")).toContain('"install-activate"');
  });

  it("another install pauses the watchers until the owner starts them again", async () => {
    noteOtherInstall(home, { at: new Date().toISOString(), id: "c".repeat(32), repo: "acme/app", issue: 7 });
    server.ctx.watchers.sync();
    expect(watching()).toEqual([]);
    expect(JSON.stringify((await call(admin, "GET", "your-turn")).body)).toContain("other_install");
    expect((await call(admin, "POST", "admin/install/resume")).body).toEqual({ watching: true });
    expect(watching()).toEqual(["nightly"]);
  });
});
