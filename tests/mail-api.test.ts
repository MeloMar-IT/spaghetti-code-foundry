import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setSmtpTransportForTests } from "../src/mail/settings.js";
import { neverGranted } from "../src/server/permissions.js";
import { fakeSmtp, type FakeSmtpScript } from "./helpers/fake-smtp.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let base: string;
let tmp: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let ann: TestSession;
let bob: TestSession;
const logs: string[] = [];
const seen: string[] = [];
const secret = "fake-password-placeholder";

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "mail-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: (m) => void logs.push(m),
  }));
  ann = await signInAs(base);
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
});
afterEach(() => {
  setSmtpTransportForTests(undefined);
  kc.fail();
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

/** Calls the API and keeps everything that came back, to check later that the password did not leak. */
async function call(who: TestSession, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  seen.push(text, JSON.stringify([...r.headers.entries()]));
  return { status: r.status, text, version: r.headers.get("x-config-version"), json: () => JSON.parse(text) as Record<string, unknown> };
}

const configFile = () => join(tmp, "home", "config.yaml");
const configText = () => (existsSync(configFile()) ? readFileSync(configFile(), "utf8") : "");
const auditText = () => readFileSync(join(tmp, "home", "audit.jsonl"), "utf8");
const fake = (script: FakeSmtpScript = {}) => {
  const server = fakeSmtp(script);
  setSmtpTransportForTests(server.options);
  return server;
};

/** Saves the settings as the page does: all of them, with the mail section changed (or as read). */
async function save(mail?: Record<string, unknown>) {
  const now = await call(ann, "GET", "/api/config");
  const body = now.json();
  const r = await call(ann, "PUT", "/api/config", mail ? { ...body, mail } : body, { "x-config-version": now.version! });
  expect(r.status, r.text).toBe(200);
}
const settings = { host: "smtp.example.invalid", security: "starttls", user: "ann", from: "foundry@example.invalid" };

describe("the mail routes", () => {
  it("answer before anything is set, and a save of other settings writes no mail section", async () => {
    expect((await call(ann, "GET", "/api/admin/mail")).json()).toEqual({ enabled: false, host: "", port: null, security: "starttls", user: "", from: "", passwordSet: false });
    await save();
    expect(configText()).not.toContain("mail:");
    const test = await call(ann, "POST", "/api/admin/mail/test");
    expect(test.status).toBe(400);
    expect(test.json().error).toBe("set the mail server in Settings first");
  });

  it("need a sender address, and a host change is audited", async () => {
    await save({ ...settings, from: "" });
    expect((await call(ann, "POST", "/api/admin/mail/test")).json().error).toBe("set the sender address in Settings first");
    expect(auditText()).toMatch(/"settings-change".*mail\.host/);
    await save(settings);
    expect((await call(ann, "GET", "/api/admin/mail")).json()).toMatchObject({ enabled: true, host: "smtp.example.invalid", port: 587, user: "ann" });
  });

  it("store the password and only say that it is set", async () => {
    const bad = await call(ann, "PUT", "/api/admin/mail/password", { password: "" });
    expect(bad.status).toBe(400);
    expect(bad.json().error).toBe("the password must not be empty");
    expect((await call(ann, "PUT", "/api/admin/mail/password", { password: secret })).json()).toEqual({ passwordSet: true });
    expect((await call(ann, "GET", "/api/admin/mail")).json().passwordSet).toBe(true);
    expect(Object.values(kc.items())).toContain(secret);
  });

  it("answer 500 with a fixed text when the Keychain fails, and GET reports what is stored", async () => {
    kc.fail("add");
    const add = await call(ann, "PUT", "/api/admin/mail/password", { password: secret });
    expect(add.status).toBe(500);
    expect(add.json().error).toBe("the password could not be stored and checked; see the server log");
    kc.fail("find");
    expect((await call(ann, "PUT", "/api/admin/mail/password", { password: secret })).status).toBe(500);
    kc.fail();
    expect((await call(ann, "GET", "/api/admin/mail")).json().passwordSet).toBe(true);
  });

  it("send to the signed-in admin, whatever the body names", async () => {
    const server = fake();
    const r = await call(ann, "POST", "/api/admin/mail/test", { to: "other@example.invalid" });
    expect(r.json()).toEqual({ sent: true, to: "admin@example.com" });
    expect(server.lines).toContain("RCPT TO:<admin@example.com>");
    expect(server.lines.join("\n")).not.toContain("other@example.invalid");
  });

  it("allow one send at a time, and the next one after a failure", async () => {
    const server = fakeSmtp();
    let fail!: (e: Error) => void;
    const held = new Promise<never>((_, reject) => (fail = reject));
    const connect = vi.fn(() => held);
    setSmtpTransportForTests({ connect });
    const first = call(ann, "POST", "/api/admin/mail/test");
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    expect((await call(ann, "POST", "/api/admin/mail/test")).status).toBe(409);
    fail(new Error("gone"));
    expect((await first).json().sent).toBe(false);
    setSmtpTransportForTests(server.options);
    expect((await call(ann, "POST", "/api/admin/mail/test")).json().sent).toBe(true);
  });

  it("refuse the password without TLS to another computer, and audit the failed test", async () => {
    await save({ ...settings, security: "none" });
    const server = fake();
    const r = await call(ann, "POST", "/api/admin/mail/test");
    expect(r.status).toBe(200);
    expect(r.json().error).toContain("only sent over TLS or to this computer");
    expect(server.targets).toEqual([]);
    expect(auditText().trim().split("\n").at(-1)).toMatch(/"mail-test".*"failed"|"failed".*"mail-test"/);
  });

  it("remove the password, and can be repeated", async () => {
    expect((await call(ann, "DELETE", "/api/admin/mail/password")).json()).toEqual({ removed: true });
    expect((await call(ann, "DELETE", "/api/admin/mail/password")).json()).toEqual({ removed: false });
  });

  it("are for admins only, and never granted", async () => {
    for (const [method, path] of [["GET", "admin/mail"], ["PUT", "admin/mail/password"], ["DELETE", "admin/mail/password"], ["POST", "admin/mail/test"]] as const) {
      expect((await call(bob, method, `/api/${path}`, method === "PUT" ? { password: secret } : undefined)).status, `${method} ${path}`).toBe(403);
      expect(neverGranted(path)).toBe(true);
    }
  });

  it("never show the password in an answer, a log, the audit log or config.yaml", () => {
    for (const text of [...seen, ...logs, auditText(), configText()]) expect(text).not.toContain(secret);
    expect(auditText()).toContain("mail-password-set");
    expect(auditText()).toContain("mail-password-clear");
  });
});
