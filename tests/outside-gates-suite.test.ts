import { describe, expect, it } from "vitest";
import { ContractFailure, outsideGateContract, type OutsideGateContractSubject } from "../src/index.js";
import type { OutsideGate, OutsideGateAnswer } from "../src/plugins/outside-gates.js";
import { fakeOutsideGate } from "./fixtures/fake-outside-gate.js";

const subject = (gate: OutsideGate): OutsideGateContractSubject => ({ gate, passed: { issue: 1 }, refused: { issue: 2 }, pending: { issue: 3 } });
const cases = (gate: OutsideGate, timeoutMs?: number) => outsideGateContract(() => subject(gate), timeoutMs === undefined ? undefined : { timeoutMs });
const failing = async (gate: OutsideGate, index: number, timeoutMs?: number): Promise<Error> => {
  try {
    await cases(gate, timeoutMs)[index]!.run();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
/** A gate that answers by issue, built from a function. */
const by = (f: (issue: number | undefined, attempt: number) => unknown): OutsideGate => ({ name: "broken", ask: (r) => f(r.issue, r.attempt) as OutsideGateAnswer });
const good = (issue: number | undefined, _attempt: number): OutsideGateAnswer => (issue === 1 ? { state: "passed" } : issue === 2 ? { state: "refused", reason: "bad" } : { state: "pending" });

describe("outsideGateContract", () => {
  it("lists 5 named cases and the fake passes them all", async () => {
    const list = cases(fakeOutsideGate());
    expect(list.map((c) => c.name)).toHaveLength(5);
    expect(new Set(list.map((c) => c.name)).size).toBe(5);
    for (const c of list) await c.run();
    expect(list[0]!.name).toBe("has a valid name and an ask function");
  });
  it("calls make once for each case run", async () => {
    let made = 0;
    const list = outsideGateContract(() => (made++, subject(fakeOutsideGate())));
    await list[1]!.run();
    await list[1]!.run();
    expect(made).toBe(2);
  });
  it("refuses a bad make or timeout", () => {
    expect(() => outsideGateContract(5 as never)).toThrow(TypeError);
    expect(() => outsideGateContract(() => subject(fakeOutsideGate()), { timeoutMs: 0 })).toThrow(TypeError);
    expect(() => outsideGateContract(() => subject(fakeOutsideGate()), { timeoutMs: 99_999 })).toThrow(TypeError);
  });
  it("a gate without ask fails the first case, naming the gate and the rule", async () => {
    const e = await failing({ name: "broken" } as unknown as OutsideGate, 0);
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toContain('outside gate "broken"');
    expect(e.message).toContain("ask() is missing");
  });
  it("a request that should pass but is pending fails case 2", async () => {
    const e = await failing(by(() => ({ state: "pending" })), 1);
    expect(e.message).toContain('should answer "passed"');
  });
  it("a refusal without a reason fails case 3", async () => {
    const e = await failing(by((i) => (i === 2 ? { state: "refused", reason: "" } : good(i, 1))), 2);
    expect(e.message).toContain("without a reason");
  });
  it("pending answered as passed fails case 4", async () => {
    const e = await failing(by(() => ({ state: "passed" })), 3);
    expect(e.message).toContain('should answer "pending"');
  });
  it("a refused answer that later becomes passed fails case 5", async () => {
    const e = await failing(by((i, attempt) => (i === 2 && attempt > 1 ? { state: "passed" } : good(i, attempt))), 4);
    expect(e.message).toContain("must not change");
  });
  it("an invalid answer names the field", async () => {
    const e = await failing(by(() => ({ state: "yes" })), 1);
    expect(e.message).toContain("not valid");
    expect(e.message).toContain("state");
  });
  it("a gate that never answers fails with a deadline and its signal is aborted", async () => {
    let signal: AbortSignal | undefined;
    const e = await failing({ name: "slow", ask: (_r, s) => ((signal = s), new Promise(() => undefined)) }, 1, 20);
    expect(e.message).toContain("did not answer within 20 ms");
    expect(signal?.aborted).toBe(true);
  });
  it("shows the gate's own error text", async () => {
    const e = await failing({ name: "x", ask: () => { throw new Error("my own message"); } }, 1);
    expect(e.message).toContain("threw: my own message");
  });
});
