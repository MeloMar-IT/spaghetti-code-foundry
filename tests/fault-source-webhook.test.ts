import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { StoreError } from "../src/auth/store.js";
import type { FaultSourceHandle, FaultWebhookAnswer, FaultWebhookRequest } from "../src/fault-sources/contract.js";
import { FaultSourceError } from "../src/fault-sources/contract.js";
import { sourceFingerprint } from "../src/product-faults/model.js";
import { productFaultsFile, readProductFaults } from "../src/product-faults/store.js";
import { readFaultResolved, resolvedFile, sourcesFile } from "../src/product-faults/source-store.js";
import type { LockFn } from "../src/server/api-product-faults.js";
import { answerSourceWebhook, pluginHeaders, SOURCE_REFUSED, type SourceWebhookInput } from "../src/server/fault-source-webhook.js";
import { HttpError } from "../src/server/http.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { madeByTest } from "./setup-data-catalogue.js";

// answerSourceWebhook with a fake plugin handle and the real store in the temporary data folder (#1801): every answer kind and failure.

const SECRET = "placeholder-source-secret-not-real-0001";
const NOW = new Date("2026-12-01T10:00:00.000Z");
const direct: LockFn = (fn) => fn();
let kc: FakeKeychain;
beforeAll(() => {
  kc = fakeKeychain();
});
afterAll(() => kc.remove());
afterEach(() => {
  for (const f of [productFaultsFile(), sourcesFile(productFaultsFile()), resolvedFile(productFaultsFile())]) rmSync(f, { recursive: true, force: true });
});

const handleOf = (answer: () => FaultWebhookAnswer | Promise<FaultWebhookAnswer>, seen: FaultWebhookRequest[] = []): FaultSourceHandle => ({
  name: "fake",
  plugin: "p.mjs",
  webhook: async (r) => {
    seen.push(r);
    return answer();
  },
});
const fault = (key = "k1"): FaultWebhookAnswer => ({ kind: "fault", fault: { key, title: "A title", text: "A text", frame: "at f (a.js)", culprit: "in f", link: "https://example.invalid/i/1" } });
const input = (over: Partial<SourceWebhookInput> = {}): SourceWebhookInput => ({
  repo: "acme/shop", source: "fake", handle: handleOf(() => fault()), headers: {}, raw: Buffer.from("{}"), secret: SECRET, settings: { project: "p" }, now: NOW, lock: direct, liveness: () => undefined, ...over,
});
const refusal = async (p: Promise<unknown>): Promise<HttpError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected an HttpError");
};

describe("pluginHeaders", () => {
  it("lower-cases names and leaves out the login and signature headers of the alert path", () => {
    const h = pluginHeaders({ Authorization: "Bearer x", cookie: "a=b", "Proxy-Authorization": "y", "X-Signature": "sha256=00", "Sentry-Hook-Signature": "abc", "X-Multi": ["a", "b"], "x-undefined": undefined });
    expect(h).toEqual({ "sentry-hook-signature": "abc", "x-multi": "a, b" });
  });
});

describe("answerSourceWebhook", () => {
  it("records a fault and answers its id, count and created", async () => {
    const seen: FaultWebhookRequest[] = [];
    const out = await answerSourceWebhook(input({ handle: handleOf(() => fault(), seen), headers: { authorization: "x", "x-a": "1" } }));
    expect(out).toEqual({ ok: true, id: sourceFingerprint("acme/shop", "fake", "k1"), count: 1, created: true });
    expect(seen[0]).toMatchObject({ repo: "acme/shop", secret: SECRET, settings: { project: "p" }, headers: { "x-a": "1" } });
    expect(seen[0]!.headers).not.toHaveProperty("authorization");
    expect(readProductFaults().file.faults).toHaveLength(1);
    expect(await answerSourceWebhook(input())).toMatchObject({ count: 1, created: false });
  });
  it("answers ignored and stores nothing", async () => {
    expect(await answerSourceWebhook(input({ handle: handleOf(() => ({ kind: "ignored" })) }))).toEqual({ ok: true, ignored: true });
    expect(readProductFaults().file.faults).toEqual([]);
  });
  it("maps refused, invalid and settings to fixed texts", async () => {
    const answer = async (kind: "refused" | "invalid" | "settings") => refusal(answerSourceWebhook(input({ handle: handleOf(() => ({ kind })) })));
    const refused = await answer("refused");
    expect([refused.status, refused.message]).toEqual([401, SOURCE_REFUSED]);
    const invalid = await answer("invalid");
    expect([invalid.status, invalid.message]).toEqual([400, "the body is not a usable report"]);
    const settings = await answer("settings");
    expect([settings.status, settings.message]).toEqual([503, "the fault source settings of this repository are not usable"]);
  });
  it("answers 503 with fixed text without a plugin, and when the plugin fails, without passing its text on", async () => {
    const logs: string[] = [];
    const none = await refusal(answerSourceWebhook(input({ handle: undefined, log: (m) => void logs.push(m) })));
    expect([none.status, none.message]).toEqual([503, "the fault source is not available now"]);
    const failing: FaultSourceHandle = { name: "fake", plugin: "p", webhook: () => Promise.reject(new FaultSourceError("PLUGIN-TEXT-SECRET")) };
    const e = await refusal(answerSourceWebhook(input({ handle: failing, log: (m) => void logs.push(m) })));
    expect([e.status, e.message]).toEqual([503, "the fault source cannot check this now"]);
    expect(logs.join("\n")).not.toContain("PLUGIN-TEXT-SECRET");
  });
  it("records nothing when the data folder moved or the Foundry was retired while the plugin ran", async () => {
    const moved = await refusal(answerSourceWebhook(input({ liveness: () => "moved" })));
    expect(moved.status).toBe(503);
    const retired = await refusal(answerSourceWebhook(input({ liveness: () => "retired" })));
    expect(retired.status).toBe(409);
    expect(readProductFaults().file.faults).toEqual([]);
  });
  it("answers 503 busy when the lock cannot be taken", async () => {
    const lock: LockFn = () => {
      throw new StoreError("locked", "auth.lock", "is locked");
    };
    const e = await refusal(answerSourceWebhook(input({ lock })));
    expect([e.status, e.message]).toEqual([503, "the fault record is busy; try again in a moment"]);
  });
  it("keeps a 200 when the lock cannot be released after the write", async () => {
    const logs: string[] = [];
    const lock: LockFn = (fn, _wait, onUnlockFailed) => {
      const v = fn();
      onUnlockFailed?.(new StoreError("cannot-write", "auth.lock", "cannot unlock"));
      return v;
    };
    expect(await answerSourceWebhook(input({ lock, log: (m) => void logs.push(m) }))).toMatchObject({ ok: true, created: true });
    expect(logs.join("\n")).toContain("the lock was not released");
  });
  it("answers 500 with fixed text for an unexpected store error", async () => {
    const lock: LockFn = () => {
      throw new Error("DISK-PATH-DETAIL");
    };
    const logs: string[] = [];
    const e = await refusal(answerSourceWebhook(input({ lock, log: (m) => void logs.push(m) })));
    expect([e.status, e.message]).toEqual([500, "the report could not be recorded"]);
    expect(logs.join("\n")).not.toContain("DISK-PATH-DETAIL");
  });
  it("tells the sender to resend when the details could not be saved, and the fault is kept", async () => {
    // a directory where the side file belongs: the Foundry never makes one, so the data catalogue check is told
    madeByTest("product-faults.sources.json");
    mkdirSync(sourcesFile(productFaultsFile()), { recursive: true });
    const e = await refusal(answerSourceWebhook(input()));
    expect([e.status, e.message]).toEqual([503, "the fault was recorded, but its details were not saved; send it again"]);
    expect(readProductFaults().file.faults).toHaveLength(1);
  });
  describe("a resolved answer (#1802)", () => {
    const resolved = (key = "k1"): FaultWebhookAnswer => ({ kind: "resolved", key });
    const resolve = (over: Partial<SourceWebhookInput> = {}) => answerSourceWebhook(input({ handle: handleOf(() => resolved()), ...over }));
    const id = sourceFingerprint("acme/shop", "fake", "k1");
    it("notes a recorded fault, and a second answer says it was noted already", async () => {
      await answerSourceWebhook(input());
      expect(await resolve()).toEqual({ ok: true, id, resolved: true, noted: true });
      expect(readFaultResolved(id)).toEqual({ source: "fake", at: NOW.toISOString() });
      expect(await resolve()).toEqual({ ok: true, id, resolved: true, noted: false });
      expect(readProductFaults().file.faults).toMatchObject([{ id, count: 1, state: "open" }]);
    });
    it("answers ignored for an unknown key and writes nothing", async () => {
      expect(await resolve()).toEqual({ ok: true, ignored: true });
      expect(existsSync(resolvedFile(productFaultsFile()))).toBe(false);
    });
    it("notes nothing when the data folder moved or the Foundry was retired", async () => {
      await answerSourceWebhook(input());
      expect((await refusal(resolve({ liveness: () => "moved" }))).status).toBe(503);
      expect((await refusal(resolve({ liveness: () => "retired" }))).status).toBe(409);
      expect(existsSync(resolvedFile(productFaultsFile()))).toBe(false);
    });
    it("answers 503 busy when the lock cannot be taken", async () => {
      const lock: LockFn = () => {
        throw new StoreError("locked", "auth.lock", "is locked");
      };
      const e = await refusal(resolve({ lock }));
      expect([e.status, e.message]).toEqual([503, "the fault record is busy; try again in a moment"]);
    });
    it("keeps a 200 when the lock cannot be released after the write", async () => {
      await answerSourceWebhook(input());
      const logs: string[] = [];
      const lock: LockFn = (fn, _wait, onUnlockFailed) => {
        const v = fn();
        onUnlockFailed?.(new StoreError("cannot-write", "auth.lock", "cannot unlock"));
        return v;
      };
      expect(await resolve({ lock, log: (m) => void logs.push(m) })).toMatchObject({ ok: true, resolved: true, noted: true });
      expect(logs.join("\n")).toContain("the lock was not released");
    });
    it("answers 500 with fixed text for an unexpected error, without logging its detail", async () => {
      const lock: LockFn = () => {
        throw new Error("DISK-PATH-DETAIL");
      };
      const logs: string[] = [];
      const e = await refusal(resolve({ lock, log: (m) => void logs.push(m) }));
      expect([e.status, e.message]).toEqual([500, "the report could not be recorded"]);
      expect(logs.join("\n")).not.toContain("DISK-PATH-DETAIL");
    });
    it("answers 503 busy for a broken fault file, and for a partly damaged one without the key, and writes nothing", async () => {
      writeFileSync(productFaultsFile(), "{ not json");
      expect((await refusal(resolve())).status).toBe(503);
      writeFileSync(productFaultsFile(), JSON.stringify({ version: 1, faults: [{ id: "nope" }] }));
      expect((await refusal(resolve())).status).toBe(503);
      expect(existsSync(resolvedFile(productFaultsFile()))).toBe(false);
    });
  });
  it("never logs the secret or the settings", async () => {
    const logs: string[] = [];
    await answerSourceWebhook(input({ log: (m) => void logs.push(m), settings: { project: "SETTING-VALUE-MARKER" } }));
    await refusal(answerSourceWebhook(input({ log: (m) => void logs.push(m), handle: handleOf(() => ({ kind: "settings" })), settings: { project: "SETTING-VALUE-MARKER" } })));
    const all = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("SETTING-VALUE-MARKER");
  });
});
