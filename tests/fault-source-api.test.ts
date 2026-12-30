// A Sentry issue webhook over a real server with the real Sentry plugin loaded from config.yaml (#1801). One server for all cases; the details are
// in fault-source-store.test.ts, fault-source-webhook.test.ts and sentry-plugin.test.ts.
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addCredential } from "../src/credentials/store.js";
import { sourceFingerprint } from "../src/product-faults/model.js";
import { fakeSentry, installationPayload, sentryIssuePayload } from "./fixtures/fake-sentry.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let tmp: string;
let home: string;
let saved: string | undefined;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let admin: TestSession;
let sentry: ReturnType<typeof fakeSentry>;
const clock = Date.parse("2026-12-01T10:00:00.000Z");
const logs: string[] = [];
const SHOP_SECRET = "placeholder-sentry-shop-secret-0001";
const APP_SECRET = "placeholder-sentry-app-secret-0002";
const TOKEN = "placeholder-sentry-auth-token-0003";
const ALERT_TOKEN = "placeholder-alert-token-not-real-0004";
const idOf = (key: string, repo = "acme/shop") => sourceFingerprint(repo, "sentry", key);

const yaml = (module: string) => `plugins:
  - module: ${JSON.stringify(module)}
product_signals:
  repositories:
    acme/shop:
      webhook:
        secret: shop-alerts
      fault_source:
        source: sentry
        webhook_secret: sentry-shop-client
        credential: sentry-token
        settings:
          organization: acme-org
          project: web-shop
    acme/app:
      fault_source:
        source: sentry
        webhook_secret: sentry-app-client
        credential: sentry-token
        settings:
          organization: acme-org
          project: web-shop
    acme/nosecret:
      fault_source:
        source: sentry
        webhook_secret: not-stored
        credential: sentry-token
        settings:
          organization: acme-org
          project: web-shop
    acme/plain:
      webhook:
        secret: shop-alerts
`;

const get = async (path: string) => {
  const r = await fetch(base + path, { headers: admin.headers("GET") });
  return { status: r.status, text: await r.text() };
};
const list = async (repo: string) => (JSON.parse((await get(`/api/product-faults?repo=${repo}`)).text) as { faults: { id: string; kind: string; count: number }[] }).faults;
const detail = async (id: string) => (JSON.parse((await get(`/api/product-faults/${id}`)).text) as { fault: Record<string, unknown> }).fault;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "fault-source-api-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), yaml(resolve("plugins/sentry/sentry-plugin.mjs")));
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    signInClock: () => clock,
    log: (m) => void logs.push(m),
  }));
  admin = await signInAs(base);
  for (const [name, secret] of [["sentry-shop-client", SHOP_SECRET], ["sentry-app-client", APP_SECRET], ["sentry-token", TOKEN], ["shop-alerts", ALERT_TOKEN]] as const) {
    addCredential({ userId: admin.user.id, type: "token", name, secret });
  }
  sentry = fakeSentry({ base, secret: SHOP_SECRET });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("a Sentry issue webhook", () => {
  it("records a created issue as one fault with its link, culprit and frame, and does not count a resend", async () => {
    const a = await sentry.send("acme/shop", sentryIssuePayload());
    expect(a.status).toBe(200);
    expect(JSON.parse(a.text)).toEqual({ ok: true, id: idOf("4501234567"), count: 1, created: true });
    const faults = await list("acme/shop");
    expect(faults).toMatchObject([{ id: idOf("4501234567"), kind: "alert", count: 1 }]);
    const d = await detail(idOf("4501234567"));
    expect(d).toMatchObject({
      frame: "at addItem (app/cart.js)",
      source: { name: "sentry", link: "https://example.invalid/organizations/acme-org/issues/4501234567/", culprit: "app/cart.js in addItem" },
    });
    const again = await sentry.send("acme/shop", sentryIssuePayload());
    expect(JSON.parse(again.text)).toMatchObject({ created: false, count: 1 });
    expect(await list("acme/shop")).toHaveLength(1);
  });

  it("answers a wrong or missing signature with the text of an unknown repository and stores nothing", async () => {
    const payload = sentryIssuePayload({ issue: { id: "5000001" } });
    const wrong = await fakeSentry({ base, secret: "another-secret" }).send("acme/shop", payload);
    const missing = await sentry.send("acme/shop", payload, { headers: { "sentry-hook-signature": "" } });
    const unknown = await sentry.send("acme/unknown", payload);
    expect([wrong.status, missing.status, unknown.status]).toEqual([401, 401, 401]);
    expect(new Set([wrong.text, missing.text, unknown.text]).size).toBe(1);
    expect((await list("acme/shop")).map((f) => f.id)).not.toContain(idOf("5000001"));
  });

  it("ignores an installation, another action and another project, and stores nothing", async () => {
    const before = (await list("acme/shop")).length;
    const answers = [
      await sentry.send("acme/shop", installationPayload(), { resource: "installation" }),
      await sentry.send("acme/shop", sentryIssuePayload({ action: "resolved", issue: { id: "5000002" } })),
      await sentry.send("acme/shop", sentryIssuePayload({ issue: { id: "5000003", project: { slug: "other-project" } } })),
    ];
    for (const a of answers) expect([a.status, JSON.parse(a.text)]).toEqual([200, { ok: true, ignored: true }]);
    expect(await list("acme/shop")).toHaveLength(before);
  });

  it("answers 401 for a repository without a fault source and for a missing stored secret, and 413 over 256 KiB", async () => {
    const payload = sentryIssuePayload({ issue: { id: "5000004" } });
    expect((await sentry.send("acme/plain", payload)).status).toBe(401);
    expect((await fakeSentry({ base, secret: "x" }).send("acme/nosecret", payload)).status).toBe(401);
    const big = await sentry.send("acme/shop", sentryIssuePayload({ issue: { id: "5000005", title: "t".repeat(300_000) } }));
    expect(big.status).toBe(413);
  });

  it("still records an X-Signature alert of the same repository on the alert path", async () => {
    const body = JSON.stringify({ title: "TypeError: plain alert", stack: "at f (app.js:1:2)" });
    const sign = "sha256=" + createHmac("sha256", ALERT_TOKEN).update(body).digest("hex");
    const r = await fetch(`${base}/api/product-signals/acme/shop`, { method: "POST", headers: { "content-type": "application/json", "x-signature": sign }, body });
    expect(r.status).toBe(200);
    expect(JSON.parse(await r.text())).toMatchObject({ ok: true, created: true, count: 1 });
  });

  it("checks each repository with its own secret, posted in turn", async () => {
    const payload = sentryIssuePayload({ issue: { id: "6000001" } });
    const shop = sentry;
    const app = fakeSentry({ base, secret: APP_SECRET });
    expect((await shop.send("acme/shop", payload)).status).toBe(200);
    expect((await app.send("acme/app", payload)).status).toBe(200);
    expect((await shop.send("acme/app", payload)).status).toBe(401);
    expect((await app.send("acme/shop", payload)).status).toBe(401);
    expect((await shop.send("acme/shop", payload)).status).toBe(200);
    expect((await list("acme/app")).map((f) => f.id)).toEqual([idOf("6000001", "acme/app")]);
  });

  it("keeps every secret out of the answers, the log and the stored files", async () => {
    const a = await sentry.send("acme/shop", sentryIssuePayload({ issue: { id: "7000001" } }));
    const stored = readdirSync(home).filter((n) => n.startsWith("product-faults")).map((n) => readFileSync(join(home, n), "utf8")).join("\n");
    const all = [a.text, logs.join("\n"), stored, (await get(`/api/product-faults/${idOf("7000001")}`)).text].join("\n");
    expect(stored).toContain(idOf("7000001"));
    for (const secret of [SHOP_SECRET, APP_SECRET, TOKEN, ALERT_TOKEN]) expect(all).not.toContain(secret);
  });

  it("leaves out a stored link when a credential added later holds it", async () => {
    const link = "https://example.invalid/organizations/acme-org/issues/8000001/";
    await sentry.send("acme/shop", sentryIssuePayload({ issue: { id: "8000001", permalink: link } }));
    expect(((await detail(idOf("8000001"))).source as { link?: string }).link).toBe(link);
    addCredential({ userId: admin.user.id, type: "token", name: "link-as-secret", secret: link });
    const after = (await detail(idOf("8000001"))).source as { name: string; link?: string; culprit?: string };
    expect(after).toMatchObject({ name: "sentry", culprit: "app/cart.js in addItem" });
    expect(after).not.toHaveProperty("link");
  });
});
