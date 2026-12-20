// The rules of the one retry after a container service outage (#1600). Pure: no server, process or file.
import { describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { containerServiceFailed, dependencyResumePoint, dependencyRetryDue, notAFixOf } from "../src/failure.js";
import { envRestart, restartCause } from "../src/queue/env-restart.js";

const DOWN = "Cannot reach the container service: connect ENOENT /tmp/fake.sock";
const AT_START = `the run container service did not answer: ${DOWN}; start \`scf containers\``;
const rec = (id: string, error: string | undefined, ok = false) => ({ id, type: "shell", visit: 1, ok, error, output: "", startedAt: "2030-01-01T00:00:00Z", durationMs: 1, costUsd: 0 });
const run = (reason: string, over: Record<string, unknown> = {}) =>
  ({ status: "failed", reason, history: [rec("implement", DOWN)], state: { next: "implement", steps: {}, visits: {} }, finishedAt: "2030-01-01T00:00:00Z", ...over }) as unknown as RunSummary;
const beforeFirstStep = (over: Record<string, unknown> = {}) =>
  run(AT_START, { history: [], state: { next: null, steps: {}, visits: {} }, flowDef: { steps: [{ id: "fix", jump_only: true }, { id: "plan" }] }, ...over });

describe("containerServiceFailed", () => {
  it.each([
    ["a step", `step "implement" failed: ${DOWN}`, []],
    ["before the first step", AT_START, []],
    ["the start of the run container", `the run container could not be started: ${DOWN}; start`, []],
    ["a sub-flow", `step "sub" failed: sub-flow inner failed: step "sub/work" failed: ${DOWN}`, []],
    ["parallel branches", 'step "p" failed: failed: a, b', [rec("a", DOWN), rec("b", DOWN)]],
    ["parallel with an environment note", `step "p" failed: failed: a — a: ${DOWN}`, [rec("a", DOWN)]],
    ["parallel inside a sub-flow", 'step "s" failed: sub-flow inner failed: step "s/p" failed: failed: a', [rec("s/a", DOWN)]],
    ["a sub-flow inside parallel", 'step "p" failed: failed: s', [rec("s", `sub-flow inner failed: step "s/work" failed: ${DOWN}`)]],
  ])("recognises %s", (_name, reason, history) => {
    const r = run(reason, { history });
    expect(containerServiceFailed(r)).toBe(true);
    expect(notAFixOf(r)).toBe("setup");
    expect(restartCause(r)).toBeUndefined();
    expect(envRestart(r, Date.parse("2031-01-01T00:00:00Z")).kind).toBe("none");
  });

  it.each([
    ["text a step only quotes", `step "implement" failed: exit 1: the log said Cannot reach the container service`, [rec("implement", "exit 1")]],
    ["a parallel step with one other failure", 'step "p" failed: failed: a, b', [rec("a", DOWN), rec("b", "exit 1")]],
    ["a parallel branch without a record", 'step "p" failed: failed: a', [rec("implement", "exit 1")]],
    ["another reason", 'step "implement" failed: exit 1', [rec("implement", "exit 1")]],
  ])("does not take %s for it", (_name, reason, history) => {
    const r = run(reason, { history });
    expect(containerServiceFailed(r)).toBe(false);
    expect(notAFixOf(r)).toBeUndefined();
  });

  it("recognises a sub-flow whose name has a colon", () => {
    const r = run(`step "s" failed: sub-flow ci:fix failed: step "s/work" failed: ${DOWN}`, { history: [rec("s/work", DOWN)] });
    expect(containerServiceFailed(r)).toBe(true);
  });

  it("recognises the error of five nested sub-flows, the deepest the engine allows", () => {
    let text = DOWN;
    for (let level = 1; level <= 5; level++) text = `sub-flow level:${level} failed: step "w${level}" failed: ${text}`;
    expect(containerServiceFailed(run(`step "top" failed: ${text}`, { history: [] }))).toBe(true);
  });

  it("ends on a reason that quotes its own record, without a result", () => {
    const r = run('step "s" failed: failed: s', { history: [rec("s", "failed: s")] });
    expect(containerServiceFailed(r)).toBe(false);
  });

  it("is only about failed runs", () => {
    expect(containerServiceFailed(run(AT_START, { status: "stopped" }))).toBe(false);
  });
});

describe("dependencyRetryDue", () => {
  it("is due however long ago the run failed, and before the first step it goes on at the first one", () => {
    expect(dependencyRetryDue(run(AT_START, { finishedAt: "2020-01-01T00:00:00Z" }))).toBe(true);
    expect(dependencyRetryDue(beforeFirstStep())).toBe(true);
    expect(dependencyResumePoint(beforeFirstStep())).toBe("plan");
  });

  it.each([
    ["was retried already", { dependencyRetriedAt: "2030-01-01T00:00:00Z" }],
    ["is parked", { parkedAt: "2030-01-01T00:00:00Z" }],
    ["is archived", { archivedAt: "2030-01-01T00:00:00Z" }],
    ["was cancelled", { status: "cancelled" }],
    ["has steps but no step to go on at", { state: { next: null, steps: {}, visits: {} } }],
  ])("is not due when the run %s", (_name, over) => {
    expect(dependencyRetryDue(run(AT_START, over))).toBe(false);
  });
});
