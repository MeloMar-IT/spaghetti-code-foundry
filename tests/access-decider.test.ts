import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_DECIDING, REASON_DECIDER_BAD, REASON_DECIDER_BUSY, REASON_DECIDER_THREW, REASON_DECIDER_TIMEOUT, askAccessDecider, disposeAccessDecider,
  hasAccessDecider, readAccessAnswer, readAccessDecider, supplyAccessDecider, type AccessDecider, type AccessQuestion,
} from "../src/auth/access-decider.js";

const QUESTION: AccessQuestion = {
  account: { id: "11111111-1111-4111-8111-111111111111", kind: "person", role: "user" },
  permission: "see-work",
  place: { workspace: "default", repository: "55555555-5555-4555-8555-555555555555" },
};

let reports: string[] = [];
function supply(decide: AccessDecider["decide"], owner = "t"): ReturnType<typeof supplyAccessDecider> {
  return supplyAccessDecider({ owner, plugin: "p", decider: { decide }, report: (r) => void reports.push(r) });
}
afterEach(() => {
  disposeAccessDecider("t");
  disposeAccessDecider("other");
  reports = [];
});
const never = (): Promise<never> => new Promise<never>(() => undefined);

describe("the access decider slot", () => {
  it("takes one supplier; a second is told who has it; only the owner disposes it", () => {
    expect(supply(() => ({ decision: "allow" }))).toBe("ok");
    expect(hasAccessDecider()).toBe(true);
    expect(supply(() => ({ decision: "allow" }), "other")).toEqual({ taken: "p" });
    disposeAccessDecider("other");
    expect(hasAccessDecider()).toBe(true);
    disposeAccessDecider("t");
    expect(hasAccessDecider()).toBe(false);
  });
  it("answers an error and reports nothing without a decider", async () => {
    expect(await askAccessDecider(QUESTION)).toBe("error");
    expect(reports).toEqual([]);
  });
});

describe("askAccessDecider", () => {
  it("allows and denies, directly and through a promise, without a report", async () => {
    supply(() => ({ decision: "allow" }));
    expect(await askAccessDecider(QUESTION)).toBe("allow");
    disposeAccessDecider("t");
    supply(() => Promise.resolve({ decision: "deny" }));
    expect(await askAccessDecider(QUESTION)).toBe("deny");
    expect(reports).toEqual([]);
  });
  it("gives a frozen question with only account, permission and place", async () => {
    let seen: AccessQuestion | undefined;
    supply((q) => {
      seen = q;
      return { decision: "allow" };
    });
    await askAccessDecider(QUESTION);
    expect(Object.keys(seen!).sort((a, b) => a.localeCompare(b))).toEqual(["account", "permission", "place"]);
    expect([Object.isFrozen(seen), Object.isFrozen(seen!.account), Object.isFrozen(seen!.place)]).toEqual([true, true, true]);
    expect(seen).toEqual(QUESTION);
  });
  it("refuses a decider that does not answer in time, aborts its signal and reports once", async () => {
    let aborted = false;
    supply((_q, signal) => {
      signal.addEventListener("abort", () => (aborted = true));
      return never();
    });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 2; i++) {
        const asked = askAccessDecider(QUESTION, { timeoutMs: 10 });
        await vi.advanceTimersByTimeAsync(10);
        expect(await asked).toBe("error");
      }
    } finally {
      vi.useRealTimers();
    }
    expect(aborted).toBe(true);
    expect(reports).toEqual([REASON_DECIDER_TIMEOUT]);
  });
  it("refuses a direct answer that came after the deadline", async () => {
    // a mocked clock: the first read is the start, the next one is after the deadline
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(50);
    try {
      supply(() => ({ decision: "allow" }));
      expect(await askAccessDecider(QUESTION, { timeoutMs: 10 })).toBe("error");
    } finally {
      now.mockRestore();
    }
    expect(reports).toEqual([REASON_DECIDER_TIMEOUT]);
  });
  it("aborts the decider's signal when the request disconnects, and releases the call when it settles", async () => {
    const request = new AbortController();
    let signalOf: AbortSignal | undefined;
    let settle: (v: { decision: "deny" }) => void = () => undefined;
    supply((_q, signal) => {
      signalOf = signal;
      return new Promise((r) => (settle = r));
    });
    const asked = askAccessDecider(QUESTION, { signal: request.signal, timeoutMs: 5_000 });
    expect(signalOf!.aborted).toBe(false);
    request.abort();
    expect(signalOf!.aborted).toBe(true);
    settle({ decision: "deny" });
    expect(await asked).toBe("deny");
  });
  it("starts with an aborted signal when the request is gone already", async () => {
    const request = new AbortController();
    request.abort();
    let aborted: boolean | undefined;
    supply((_q, signal) => {
      aborted = signal.aborted;
      return { decision: "allow" };
    });
    await askAccessDecider(QUESTION, { signal: request.signal });
    expect(aborted).toBe(true);
  });
  it("refuses a throw and a rejection, reports once and never shows the error text", async () => {
    supply(() => {
      throw new Error("SECRET-XYZ");
    });
    expect(await askAccessDecider(QUESTION)).toBe("error");
    disposeAccessDecider("t");
    supply(() => Promise.reject(new Error("SECRET-XYZ")));
    expect(await askAccessDecider(QUESTION)).toBe("error");
    expect(reports).toEqual([REASON_DECIDER_THREW, REASON_DECIDER_THREW]);
    expect(JSON.stringify(reports)).not.toContain("SECRET");
  });
  it("does not report a decider that stops because the request went away", async () => {
    const request = new AbortController();
    let waitForAbort = true;
    supply((_q, signal) => {
      if (!waitForAbort) return Promise.reject(new Error("x"));
      return new Promise((_ok, fail) => signal.addEventListener("abort", () => fail(new Error("aborted"))));
    });
    const asked = askAccessDecider(QUESTION, { signal: request.signal, timeoutMs: 5_000 });
    request.abort();
    expect(await asked).toBe("error");
    expect(reports).toEqual([]);
    waitForAbort = false;
    expect(await askAccessDecider(QUESTION)).toBe("error");
    expect(await askAccessDecider(QUESTION)).toBe("error");
    expect(reports).toEqual([REASON_DECIDER_THREW]);
  });
  it("does not report a synchronous throw when the request is already gone", async () => {
    const request = new AbortController();
    request.abort();
    supply(() => {
      throw new Error("x");
    });
    expect(await askAccessDecider(QUESTION, { signal: request.signal })).toBe("error");
    expect(reports).toEqual([]);
  });
  it("still reports a timeout after the request went away", async () => {
    const request = new AbortController();
    supply(() => never());
    vi.useFakeTimers();
    try {
      const asked = askAccessDecider(QUESTION, { signal: request.signal, timeoutMs: 10 });
      request.abort();
      await vi.advanceTimersByTimeAsync(10);
      expect(await asked).toBe("error");
    } finally {
      vi.useRealTimers();
    }
    expect(reports).toEqual([REASON_DECIDER_TIMEOUT]);
  });
  it("refuses every answer that is not valid and reports it once per decider", async () => {
    const bad: unknown[] = [undefined, null, "allow", true, {}, { decision: "maybe" }, { decision: "allow", reason: "x" }, { get decision(): string { throw new Error("no"); } }];
    let i = 0;
    supply(() => bad[i++] as never);
    const out: string[] = [];
    for (let n = 0; n < bad.length; n++) out.push(await askAccessDecider(QUESTION));
    expect(out).toEqual(bad.map(() => "error"));
    expect(reports).toEqual([REASON_DECIDER_BAD]);
  });
  it("refuses when too many calls wait, and asks again after one settles", async () => {
    const settles: (() => void)[] = [];
    supply(() => new Promise((r) => settles.push(() => r({ decision: "allow" }))));
    const waiting = Array.from({ length: MAX_DECIDING }, () => askAccessDecider(QUESTION, { timeoutMs: 5_000 }));
    expect(await askAccessDecider(QUESTION)).toBe("error");
    expect(reports).toEqual([REASON_DECIDER_BUSY]);
    settles[0]!();
    expect(await waiting[0]).toBe("allow");
    const next = askAccessDecider(QUESTION, { timeoutMs: 5_000 });
    expect(settles).toHaveLength(MAX_DECIDING + 1);
    for (const s of settles) s();
    expect(await next).toBe("allow");
    expect((await Promise.all(waiting)).every((v) => v === "allow")).toBe(true);
  });
  it("gives the verdict of a call that is pending while the slot is disposed", async () => {
    let settle: (v: { decision: "deny" }) => void = () => undefined;
    supply(() => new Promise((r) => (settle = r)));
    const asked = askAccessDecider(QUESTION, { timeoutMs: 5_000 });
    disposeAccessDecider("t");
    expect(supply(() => ({ decision: "allow" }), "other")).toBe("ok");
    settle({ decision: "deny" });
    expect(await asked).toBe("deny");
  });
  it("does not let a failing report reach the caller", async () => {
    supplyAccessDecider({
      owner: "t",
      plugin: "p",
      decider: { decide: () => { throw new Error("x"); } },
      report: () => { throw new Error("report broke"); },
    });
    expect(await askAccessDecider(QUESTION)).toBe("error");
  });
});

describe("readAccessAnswer", () => {
  it("accepts only { decision } with allow or deny", () => {
    expect(readAccessAnswer({ decision: "allow" })).toBe("allow");
    expect(readAccessAnswer({ decision: "deny" })).toBe("deny");
    for (const v of [undefined, null, "deny", {}, { decision: "ALLOW" }, { decision: "deny", note: 1 }]) expect(readAccessAnswer(v)).toBeUndefined();
  });
});

describe("readAccessDecider", () => {
  it("copies a valid decider and keeps the receiver of decide()", () => {
    class D {
      private readonly v = "allow" as const;
      decide(): { decision: "allow" } {
        return { decision: this.v };
      }
    }
    const r = readAccessDecider(new D());
    expect("decider" in r && r.decider.decide(QUESTION, new AbortController().signal)).toEqual({ decision: "allow" });
  });
  it("reports a getter that throws, a non-object and a missing decide() as a problem", () => {
    const getter = { get decide(): never { throw new Error("SECRET-XYZ"); } };
    for (const v of [getter, null, "x", {}, { decide: 1 }]) {
      const r = readAccessDecider(v);
      expect("problem" in r).toBe(true);
      expect(JSON.stringify(r)).not.toContain("SECRET");
    }
  });
  it("reads decide() only once", () => {
    let reads = 0;
    const d = { get decide() { reads++; return () => ({ decision: "allow" }); } };
    const r = readAccessDecider(d);
    if ("decider" in r) {
      r.decider.decide(QUESTION, new AbortController().signal);
      r.decider.decide(QUESTION, new AbortController().signal);
    }
    expect(reads).toBe(1);
  });
});
