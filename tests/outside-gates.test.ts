import { afterEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";
import {
  MAX_WAITING_GATE_CALLS,
  OutsideGateError,
  outsideGateAnswerProblem,
  outsideGateProblem,
  parseOutsideGateAnswer,
  readOutsideGate,
  resetOutsideGates,
  supplyOutsideGate,
  suppliedOutsideGate,
  type OutsideGate,
  type OutsideGateRequest,
} from "../src/plugins/outside-gates.js";
import type { OutsideGateAnswer } from "../src/plugins/outside-gates.js";
import { fakeOutsideGate } from "./fixtures/fake-outside-gate.js";

const REQ: OutsideGateRequest = { wait: "checks", runId: "r1", flow: "f", workspace: "default", step: "gate", visit: 1, attempt: 1 };
const supply = (gate: OutsideGate, report: (r: string) => void = () => undefined) => supplyOutsideGate({ owner: "o", plugin: "acme", gate, report });
/** A gate the checks must refuse: the one place a wrong value is passed on purpose. */
const invalid = (g: unknown): OutsideGate => g as OutsideGate;
const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};

afterEach(() => resetOutsideGates());

describe("the outside gate checks", () => {
  it("outsideGateProblem refuses what is not a gate", () => {
    expect(outsideGateProblem(undefined)).toContain("object");
    expect(outsideGateProblem({ ask: () => ({ state: "passed" }) })).toContain("needs a name");
    expect(outsideGateProblem({ name: "Bad Name", ask: () => undefined })).toContain("lower-case");
    expect(outsideGateProblem({ name: "x" })).toContain("ask() is missing");
    expect(outsideGateProblem({ name: "x", ask: 5 })).toContain("ask must be a function");
    expect(outsideGateProblem({ name: "scanner", ask: () => undefined })).toBeUndefined();
  });
  it("readOutsideGate reads a getter once", () => {
    let reads = 0;
    const g = {
      get name() {
        reads++;
        return reads === 1 ? "first" : "second";
      },
      ask: () => ({ state: "passed" }),
    };
    const r = readOutsideGate(g);
    expect("gate" in r && r.gate.name).toBe("first");
    expect(reads).toBe(1);
    expect(readOutsideGate({ get name(): string { throw new Error("x"); }, ask: () => undefined })).toEqual({ problem: "the gate could not be read" });
  });
  it("answers are checked and cleaned", () => {
    expect(outsideGateAnswerProblem({ state: "maybe" })).toContain("state");
    expect(outsideGateAnswerProblem({ state: "passed", checks: Array.from({ length: 51 }, () => ({ name: "a", state: "passed" })) })).toContain("checks");
    expect(outsideGateAnswerProblem({ state: "passed", checks: [{ name: "a", state: "done" }] })).toContain("checks.0.state");
    expect(outsideGateAnswerProblem({ state: "passed", checks: [{ name: "a\u0007b", state: "passed" }] })).toContain("control character");
    expect(outsideGateAnswerProblem({ state: "refused", reason: 5 })).toContain("reason");
    expect(outsideGateAnswerProblem({ state: "pending" })).toBeUndefined();
    const p = parseOutsideGateAnswer({ state: "refused", reason: `${"x".repeat(300)}`, extra: 1, checks: [{ name: "c", state: "failed", summary: "line one\nline two" }] });
    expect(p?.reason).toHaveLength(200);
    expect(p).not.toHaveProperty("extra");
    expect(p?.checks).toEqual([{ name: "c", state: "failed", summary: "line one" }]);
    expect(parseOutsideGateAnswer({ state: "refused", reason: "" })?.reason).toBe("no reason given");
    expect(parseOutsideGateAnswer({ state: "passed" })).toEqual({ state: "passed" });
    expect(parseOutsideGateAnswer("x")).toBeUndefined();
  });
});

describe("the outside gate handle", () => {
  it("answers through the guard and hands the plugin a frozen copy", async () => {
    let seen: Readonly<OutsideGateRequest> | undefined;
    supply({ name: "g", ask: (r) => ((seen = r), { state: "passed", reason: "ok" }) });
    const input = { ...REQ };
    const a = await suppliedOutsideGate("g")!.ask(input);
    expect(a).toEqual({ state: "passed", reason: "ok" });
    expect(seen).toEqual(REQ);
    expect(seen).not.toBe(input);
    expect(Object.isFrozen(seen)).toBe(true);
  });
  it("refuses a request with a key that is not allowed", async () => {
    supply(fakeOutsideGate({ name: "g" }));
    const bad = { ...REQ, task: "secret text" } as unknown as OutsideGateRequest;
    expect(await failure(suppliedOutsideGate("g")!.ask(bad))).toBeInstanceOf(TypeError);
  });
  it("a throw rejects with fixed words and is reported once", async () => {
    const reports: string[] = [];
    supply({ name: "g", ask: () => { throw new Error("secret detail"); } }, (r) => reports.push(r));
    const h = suppliedOutsideGate("g")!;
    const e1 = await failure(h.ask(REQ));
    await failure(h.ask(REQ));
    expect(e1).toBeInstanceOf(OutsideGateError);
    expect(e1.message).toBe('outside gate "g": ask() failed');
    expect(reports).toEqual(['outside gate "g": ask() failed']);
  });
  it("a wrong answer rejects", async () => {
    supply({ name: "g", ask: () => invalid({ state: "yes" }) as never });
    expect((await failure(suppliedOutsideGate("g")!.ask(REQ))).message).toContain("not valid");
  });
  it("a timeout aborts the plugin's signal and a late result is dropped", async () => {
    let signal: AbortSignal | undefined;
    let finish: (v: { state: "passed" }) => void = () => undefined;
    supply({ name: "g", ask: (_r, s) => ((signal = s), new Promise((res) => (finish = res))) });
    const err = await failure(suppliedOutsideGate("g", { timeoutMs: 20 })!.ask(REQ));
    expect(err.message).toContain("did not answer within 20 ms");
    expect(signal?.aborted).toBe(true);
    finish({ state: "passed" }); // late: nothing to receive it
  });
  it("a caller's abort rejects and reaches the plugin's signal", async () => {
    let signal: AbortSignal | undefined;
    supply({ name: "g", ask: (_r, s) => ((signal = s), new Promise(() => undefined)) });
    const caller = new AbortController();
    const p = failure(suppliedOutsideGate("g")!.ask(REQ, caller.signal));
    caller.abort();
    expect((await p).message).toContain("cancelled");
    expect(signal?.aborted).toBe(true);
    expect((await failure(suppliedOutsideGate("g")!.ask(REQ, caller.signal))).message).toContain("cancelled");
  });
  it("refuses the 9th call that waits", async () => {
    supply({ name: "g", ask: () => new Promise(() => undefined) });
    const h = suppliedOutsideGate("g", { timeoutMs: 5000 })!;
    const c = new AbortController();
    const waiting = Array.from({ length: MAX_WAITING_GATE_CALLS }, () => h.ask(REQ, c.signal).catch(() => undefined));
    expect((await failure(h.ask(REQ))).message).toContain("8 calls are waiting");
    c.abort();
    await Promise.all(waiting);
  });
  it("a handle kept after dispose refuses", async () => {
    supply(fakeOutsideGate({ name: "g" }));
    const h = suppliedOutsideGate("g")!;
    resetOutsideGates();
    expect((await failure(h.ask(REQ))).message).toContain("no longer supplied");
    expect(suppliedOutsideGate("g")).toBeUndefined();
  });
  it("the first plugin keeps a name", () => {
    expect(supply(fakeOutsideGate({ name: "g" }))).toBe("ok");
    expect(supply(fakeOutsideGate({ name: "g" }))).toEqual({ taken: "acme" });
  });
});

describe("api.outsideGate", () => {
  const loaded: PluginRegistry[] = [];
  afterEach(() => {
    for (const r of loaded.splice(0)) r.dispose?.();
  });
  const entry = (module: string): PluginEntry => ({ module, options: {} });
  const load = async (registers: ((api: PluginApi) => unknown)[]): Promise<PluginRegistry> => {
    const reg = await loadPlugins(registers.map((_, i) => entry(`/abs/p${i}.mjs`)), {
      blockedDirs: [],
      resolve: (s) => s,
      importModule: async (url) => ({ register: registers[Number(/p(\d+)\.mjs/.exec(url)![1])] }),
    });
    loaded.push(reg);
    return reg;
  };

  it("registers a gate, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.outsideGate(fakeOutsideGate())]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "outside-gate", name: "fake" }]);
    expect(suppliedOutsideGate("fake")).toBeDefined();
    reg.dispose!();
    expect(suppliedOutsideGate("fake")).toBeUndefined();
  });
  it("refuses an invalid gate, naming the plugin", async () => {
    const err = await failure(load([(api) => api.outsideGate(invalid({ name: "x" }))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("/abs/p0.mjs");
    expect(err.message).toContain("ask() is missing");
  });
  it("refuses a second call and a call after register ended", async () => {
    const twice = await failure(load([(api) => { api.outsideGate(fakeOutsideGate()); api.outsideGate(fakeOutsideGate({ name: "b" })); }]));
    expect(twice.message).toContain("only be called once");
    let kept: PluginApi | undefined;
    await load([(api) => { kept = api; }]);
    expect(() => kept!.outsideGate(fakeOutsideGate())).toThrow("while register(api) runs");
  });
  it("keeps the first of two equal names and reports the second", async () => {
    const reg = await load([(api) => api.outsideGate(fakeOutsideGate()), (api) => api.outsideGate(fakeOutsideGate())]);
    expect(reg.plugins[1]!.registered).toEqual([]);
    expect(reg.problems).toEqual([{ plugin: "p1.mjs", reason: 'outsideGate(gate): plugin "p0.mjs" supplies the outside gate "fake" already; this one is not used' }]);
  });
  it("a class gate keeps its receiver: its own fields work through the registered handle", async () => {
    class Counter implements OutsideGate {
      readonly name = "counter";
      private calls = 0;
      ask(): OutsideGateAnswer {
        this.calls++;
        return { state: "passed", reason: `call ${this.calls}` };
      }
    }
    const reg = await load([(api) => api.outsideGate(new Counter())]);
    const h = suppliedOutsideGate("counter")!;
    expect(await h.ask(REQ)).toEqual({ state: "passed", reason: "call 1" });
    expect(await h.ask(REQ)).toEqual({ state: "passed", reason: "call 2" });
    reg.dispose!();
  });
  it("a later plugin's failed start removes an earlier gate", async () => {
    await failure(load([(api) => api.outsideGate(fakeOutsideGate()), () => { throw new Error("boom"); }]));
    expect(suppliedOutsideGate("fake")).toBeUndefined();
  });
});

describe("outside on an approval step", () => {
  const flow = (outside: string) => `name: t\nsteps:\n  - {id: g, type: approval, message: m, outside: ${outside}}\n`;
  it("accepts a gate and refuses a wrong one", () => {
    expect(() => parseFlow(flow("{gate: scanner, wait_for: checks, every_sec: 5, wait_sec: 10}"))).not.toThrow();
    expect(() => parseFlow(flow("{gate: scanner, wait_for: approval}"))).not.toThrow();
    for (const bad of [
      "{gate: Bad, wait_for: checks}",
      "{gate: scanner, wait_for: maybe}",
      "{gate: scanner, wait_for: checks, every_sec: 4}",
      "{gate: scanner, wait_for: checks, wait_sec: 90000}",
      "{gate: scanner, wait_for: checks, wait_sec: 9}",
      "{gate: scanner, wait_for: checks, every_sec: 60, wait_sec: 30}",
      "{gate: scanner, wait_for: checks, url: x}",
    ]) {
      expect(() => parseFlow(flow(bad)), bad).toThrow();
    }
  });
  it("is refused on a shell step", () => {
    expect(() => parseFlow("name: t\nsteps:\n  - {id: s, type: shell, run: 'echo', outside: {gate: scanner, wait_for: checks}}\n")).toThrow();
  });
});
