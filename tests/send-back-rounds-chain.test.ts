import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRun, saveRun, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { closeEvidenceStream, EvidenceStream } from "../src/evidence/stream.js";
import { RunRecorder, stepIdentity, SYSTEM_ACTOR } from "../src/evidence/record.js";
import type { EvidenceEvent } from "../src/evidence/schema.js";
import { parseFlow } from "../src/flow/load.js";
import { readEvidenceEvents } from "../src/monitor/slo-input.js";
import { sendBackRounds } from "../src/send-back-rounds.js";

// The real writers (evidence stream + run.json) cut off between a start event, a history record and an end event, then reloaded
// from disk (#1956). A new recorder stands for a restart of the process.
const RUN_ID = "run-chain-1";
const FLOW = `name: t
steps:
  - {id: implement, type: shell, run: "true"}
`;
const ZERO = { review: 0, tests: 0, replan: 0, baseline: 0, other: 0 };

describe("send-back rounds after a kill between the evidence and the history write (#1956)", () => {
  let tmp: string, runsDir: string, runDir: string, run: RunSummary;
  let now: number;
  /** Moves the fake clock on; 0 gives two steps the same millisecond. */
  const advance = (ms: number): void => {
    now += ms;
    vi.setSystemTime(now);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    now = Date.UTC(2026, 2, 10);
    vi.setSystemTime(now);
    tmp = mkdtempSync(join(tmpdir(), "send-back-chain-"));
    runsDir = join(tmp, "runs");
    runDir = join(runsDir, RUN_ID);
    mkdirSync(join(runDir, "logs"), { recursive: true });
    run = {
      runId: RUN_ID, flow: "t", flowDef: parseFlow(FLOW), task: "t", vars: {}, repo: join(tmp, "work"), status: "running",
      runDir, startedAt: new Date().toISOString(), totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
    };
    saveRun(run);
  });
  afterEach(() => {
    vi.useRealTimers();
    closeEvidenceStream(runDir);
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A restart: a new recorder on the same folder continues the stored chain. */
  const restart = (): RunRecorder => {
    closeEvidenceStream(runDir);
    return new RunRecorder(new EvidenceStream(runDir, RUN_ID, () => {}), runDir);
  };
  /** One step visit. `record` saves the history record, `end` writes the end event; leaving one out is the kill. */
  const step = (rec: RunRecorder, id: string, o: { record?: boolean; end?: boolean; output?: string; same?: boolean } = {}): void => {
    advance(o.same ? 0 : 10);
    const at = new Date();
    rec.stepStarted(stepIdentity({ id, type: "shell" }, "", 1));
    if (!o.record && !o.end) return;
    const logFile = join(runDir, "logs", `${id}-${run.history.length}.log`);
    writeFileSync(logFile, "");
    const record: StepRecord = { id, type: "shell", visit: 1, ok: true, output: o.output ?? "", startedAt: at.toISOString(), durationMs: Date.now() - at.getTime(), logFile };
    if (o.record) {
      run.history.push(record);
      saveRun(run);
    }
    if (o.end) rec.stepEnded(record);
  };
  const reload = async (): Promise<ReturnType<typeof sendBackRounds>> => {
    const loaded = loadRun(runsDir, RUN_ID);
    const events: EvidenceEvent[] = [];
    const status = await readEvidenceEvents(runDir, RUN_ID, (e) => void events.push(e));
    expect(status).toBe("read");
    expect(loaded).toBeDefined();
    return sendBackRounds(loaded!, events);
  };
  const TESTS = "ROUND_CAUSE: tests\nNEXT: fix";
  const REVIEW = "ROUND_CAUSE: review\nNEXT: fix";

  it("a fix killed before its record gets its own cause, not the later one's", async () => {
    let rec = restart();
    step(rec, "implement", { record: true, end: true });
    step(rec, "findings_list", { record: true, end: true, output: TESTS });
    step(rec, "fix_findings"); // killed after the start event
    rec = restart();
    rec.resumed("findings_list", SYSTEM_ACTOR, "rule");
    step(rec, "findings_list", { record: true, end: true, output: REVIEW });
    step(rec, "fix_findings", { record: true, end: true });
    expect(await reload()).toEqual({ ...ZERO, tests: 1, review: 1, other: 1 });
  });

  it("a list saved without its end event does not take the later list's cause for the fix", async () => {
    let rec = restart();
    step(rec, "implement", { record: true, end: true });
    step(rec, "findings_list", { record: true, output: TESTS }); // killed after the record
    rec = restart();
    rec.resumed("fix_findings", SYSTEM_ACTOR, "rule");
    step(rec, "fix_findings"); // killed after the start event
    rec = restart();
    rec.resumed("findings_list", SYSTEM_ACTOR, "rule");
    step(rec, "findings_list", { record: true, end: true, output: REVIEW });
    expect(await reload()).toEqual({ ...ZERO, tests: 1, other: 2 });
  });

  it("a fix that starts in the same millisecond as its cause record keeps that cause", async () => {
    let rec = restart();
    step(rec, "implement", { record: true, end: true });
    step(rec, "findings_list", { record: true, end: true, output: TESTS });
    step(rec, "fix_findings", { same: true }); // killed after the start event, in the same millisecond
    rec = restart();
    rec.resumed("findings_list", SYSTEM_ACTOR, "rule");
    step(rec, "findings_list", { record: true, end: true, output: REVIEW });
    expect(await reload()).toEqual({ ...ZERO, tests: 1, other: 1 });
  });

  it("a record saved without its end event is not counted twice", async () => {
    let rec = restart();
    step(rec, "implement", { record: true, end: true });
    step(rec, "fix_tests", { record: true }); // killed after the record
    rec = restart();
    rec.resumed("review_1", SYSTEM_ACTOR, "rule");
    expect(await reload()).toEqual({ ...ZERO, tests: 1, other: 1 });
  });
});
