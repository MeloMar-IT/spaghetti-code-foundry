// The Copilot token routes through the real server (#1779): sign-in, CSRF, the admin-only rule, the encrypted file in a
// temporary data folder and the audit log; and the server keeps answering while the secret store is slow.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COPILOT_TOKEN_ACCOUNT, COPILOT_TOKEN_SERVICE } from "../src/auth/copilot-token.js";
import { acquireLock, releaseLock } from "../src/home-migrate.js";
import { fakeKeychain, holdKeychainAdd, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Dn4".repeat(10);
const BUSY_TEXT = "another change of the Copilot token is in progress; try again in a moment";

let base: string;
let tmp: string;
let home: string;
let close: () => void;
let kc: FakeKeychain;
let saved: Record<string, string | undefined>;
let admin: TestSession;
let plain: TestSession;
const seen: string[] = [];

beforeAll(async () => {
  saved = { FACTORY_HOME: process.env.FACTORY_HOME, SCF_CREDENTIAL_KEY_FILE: process.env.SCF_CREDENTIAL_KEY_FILE };
  tmp = mkdtempSync(join(tmpdir(), "copilot-http-"));
  home = join(tmp, "home");
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  admin = await signInAs(base);
  plain = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
});
afterAll(() => {
  close();
  kc.remove();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function call(who: TestSession | undefined, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(who?.headers(method) ?? {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  seen.push(text, JSON.stringify([...r.headers.entries()]));
  return { status: r.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
}
const put = (who: TestSession | undefined, extra: Record<string, string> = {}) => call(who, "PUT", "/api/admin/copilot/token", { token: TOKEN }, extra);
const audit = () =>
  (existsSync(join(home, "audit.jsonl")) ? readFileSync(join(home, "audit.jsonl"), "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, string>)
    .filter((l) => l.action.startsWith("copilot-token-"));
const everyFile = () =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");

describe("the Copilot token routes on the encrypted file", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let bin: string | undefined;

  beforeEach(() => {
    bin = process.env.SCF_SECURITY_BIN;
    delete process.env.SCF_SECURITY_BIN;
    const keyFile = join(tmp, "key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    Object.defineProperty(process, "platform", { value: "linux" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    if (bin !== undefined) process.env.SCF_SECURITY_BIN = bin;
  });

  it("lets an admin store, read and remove the token, and audits each change with the admin's id", async () => {
    const before = audit().length;
    expect(await call(admin, "GET", "/api/admin/copilot")).toMatchObject({ status: 200, text: JSON.stringify({ tokenSet: false }) });
    expect((await put(admin)).json()).toEqual({ tokenSet: true });
    expect((await call(admin, "GET", "/api/admin/copilot")).json()).toEqual({ tokenSet: true });
    expect(existsSync(join(home, "secrets.json"))).toBe(true);
    expect(everyFile()).not.toContain(TOKEN);
    expect((await call(admin, "DELETE", "/api/admin/copilot/token")).json()).toEqual({ removed: true });
    expect((await call(admin, "GET", "/api/admin/copilot")).json()).toEqual({ tokenSet: false });
    expect(audit().slice(before).map((l) => [l.action, l.result, l.by])).toEqual([
      ["copilot-token-set", "ok", admin.user.id],
      ["copilot-token-clear", "ok", admin.user.id],
    ]);
    expect(existsSync(join(home, "copilot-token-pending.json")) || existsSync(join(home, "copilot-token-busy.json"))).toBe(false);
    expect(kc.calls().filter((c) => c.includes(COPILOT_TOKEN_ACCOUNT))).toEqual([]); // the Keychain was not used for it
    expect(seen.join("\n")).not.toContain(TOKEN);
    expect(everyFile()).not.toContain(TOKEN);
  });

  it("refuses a plain user (403), a call without a session (401) and a change without the CSRF token", async () => {
    const before = audit().length;
    expect((await call(plain, "GET", "/api/admin/copilot")).status).toBe(403);
    expect((await put(plain)).status).toBe(403);
    expect((await call(plain, "DELETE", "/api/admin/copilot/token")).status).toBe(403);
    expect((await put(undefined)).status).toBe(401);
    expect((await call(undefined, "GET", "/api/admin/copilot")).status).toBe(401);
    const noCsrf = await call(undefined, "PUT", "/api/admin/copilot/token", { token: TOKEN }, { cookie: admin.cookie });
    expect(noCsrf.status).toBe(403);
    expect(audit()).toHaveLength(before);
    expect((await call(admin, "GET", "/api/admin/copilot")).json()).toEqual({ tokenSet: false });
  });

  it("keeps answering other requests while a change waits for auth.lock held by someone else", async () => {
    const lock = join(home, "auth.lock");
    expect(acquireLock(lock)).toBe(true);
    let released = false;
    try {
      const waiting = put(admin);
      // the server is free while the change waits
      expect((await call(admin, "GET", "/api/health")).status).toBe(200);
      expect((await call(plain, "GET", "/api/session")).status).toBeLessThan(500);
      releaseLock(lock);
      released = true;
      expect((await waiting).json()).toEqual({ tokenSet: true });
    } finally {
      if (!released) releaseLock(lock);
    }
    expect((await call(admin, "DELETE", "/api/admin/copilot/token")).json()).toEqual({ removed: true });
  });
});

describe("the Copilot token routes while the Keychain is slow", () => {
  it("answers other requests, refuses a second change with 409, and finishes the first", async () => {
    const hold = holdKeychainAdd();
    const before = audit().length;
    const first = put(admin);
    try {
      await hold.started;
      expect((await call(admin, "GET", "/api/health")).status).toBe(200);
      expect((await call(admin, "GET", "/api/admin/copilot")).status).toBe(200);
      const second = await put(admin);
      expect(second.status).toBe(409);
      expect(second.text).toContain(BUSY_TEXT);
      expect(audit()).toHaveLength(before);
    } finally {
      hold.open();
    }
    expect((await first).json()).toEqual({ tokenSet: true });
    expect(audit().slice(before).map((l) => [l.action, l.result])).toEqual([["copilot-token-set", "ok"]]);
    expect(existsSync(join(home, "copilot-token-pending.json")) || existsSync(join(home, "copilot-token-busy.json"))).toBe(false);
    expect(kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`]).toBe(TOKEN);
    expect(seen.join("\n")).not.toContain(TOKEN);
    expect(everyFile()).not.toContain(TOKEN);
  });
});
