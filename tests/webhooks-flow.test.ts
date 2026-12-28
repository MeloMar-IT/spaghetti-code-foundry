import { readFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../src/config.js";
import { credentialsPath } from "../src/credentials/store.js";
import { signDelivery, webhooksPath } from "../src/webhooks/webhooks.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// The real chain: routes, webhook store, encrypted credential, replay guard and the manager's dispatch. Only the start of a watcher's
// check is replaced (a spy on kickNow) where a check must "start"; with no spy the real manager answers "not running".
// tests/webhooks-watcher.test.ts goes on to a real running watcher.

let saved: string | undefined;
let tmp: string;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let ctx: Awaited<ReturnType<typeof startTestServer>>["ctx"];
let admin: TestSession;
let hookId: string;
let secret: string;
const kicks = vi.fn((_id: string, _t?: string) => true);

const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { ...admin.headers("POST"), "content-type": "application/json" }, body: JSON.stringify(body) });

function deliver(id: string, delivery: string, raw = "", over: { secret?: string; ts?: number; signature?: string } = {}) {
  const ts = String(over.ts ?? Math.trunc(Date.now() / 1000));
  const sig = over.signature ?? signDelivery(over.secret ?? secret, ts, delivery, Buffer.from(raw));
  return fetch(`${base}/api/webhooks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-foundry-delivery": delivery, "x-foundry-timestamp": ts, "x-foundry-signature": sig },
    body: raw === "" ? undefined : raw,
  });
}

/** The server's clock: `offset` moves it, and `onClock` is told of each reading (a delivery reads it when its head has arrived). */
let offset = 0;
let onClock: (() => void) | undefined;
const clock = () => {
  const now = Date.now() + offset;
  onClock?.();
  return now;
};

/** Sends the head and a part of the body, does `between` once the server handles the call, then sends the rest. Resolves to the status. */
async function splitUpload(id: string, key: string, delivery: string, raw: string, between: () => Promise<void> | void): Promise<number> {
  const ts = String(Math.trunc(Date.now() / 1000));
  const seen = new Promise<void>((r) => { onClock = r; });
  const req = request(`${base}/api/webhooks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(raw.length), "x-foundry-delivery": delivery, "x-foundry-timestamp": ts, "x-foundry-signature": signDelivery(key, ts, delivery, Buffer.from(raw)) },
  });
  const answer = new Promise<number>((done, fail) => {
    req.on("response", (res) => { res.resume(); done(res.statusCode ?? 0); });
    req.on("error", fail);
  });
  try {
    req.write(raw.slice(0, 5));
    await Promise.race([seen, answer]);
    onClock = undefined;
    await between();
    req.end(raw.slice(5));
    return await answer;
  } catch (e) {
    answer.catch(() => undefined); // the destroyed request rejects it; the first error is the one to report
    req.destroy();
    throw e;
  } finally {
    onClock = undefined;
  }
}

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "webhooks-flow-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  mkdirSync(join(tmp, "repo"));
  ({ close, ctx, base } = await startTestServer({ repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, signInClock: clock, log: () => {} }));
  admin = await signInAs(base);
  saveConfig({ ...loadConfig(), watchers: [{ id: "app-w", github_repo: "acme/app", enabled: true }] });
  ctx.reloadConfig();
  vi.spyOn(ctx.watchers, "kickNow").mockImplementation(kicks);
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("signed webhooks over HTTP", () => {
  it("creates a webhook: the secret is shown once and stored nowhere in the clear", async () => {
    const r = await post("/api/admin/webhooks", { watcher: "app-w" });
    expect(r.status).toBe(201);
    const made = (await r.json()) as { webhook: { id: string; path: string }; secret: string };
    hookId = made.webhook.id;
    secret = made.secret;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(made.webhook.path).toBe(`/api/webhooks/${hookId}`);
    const list = await (await fetch(`${base}/api/admin/webhooks`, { headers: admin.headers() })).text();
    expect(list).toContain(hookId);
    expect(list).not.toContain(secret);
    expect(readFileSync(webhooksPath(), "utf8")).not.toContain(secret);
    expect(readFileSync(credentialsPath(), "utf8")).not.toContain(secret);
    expect((await post("/api/admin/webhooks", { watcher: "nope" })).status).toBe(400);
  });

  it("starts the check once, and refuses the same delivery again", async () => {
    const r = await deliver(hookId, "d-1", '{"ticket":"5"}');
    expect(r.status, await r.clone().text()).toBe(202);
    expect(await r.json()).toMatchObject({ ok: true, watcher: "app-w", check: "started", ticket: "5" });
    expect(kicks).toHaveBeenCalledWith("app-w", "5");
    expect((await deliver(hookId, "d-1", '{"ticket":"5"}')).status).toBe(409);
    expect(kicks).toHaveBeenCalledTimes(1);
  });

  it("refuses a wrong signature, an old timestamp and an unknown webhook, and starts nothing", async () => {
    const before = kicks.mock.calls.length;
    expect((await deliver(hookId, "d-2", "", { secret: "another-key-not-real" })).status).toBe(401);
    expect((await deliver(hookId, "d-3", "", { ts: Math.trunc(Date.now() / 1000) - 400 })).status).toBe(401);
    expect((await deliver("0".repeat(24), "d-4")).status).toBe(401);
    expect((await deliver(hookId, "d-5", "x".repeat(20_000))).status).toBe(413);
    expect(kicks.mock.calls.length).toBe(before);
  });

  it("does not use up a delivery id when the watcher is not running", async () => {
    kicks.mockReturnValueOnce(false);
    expect((await deliver(hookId, "d-6")).status).toBe(409);
    expect((await deliver(hookId, "d-6")).status).toBe(202);
  });

  it("refuses a call whose webhook is deleted while its body is still arriving", async () => {
    const made = (await (await post("/api/admin/webhooks", { watcher: "app-w" })).json()) as { webhook: { id: string }; secret: string };
    const first = await deliver(made.webhook.id, "e-1", "", { secret: made.secret });
    expect(first.status).toBe(202); // warms the secret cache
    const before = kicks.mock.calls.length;
    const status = await splitUpload(made.webhook.id, made.secret, "e-2", '{"ticket":"9"}', async () => {
      const d = await fetch(`${base}/api/admin/webhooks/${made.webhook.id}`, { method: "DELETE", headers: admin.headers("DELETE") });
      expect(d.status).toBe(200);
    });
    expect(status).toBe(401);
    expect(kicks.mock.calls.length).toBe(before);
  });

  it("refuses a call whose timestamp expires while its body is still arriving", async () => {
    const before = kicks.mock.calls.length;
    try {
      expect(await splitUpload(hookId, secret, "g-1", '{"ticket":"9"}', () => { offset = 400_000; })).toBe(401);
    } finally {
      offset = 0;
    }
    expect(kicks.mock.calls.length).toBe(before);
    // the same upload in time is accepted, so the refusal above was about the time only
    expect(await splitUpload(hookId, secret, "g-1", '{"ticket":"9"}', () => undefined)).toBe(202);
  });

  it("answers 409 from the real manager when the watcher is not running, and keeps the delivery id", async () => {
    // no watcher is started in this test: the real WatcherManager answers, not the spy
    kicks.mockClear();
    vi.mocked(ctx.watchers.kickNow).mockRestore();
    const made = (await (await post("/api/admin/webhooks", { watcher: "app-w" })).json()) as { webhook: { id: string }; secret: string };
    for (let i = 0; i < 2; i++) {
      const r = await deliver(made.webhook.id, "f-1", "", { secret: made.secret });
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "the watcher is not running now" }); // the second time too: not "received already"
    }
    expect(kicks).not.toHaveBeenCalled();
    await fetch(`${base}/api/admin/webhooks/${made.webhook.id}`, { method: "DELETE", headers: admin.headers("DELETE") });
  });

  it("answers 401 after the webhook is deleted", async () => {
    const d = await fetch(`${base}/api/admin/webhooks/${hookId}`, { method: "DELETE", headers: admin.headers("DELETE") });
    expect(d.status).toBe(200);
    expect((await deliver(hookId, "d-7")).status).toBe(401);
    expect((await fetch(`${base}/api/admin/webhooks/${hookId}`, { method: "DELETE", headers: admin.headers("DELETE") })).status).toBe(404);
  });
});
