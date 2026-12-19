import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Throttle } from "../src/server/sign-in-throttle.js";
import type { ApiContext } from "../src/server/server.js";
import { auditPath } from "../src/auth/audit.js";
import { readSessions, sessionId } from "../src/auth/sessions.js";
import { checkSignIn, createUser, createUserWithLink, getUser, redeemPasswordLink, setStatus, setBreakGlass } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { setSmtpTransportForTests, type TestMailResult } from "../src/mail/settings.js";
import { FORGOT_ANSWER, MAX_RESET_SENDS, RESET_BUSY, RESET_OFF, canReset, closeResets, deliverPasswordReset, forgotPasswordRoute, resetMailReady, resetMailsPending, resetMailsSettled, type ResetSender, type ResetThrottles } from "../src/server/forgot-password.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD, signInAs, type TestSession } from "./helpers/session.js";

const PUBLIC = "https://foundry.example.invalid";
const NEW_PASSWORD = "test-other-password-678";
const cfg = ConfigSchema.parse({ mail: { host: "smtp.example.invalid", from: "foundry@example.invalid" }, server: { public_url: PUBLIC } });
const TOKEN_LINK = new RegExp(`^${PUBLIC.replaceAll(".", "\\.")}/#/set-password/[A-Za-z0-9_-]{43}$`);

let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;
beforeAll(() => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "forgot-password-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const auditLines = () =>
  existsSync(auditPath())
    ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];

/** A sender that records what it was given. */
function recorder(result: TestMailResult = { sent: true, to: "x" }) {
  const calls: { to: string; link: string }[] = [];
  const send: ResetSender = async (_cfg, to, link) => {
    calls.push({ to, link });
    return result;
  };
  return { calls, send };
}

describe("resetMailReady", () => {
  it("is on only with a mail host, a sender address and a public address", () => {
    const off = (mail: Record<string, unknown>, server: Record<string, unknown>) => resetMailReady(ConfigSchema.parse({ mail, server }));
    expect(off({}, {})).toBe(false);
    expect(off({ from: "a@example.invalid" }, { public_url: PUBLIC })).toBe(false);
    expect(off({ host: "smtp.example.invalid" }, { public_url: PUBLIC })).toBe(false);
    expect(off({ host: "smtp.example.invalid", from: "a@example.invalid" }, {})).toBe(false);
    expect(resetMailReady(cfg)).toBe(true);
  });
});

describe("deliverPasswordReset", () => {
  it("mails a link to an active local account with a password, and audits ok without the token", async () => {
    const user = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    const { calls, send } = recorder();
    const logs: string[] = [];
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send, log: (m) => logs.push(m) })).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.to).toBe("ann@example.com");
    expect(calls[0]!.link).toMatch(TOKEN_LINK);
    const token = calls[0]!.link.split("/").pop()!;
    expect(auditLines().at(-1)).toMatchObject({ by: "anonymous", action: "password-reset-mail", result: "ok", userId: user.id });
    expect(JSON.stringify(auditLines()) + logs.join("\n") + readFileSync(join(tmp, "home", "users.json"), "utf8")).not.toContain(token);
    // the password and the link work as the plan says
    expect(await checkSignIn("ann@example.com", TEST_PASSWORD)).toBeDefined();
    expect(await redeemPasswordLink(token, NEW_PASSWORD)).toBeDefined();
    expect(await redeemPasswordLink(token, NEW_PASSWORD)).toBeUndefined();
  });

  it("skips and sends nothing for an unknown, blocked, invited, break-glass and (by canReset) service or provider account", async () => {
    const { calls, send } = recorder();
    await createUser({ name: "Blocked", email: "blocked@example.com", password: TEST_PASSWORD, role: "user" });
    await setStatus(getUser(await idOf("blocked@example.com"))!.id, "blocked");
    await createUserWithLink({ name: "Invited", email: "invited@example.com" });
    const glass = await createUser({ name: "Glass", email: "glass@example.com", password: TEST_PASSWORD, role: "admin" });
    setBreakGlass(glass.id, true);
    for (const email of ["nobody@example.com", "blocked@example.com", "invited@example.com", "glass@example.com"]) {
      expect(await deliverPasswordReset(cfg, email, { send }), email).toBe("skipped");
    }
    expect(calls).toEqual([]);
    const base = { id: "i", name: "n", email: "e@example.com", role: "user", status: "active", created: "", lastSignIn: null } as const;
    expect(canReset({ ...base, passwordHash: "h" } as never)).toBe(true);
    expect(canReset({ ...base, passwordHash: "h", kind: "service" } as never)).toBe(false);
    expect(canReset({ ...base, passwordHash: "h", source: "provider" } as never)).toBe(false);
    expect(canReset({ ...base } as never)).toBe(false);
  });

  it("stores no link when the e-mail changed or the account was blocked after the lookup", async () => {
    const user = await createUser({ name: "Cy", email: "cy@example.com", password: TEST_PASSWORD, role: "user" });
    const { newPasswordLink } = await import("../src/auth/users.js");
    await expect(newPasswordLink(user.id, { keepPassword: true, expectEmail: "old@example.com" })).rejects.toMatchObject({ code: "changed" });
    expect(getUser(user.id)!.passwordLink).toBeUndefined();
    await setStatus(user.id, "blocked");
    const { calls, send } = recorder();
    expect(await deliverPasswordReset(cfg, "cy@example.com", { send })).toBe("skipped");
    expect(getUser(user.id)!.passwordLink).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("audits failed when the send fails or throws, and logs only fixed words", async () => {
    const user = await createUser({ name: "Di", email: "di@example.com", password: TEST_PASSWORD, role: "user" });
    const logs: string[] = [];
    const failing = recorder({ sent: false, error: "the mail server refused the recipient: 550 di@example.com" });
    expect(await deliverPasswordReset(cfg, "di@example.com", { send: failing.send, log: (m) => logs.push(m) })).toBe("failed");
    expect(auditLines().at(-1)).toMatchObject({ action: "password-reset-mail", result: "failed", userId: user.id });
    const throwing: ResetSender = () => Promise.reject(new Error("boom di@example.com"));
    expect(await deliverPasswordReset(cfg, "di@example.com", { send: throwing, log: (m) => logs.push(m) })).toBe("failed");
    expect(logs.join("\n")).not.toContain("example.com");
  });
});

async function idOf(email: string): Promise<string> {
  const { findUserByEmail } = await import("../src/auth/users.js");
  return findUserByEmail(email)!.id;
}

describe("the route", () => {
  let base: string;
  let close: () => void;
  let ctx: Parameters<typeof closeResets>[0];
  let admin: TestSession;
  let now = 1_000_000_000;
  const logs: string[] = [];
  const smtp = () => {
    const server = fakeSmtp();
    setSmtpTransportForTests(server.options);
    return server;
  };
  const ask = (email: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/forgot-password`, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify({ email }) });
  const session = async () => ((await (await fetch(`${base}/api/session`)).json()) as Record<string, unknown>);

  beforeAll(async () => {
    ({ close, base, ctx } = await startTestServer({
      repo: tmp,
      runsDir: join(tmp, "runs"),
      claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
      watchers: false,
      log: (m) => void logs.push(m),
      signInClock: () => now,
    }));
    admin = await signInAs(base);
  });
  afterEach(async () => {
    await resetMailsSettled(ctx);
    setSmtpTransportForTests(undefined);
    now += 31 * 60 * 1000; // the throttles forget
  });
  afterAll(() => close());

  async function turnOn() {
    const cur = await fetch(`${base}/api/config`, { headers: admin.headers("GET") });
    const body = (await cur.json()) as Record<string, unknown>;
    const r = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...admin.headers("PUT", { "x-config-version": cur.headers.get("x-config-version")! }) },
      body: JSON.stringify({ ...body, mail: { host: "smtp.example.invalid", security: "starttls", from: "foundry@example.invalid" }, server: { ...(body.server as object), public_url: PUBLIC } }),
    });
    expect(r.status, await r.text()).toBe(200);
  }

  it("answers 404 and shows no passwordReset before e-mail and the public address are set", async () => {
    const r = await ask("admin@example.com");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: RESET_OFF });
    expect(await session()).not.toHaveProperty("passwordReset");
  });

  it("refuses a service bearer", async () => {
    const r = await ask("admin@example.com", { authorization: "Bearer scf_svc_nothing" });
    expect(r.status).toBe(403);
  });

  it("answers every address the same, mails only the eligible one, and the link works once", async () => {
    await turnOn();
    expect(await session()).toMatchObject({ passwordReset: true });
    const ann = await signInAs(base, { name: "Ann", email: "ann2@example.com", role: "user" });
    const server = smtp();
    const known = await ask("Ann2@Example.com");
    const unknown = await ask("nobody@example.com");
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual({ message: FORGOT_ANSWER });
    expect(await unknown.json()).toEqual({ message: FORGOT_ANSWER });
    await resetMailsSettled(ctx);
    expect(server.targets).toHaveLength(1);
    const token = /set-password\/([A-Za-z0-9_-]{43})/.exec(server.message())?.[1];
    expect(token).toBeDefined();
    // old password and the earlier session still work until the link is used
    expect((await fetch(`${base}/api/session`, { headers: ann.headers("GET") }).then((r) => r.json())) as { user: unknown }).toMatchObject({ user: { email: "ann2@example.com" } });
    expect(await checkSignIn("ann2@example.com", TEST_PASSWORD)).toBeDefined();
    const set = await fetch(`${base}/api/set-password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, password: NEW_PASSWORD }) });
    expect(set.status).toBe(200);
    expect(readSessions().some((s) => s.id === sessionId(ann.token))).toBe(false);
    expect(await checkSignIn("ann2@example.com", TEST_PASSWORD)).toBeUndefined();
    expect(await checkSignIn("ann2@example.com", NEW_PASSWORD)).toBeDefined();
    const again = await fetch(`${base}/api/set-password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, password: NEW_PASSWORD }) });
    expect(again.status).toBe(400);
    expect(logs.join("\n")).not.toContain(token!);
    expect(auditLines().filter((l) => l.action === "password-reset-mail" && l.userId === ann.user.id)).toHaveLength(1);
  });

  it("a second request replaces the first link", async () => {
    await createUser({ name: "Fay", email: "fay@example.com", password: TEST_PASSWORD, role: "user" });
    const first = smtp();
    await ask("fay@example.com");
    await resetMailsSettled(ctx);
    const old = /set-password\/([A-Za-z0-9_-]{43})/.exec(first.message())?.[1]!;
    const second = smtp();
    await ask("fay@example.com");
    await resetMailsSettled(ctx);
    expect(second.targets).toHaveLength(1);
    expect(await redeemPasswordLink(old, NEW_PASSWORD)).toBeUndefined();
  });

  it("gives 429 with retry-after on the 6th request of one client; sign-in is a separate counter", async () => {
    for (let i = 0; i < 5; i++) expect((await ask(`user${i}@example.com`)).status).toBe(200);
    const sixth = await ask("user5@example.com");
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await signInAs(base, { create: false })).user.email).toBe("admin@example.com");
  });

  it("answers at once while a send is stalled, then closing starts no new work and the drain stops at its deadline", async () => {
    await createUser({ name: "Eve", email: "eve@example.com", password: TEST_PASSWORD, role: "user" });
    // a mail server that never answers; its own timeout is short so the test ends quickly
    const stalled = fakeSmtp({ at: { greeting: "silent" } });
    setSmtpTransportForTests({ ...stalled.options, timeoutMs: 400 });
    const r = await ask("eve@example.com");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ message: FORGOT_ANSWER });
    const t0 = Date.now();
    await closeResets(ctx, 20);
    expect(Date.now() - t0).toBeLessThan(300); // the stalled send is still running: the drain gave up at its deadline
    now += 31 * 60 * 1000;
    const later = smtp();
    const late = await ask("eve@example.com");
    expect(late.status).toBe(503);
    expect(late.headers.get("retry-after")).toBe("10");
    expect(await late.json()).toEqual({ error: RESET_BUSY });
    await resetMailsSettled(ctx);
    expect(later.targets).toEqual([]); // closing: no new work
  });

});

// ---- the route, called directly (no server): a fake request and response, and deferred senders ----------

class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  writeHead(status: number, headers: Record<string, string> = {}) {
    this.status = status;
    Object.assign(this.headers, headers);
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  end() {
    // like a socket: "finish" comes after the end call, not inside it
    setImmediate(() => this.emit("finish"));
  }
}
/** A request with a JSON body; the route reads it with `readJson`. The cast is the test's boundary to Node's IncomingMessage. */
const fakeReq = (email: unknown) =>
  Object.assign(Readable.from([Buffer.from(JSON.stringify({ email }))]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
const newCtx = () => ({ config: () => cfg, opts: {} }) as unknown as ApiContext;
const throttles = (): ResetThrottles => {
  const now = () => 1_000_000;
  return { resetAddresses: new Throttle({ lock: false, now }), resetClients: new Throttle({ lock: false, now }) };
};
const quietSender = (): ResetSender => async () => ({ sent: true, to: "x" });

describe("the route, called directly", () => {
  it("answers 503 with retry-after when MAX_RESET_SENDS mails are running, without using up a try", async () => {
    const ctx = newCtx();
    const t = throttles();
    for (let i = 0; i <= MAX_RESET_SENDS; i++) {
      await createUser({ name: `Cap ${i}`, email: `cap${i}@example.com`, password: TEST_PASSWORD, role: "user" });
    }
    const calls: string[] = [];
    const gates: ((r: TestMailResult) => void)[] = [];
    const sender: ResetSender = (_cfg, to) => {
      calls.push(to);
      return new Promise<TestMailResult>((resolve) => gates.push(resolve));
    };
    const post = (email: string, client: string) => forgotPasswordRoute(ctx, fakeReq(email), new FakeRes() as unknown as ServerResponse, t, client, sender);
    for (let i = 0; i < MAX_RESET_SENDS; i++) await post(`cap${i}@example.com`, `client-${i}`);
    await vi.waitFor(() => expect(calls).toHaveLength(MAX_RESET_SENDS));
    const busy = { status: 503, message: RESET_BUSY, headers: { "retry-after": "10" } };
    // the same answer for a known and an unknown address, more often than the throttle allows tries
    for (let i = 0; i < 6; i++) await expect(post(`cap${MAX_RESET_SENDS}@example.com`, "waiting")).rejects.toMatchObject(busy);
    await expect(post("nobody@example.com", "waiting")).rejects.toMatchObject(busy);
    expect(resetMailsPending(ctx)).toBe(MAX_RESET_SENDS);
    // one place is freed: the next request is accepted and its mail starts
    gates[0]!({ sent: true, to: "x" });
    await vi.waitFor(() => expect(resetMailsPending(ctx)).toBe(MAX_RESET_SENDS - 1));
    await post(`cap${MAX_RESET_SENDS}@example.com`, "waiting");
    await vi.waitFor(() => expect(calls).toHaveLength(MAX_RESET_SENDS + 1));
    gates.forEach((g) => g({ sent: true, to: "x" }));
    await resetMailsSettled(ctx);
    await closeResets(ctx, 20);
    await expect(post("nobody@example.com", "other")).rejects.toMatchObject(busy);
  });

  it("answers 429 with retry-after after 5 tries for one address, from any client", async () => {
    const ctx = newCtx();
    const t = throttles();
    for (let i = 0; i < 5; i++) {
      await forgotPasswordRoute(ctx, fakeReq("same@example.com"), new FakeRes() as unknown as ServerResponse, t, `c${i}`, quietSender());
      await resetMailsSettled(ctx); // so no request meets a full house (503)
    }
    const sixth = forgotPasswordRoute(ctx, fakeReq("same@example.com"), new FakeRes() as unknown as ServerResponse, t, "c5", quietSender());
    await expect(sixth).rejects.toMatchObject({ status: 429, headers: { "retry-after": expect.stringMatching(/^[1-9]\d*$/) } });
    await resetMailsSettled(ctx);
  });

  it("answers 429 after 5 tries from one client, for any addresses", async () => {
    const ctx = newCtx();
    const t = throttles();
    for (let i = 0; i < 5; i++) {
      await forgotPasswordRoute(ctx, fakeReq(`free${i}@example.com`), new FakeRes() as unknown as ServerResponse, t, "one-client", quietSender());
      await resetMailsSettled(ctx);
    }
    const sixth = forgotPasswordRoute(ctx, fakeReq("free5@example.com"), new FakeRes() as unknown as ServerResponse, t, "one-client", quietSender());
    await expect(sixth).rejects.toMatchObject({ status: 429 });
    await resetMailsSettled(ctx);
  });
});
