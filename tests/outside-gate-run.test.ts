import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { RESTART_INTERRUPT, RESTART_INTERRUPTED } from "../src/engine/running.js";
import { liveLogFile, loadRun, runFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { resetOutsideGates, supplyOutsideGate, type OutsideGate, type OutsideGateAnswer } from "../src/plugins/outside-gates.js";
import { fakeOutsideGate } from "./fixtures/fake-outside-gate.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
let runsDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-outside-gate-run-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
});
afterEach(() => {
  resetOutsideGates();
  rmSync(tmp, { recursive: true, force: true });
});

const config = ConfigSchema.parse({ protected_branches: [] });
const FLOW = `
name: t
workspace: empty
steps:
  - {id: a, type: shell, run: 'echo a'}
  - {id: gate, type: approval, message: "scan ok?", outside: {gate: fake, wait_for: checks, every_sec: 5, wait_sec: 10}}
  - {id: b, type: shell, run: 'echo b'}
`;
const supply = (gate: OutsideGate) => supplyOutsideGate({ owner: "o", plugin: "acme", gate, report: () => undefined });
const run = (yaml = FLOW, signal?: AbortSignal) => runFlow(parseFlow(yaml), { task: "t", repo: tmp, runsDir, claudeBin, config, vars: { github_repo: "acme/app", issue: "5" }, ...(signal ? { signal } : {}) });
const log = (s: { runDir: string }) => readFileSync(liveLogFile(s.runDir), "utf8");
const fixed = (a: OutsideGateAnswer) => fakeOutsideGate({ answers: [a] });

describe("an approval step with an outside gate in a run (#1772)", () => {
  it("passed: the run goes on", async () => {
    supply(fixed({ state: "passed", reason: "clean" }));
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["a", "gate", "b"]);
    expect(s.history[1]!.output).toBe("passed by plugin acme (gate fake): clean");
    expect(log(s)).toContain("· plugin acme · gate fake: passed — clean");
  });

  it("refused without on_failure: the run stops with the plugin's reason, and a resume asks again", async () => {
    const gate = fixed({ state: "refused", reason: "2 critical findings" });
    supply(gate);
    const s = await run();
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe("stopped by plugin acme: 2 critical findings");
    expect(s.state.next).toBe("gate");
    expect(s.history.map((h) => [h.id, h.ok])).toEqual([["a", true], ["gate", false]]);
    expect(log(s)).toContain("· plugin acme · gate fake: refused — 2 critical findings");
    gate.answers[0] = { state: "passed" };
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config });
    expect(r.status).toBe("succeeded");
    expect(gate.calls).toHaveLength(2);
    expect(r.history.map((h) => h.id)).toEqual(["a", "gate", "gate", "b"]);
  });

  it("a plain approval step still waits for a person, also when a gate is supplied", async () => {
    supply(fixed({ state: "passed" }));
    const s = await run(FLOW.replace(", outside: {gate: fake, wait_for: checks, every_sec: 5, wait_sec: 10}", ""));
    expect(s.status).toBe("waiting");
  });

  it("outside in a sub-flow fails as approval steps do", async () => {
    const dir = join(tmp, "flows");
    mkdirSync(dir);
    writeFileSync(join(dir, "inner.yaml"), "name: inner\nworkspace: empty\nsteps:\n  - {id: g, type: approval, message: m, outside: {gate: fake, wait_for: checks}}\n");
    const gate = fixed({ state: "passed" });
    supply(gate);
    const s = await run(`name: outer\nworkspace: empty\nsteps:\n  - {id: sub, type: flow, flow: ${JSON.stringify(join(dir, "inner.yaml"))}}\n`);
    expect(s.status).toBe("failed");
    expect(gate.calls).toHaveLength(0);
  });

  it("a cancel during an outstanding call aborts it; no later step runs and a resume asks again", async () => {
    const ctl = new AbortController();
    let callSignal: AbortSignal | undefined;
    supply({ name: "fake", ask: (_r, sig) => ((callSignal = sig), ctl.abort(), new Promise(() => undefined)) });
    const s = await run(FLOW, ctl.signal);
    expect(s.status).toBe("cancelled");
    expect(callSignal?.aborted).toBe(true);
    expect(s.state.next).toBe("gate");
    expect(s.history.map((h) => h.id)).toEqual(["a"]);
    resetOutsideGates();
    const gate = fixed({ state: "passed" });
    supply(gate);
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config });
    expect(r.status).toBe("succeeded");
    expect(gate.calls).toHaveLength(1);
  });

  it("the gate is told a new occurrence after a resume cleared the visit counters, and the same one after an interrupted ask", async () => {
    const LOOP = `
name: t
workspace: empty
steps:
  - {id: gate, type: approval, message: "ok?", outside: {gate: fake, wait_for: checks, every_sec: 5, wait_sec: 10}}
  - {id: again, type: shell, run: 'echo x >> loop.txt; [ $(wc -l < loop.txt) -ge 2 ]', on_failure: gate}
`;
    const gate = fakeOutsideGate({ answers: [{ state: "passed" }, { state: "refused", reason: "no" }, { state: "passed" }] });
    supply(gate);
    const s = await run(LOOP);
    expect(s.status).toBe("stopped"); // gate 1 passed, `again` failed and looped back, gate 2 refused
    expect(gate.calls.map((c) => c.visit)).toEqual([1, 2]);
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config });
    expect(r.status).toBe("succeeded");
    expect(gate.calls.map((c) => c.visit)).toEqual([1, 2, 3]); // not 1 again: a cached answer for visit 1 must not count
  });

  it("an interrupted ask keeps its occurrence number on the resume", async () => {
    const ctl = new AbortController();
    const seen: number[] = [];
    supply({ name: "fake", ask: (r) => { seen.push(r.visit); ctl.abort(); return new Promise(() => undefined); } });
    const s = await run(FLOW, ctl.signal);
    expect(s.status).toBe("cancelled");
    resetOutsideGates();
    const gate = fixed({ state: "passed" });
    supply(gate);
    await resumeRun({ runId: s.runId, runsDir, claudeBin, config });
    expect([...seen, ...gate.calls.map((c) => c.visit)]).toEqual([1, 1]);
  });

  it("a restart during the wait resumes at the gate step", async () => {
    const ctl = new AbortController();
    supply({ name: "fake", ask: () => { setImmediate(() => ctl.abort(RESTART_INTERRUPT)); return { state: "pending" }; } });
    const s = await run(FLOW, ctl.signal);
    expect(s.reason).toBe(RESTART_INTERRUPTED);
    expect(s.state.next).toBe("gate");
    expect(s.history.map((h) => h.id)).toEqual(["a"]);
  });

  // An engine from before outside gates reads the step as a person's approval: it must not be able to read the flow at all.
  it("an earlier engine cannot resume the run: it finds no flow definition", async () => {
    supply(fixed({ state: "refused", reason: "no" }));
    const s = await run();
    const file = runFile(s.runDir);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.flowDef).toBeUndefined();
    expect(loadRun(runsDir, s.runId)?.flowDef?.steps.map((x) => x.id)).toEqual(["a", "gate", "b"]);
    // as the earlier runner sees it: `gatedFlow` is a key it does not know
    const { gatedFlow, ...rest } = stored;
    writeFileSync(file, JSON.stringify({ ...rest, unknownToOldEngines: gatedFlow }));
    for (const how of [{}, { from: "b" }]) await expect(resumeRun({ runId: s.runId, runsDir, claudeBin, config, ...how })).rejects.toThrow("can't be resumed");
  });
});
