import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { drivenElsewhere } from "../src/engine/running.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { Scheduler } from "../src/queue/scheduler.js";

const DEAD = 999999;

describe("drivenElsewhere", () => {
  const now = Date.now();
  it("is true for a running run of another live process written now", () => {
    expect(drivenElsewhere({ status: "running", pid: process.ppid }, now)).toBe(true);
  });
  it("is false for this process, a gone process, an ended run, an old write or no time", () => {
    expect(drivenElsewhere({ status: "running", pid: process.pid }, now)).toBe(false);
    expect(drivenElsewhere({ status: "running", pid: DEAD }, now)).toBe(false);
    expect(drivenElsewhere({ status: "failed", pid: process.ppid }, now)).toBe(false);
    expect(drivenElsewhere({ status: "running", pid: process.ppid }, now - 10_000_000, now)).toBe(false);
    expect(drivenElsewhere({ status: "running", pid: process.ppid }, undefined)).toBe(false);
    expect(drivenElsewhere({ status: "running", pid: process.ppid }, Number.NaN)).toBe(false);
  });
});

describe("a run driven by another process, in the scheduler", () => {
  let tmp: string;
  let runsDir: string;
  let scheduler: Scheduler;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "run-elsewhere-"));
    runsDir = join(tmp, "runs");
    mkdirSync(runsDir);
    scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({ concurrency: 1 }) });
    scheduler.drain();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const save = (id: string, o: Partial<RunSummary> & Record<string, unknown> = {}, source?: string) => {
    const runDir = join(runsDir, id);
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: id, flow: "issue-deliver", flowDef: { name: "issue-deliver", steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: "6" }, repo: tmp,
      status: "stopped", runDir, startedAt: "2026-01-01T00:00:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
      ...(source ? { source } : {}), ...o,
    } as unknown as RunSummary);
  };

  it("reads as running with a live pid of another process", () => {
    save("r1", { status: "running", pid: process.ppid });
    expect(scheduler.get("r1")?.status).toBe("running");
    expect(scheduler.statusOf("r1")).toBe("running");
    const b = scheduler.briefs().find((x) => x.runId === "r1")!;
    expect(b.status).toBe("running");
    expect(b.interrupted).toBeFalsy();
    expect(scheduler.slimRuns().find((x) => x.runId === "r1")?.status).toBe("running");
  });

  for (const pid of [DEAD, process.pid]) {
    it(`reads as interrupted with pid ${pid === DEAD ? "of a gone process" : "of this process"}`, () => {
      save("r1", { status: "running", pid });
      expect(scheduler.get("r1")?.status).toBe("failed");
      expect(scheduler.statusOf("r1")).toBe("failed");
      expect(scheduler.briefs().find((x) => x.runId === "r1")).toMatchObject({ status: "failed", interrupted: true });
      expect(scheduler.slimRuns().find((x) => x.runId === "r1")?.status).toBe("failed");
    });
  }

  describe("dropEndedResumes", () => {
    const queue = (id: string, source = "watcher go issue #6", o: { from?: string } = {}) => {
      scheduler.submit({ kind: "resume", runId: id, ...o }, { source });
    };
    const end = (id: string, status: "succeeded" | "failed", finishedAt = new Date(Date.now() + 5000).toISOString()) => save(id, { status, finishedAt, reason: status === "failed" ? "boom" : undefined });

    it("drops a resume of a run that succeeded, and writes no run file", () => {
      save("r1");
      queue("r1");
      expect(scheduler.isQueued("r1")).toBe(true);
      end("r1", "succeeded");
      const dropped = scheduler.dropEndedResumes();
      expect(dropped.map((b) => b.runId)).toEqual(["r1"]);
      expect(scheduler.isQueued("r1")).toBe(false);
      expect(scheduler.get("r1")?.status).toBe("succeeded");
    });

    it("drops a watcher's resume when the run failed after it was queued, not before", () => {
      save("r1");
      queue("r1");
      end("r1", "failed", "2000-01-01T00:00:00.000Z");
      expect(scheduler.dropEndedResumes()).toHaveLength(0);
      end("r1", "failed");
      expect(scheduler.dropEndedResumes()).toHaveLength(1);
      expect(scheduler.isQueued("r1")).toBe(false);
    });

    it("keeps a job with `from`, a resume of the UI after a failure, and what `which` refuses", () => {
      save("r1");
      save("r2");
      save("r3");
      queue("r1", "watcher go issue #6", { from: "step" });
      queue("r2", "ui resume");
      queue("r3");
      end("r1", "failed");
      end("r2", "failed");
      end("r3", "failed");
      expect(scheduler.dropEndedResumes((b) => b.runId !== "r3")).toHaveLength(0);
      expect(["r1", "r2", "r3"].every((id) => scheduler.isQueued(id))).toBe(true);
    });
  });
});
