import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ auditFails: false, oldKeysLeft: false, onAudit: undefined as (() => void) | undefined }));

// Two faults for the store tests: an audit line that cannot be written, and a credential store that leaves an old key behind.
vi.mock("../src/auth/audit.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/auth/audit.js")>();
  return {
    ...m,
    prepareAuditLocked: (...a: Parameters<typeof m.prepareAuditLocked>) => {
      const real = m.prepareAuditLocked(...a);
      return {
        write: () => {
          flags.onAudit?.();
          if (flags.auditFails) throw new Error("disk full");
          real.write();
        },
        close: () => real.close(),
      };
    },
  };
});
vi.mock("../src/credentials/store.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/credentials/store.js")>();
  return {
    ...m,
    removeCredentialsLocked: (...a: Parameters<typeof m.removeCredentialsLocked>) => {
      const r = m.removeCredentialsLocked(...a);
      return flags.oldKeysLeft ? { ...r, oldKeysLeft: 1 } : r;
    },
  };
});

import { auditPath } from "../src/auth/audit.js";
import { credentialsPath } from "../src/credentials/store.js";
import { acceptDelivery, type DeliveryDeps } from "../src/server/api-webhooks.js";
import {
  checkDelivery, createWebhook, deleteWebhook, listWebhooks, loadDeliveries, MAX_WEBHOOKS, saveDeliveries, parseWebhookBody, PendingWork, recordDelivery, recoverWebhooks, ReplayGuard, signDelivery, webhookSecret, webhooksPath,
  WebhookError, type WebhookRecord,
} from "../src/webhooks/webhooks.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const KEY = "unit-test-key-not-real";
const NOW = 1_800_000_000_000;
const nowS = NOW / 1000;
const body = Buffer.from('{"ticket":"7"}');
const empty = Buffer.alloc(0);

function check(over: Partial<Parameters<typeof checkDelivery>[0]> = {}) {
  const ts = String(nowS);
  return checkDelivery({
    hookId: "h1", secret: KEY, raw: body, timestamp: ts, delivery: "d1", signature: signDelivery(KEY, ts, "d1", body), nowMs: NOW, notBeforeMs: 0, guard: new ReplayGuard(), ...over,
  });
}
const signed = (ts: number, delivery = "d1", raw = body) => ({ timestamp: String(ts), delivery, raw, signature: signDelivery(KEY, String(ts), delivery, raw) });

describe("checkDelivery", () => {
  it("accepts a fresh signed delivery and does not record it", () => {
    const guard = new ReplayGuard();
    expect(check({ guard })).toEqual({ ok: true });
    expect(guard.seen("h1:d1", NOW)).toBe(false);
  });
  it("refuses a wrong, missing or malformed signature with 401", () => {
    expect(check({ signature: signDelivery("another-key-not-real", String(nowS), "d1", body) })).toMatchObject({ ok: false, status: 401 });
    expect(check({ signature: "" })).toMatchObject({ status: 401 });
    expect(check({ signature: signDelivery(KEY, String(nowS), "d1", body).replace("sha256=", "sha1=") })).toMatchObject({ status: 401 });
    expect(check({ signature: "sha256=abcd" })).toMatchObject({ status: 401 });
  });
  it("refuses a changed body, timestamp or delivery id", () => {
    expect(check({ raw: Buffer.from('{"ticket":"8"}') })).toMatchObject({ status: 401 });
    expect(check({ timestamp: String(nowS + 1) })).toMatchObject({ status: 401 });
    expect(check({ delivery: "d2" })).toMatchObject({ status: 401 });
  });
  it("keeps the time window: 300 s back, 60 s ahead", () => {
    expect(check(signed(nowS - 299))).toEqual({ ok: true });
    expect(check(signed(nowS - 301))).toMatchObject({ ok: false, status: 401 });
    expect(check(signed(nowS + 60))).toEqual({ ok: true });
    expect(check(signed(nowS + 61))).toMatchObject({ ok: false, status: 401 });
  });
  it("refuses a timestamp older than the process", () => {
    expect(check({ ...signed(nowS - 100), notBeforeMs: NOW - 50_000 })).toMatchObject({ status: 401 });
    expect(check({ ...signed(nowS - 100), notBeforeMs: NOW - 150_000 })).toEqual({ ok: true });
  });
  it("answers 409 for a recorded delivery of the same webhook only, and forgets an expired one", () => {
    const guard = new ReplayGuard();
    recordDelivery(guard, "h1", "d1", String(nowS), NOW);
    expect(check({ guard })).toMatchObject({ status: 409 });
    expect(check({ guard, hookId: "h2" })).toEqual({ ok: true });
    expect(guard.hasRoom(NOW + 400_000)).toBe(true);
    expect(guard.seen("h1:d1", NOW + 400_000)).toBe(false);
  });
  it("answers 503 when the guard is full, and does not record it", () => {
    const guard = new ReplayGuard(1);
    recordDelivery(guard, "h1", "d0", String(nowS), NOW);
    expect(check({ guard })).toMatchObject({ status: 503 });
    expect(guard.seen("h1:d1", NOW)).toBe(false);
  });
});

describe("parseWebhookBody", () => {
  it("takes an empty body, {} and a ticket as text or number", () => {
    expect(parseWebhookBody(empty)).toEqual({});
    expect(parseWebhookBody(Buffer.from("{}"))).toEqual({});
    expect(parseWebhookBody(Buffer.from('{"ticket":"42"}'))).toEqual({ ticket: "42" });
    expect(parseWebhookBody(Buffer.from('{"ticket":42}'))).toEqual({ ticket: "42" });
  });
  it("refuses anything else", () => {
    for (const text of ['{"ticket":"1","x":1}', "[]", "null", "{not json", '{"ticket":"a b"}', '{"ticket":"a\\u0000b"}', '{"ticket":-1}', '{"ticket":1.5}']) {
      expect(parseWebhookBody(Buffer.from(text))).toBeUndefined();
    }
  });
});

describe("acceptDelivery", () => {
  const hook: WebhookRecord = { id: "a".repeat(24), watcher: "w1", owner: randomUUID(), credential: randomUUID(), created: new Date(NOW).toISOString(), by: randomUUID() };
  function world(source = "issues") {
    const state = { present: true, run: true, secret: KEY as string | undefined, throws: false };
    const kicks: [string, string | undefined][] = [];
    const logs: string[] = [];
    const deps: DeliveryDeps = {
      secretOf: () => {
        if (state.throws) throw new Error("keychain locked");
        return state.secret;
      },
      watcher: (id) => (state.present && id === "w1" ? { id, source } : undefined),
      kick: (id, t) => {
        if (!state.run) return false;
        kicks.push([id, t]);
        return true;
      },
      nowMs: NOW,
      notBeforeMs: 0,
      guard: new ReplayGuard(),
      work: new PendingWork(),
      persist: () => undefined,
      log: (m) => logs.push(m),
    };
    return { state, kicks, logs, deps };
  }
  const input = (ts = nowS, delivery = "d1", raw = empty, contentType: unknown = undefined) => {
    const s = signed(ts, delivery, raw);
    return { signature: s.signature, timestamp: s.timestamp, delivery, contentType, raw };
  };

  it("starts the check once for a valid call, and refuses the replay", () => {
    const w = world();
    expect(acceptDelivery(w.deps, hook, input())).toEqual({ status: 202, body: { ok: true, watcher: "w1", check: "started" } });
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 409 });
    expect(w.kicks).toEqual([["w1", undefined]]);
  });
  it("passes a ticket of an issues watcher on and echoes it", () => {
    const w = world();
    const r = acceptDelivery(w.deps, hook, input(nowS, "d2", Buffer.from('{"ticket":7}'), "application/json"));
    expect(r).toEqual({ status: 202, body: { ok: true, watcher: "w1", check: "started", ticket: "7" } });
    expect(w.kicks).toEqual([["w1", "7"]]);
    expect(w.deps.work.all()).toEqual([{ hook: hook.id, watcher: "w1", ticket: "7" }]); // until a check has finished it
  });
  it("saves the ticket as unfinished work before the kick, and gives back only what a refused call added", () => {
    const w = world();
    const ticket = (delivery: string) => input(nowS, delivery, Buffer.from('{"ticket":7}'), "application/json");
    const saves: number[] = [];
    w.deps.persist = () => void saves.push(w.deps.work.all().length);
    w.state.run = false;
    expect(acceptDelivery(w.deps, hook, ticket("d1"))).toMatchObject({ status: 409 });
    expect(saves).toEqual([1, 0]);
    w.state.run = true;
    expect(acceptDelivery(w.deps, hook, ticket("d1"))).toMatchObject({ status: 202 });
    w.state.run = false;
    expect(acceptDelivery(w.deps, hook, ticket("d2"))).toMatchObject({ status: 409 });
    expect(w.deps.work.all()).toHaveLength(1); // the ticket of the accepted call still waits
    w.deps.persist = () => { throw new Error("disk full"); };
    expect(acceptDelivery(w.deps, hook, input(nowS, "d3", Buffer.from('{"ticket":8}'), "application/json"))).toMatchObject({ status: 503 });
    expect(w.deps.work.all().map((x) => x.ticket)).toEqual(["7"]);
  });
  it("starts nothing for a wrong signature or an old timestamp", () => {
    const w = world();
    expect(acceptDelivery(w.deps, hook, { ...input(), signature: signDelivery("another-key-not-real", String(nowS), "d1", empty) })).toMatchObject({ status: 401 });
    expect(acceptDelivery(w.deps, hook, input(nowS - 301))).toMatchObject({ status: 401 });
    expect(acceptDelivery(w.deps, hook, { ...input(), signature: undefined })).toMatchObject({ status: 401 });
    expect(w.kicks).toEqual([]);
  });
  it("does not use up the delivery id when the watcher is gone or not running", () => {
    const w = world();
    w.state.present = false;
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 409 });
    w.state.present = true;
    w.state.run = false;
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 409 });
    w.state.run = true;
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 202 });
    expect(w.kicks).toHaveLength(1);
  });
  it("answers 401 for a missing secret and 503 when the secret cannot be read", () => {
    const w = world();
    w.state.secret = undefined;
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 401 });
    w.state.throws = true;
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 503 });
    expect(w.kicks).toEqual([]);
  });
  it("refuses a body that is not JSON, a bad body and a ticket the watcher does not take", () => {
    const w = world();
    expect(acceptDelivery(w.deps, hook, input(nowS, "d1", Buffer.from("{}"), "text/plain"))).toMatchObject({ status: 415 });
    expect(acceptDelivery(w.deps, hook, input(nowS, "d1", Buffer.from("[]"), "application/json"))).toMatchObject({ status: 400 });
    expect(acceptDelivery(w.deps, hook, input(nowS, "d1", Buffer.from('{"ticket":"PROJ-1"}'), "application/json"))).toMatchObject({ status: 400 });
    const ci = world("ci-failures");
    expect(acceptDelivery(ci.deps, hook, input(nowS, "d1", Buffer.from('{"ticket":"7"}'), "application/json"))).toMatchObject({ status: 400 });
    expect([...w.kicks, ...ci.kicks]).toEqual([]);
  });
  it("refuses the monitor like a missing watcher", () => {
    const w = world("monitor");
    expect(acceptDelivery(w.deps, hook, input())).toMatchObject({ status: 409 });
  });
  it("logs neither the secret nor the signature", () => {
    const w = world();
    const i = input();
    acceptDelivery(w.deps, hook, i);
    w.state.secret = undefined;
    acceptDelivery(w.deps, hook, input(nowS, "d9"));
    const text = w.logs.join("\n");
    expect(w.logs.length).toBeGreaterThan(0);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(i.signature);
  });
});

describe("the webhook store", () => {
  let kc: FakeKeychain;
  const admin = randomUUID();
  beforeAll(() => {
    kc = fakeKeychain();
  });
  afterEach(() => {
    flags.auditFails = false;
    flags.oldKeysLeft = false;
    flags.onAudit = undefined;
  });
  afterAll(() => kc.remove());

  // A kill is played by putting back the files as they were at that moment: no catch block of the creation has run on them.
  it("undoes a creation that was killed after the credential was saved", () => {
    const before = listWebhooks().length;
    let files: [string, string] | undefined;
    flags.onAudit = () => { files = [readFileSync(webhooksPath(), "utf8"), readFileSync(credentialsPath(), "utf8")]; };
    const { hook } = createWebhook({ watcher: "w1", by: admin });
    flags.onAudit = undefined;
    if (!files) throw new Error("the audit line was not written");
    writeFileSync(webhooksPath(), files[0]);
    writeFileSync(credentialsPath(), files[1]);
    expect(files[1]).toContain(hook.credential);
    expect(listWebhooks()).toHaveLength(before); // unfinished: it is no webhook
    expect(recoverWebhooks()).toBe(1);
    expect(readFileSync(webhooksPath(), "utf8")).not.toContain(hook.id);
    expect(readFileSync(credentialsPath(), "utf8")).not.toContain(hook.credential);
    expect(recoverWebhooks()).toBe(0);
  });

  it("undoes a creation that was killed before the credential was saved, at the next create", () => {
    const { hook } = createWebhook({ watcher: "w1", by: admin });
    deleteWebhook(hook.id, admin);
    const file = JSON.parse(readFileSync(webhooksPath(), "utf8")) as { version: 1; hooks: unknown[] };
    writeFileSync(webhooksPath(), JSON.stringify({ ...file, hooks: [...file.hooks, { ...hook, pending: true }] }));
    const next = createWebhook({ watcher: "w1", by: admin });
    expect(readFileSync(webhooksPath(), "utf8")).not.toContain(hook.id);
    expect(webhookSecret(next.hook)).toBe(next.secret);
    deleteWebhook(next.hook.id, admin);
  });

  it("creates a webhook whose secret is only in the encrypted credential", () => {
    const { hook, secret } = createWebhook({ watcher: "w1", by: admin });
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(listWebhooks().map((h) => h.id)).toContain(hook.id);
    expect(readFileSync(webhooksPath(), "utf8")).not.toContain(secret);
    expect(readFileSync(credentialsPath(), "utf8")).not.toContain(secret);
    expect(webhookSecret(hook)).toBe(secret);
    const line = readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target?: string }).find((e) => e.target === `webhook:${hook.id}`);
    expect(line?.action).toBe("credential-add");
  });

  it("keeps nothing and returns no secret when the audit line cannot be written", () => {
    const before = listWebhooks().length;
    flags.auditFails = true;
    expect(() => createWebhook({ watcher: "w1", by: admin })).toThrow(WebhookError);
    expect(listWebhooks()).toHaveLength(before);
    const file = readFileSync(credentialsPath(), "utf8");
    expect(file.match(/"name":/g)?.length ?? 0).toBe(before);
  });

  it("remembers accepted deliveries across a restart, and unfinished tickets until they are done", () => {
    const guard = new ReplayGuard();
    const work = new PendingWork();
    const seven = { hook: "a".repeat(24), watcher: "w1", ticket: "7" };
    recordDelivery(guard, "h1", "d1", String(nowS), NOW);
    expect(work.add(seven)).toBe(true);
    expect(work.add({ ...seven })).toBe(false);
    saveDeliveries(guard, work, NOW);
    expect(check({ guard: loadDeliveries(NOW + 1000).guard, nowMs: NOW + 1000 })).toMatchObject({ ok: false, status: 409 });
    const late = loadDeliveries(NOW + 400_000);
    expect(late.guard.entries(NOW + 400_000)).toEqual([]);
    expect(late.work.of("w1")).toEqual([seven]); // it does not expire with its delivery
    expect(late.work.done("w2", "7")).toBe(false);
    expect(late.work.done("w1", "7")).toBe(true);
    saveDeliveries(late.guard, late.work, NOW + 400_000);
    expect(loadDeliveries(NOW + 400_000).work.all()).toEqual([]);
  });

  it("keeps everything when the audit line of a delete cannot be written", () => {
    const { hook } = createWebhook({ watcher: "w1", by: admin });
    flags.auditFails = true;
    expect(() => deleteWebhook(hook.id, admin)).toThrow();
    flags.auditFails = false;
    expect(listWebhooks().some((h) => h.id === hook.id)).toBe(true);
    expect(webhookSecret(hook)).toBeDefined();
    expect(deleteWebhook(hook.id, admin)).toEqual({ removed: true });
  });

  it("saves the reservation before the check starts", () => {
    const hook: WebhookRecord = { id: "b".repeat(24), watcher: "w1", owner: randomUUID(), credential: randomUUID(), created: new Date(NOW).toISOString(), by: randomUUID() };
    const order: string[] = [];
    const guard = new ReplayGuard();
    const deps: DeliveryDeps = {
      secretOf: () => KEY, watcher: (id) => ({ id, source: "issues" }), kick: () => { order.push("kick"); return true; }, nowMs: NOW, notBeforeMs: 0, guard, work: new PendingWork(),
      persist: () => { order.push(`persist:${guard.entries(NOW).length}`); },
    };
    const s = signed(nowS, "d1", empty);
    const i = { signature: s.signature, timestamp: s.timestamp, delivery: "d1", contentType: undefined, raw: empty };
    expect(acceptDelivery(deps, hook, i)).toMatchObject({ status: 202 });
    expect(order).toEqual(["persist:1", "kick"]);
  });

  it("starts nothing and answers 503 when the reservation cannot be saved, and the same delivery works once saving works", () => {
    const hook: WebhookRecord = { id: "c".repeat(24), watcher: "w1", owner: randomUUID(), credential: randomUUID(), created: new Date(NOW).toISOString(), by: randomUUID() };
    const kicked: string[] = [];
    let saving = false;
    const deps: DeliveryDeps = {
      secretOf: () => KEY, watcher: (id) => ({ id, source: "issues" }), kick: (id) => { kicked.push(id); return true; }, nowMs: NOW, notBeforeMs: 0,
      guard: new ReplayGuard(),
      work: new PendingWork(),
      persist: () => { if (!saving) throw new Error("disk full"); },
    };
    const s = signed(nowS, "d1", empty);
    const i = { signature: s.signature, timestamp: s.timestamp, delivery: "d1", contentType: undefined, raw: empty };
    expect(acceptDelivery(deps, hook, i)).toMatchObject({ status: 503 });
    expect(kicked).toEqual([]);
    saving = true;
    expect(acceptDelivery(deps, hook, i)).toMatchObject({ status: 202 });
    expect(kicked).toEqual(["w1"]);
  });

  it("gives the reservation back when the watcher refuses, so the delivery id is not used up", () => {
    const hook: WebhookRecord = { id: "d".repeat(24), watcher: "w1", owner: randomUUID(), credential: randomUUID(), created: new Date(NOW).toISOString(), by: randomUUID() };
    const guard = new ReplayGuard();
    let running = false;
    const deps: DeliveryDeps = {
      secretOf: () => KEY, watcher: (id) => ({ id, source: "issues" }), kick: () => running, nowMs: NOW, notBeforeMs: 0, guard, work: new PendingWork(),
      persist: () => undefined,
    };
    const s = signed(nowS, "d1", empty);
    const i = { signature: s.signature, timestamp: s.timestamp, delivery: "d1", contentType: undefined, raw: empty };
    expect(acceptDelivery(deps, hook, i)).toMatchObject({ status: 409 });
    expect(guard.seen(`${hook.id}:d1`, NOW)).toBe(false);
    running = true;
    expect(acceptDelivery(deps, hook, i)).toMatchObject({ status: 202 });
  });

  it("removes the record and the credential", () => {
    const { hook } = createWebhook({ watcher: "w1", by: admin });
    expect(deleteWebhook(hook.id, admin)).toEqual({ removed: true });
    expect(listWebhooks().some((h) => h.id === hook.id)).toBe(false);
    expect(webhookSecret(hook)).toBeUndefined();
    expect(deleteWebhook(hook.id, admin)).toEqual({ removed: false });
  });

  it("keeps the record while the credential store has an old key left, and a repeat finishes it", () => {
    const { hook } = createWebhook({ watcher: "w1", by: admin });
    flags.oldKeysLeft = true;
    expect(deleteWebhook(hook.id, admin)).toEqual({ removed: false, pending: true });
    expect(listWebhooks().some((h) => h.id === hook.id)).toBe(true);
    expect(webhookSecret(hook)).toBeUndefined();
    flags.oldKeysLeft = false;
    expect(deleteWebhook(hook.id, admin)).toEqual({ removed: true });
    expect(listWebhooks().some((h) => h.id === hook.id)).toBe(false);
  });

  it("refuses the webhook past the limit", () => {
    const keep = readFileSync(webhooksPath(), "utf8");
    const hooks = Array.from({ length: MAX_WEBHOOKS }, (_, n) => ({
      id: n.toString(16).padStart(24, "0"), watcher: "w1", owner: admin, credential: randomUUID(), created: new Date(NOW).toISOString(), by: admin,
    }));
    writeFileSync(webhooksPath(), JSON.stringify({ version: 1, hooks }));
    try {
      expect(() => createWebhook({ watcher: "w1", by: admin })).toThrow(/at most/);
    } finally {
      writeFileSync(webhooksPath(), keep);
    }
  });
});
