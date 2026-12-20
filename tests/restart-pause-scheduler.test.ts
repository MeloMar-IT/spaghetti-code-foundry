import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { RESTART_INTERRUPTED, RESTART_PAUSE } from "../src/engine/running.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler, type QueuedJob, type RestartPause } from "../src/queue/scheduler.js";
import { restartIdle } from "../src/safe-restart.js";

/** A fake engine: the test asks what the real loop asks, and ends the run. No process runs. */
const engine = vi.hoisted(() => ({ runs: new Map<string, any>(), resumed: [] as string[] }));
vi.mock("../src/engine/runner.js", async (original) => {
  const start = (opts: any, runId: string) =>
    new Promise((resolve, reject) => {
      engine.runs.set(runId, {
        answer: (id: string): string | undefined => opts.stopBefore(id),
        save: (): boolean => opts.savePause({ step: "implement", next: "implement" }),
        drop: (): void => opts.dropPause?.(),
        update: (summary: object) => opts.onUpdate({ runId, runDir: "/nowhere", state: {}, vars: {}, history: [], ...summary }),
        end: (status: string, reason?: string) => resolve({ runId, status, reason, state: {}, vars: {}, history: [] }),
        fail: (e: unknown) => reject(e),
      });
    });
  return {
    ...(await original<object>()),
    runFlow: (_flow: unknown, opts: any) => start(opts, opts.runId),
    resumeRun: (opts: any) => {
      engine.resumed.push(opts.runId);
      return start(opts, opts.runId);
    },
  };
});

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("Scheduler: the pause of a waiting restart", () => {
  const dirs: string[] = [];
  afterEach(() => {
    engine.runs.clear();
    engine.resumed.length = 0;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const setup = (pause: Partial<RestartPause> | null = {}) => {
    const tmp = mkdtempSync(join(tmpdir(), "restart-pause-sched-"));
    dirs.push(tmp);
    const queueFile = join(tmp, "queue.json");
    const make = () => new Scheduler({ runsDir: join(tmp, "runs"), queueFile, config: () => ({ ...ConfigSchema.parse({}), concurrency: 3 }), onProblem: () => {} });
    const s = make();
    if (pause) s.setRestartPause({ active: () => true, resume: () => true, ...pause });
    const flow = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: x}\n");
    const id = s.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "ui" });
    const saved = () => JSON.parse(readFileSync(queueFile, "utf8")) as QueuedJob[];
    const run = () => engine.runs.get(id)!;
    const paused = async () => {
      run().end("cancelled", RESTART_INTERRUPTED);
      await tick();
    };
    return { s, make, id, saved, run, paused, queueFile };
  };

  it("does not pause without a pause, or while none is active", () => {
    expect(setup(null).run().answer("implement")).toBeUndefined();
    expect(setup({ active: () => false }).run().answer("implement")).toBeUndefined();
    expect(setup({ active: () => { throw new Error("x"); } }).run().answer("implement")).toBeUndefined();
  });

  it("saves one resume before the run ends, and the next server starts it", async () => {
    const { s, make, id, saved, run, paused } = setup();
    s.drain();
    expect(run().answer("implement")).toBe(RESTART_PAUSE);
    expect(run().save()).toBe(true);
    expect(saved().map((q) => [q.runId, q.job.kind, q.source])).toEqual([[id, "resume", "ui"]]);
    await paused();
    expect(saved()).toHaveLength(1);
    make();
    await tick();
    expect(engine.resumed).toEqual([id]);
  });

  it("starts the saved resume when the process dies before the run ends", async () => {
    const { make, id, run } = setup();
    run().answer("implement");
    run().save();
    make();
    await tick();
    expect(engine.resumed).toEqual([id]);
  });

  it("saves no resume for a run that a watcher resumes", async () => {
    const { s, saved, run, paused } = setup({ resume: () => false });
    s.drain();
    run().answer("implement");
    expect(run().save()).toBe(true);
    await paused();
    expect(saved()).toEqual([]);
  });

  it("keeps the saved resume when the engine fails after the pause", async () => {
    const { s, saved, run } = setup();
    s.drain();
    run().answer("implement");
    run().save();
    run().fail(new Error("disk"));
    await tick();
    expect(saved()).toHaveLength(1);
    expect(restartIdle(s)).toBe(true);
  });

  it("takes the queued resume out again when run.json cannot be written", async () => {
    const { s, saved, run } = setup();
    s.drain();
    run().answer("implement");
    expect(run().save()).toBe(true);
    expect(saved()).toHaveLength(1);
    run().drop();
    expect(saved()).toEqual([]);
    run().end("cancelled", RESTART_INTERRUPTED);
    await tick();
    expect(saved()).toEqual([]);
    expect(engine.resumed).toEqual([]);
    expect(restartIdle(s)).toBe(true);
  });

  it("says no when the queue file cannot be written, and holds a restart until it can", async () => {
    const { s, saved, run, queueFile } = setup();
    s.drain();
    mkdirSync(`${queueFile}.tmp`);
    run().answer("implement");
    expect(run().save()).toBe(false);
    expect(s.retryResumes()).toBe(false);
    expect(restartIdle(s)).toBe(false);
    rmSync(`${queueFile}.tmp`, { recursive: true });
    expect(s.retryResumes()).toBe(true);
    expect(saved()).toEqual([]);
    run().end("succeeded");
    await tick();
    expect(restartIdle(s)).toBe(true);
  });

  it("finishes an open merge first, and pauses before a wait for the merge turn", () => {
    const { run } = setup();
    run().update({ status: "running", history: [{ id: "merge_develop", ok: true, output: "" }], state: { next: "test_develop" } });
    expect(run().answer("test_develop")).toBeUndefined();
    expect(run().answer("wait_develop")).toBe(RESTART_PAUSE);
  });

  it("lets a stop request and the restart guard win", () => {
    const { s, id, run } = setup();
    expect(s.requestStop(id, "overruled")).toBe(true);
    expect(run().answer("plan")).toBe("overruled");
    s.setStepGate(() => "guard");
    expect(run().answer("plan")).toBe("guard");
  });

  it("uses an approval decision before it pauses", async () => {
    const { s, id, run } = setup({ active: () => false });
    run().end("waiting");
    await tick();
    s.setRestartPause({ active: () => true, resume: () => true });
    s.submit({ kind: "resume", runId: id, decision: { approved: true, by: "t" } }, {});
    expect(run().answer("approve_plan")).toBeUndefined();
    expect(run().answer("claim_areas")).toBe(RESTART_PAUSE);
  });

  it("does not pause a cancelled run, and drops no resume when saving fails to decide", () => {
    const { s, id, run } = setup({ resume: () => { throw new Error("x"); } });
    run().answer("plan");
    expect(run().save()).toBe(false);
    s.cancel(id);
    expect(run().answer("plan")).toBeUndefined();
  });

  it("starts a saved resume of a cancelled restart only after the run ended", async () => {
    const { s, id, run, paused } = setup();
    s.drain();
    run().answer("implement");
    run().save();
    s.resume();
    expect(engine.resumed).toEqual([]);
    await paused();
    expect(engine.resumed).toEqual([id]);
  });
});
