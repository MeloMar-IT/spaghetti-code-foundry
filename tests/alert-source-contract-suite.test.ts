import { describe, expect, it, vi } from "vitest";
import { alertSourceContract, type AlertSourceContractSubject } from "../src/alert-sources/contract-suite.js";
import type { AlertSource, PluginAlert } from "../src/alert-sources/contract.js";
import { ContractFailure } from "../src/work-sources/contract-suite.js";
import { fakeAlertSource } from "./fixtures/fake-alert-source.js";

const fine: PluginAlert = { key: "a1", title: "T", text: "x" };
const subject = (poll: AlertSource["poll"], firing = "a1"): AlertSourceContractSubject => ({ source: { name: "fake", poll }, firing });
/** The one place a deliberately wrong answer is passed on purpose. */
const wrong = (v: unknown): PluginAlert[] => v as PluginAlert[];
/** Runs every case; the failure message of each case, or undefined. */
async function results(make: () => AlertSourceContractSubject, timeoutMs?: number): Promise<(string | undefined)[]> {
  const out: (string | undefined)[] = [];
  for (const c of alertSourceContract(make, timeoutMs ? { timeoutMs } : undefined)) {
    try {
      await c.run();
      out.push(undefined);
    } catch (e) {
      expect(e).toBeInstanceOf(ContractFailure);
      out.push((e as Error).message);
    }
  }
  return out;
}

describe("alertSourceContract", () => {
  it("passes the fake, with the four cases in order", async () => {
    const cases = alertSourceContract(() => ({ source: fakeAlertSource().source, firing: "a1" }));
    expect(cases.map((c) => c.name)).toEqual([
      "has a valid name and a poll function",
      "answers a list of valid alerts",
      "answers the alert that fires",
      "answers the same key on the next poll",
    ]);
    for (const c of cases) await c.run();
  });
  it("throws TypeError for bad arguments", () => {
    expect(() => alertSourceContract(wrong(1) as never)).toThrow(TypeError);
    expect(() => alertSourceContract(() => subject(() => []), { timeoutMs: 0 })).toThrow(TypeError);
    expect(() => alertSourceContract(() => subject(() => []), { timeoutMs: 30001 })).toThrow(TypeError);
  });
  it("fails a non-array answer, more than 20 alerts, an invalid title and a duplicate key in the list case", async () => {
    const r1 = await results(() => subject(() => wrong({})));
    expect(r1[1]).toContain("not a list");
    const r2 = await results(() => subject(() => Array.from({ length: 21 }, (_, i) => ({ ...fine, key: `k${i}` }))));
    expect(r2[1]).toContain("more than 20");
    const r3 = await results(() => subject(() => [{ ...fine, title: "" }]));
    expect(r3[1]).toContain("not valid at [0]");
    const r4 = await results(() => subject(() => [fine, fine]));
    expect(r4[1]).toContain("twice");
  });
  it("fails a missing firing key and a key that changes", async () => {
    const r1 = await results(() => subject(() => [fine], "other"));
    expect(r1).toEqual([undefined, undefined, expect.stringContaining("did not answer the alert"), expect.stringContaining("did not answer")]);
    let n = 0;
    const r2 = await results(() => subject(() => [{ ...fine, key: n++ % 2 === 0 ? "a1" : "a2" }]));
    expect(r2[3]).toContain("same alert needs the same key");
  });
  it("fails a poll that never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const [, poll] = alertSourceContract(() => subject(() => new Promise<PluginAlert[]>(() => {})), { timeoutMs: 50 });
      const run = poll!.run().then(
        () => "passed",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(await run).toContain("did not answer within 50 ms");
    } finally {
      vi.useRealTimers();
    }
  });
  it("cuts a long error text and turns control characters into spaces", async () => {
    const r = await results(() => subject(() => { throw new Error(`a\nb${"x".repeat(500)}`); }));
    expect(r[1]).toContain("threw: a b");
    expect(r[1]!.length).toBeLessThan(400);
    expect(r[1]).not.toContain("\n");
  });
  it("gives fixed messages for a subject that cannot be made or is not valid", async () => {
    const [a] = alertSourceContract(() => { throw new Error("no fixture"); });
    await expect(a!.run()).rejects.toThrow("the subject could not be made: no fixture");
    const [b] = alertSourceContract(() => wrong({ source: fakeAlertSource().source }) as never);
    await expect(b!.run()).rejects.toThrow("the subject is not valid: firing must be");
  });
});
