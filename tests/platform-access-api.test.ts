import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { addRepo } from "../src/auth/repos.js";
import { CALL_MS, MAX_AT_ONCE, NO_ACCESS, READ_ONLY } from "../src/server/platform-access.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// test-budget: one real server for the file; on this machine the import and transform of the server take most of the ~30 s, the tests about 3 s.
// Platform access (#1711) through a real server: the fake gh answers the permission of each login (see fake-gh.sh).
// One server for the file; the logins pick the answer: ann-gh writes, ann-ro only reads, ann-none has no access.

let base: string;
let tmp: string;
let log: string;
let pidLog: string;
let saved: string | undefined;
let snapshot: NodeJS.ProcessEnv;
let close: () => Promise<void>;
let admin: TestSession;
let ann: TestSession;
let appId: string;
let otherId: string;

const call = async (who: TestSession, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { ...who.headers(method), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? (JSON.parse(text) as { error?: string } & Record<string, unknown>) : {} };
};
const link = (login: string | null) => call(admin, "PUT", `/api/users/${ann.user.id}/platform-login`, { login });
const permissionCalls = () => readFileSync(log, "utf8").split("\n").filter((l) => l.includes("/permission")).length;

beforeAll(async () => {
  snapshot = { ...process.env };
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "platform-api-"));
  log = join(tmp, "gh.log");
  writeFileSync(log, "");
  process.env.FACTORY_HOME = join(tmp, "home");
  const wrap = join(tmp, "gh-wrap");
  pidLog = join(tmp, "permission-pids");
  // a permission call writes its pid and sign-in folder first (exec keeps the pid), so a test can check both after shutdown
  writeFileSync(wrap, `#!/bin/sh\ncase "$*" in */permission*) printf '%s\\t%s\\n' "$$" "$GH_CONFIG_DIR" >> "${pidLog}" ;; esac\nexec "${resolve("tests/fixtures/fake-gh.sh")}" "$@"\n`);
  chmodSync(wrap, 0o755);
  Object.assign(process.env, { FACTORY_GH_BIN: wrap, FAKE_GH_LOG: log, FAKE_GH_READONLY: "ann-ro", FAKE_GH_NOACCESS: "ann-none" });
  const started = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
  ({ base, close } = started);
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  // a user's repository has a sign-in of its own: the server's login ("none") is only for an admin's repository
  // (the prefix is written in two parts and the rest is a plain placeholder, so no scanner takes it for a token)
  const fakeToken = ["github", "pat", ""].join("_") + "placeholder_not_a_secret_123456";
  const own = (name: string) => addRepo(ann.user.id, { url: `https://github.com/${name}`, method: "github-token", token: fakeToken }, { ownerOk: () => true }).id;
  appId = own("acme/app");
  otherId = own("acme/other");
  expect((await call(admin, "PUT", "/api/config", { platform_access: { enabled: true } })).status).toBe(200);
});
afterAll(async () => {
  await close();
  for (const k of Object.keys(process.env)) if (!(k in snapshot)) delete process.env[k];
  Object.assign(process.env, snapshot);
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("a user with no linked login", () => {
  it("cannot open the repository or see it in the list, but can still delete it", async () => {
    const r = await call(ann, "GET", `/api/repos/${appId}/ready`);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe(NO_ACCESS);
    const list = await call(ann, "GET", "/api/repos");
    expect(list.status).toBe(200);
    expect(list.text).not.toContain("acme/app");
    expect((await call(ann, "DELETE", `/api/repos/${otherId}`)).status).toBe(200);
  });
});

describe("the link", () => {
  it("is set by an admin only, is audited without the login, and then lets the user in", async () => {
    expect((await call(ann, "PUT", `/api/users/${ann.user.id}/platform-login`, { login: "ann-gh" })).status).toBe(403);
    expect((await call(ann, "GET", "/api/users/platform-logins")).status).toBe(403);
    const set = await link("ann-gh");
    expect(set).toMatchObject({ status: 200, json: { changed: true } });
    expect(set.text).not.toContain("ann-gh");
    const lines = readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes("platform-login-change"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(ann.user.id);
    expect(lines[0]).toContain("set");
    expect(lines[0]).not.toContain("ann-gh");
    expect((await call(ann, "GET", `/api/repos/${appId}/ready`)).status).toBe(200);
    expect((await call(admin, "GET", "/api/users/platform-logins")).json.logins).toEqual([{ id: ann.user.id, name: "Ann", login: "ann-gh", from: "admin" }]);
  });

  it("refuses a bad login, a body with another key and an unknown account", async () => {
    expect((await link("-bad")).status).toBe(400);
    expect((await call(admin, "PUT", `/api/users/${ann.user.id}/platform-login`, { login: "x1", other: 1 })).status).toBe(400);
    expect((await call(admin, "PUT", "/api/users/33333333-3333-4333-8333-333333333333/platform-login", { login: null })).status).toBe(404);
  });
});

describe("read-only access", () => {
  it("opens the repository but refuses a change", async () => {
    expect((await link("ann-ro")).status).toBe(200);
    expect((await call(ann, "GET", `/api/repos/${appId}/ready`)).status).toBe(200);
    const w = await call(ann, "POST", `/api/repos/${appId}/test`, {});
    expect(w.status).toBe(403);
    expect(w.json.error).toBe(READ_ONLY);
  });

  it("lets a campaign be opened, but not changed or started", async () => {
    expect((await link("ann-gh")).status).toBe(200);
    const made = await call(ann, "POST", "/api/campaigns", { title: "Bump", text: "Use Node 22", repos: ["acme/app"] });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    expect((await link("ann-ro")).status).toBe(200);
    expect((await call(ann, "GET", `/api/campaigns/${id}`)).status).toBe(200);
    expect((await call(ann, "PATCH", `/api/campaigns/${id}`, { title: "Other" })).status).toBe(404);
    expect((await call(ann, "POST", `/api/campaigns/${id}/start`, {})).status).toBe(404);
  });
});

describe("no access on GitHub", () => {
  it("refuses a login that GitHub says has no access", async () => {
    expect((await link("ann-none")).status).toBe(200);
    const r = await call(ann, "GET", `/api/repos/${appId}/ready`);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe(NO_ACCESS);
  });
});

describe("the setting", () => {
  it("passes every call and makes no permission call while it is off", async () => {
    expect((await call(admin, "PUT", "/api/config", { platform_access: { enabled: false } })).status).toBe(200);
    const before = permissionCalls();
    expect((await call(ann, "GET", `/api/repos/${appId}/ready`)).status).toBe(200);
    expect((await call(ann, "GET", "/api/repos")).text).toContain("acme/app");
    expect(permissionCalls()).toBe(before);
    expect((await call(admin, "PUT", "/api/config", { platform_access: { enabled: true } })).status).toBe(200);
    expect((await call(ann, "GET", `/api/repos/${appId}/ready`)).status).toBe(403);
  });
});

describe("shutdown", () => {
  it("kills the held permission calls, removes their sign-in folders, starts no queued read and closes in bounded time", async () => {
    const fakeToken = ["github", "pat", ""].join("_") + "placeholder_not_a_secret_123456";
    // more reads than MAX_AT_ONCE, all stale: four start and are held, the rest wait in the queue
    for (let i = 0; i < MAX_AT_ONCE + 1; i++) addRepo(ann.user.id, { url: `https://github.com/acme/queued-${i}`, method: "github-token", token: fakeToken }, { ownerOk: () => true });
    expect((await link("ann-gh")).status).toBe(200);
    const hold = join(tmp, "hold");
    writeFileSync(hold, "");
    Object.assign(process.env, { FAKE_GH_HOLD: hold, FAKE_GH_HOLD_ON: "/permission" });
    rmSync(pidLog, { force: true });
    const lines = () => (existsSync(pidLog) ? readFileSync(pidLog, "utf8").split("\n").filter(Boolean) : []);
    const pending = call(ann, "GET", "/api/repos").catch(() => undefined);
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(MAX_AT_ONCE), { timeout: 5000 });
      const started = lines().map((l) => {
        const [pid, dir] = l.split("\t");
        return { pid: Number(pid), dir: dir ?? "" };
      });
      for (const s of started) {
        expect(() => process.kill(s.pid, 0)).not.toThrow();
        expect(existsSync(s.dir)).toBe(true);
      }
      const t0 = Date.now();
      await close();
      expect(Date.now() - t0).toBeLessThan(CALL_MS / 2);
      for (const s of started) {
        expect(() => process.kill(s.pid, 0)).toThrow();
        expect(existsSync(s.dir)).toBe(false);
      }
      expect(lines()).toHaveLength(MAX_AT_ONCE); // the queued read started no process
      expect(existsSync(hold)).toBe(true); // the calls were killed, not released
    } finally {
      rmSync(hold, { force: true });
      await pending;
    }
  });
});
