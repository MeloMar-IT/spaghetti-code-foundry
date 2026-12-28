import { afterEach, describe, expect, it } from "vitest";
import { outsideGateStep, resolveGateName, waitForOutsideGate, type OutsideOutcome, type OutsideSpec } from "../src/engine/outside-gate.js";
import {
  parseOutsideChange,
  parseOutsideGateAnswer,
  resetOutsideGates,
  supplyOutsideGate,
  suppliedOutsideGate,
  type OutsideChange,
  type OutsideGate,
  type OutsideGateAnswer,
  type OutsideGateRequest,
} from "../src/plugins/outside-gates.js";
import { fakeOutsideGate } from "./fixtures/fake-outside-gate.js";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const CHANGE: OutsideChange = { commit: SHA1, base: "c".repeat(40), files: 3, added: 20, removed: 4, gates: [{ name: "security-gate", state: "off", accepted: 0 }] };
const BASE = { wait: "approval" as const, runId: "r1", flow: "f", workspace: "default", step: "approve", visit: 1, change: CHANGE };
const SPEC: OutsideSpec = { gate: "fake", wait_for: "approval", exact_commit: true, every_sec: 10, wait_sec: 60 };
const REQ: OutsideGateRequest = { ...BASE, attempt: 1 };
const supply = (gate: OutsideGate) => supplyOutsideGate({ owner: "o", plugin: "acme", gate, report: () => undefined });

/** A fake clock: sleeping moves `now`. */
function clock() {
  const c = { t: 0, logs: [] as string[] };
  return {
    c,
    deps: {
      log: (l: string) => c.logs.push(l),
      now: () => c.t,
      sleep: async (ms: number) => {
        c.t += ms;
        return true;
      },
    },
  };
}
const gateWith = (...answers: OutsideGateAnswer[]) => fakeOutsideGate({ answers });

afterEach(() => resetOutsideGates());

describe("the change in a gate request and the commit in an answer (#1722)", () => {
  it("a valid change reaches the gate as a frozen copy", async () => {
    const gate = gateWith({ state: "passed", commit: SHA1 });
    supply(gate);
    const handle = suppliedOutsideGate("fake")!;
    const got = await handle.ask(REQ);
    expect(got).toEqual({ state: "passed", commit: SHA1 });
    expect(gate.calls[0]!.change).toEqual(CHANGE);
  });

  it.each([
    ["an upper-case commit", { ...CHANGE, commit: "A".repeat(40) }],
    ["a short commit", { ...CHANGE, commit: "abc" }],
    ["a negative count", { ...CHANGE, files: -1 }],
    ["a count that is not whole", { ...CHANGE, added: 1.5 }],
    ["an extra key", { ...CHANGE, diff: "text" }],
    ["11 gates", { ...CHANGE, gates: Array.from({ length: 11 }, () => ({ name: "security-gate", state: "passed", accepted: 1 })) }],
    ["a path as a key", { ...CHANGE, gates: [{ name: "security-gate", state: "passed", accepted: 1, key: "src/secret/file.ts" }] }],
  ])("%s is refused before the plugin is called", async (_name, change) => {
    const gate = gateWith({ state: "passed" });
    supply(gate);
    const handle = suppliedOutsideGate("fake")!;
    await expect(handle.ask({ ...REQ, change } as unknown as OutsideGateRequest)).rejects.toThrow(TypeError);
    expect(gate.calls).toHaveLength(0);
    expect(parseOutsideChange(change)).toBeUndefined();
  });

  it("an answer keeps a valid commit, and a bad commit makes the answer invalid", async () => {
    expect(parseOutsideGateAnswer({ state: "passed", commit: SHA1 })).toEqual({ state: "passed", commit: SHA1 });
    expect(parseOutsideGateAnswer({ state: "passed", commit: "ABC" })).toBeUndefined();
    expect(parseOutsideGateAnswer({ state: "passed" })).toEqual({ state: "passed" });
    supply(gateWith({ state: "passed", commit: "ABC" } as OutsideGateAnswer));
    await expect(suppliedOutsideGate("fake")!.ask(REQ)).rejects.toThrow("not valid");
  });
});

describe("only a yes for the exact commit counts", () => {
  it("yes: a pass that names the commit", async () => {
    supply(gateWith({ state: "passed", commit: SHA1 }));
    const { deps } = clock();
    expect(await waitForOutsideGate(SPEC, BASE, deps)).toMatchObject({ kind: "passed", plugin: "acme" });
  });

  it("no: a refusal comes at once and is recorded as no", async () => {
    supply(gateWith({ state: "refused", reason: "not today" }));
    const { deps } = clock();
    const seen: OutsideOutcome[] = [];
    const r = await outsideGateStep({ outside: SPEC }, BASE, { ...deps, decided: (o) => seen.push(o) });
    expect(r).toMatchObject({ ok: false, outsideStop: "stopped by plugin acme: not today" });
    expect(seen).toEqual([{ outcome: "no", plugin: "acme", reason: "not today" }]);
  });

  it("timeout: always pending stops with 'did not decide' and is recorded as none", async () => {
    supply(gateWith({ state: "pending" }));
    const { deps } = clock();
    const seen: OutsideOutcome[] = [];
    const r = await outsideGateStep({ outside: SPEC }, BASE, { ...deps, decided: (o) => seen.push(o) });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain("did not decide");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.outcome).toBe("none");
  });

  it("a yes for another commit keeps waiting, says so once, and ends with 'did not decide'", async () => {
    const gate = gateWith({ state: "passed", commit: SHA2 });
    supply(gate);
    const { c, deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, deps);
    expect(r).toMatchObject({ kind: "stop" });
    expect((r as { reason: string }).reason).toContain("did not decide");
    expect(gate.calls.length).toBeGreaterThan(1);
    const lines = c.logs.filter((l) => l.includes("passed for commit"));
    expect(lines).toEqual([`· plugin acme · gate fake: passed for commit ${SHA2.slice(0, 12)}, not for ${SHA1.slice(0, 12)} — waiting for a yes for ${SHA1.slice(0, 12)}`]);
  });

  it("a yes that names no commit does not count either", async () => {
    supply(gateWith({ state: "passed" }));
    const { c, deps } = clock();
    const r = await waitForOutsideGate(SPEC, BASE, deps);
    expect(r).toMatchObject({ kind: "stop" });
    expect(c.logs.some((l) => l.includes("passed without naming commit"))).toBe(true);
  });

  it("a slow gate that catches up: the yes for the right commit counts", async () => {
    supply(gateWith({ state: "passed", commit: SHA2 }, { state: "passed", commit: SHA1 }));
    const { deps } = clock();
    expect(await waitForOutsideGate(SPEC, BASE, deps)).toMatchObject({ kind: "passed" });
  });

  it("a new commit after a yes needs a new yes", async () => {
    const gate = gateWith({ state: "passed", commit: SHA1 });
    supply(gate);
    const first = await waitForOutsideGate(SPEC, BASE, clock().deps);
    expect(first.kind).toBe("passed");
    const second = await waitForOutsideGate(SPEC, { ...BASE, change: { ...CHANGE, commit: SHA2 } }, clock().deps);
    expect(second.kind).toBe("stop");
  });

  it("without a change a pass without a commit still passes (existing gates keep working)", async () => {
    supply(gateWith({ state: "passed" }));
    const { change: _change, ...plain } = BASE;
    expect(await waitForOutsideGate({ ...SPEC, exact_commit: undefined }, plain, clock().deps)).toMatchObject({ kind: "passed" });
  });

  it("the pass output names the commit; a denied pass is recorded as none and never succeeds", async () => {
    supply(gateWith({ state: "passed", commit: SHA1, reason: "ok" }));
    const ok = await outsideGateStep({ outside: SPEC }, BASE, clock().deps);
    expect(ok).toEqual({ ok: true, output: `passed by plugin acme (gate fake) for commit ${SHA1}: ok` });
    const seen: OutsideOutcome[] = [];
    const denied = await outsideGateStep({ outside: SPEC }, BASE, {
      ...clock().deps,
      beforePass: () => ({ ok: false, output: "no record", error: "no record" }),
      decided: (o) => seen.push(o),
    });
    expect(denied).toMatchObject({ ok: false });
    expect(seen).toEqual([{ outcome: "none", plugin: "acme", reason: "no record" }]);
  });

  it("a hanging gate: three failed calls in a row stop the run", async () => {
    supply({ name: "fake", ask: () => Promise.reject(new Error("down")) });
    const r = await waitForOutsideGate(SPEC, BASE, clock().deps);
    expect(r).toMatchObject({ kind: "stop" });
    expect((r as { reason: string }).reason).toContain("3 times in a row");
  });

  it("a missing plugin stops the run", async () => {
    const r = await waitForOutsideGate(SPEC, BASE, clock().deps);
    expect(r).toEqual({ kind: "stop", reason: 'no plugin supplies the outside gate "fake"' });
  });
});

describe("resolveGateName", () => {
  const render = (v: string) => (s: string) => s.replace("{{vars.merge_approval_gate}}", v);
  it("renders exactly {{vars.<name>}} and checks the name", () => {
    expect(resolveGateName("{{vars.merge_approval_gate}}", render("sec-board"))).toBe("sec-board");
    expect(resolveGateName("{{vars.merge_approval_gate}}", render("  sec-board "))).toBe("sec-board");
    expect(resolveGateName("fake", render("x"))).toBe("fake");
  });
  it("an empty or bad value, or a template with extra text, gives no name", () => {
    expect(resolveGateName("{{vars.merge_approval_gate}}", render(""))).toBeUndefined();
    expect(resolveGateName("{{vars.merge_approval_gate}}", render("Bad Name"))).toBeUndefined();
    expect(resolveGateName("x{{vars.merge_approval_gate}}", render("ok"))).toBeUndefined();
  });
});
