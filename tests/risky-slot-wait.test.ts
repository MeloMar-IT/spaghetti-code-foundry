import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanup, project } from "./helpers/risky.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, ShellStep, Step } from "../src/flow/schema.js";
import { asksQuestions } from "../src/next-step.js";
import { isPaused } from "../src/queue/waiting-issues.js";
import { labelFor, labelNames } from "../src/queue/status-labels.js";
import { ConfigSchema } from "../src/config.js";

// A story whose chain tests find no free test slot steps aside at wait_for_test_slot (#2133) and later goes on. The steps carry the real
// control fields (routes, stop, resume_from) of the generated flows; the check and the agents are stubs that answer from a queue file.
const FLOWS = ["issue-gitflow", "issue-code-daily"];
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "slot-wait-"));
  mkdirSync(join(tmp, "repo"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const load = (name: string): Flow => loadFlow(name, process.cwd()).flow;

/** The segment from the claim to docs: the real risky_check routes to the wait step, and the real wait step. */
function segment(name: string, answers: string[]): Flow {
  const flow = load(name);
  const real = (id: string) => flow.steps.find((s) => s.id === id)! as ShellStep;
  const queueFile = join(tmp, "answers");
  writeFileSync(queueFile, answers.map((l) => `${l.replaceAll("\n", "\\n")}\n`).join(""));
  const answer = `l=$(head -n 1 '${queueFile}'); tail -n +2 '${queueFile}' > '${queueFile}.n'; mv '${queueFile}.n' '${queueFile}'; printf '%b\\n' "\${l#*|}"; exit "\${l%%|*}"`;
  const wait = real("risky_check").routes!.find((r) => r.goto === "wait_for_test_slot")!;
  const gitflow = name === "issue-gitflow";
  const steps: Step[] = [
    { id: "start", type: "shell", run: "echo start", on_success: gitflow ? "claim_areas" : "implement" } as Step,
    ...(gitflow ? [{ id: "claim_areas", type: "shell", run: "echo claimed", on_success: "implement" } as Step] : []),
    { id: "implement", type: "shell", run: "echo implemented", on_success: "risky_check" } as Step,
    { id: "risky_check", type: "shell", run: answer, routes: [wait, { if: "^RISKY: none\\s*$", goto: "risky_approve" }], on_success: "docs", max_visits: 6 } as Step,
    real("wait_for_test_slot"),
    { id: "risky_approve", type: "shell", run: "echo approved", on_success: "docs", jump_only: true } as Step,
    { id: "docs", type: "shell", run: "echo docs", on_success: "end" } as Step,
  ];
  return { ...flow, steps, workspace: "inplace" } as Flow;
}

const WAIT = "0|RISKY_WAIT: x\nRISKY: cannot-check\nWAIT_TEST_SLOT: x";
const NONE = "0|RISKY: none";
const labels = labelNames(ConfigSchema.parse({}) as never);

// The real chain up to the stop: the generated risky_check step runs the real tool against a slot that a live process holds.
// The watcher's scheduling of the stopped run is covered by the watcher's own tests for `wait_…` stops (isPaused).
afterAll(cleanup);
describe("the real risky_check step with every test slot taken (#2133)", () => {
  it("starts the test when the slot is free, so the CALLED check below can see a run", async () => {
    const p = project({ tests: ["a.test.js", "b.test.js"], files: { "b.test.js": "" }, runner: ["vitest", 'touch "$CALLED"'] });
    const runDir = join(p.root, "runs", "r-1");
    mkdirSync(runDir, { recursive: true });
    const r = await runShellStepAlone({
      flow: loadFlow("issue-gitflow", process.cwd()).flow, stepId: "risky_check", workspace: p.dir, runDir, fakeTools: p.bin,
      vars: { test_cmd: "npx vitest run", test_slots: "1", develop_branch: "develop" },
      env: { FACTORY_RISKY_CHECK_SEC: "2", FACTORY_VAR_TEST_SLOTS: "1", CALLED: p.called },
    });
    expect(existsSync(p.called), r.output).toBe(true);
  });

  it("says WAIT_TEST_SLOT, runs no test, and records no-slot for the first test and pending for the next", async () => {
    const p = project({ tests: ["a.test.js", "b.test.js"], files: { "b.test.js": "" }, runner: ["vitest", 'touch "$CALLED"'] });
    const runDir = join(p.root, "runs", "r-1");
    mkdirSync(runDir, { recursive: true });
    // the slots folder of the step is {{run.dir}}/../../test-slots; its one slot is held by this live process
    const slot = join(p.root, "test-slots", "slot-1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "pid"), String(process.pid));
    const r = await runShellStepAlone({
      flow: loadFlow("issue-gitflow", process.cwd()).flow, stepId: "risky_check", workspace: p.dir, runDir, fakeTools: p.bin,
      // the wait for a slot has its own budget (#2178): FACTORY_RISKY_CHECK_SEC is the working time only
      vars: { test_cmd: "npx vitest run", test_slots: "1", develop_branch: "develop" }, env: { FACTORY_RISKY_CHECK_SEC: "2", FACTORY_RISKY_CHECK_WAIT_SEC: "2", FACTORY_VAR_TEST_SLOTS: "1", CALLED: p.called },
    });
    expect(r.output, r.output).toMatch(/^WAIT_TEST_SLOT: /m);
    expect(r.exitCode).toBe(0);
    expect(existsSync(p.called)).toBe(false);
    const report = JSON.parse(readFileSync(join(runDir, "risky-check.json"), "utf8")) as { tests: Array<{ result: string }> };
    expect(report.tests.map((t) => t.result)).toEqual(["no-slot", "pending"]);
  });
});

describe.each(FLOWS)("%s: a story that finds no test slot", (name) => {
  const gitflow = name === "issue-gitflow";

  it("stops at wait_for_test_slot, queued and not asking anyone, and goes on with the chain tests", async () => {
    const s = await runFlow(segment(name, [WAIT, NONE]), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin, vars: {} });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^stopped at step "wait_for_test_slot"/);
    expect(isPaused(s)).toBe(true);
    expect(labelFor(s, labels)).toBe(labels.queued);
    expect(asksQuestions(s)).toBe(false);
    // the code areas of a stopped run are gone: gitflow takes them back first, and then runs the chain tests again
    expect(s.state.next).toBe(gitflow ? "claim_areas" : "risky_check");
    expect(s.retryStep).toBe(gitflow ? "risky_check" : undefined);
    expect(s.history.map((h) => h.id)).toEqual(gitflow ? ["start", "claim_areas", "implement", "risky_check", "wait_for_test_slot"] : ["start", "implement", "risky_check", "wait_for_test_slot"]);
    expect(s.history.at(-1)?.output).toContain("waiting for a test slot");

    const before = s.history.length;
    const done = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin });
    expect(done.status).toBe("succeeded");
    // implement does not run again
    expect(done.history.slice(before).map((h) => h.id)).toEqual(gitflow ? ["claim_areas", "risky_check", "risky_approve", "docs"] : ["risky_check", "risky_approve", "docs"]);
  });

  it("waits again when the slots are still taken, and never fails the story", async () => {
    const s = await runFlow(segment(name, [WAIT, WAIT, NONE]), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin, vars: {} });
    const again = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin });
    expect(again.status).toBe("stopped");
    expect(again.reason).toMatch(/^stopped at step "wait_for_test_slot"/);
    expect(again.state.next).toBe(gitflow ? "claim_areas" : "risky_check");
    const done = await resumeRun({ runId: s.runId, runsDir: join(tmp, "runs"), claudeBin });
    expect(done.status).toBe("succeeded");
  });
});
