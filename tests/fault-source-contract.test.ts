import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import {
  checkFaultAnswer, checkPollAnswer, disposeFaultSources, FAULT_WEBHOOK_ANSWERS, FaultSourceError, faultSourceFor, faultSourceProblem, readFaultSource, supplyFaultSource,
  type FaultPollAnswer, type FaultPollRequest, type FaultSource, type FaultWebhookAnswer, type FaultWebhookRequest,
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
  it("hands the plugin the core's frozen list of answer kinds, never the caller's (#1802)", async () => {
    let seen: FaultWebhookRequest | undefined;
    supply((r) => {
      seen = r;
      return { kind: "ignored" };
    });
    await faultSourceFor("fake")!.webhook(request({ answers: ["refused"] }));
    expect(seen!.answers).toEqual(FAULT_WEBHOOK_ANSWERS);
    expect(seen!.answers).toContain("resolved");
    expect(Object.isFrozen(seen!.answers)).toBe(true);
    expect(() => (seen!.answers as string[]).push("x")).toThrow(TypeError);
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
  it("accepts a resolved answer with a key, drops extra fields, and refuses a bad key (#1802)", () => {
    expect(checkFaultAnswer({ kind: "resolved", key: "k", extra: 1 })).toEqual({ kind: "resolved", key: "k" });
    for (const key of [undefined, "", "k".repeat(201), "a\u0000b", "a\nb", 7]) expect(checkFaultAnswer({ kind: "resolved", key })).toBeUndefined();
    expect(checkFaultAnswer({ kind: "resolved", key: "k".repeat(200) })).toBeDefined();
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
  it("takes poll_minutes from 1 to 1440 as a whole number (#2038), and does not need it", () => {
    for (const ok of [1, 5, 1440]) expect(parse({ ...good, poll_minutes: ok }).success, String(ok)).toBe(true);
    for (const bad of [0, 1441, 1.5, "5", -1, null]) expect(parse({ ...good, poll_minutes: bad }).success, String(bad)).toBe(false);
    const r = parse(good);
    expect(r.success && r.data.product_signals.repositories["acme/shop"]?.fault_source?.poll_minutes).toBeUndefined();
  });
});

describe("poll() of a fault source (#2038)", () => {
  const preq = (over: Partial<FaultPollRequest> = {}): FaultPollRequest => ({
    repo: "acme/shop", token: "placeholder-poll-token", settings: { project: "p" }, cursor: undefined, started: "2026-12-01T00:00:00.000Z", now: "2026-12-01T00:10:00.000Z", ...over,
  });
  const reportsAnswer = (over: Record<string, unknown> = {}): FaultPollAnswer =>
    ({ kind: "reports", faults: [{ key: "k1", title: "T", text: "text" }], cursor: "c1", ...over }) as FaultPollAnswer;
  function supplyPoll(poll: FaultSource["poll"] | undefined, name = "pfake"): void {
    const read = readFaultSource({ name, webhook: () => ({ kind: "ignored" }), ...(poll ? { poll } : {}) });
    if ("problem" in read) throw new Error(read.problem);
    expect(supplyFaultSource({ owner: OWNER, plugin: "p.mjs", source: read.source, report: (r) => void reports.push(r) })).toBe("ok");
  }

  it("is optional, and a poll that is not a function is refused", () => {
    expect(faultSourceProblem({ name: "x", webhook() {} })).toBeUndefined();
    expect(faultSourceProblem({ name: "x", webhook() {}, poll: 5 })).toBe("poll must be a function");
    expect(readFaultSource({ name: "x", webhook() {}, poll: "no" })).toEqual({ problem: "poll must be a function" });
    supplyPoll(undefined);
    expect(faultSourceFor("pfake")!.poll).toBeUndefined();
    disposeFaultSources(OWNER);
    supplyPoll(() => reportsAnswer());
    expect(faultSourceFor("pfake")!.poll).toBeTypeOf("function");
  });
  it("checks the whole answer: limits, unique keys, the cursor, extra fields", () => {
    const f = (key: string) => ({ key, title: "T", text: "x" });
    expect(checkPollAnswer(reportsAnswer({ faults: Array.from({ length: 500 }, (_, i) => f(`k${i}`)) }))).toBeDefined();
    expect(checkPollAnswer(reportsAnswer({ faults: Array.from({ length: 501 }, (_, i) => f(`k${i}`)) }))).toBeUndefined();
    expect(checkPollAnswer(reportsAnswer({ faults: [f("a"), f("a")] }))).toBeUndefined();
    expect(checkPollAnswer(reportsAnswer({ cursor: "" }))).toBeUndefined();
    expect(checkPollAnswer(reportsAnswer({ cursor: "c".repeat(200) }))).toBeDefined();
    expect(checkPollAnswer(reportsAnswer({ cursor: "c".repeat(201) }))).toBeUndefined();
    expect(checkPollAnswer(reportsAnswer({ cursor: "a\nb" }))).toBeUndefined();
    expect(checkPollAnswer(reportsAnswer({ truncated: false }))).toBeUndefined();
    expect(checkPollAnswer({ kind: "fault" })).toBeUndefined();
    expect(checkPollAnswer(null)).toBeUndefined();
    expect(checkPollAnswer({ kind: "refused", extra: 1 })).toEqual({ kind: "refused" });
    expect(checkPollAnswer(reportsAnswer({ truncated: true, extra: 1, faults: [{ ...f("a"), more: 1 }] }))).toEqual({
      kind: "reports", faults: [f("a")], cursor: "c1", truncated: true,
    });
  });
  it("hands the plugin a frozen request and returns a checked answer", async () => {
    let seen: FaultPollRequest | undefined;
    supplyPoll((r) => {
      seen = r;
      return reportsAnswer();
    });
    const a = await faultSourceFor("pfake")!.poll!(preq());
    expect(a).toEqual(reportsAnswer());
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(seen!.settings)).toBe(true);
    expect(seen!.token).toBe("placeholder-poll-token");
  });
  it("turns a throw into a fixed reason that holds no plugin text, and a bad answer too", async () => {
    let mode = "throw";
    supplyPoll(() => {
      if (mode === "throw") throw new Error("PLUGIN-TEXT-WITH-placeholder-poll-token");
      return { kind: "reports", faults: "x", cursor: "c" } as unknown as FaultPollAnswer;
    });
    const h = faultSourceFor("pfake")!;
    expect((await rejection(h.poll!(preq()))).message).toBe('fault source "pfake": poll() failed');
    mode = "bad";
    expect((await rejection(h.poll!(preq()))).message).toBe('fault source "pfake": poll() gave an answer that is not valid');
    expect(JSON.stringify(reports)).not.toContain("PLUGIN-TEXT");
  });
  it("stops a poll that never answers after the poll deadline, and aborts its signal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let aborted = false;
      supplyPoll((_r, signal) => {
        signal.addEventListener("abort", () => (aborted = true));
        return new Promise<FaultPollAnswer>(() => {});
      });
      const pending = rejection(faultSourceFor("pfake", { pollTimeoutMs: 30 })!.poll!(preq()));
      await vi.advanceTimersByTimeAsync(30);
      expect((await pending).message).toBe('fault source "pfake": poll() did not answer within 30 ms');
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("aborts the plugin's signal when the caller stops, and removes its listener when the call ends", async () => {
    let pluginSignal: AbortSignal | undefined;
    supplyPoll((_r, signal) => {
      pluginSignal = signal;
      return new Promise<FaultPollAnswer>(() => {});
    });
    const caller = new AbortController();
    const pending = rejection(faultSourceFor("pfake")!.poll!(preq(), caller.signal));
    expect(pluginSignal!.aborted).toBe(false);
    caller.abort();
    expect((await pending).message).toBe('fault source "pfake": poll() was stopped');
    expect(pluginSignal!.aborted).toBe(true);
    // a caller that was stopped before the call never reaches the plugin's answer either
    expect((await rejection(faultSourceFor("pfake")!.poll!(preq(), caller.signal))).message).toContain("was stopped");
    // a call that ends normally leaves no listener behind
    disposeFaultSources(OWNER);
    supplyPoll(() => reportsAnswer());
    const live = new AbortController();
    const add = vi.spyOn(live.signal, "addEventListener");
    const remove = vi.spyOn(live.signal, "removeEventListener");
    await faultSourceFor("pfake")!.poll!(preq(), live.signal);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it("refuses a third poll while two are waiting, counted apart from the webhooks", async () => {
    const releases: ((a: FaultPollAnswer) => void)[] = [];
    supplyPoll(() => new Promise<FaultPollAnswer>((r) => releases.push(r)));
    const h = faultSourceFor("pfake")!;
    const waiting = [1, 2].map(() => h.poll!(preq()));
    expect((await rejection(h.poll!(preq()))).message).toContain("poll() is still running");
    expect(await h.webhook(request())).toEqual({ kind: "ignored" });
    for (const r of releases) r({ kind: "refused" });
    expect(await Promise.all(waiting)).toEqual([{ kind: "refused" }, { kind: "refused" }]);
  });
  it("refuses once the source is disposed", async () => {
    supplyPoll(() => reportsAnswer());
    const h = faultSourceFor("pfake")!;
    disposeFaultSources(OWNER);
    expect((await rejection(h.poll!(preq()))).message).toContain("no longer supplied");
  });
});
