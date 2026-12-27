import { afterEach, describe, expect, it } from "vitest";
import { outsideGateStep, outsideRequestBase, waitForOutsideGate, type OutsideSpec } from "../src/engine/outside-gate.js";
import { resetOutsideGates, supplyOutsideGate, type OutsideGate, type OutsideGateAnswer } from "../src/plugins/outside-gates.js";
import { fakeOutsideGate } from "./fixtures/fake-outside-gate.js";

const BASE = { wait: "checks" as const, runId: "r1", flow: "f", workspace: "default", step: "gate", visit: 1 };
const SPEC: OutsideSpec = { gate: "fake", wait_for: "checks", every_sec: 10, wait_sec: 60 };
const supply = (gate: OutsideGate) => supplyOutsideGate({ owner: "o", plugin: "acme", gate, report: () => undefined });

/** A fake clock: sleeping moves `now` and records the length. */
function clock() {
  const c = { t: 0, slept: [] as number[], logs: [] as string[] };
  return {
    c,
    deps: {
      log: (l: string) => c.logs.push(l),
      now: () => c.t,
      sleep: async (ms: number) => {
        c.slept.push(ms);
        c.t += ms;
        return true;
      },
    },
  };
}
const answer = (a: OutsideGateAnswer) => a;

afterEach(() => resetOutsideGates());

describe("waiting for an outside gate", () => {
  it("pending, then passed: asks twice, counting the attempts", async () => {
    const gate = fakeOutsideGate({ answers: [answer({ state: "pending", reason: "scan is running" }), answer({ state: "passed", reason: "clean" })] });
    supply(gate);
    const { c, deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, deps);
    expect(r).toMatchObject({ kind: "passed", plugin: "acme" });
    expect(gate.calls.map((x) => x.attempt)).toEqual([1, 2]);
    expect(c.slept).toEqual([10_000]);
    expect(c.logs).toContain("· plugin acme · gate fake: pending — scan is running");
    expect(c.logs).toContain("· plugin acme · gate fake: passed — clean");
  });
  it("a refusal comes at once", async () => {
    supply(fakeOutsideGate({ answers: [answer({ state: "refused", reason: "2 critical findings" })] }));
    const { c, deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, deps);
    expect(r).toMatchObject({ kind: "refused" });
    expect(c.slept).toEqual([]);
  });
  it("pending until wait_sec stops with 'did not decide', and logs an unchanged reason once", async () => {
    const gate = fakeOutsideGate({ answers: [answer({ state: "pending", reason: "same" })] });
    supply(gate);
    const { c, deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, deps);
    expect(r).toEqual({ kind: "stop", reason: 'outside gate "fake" did not decide within 1 min — resume the run to ask again' });
    expect(gate.calls).toHaveLength(6); // asked at 0, 10 ... 50; at 60 the wait is over and nothing is asked
    expect(c.logs.filter((l) => l.includes(": pending")).length).toBe(1);
  });
  it("a pass that arrives after wait_sec is dropped, and the run stops", async () => {
    const c = { t: 0 };
    const deps = { log: () => undefined, now: () => c.t, sleep: async (ms: number) => ((c.t += ms), true) };
    supply({ name: "fake", ask: () => ((c.t = 61_000), { state: "passed" }) });
    expect(await waitForOutsideGate(SPEC, BASE, deps)).toEqual({ kind: "stop", reason: 'outside gate "fake" did not decide within 1 min — resume the run to ask again' });
  });
  it("a stateful gate keeps its own fields and methods", async () => {
    class Counter implements OutsideGate {
      readonly name = "counter";
      private calls = 0;
      ask(): OutsideGateAnswer {
        this.calls++;
        return { state: "passed", reason: `call ${this.calls}` };
      }
    }
    supply(new Counter());
    const { deps } = clock();
    expect(await waitForOutsideGate({ ...SPEC, gate: "counter" }, BASE, deps)).toMatchObject({ kind: "passed", answer: { reason: "call 1" } });
  });
  it("three failed calls in a row stop the run; two do not", async () => {
    let n = 0;
    supply({ name: "fake", ask: () => { n++; throw new Error("boom"); } });
    const first = await waitForOutsideGate(SPEC, BASE, clock().deps);
    expect(first).toMatchObject({ kind: "stop", reason: expect.stringContaining("could not be asked 3 times in a row") });
    expect(n).toBe(3);
    resetOutsideGates();
    let m = 0;
    supply({ name: "fake", ask: () => { if (++m <= 2) throw new Error("boom"); return { state: "passed" }; } });
    const { c, deps } = clock();
    expect((await waitForOutsideGate(SPEC, BASE, deps)).kind).toBe("passed");
    expect(c.logs.filter((l) => l.startsWith("! plugin acme · gate fake: the call failed")).length).toBe(2);
  });
  it("no gate stops at once", async () => {
    const { deps } = clock();
    expect(await waitForOutsideGate(SPEC, BASE, deps)).toEqual({ kind: "stop", reason: 'no plugin supplies the outside gate "fake"' });
  });
  it("an aborted signal and a lost run end the wait", async () => {
    const gate = fakeOutsideGate({ answers: [answer({ state: "pending" })] });
    supply(gate);
    const ctl = new AbortController();
    ctl.abort();
    expect(await waitForOutsideGate(SPEC, BASE, { ...clock().deps, signal: ctl.signal })).toEqual({ kind: "cancelled" });
    expect(gate.calls).toHaveLength(0);
    expect(await waitForOutsideGate(SPEC, BASE, { ...clock().deps, lost: () => true })).toEqual({ kind: "cancelled" });
  });
  it("a cancel during the sleep ends the wait", async () => {
    supply(fakeOutsideGate({ answers: [answer({ state: "pending" })] }));
    const ctl = new AbortController();
    const { deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, { ...deps, signal: ctl.signal, sleep: async () => { ctl.abort(); return false; } });
    expect(r).toEqual({ kind: "cancelled" });
  });
  it("the request has only the allowed keys", async () => {
    const gate = fakeOutsideGate({ answers: [answer({ state: "passed" })] });
    supply(gate);
    const base = outsideRequestBase(
      { runId: "r1", flow: "f", flowDef: { workspace: "default" } as never, vars: { github_repo: "Acme/App", issue: "5" }, owner: undefined, workspace: undefined, branch: "feature/x" },
      "gate", 2, "approval",
    );
    await waitForOutsideGate(SPEC, base, clock().deps);
    expect(Object.keys(gate.calls[0]!).sort()).toEqual(["attempt", "branch", "flow", "issue", "repository", "runId", "step", "visit", "wait", "workspace"]);
    expect(gate.calls[0]).toMatchObject({ repository: "acme/app", issue: 5, branch: "feature/x", visit: 2, wait: "approval", workspace: "default" });
  });
});

describe("the result of a gate step", () => {
  const spec = { gate: "fake", wait_for: "checks" as const };
  it("passed lists the checks; a denial by policy replaces the pass", async () => {
    supply(fakeOutsideGate({ answers: [answer({ state: "passed", reason: "clean", checks: [{ name: "lint", state: "passed", summary: "0 findings" }] })] }));
    const ok = await outsideGateStep({ outside: spec }, BASE, clock().deps);
    expect(ok).toEqual({ ok: true, output: "passed by plugin acme (gate fake): clean\n- lint: passed — 0 findings" });
    const denied = await outsideGateStep({ outside: spec }, BASE, { ...clock().deps, beforePass: () => ({ ok: false, output: "denied", error: "denied" }) });
    expect(denied).toEqual({ ok: false, output: "denied", error: "denied" });
  });
  it("a refusal stops the run unless the step has its own on_failure", async () => {
    supply(fakeOutsideGate({ answers: [answer({ state: "refused", reason: "2 critical findings" })] }));
    const stopped = await outsideGateStep({ outside: spec }, BASE, clock().deps);
    expect(stopped).toMatchObject({ ok: false, error: "stopped by plugin acme: 2 critical findings", outsideStop: "stopped by plugin acme: 2 critical findings" });
    const own = await outsideGateStep({ on_failure: "fixit", outside: spec }, BASE, clock().deps);
    expect(own).toMatchObject({ ok: false, error: "stopped by plugin acme: 2 critical findings" });
    expect(own).not.toHaveProperty("outsideStop");
  });
  it("a cancel gives 'cancelled'; no gate stops even with on_failure", async () => {
    const ctl = new AbortController();
    ctl.abort();
    expect(await outsideGateStep({ outside: spec }, BASE, { ...clock().deps, signal: ctl.signal })).toBe("cancelled");
    expect(await outsideGateStep({ on_failure: "fixit", outside: spec }, BASE, clock().deps)).toMatchObject({ ok: false, outsideStop: 'no plugin supplies the outside gate "fake"' });
  });
});
