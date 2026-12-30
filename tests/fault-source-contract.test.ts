import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import {
  checkFaultAnswer, disposeFaultSources, FaultSourceError, faultSourceFor, faultSourceProblem, readFaultSource, supplyFaultSource,
  type FaultSource, type FaultWebhookAnswer, type FaultWebhookRequest,
} from "../src/fault-sources/contract.js";

// The fault source contract (#1801): the check of a source, the registry, the guarded call and the config setting. Unit tests, no server.

const OWNER = "owner-a";
const request = (over: Partial<FaultWebhookRequest> = {}): FaultWebhookRequest => ({
  repo: "acme/shop", headers: { "x-test": "1" }, body: Buffer.from("body"), secret: "placeholder-secret", settings: { project: "p" }, ...over,
});
const fault = (over: Record<string, unknown> = {}): FaultWebhookAnswer => ({ kind: "fault", fault: { key: "k1", title: "T", text: "text", ...over } }) as FaultWebhookAnswer;

const reports: string[] = [];
function supply(webhook: FaultSource["webhook"], name = "fake"): void {
  const read = readFaultSource({ name, webhook });
  if ("problem" in read) throw new Error(read.problem);
  expect(supplyFaultSource({ owner: OWNER, plugin: "p.mjs", source: read.source, report: (r) => void reports.push(r) })).toBe("ok");
}
afterEach(() => {
  disposeFaultSources(OWNER);
  reports.length = 0;
});
const rejection = async (p: Promise<unknown>): Promise<FaultSourceError> => {
  try {
    await p;
  } catch (e) {
    return e as FaultSourceError;
  }
  throw new Error("expected a rejection");
};

describe("faultSourceProblem and readFaultSource", () => {
  it("refuses what is not a source, with fixed words", () => {
    expect(faultSourceProblem(undefined)).toBe("the source must be an object");
    expect(faultSourceProblem({ webhook() {} })).toBe("the source needs a name");
    expect(faultSourceProblem({ name: "Bad Name", webhook() {} })).toContain("lower-case");
    expect(faultSourceProblem({ name: "x" })).toBe("webhook() is missing");
    expect(faultSourceProblem({ name: "x", webhook: 5 })).toBe("webhook must be a function");
    expect(faultSourceProblem({ name: "x", webhook() {} })).toBeUndefined();
  });
  it("reads a getter that throws as one fixed problem", () => {
    const source = { get name(): string { throw new Error("SECRET-TEXT"); }, webhook() {} };
    expect(readFaultSource(source)).toEqual({ problem: "the source could not be read" });
  });
  it("calls webhook on the plugin's own object", async () => {
    class S { name = "cls"; private n = 7; webhook() { return fault({ key: `k${this.n}` }); } }
    const read = readFaultSource(new S());
    if ("problem" in read) throw new Error(read.problem);
    supplyFaultSource({ owner: OWNER, plugin: "p", source: read.source, report: () => {} });
    expect(await faultSourceFor("cls")!.webhook(request())).toMatchObject({ kind: "fault", fault: { key: "k7" } });
  });
});

describe("the registry", () => {
  it("takes a name once and removes the source on dispose; a kept handle then refuses", async () => {
    supply(() => ({ kind: "ignored" }));
    const read = readFaultSource({ name: "fake", webhook: () => ({ kind: "ignored" }) });
    if ("problem" in read) throw new Error(read.problem);
    expect(supplyFaultSource({ owner: "other", plugin: "q.mjs", source: read.source, report: () => {} })).toEqual({ taken: "p.mjs" });
    const handle = faultSourceFor("fake")!;
    expect(await handle.webhook(request())).toEqual({ kind: "ignored" });
    disposeFaultSources(OWNER);
    expect(faultSourceFor("fake")).toBeUndefined();
    expect((await rejection(handle.webhook(request()))).message).toContain("no longer supplied");
  });
  it("refuses an answer that arrives after the source was disposed", async () => {
    let release: (a: FaultWebhookAnswer) => void = () => {};
    supply(() => new Promise<FaultWebhookAnswer>((r) => (release = r)));
    const pending = rejection(faultSourceFor("fake")!.webhook(request()));
    disposeFaultSources(OWNER);
    release(fault());
    expect((await pending).message).toContain("no longer supplied");
  });
});

describe("the guarded call", () => {
  it("turns a throw, a rejection and a bad answer into fixed reasons, reported once", async () => {
    let mode = "throw";
    supply(() => {
      if (mode === "throw") throw new Error("PLUGIN-TEXT-1");
      if (mode === "reject") return Promise.reject(new Error("PLUGIN-TEXT-2"));
      return { kind: "other" } as unknown as FaultWebhookAnswer;
    });
    const h = faultSourceFor("fake")!;
    expect((await rejection(h.webhook(request()))).message).toBe('fault source "fake": webhook() failed');
    mode = "reject";
    expect((await rejection(h.webhook(request()))).message).toBe('fault source "fake": webhook() failed');
    mode = "bad";
    expect((await rejection(h.webhook(request()))).message).toBe('fault source "fake": webhook() gave an answer that is not valid');
    expect(reports).toEqual(['fault source "fake": webhook() failed', 'fault source "fake": webhook() gave an answer that is not valid']);
    expect(JSON.stringify(reports)).not.toContain("PLUGIN-TEXT");
  });
  it("stops a call that never answers, and aborts its signal", async () => {
    // a fake clock: the deadline is reached by advancing time, not by waiting
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let aborted = false;
      supply((_r, signal) => {
        signal.addEventListener("abort", () => (aborted = true));
        return new Promise<FaultWebhookAnswer>(() => {});
      });
      const pending = rejection(faultSourceFor("fake", { timeoutMs: 20 })!.webhook(request()));
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      const e = await pending;
      expect(e.message).toBe('fault source "fake": webhook() did not answer within 20 ms');
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("refuses the fifth call while four are waiting", async () => {
    const releases: ((a: FaultWebhookAnswer) => void)[] = [];
    supply(() => new Promise<FaultWebhookAnswer>((r) => releases.push(r)));
    const h = faultSourceFor("fake")!;
    const waiting = [1, 2, 3, 4].map(() => h.webhook(request()));
    expect((await rejection(h.webhook(request()))).message).toContain("webhook() is still running");
    for (const r of releases) r({ kind: "ignored" });
    expect(await Promise.all(waiting)).toHaveLength(4);
    expect(reports).toEqual(['fault source "fake": webhook() is still running']);
  });
  it("gives the plugin a frozen request with its own copy of the body", async () => {
    const mine = Buffer.from("original");
    let seen: FaultWebhookRequest | undefined;
    supply((r) => {
      seen = r;
      r.body.fill(0);
      return { kind: "ignored" };
    });
    await faultSourceFor("fake")!.webhook(request({ body: mine }));
    expect(mine.toString()).toBe("original");
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(seen!.headers)).toBe(true);
    expect(Object.isFrozen(seen!.settings)).toBe(true);
  });
  it("passes full values on unchanged: a 1500-character title is not cut", async () => {
    supply(() => fault({ title: "t".repeat(1500) }));
    const a = await faultSourceFor("fake")!.webhook(request());
    expect(a.kind === "fault" && a.fault.title.length).toBe(1500);
  });
});

describe("checkFaultAnswer", () => {
  it("strips extra fields and keeps the optional ones", () => {
    const a = checkFaultAnswer({ kind: "fault", extra: 1, fault: { key: "k", title: "T", text: "x\ny", frame: "at f (a.js)", culprit: "c", link: "https://example.invalid/i/1", more: true } });
    expect(a).toEqual({ kind: "fault", fault: { key: "k", title: "T", text: "x\ny", frame: "at f (a.js)", culprit: "c", link: "https://example.invalid/i/1" } });
    expect(checkFaultAnswer({ kind: "ignored", x: 1 })).toEqual({ kind: "ignored" });
  });
  it("refuses a control character in the key, a long title and an unknown kind", () => {
    expect(checkFaultAnswer(fault({ key: "a\u0000b" }))).toBeUndefined();
    expect(checkFaultAnswer(fault({ title: "t".repeat(2001) }))).toBeUndefined();
    expect(checkFaultAnswer(fault({ title: "line\nbreak" }))).toBeUndefined();
    expect(checkFaultAnswer(fault({ text: "ok\nline\ttab" }))).toBeDefined();
    expect(checkFaultAnswer({ kind: "nope" })).toBeUndefined();
    expect(checkFaultAnswer(null)).toBeUndefined();
  });
});

describe("the fault_source setting", () => {
  const parse = (fault_source: unknown) => ConfigSchema.safeParse({ product_signals: { repositories: { "acme/shop": { fault_source } } } });
  const good = { source: "sentry", webhook_secret: "sentry-client", credential: "sentry-token", settings: { organization: "acme-org", project: "web-shop" } };
  it("accepts a complete setting, with the settings optional", () => {
    expect(parse(good).success).toBe(true);
    const r = parse({ source: "sentry", webhook_secret: "a", credential: "b" });
    expect(r.success && r.data.product_signals.repositories["acme/shop"]?.fault_source?.settings).toEqual({});
  });
  it("refuses a missing credential, bad names and unknown keys", () => {
    expect(parse({ ...good, credential: undefined }).success).toBe(false);
    expect(parse({ ...good, webhook_secret: undefined }).success).toBe(false);
    expect(parse({ ...good, source: "Sentry!" }).success).toBe(false);
    expect(parse({ ...good, credential: "repo:x" }).success).toBe(false);
    expect(parse({ ...good, credential: " padded " }).success).toBe(false);
    expect(parse({ ...good, extra: 1 }).success).toBe(false);
    expect(parse({ ...good, settings: { "Bad Key": "x" } }).success).toBe(false);
    expect(parse({ ...good, settings: { project: "" } }).success).toBe(false);
  });
});
