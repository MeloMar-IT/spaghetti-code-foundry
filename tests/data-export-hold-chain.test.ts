// The export hold on a real scheduler (#1098): interrupt → saved resume → bundle → release → the run goes on.
// Only the engine is a fake (it moves a run through its steps); the queue file and the bundle are real.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { RESTART_INTERRUPTED, RESTART_INTERRUPT } from "../src/engine/running.js";
import { writeBundle } from "../src/data/bundle.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler, type QueuedJob } from "../src/queue/scheduler.js";
import { ExportHold } from "../src/server/data-export-hold.js";

const engine = vi.hoisted(() => ({ runs: new Map<string, any>(), resumed: [] as string[] }));
vi.mock("../src/engine/runner.js", async (original) => {
  const start = (opts: any, runId: string) =>
    new Promise((resolve) => {
      let reason: unknown;
      const end = () => resolve({ runId, status: "cancelled", reason, state: {}, vars: {} });
      engine.runs.set(runId, {
        started: [] as string[],
        /** Moves the run to a step: the gate of the scheduler runs first, as in the real loop. */
        async step(id: string) {
          if (opts.signal.aborted) return;
          opts.stopBefore(id);
          this.started.push(id);
        },
      });
      opts.signal.addEventListener("abort", () => {
        reason = opts.signal.reason === RESTART_INTERRUPT ? RESTART_INTERRUPTED : "cancelled by user";
        queueMicrotask(end);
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

const dirs: string[] = [];
afterEach(() => {
  engine.runs.clear();
  engine.resumed.length = 0;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the export hold on a real scheduler", () => {
  it("stops a running run, keeps its resume in the bundle, and resumes it after the release", async () => {
    const home = mkdtempSync(join(tmpdir(), "export-chain-home-"));
    const outDir = mkdtempSync(join(tmpdir(), "export-chain-out-"));
    dirs.push(home, outDir);
    const queueFile = join(home, "queue.json");
    const s = new Scheduler({ runsDir: join(home, "runs"), queueFile, config: () => ({ ...ConfigSchema.parse({}), concurrency: 3 }) });
    const flow = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: x}\n");
    const id = s.submit({ kind: "run", flow, task: "t", repo: home, vars: {} }, { source: "ui" });
    await engine.runs.get(id).step("implement");
    expect(s.currentStep(id)).toBe("implement");

    const hold = new ExportHold({
      scheduler: s,
      hold: () => s.drain(),
      release: () => s.resume(),
      refused: () => undefined,
      busy: () => false,
      watcherResumes: () => false,
      audit: () => {},
      log: () => {},
      everyMs: 3_600_000,
    });
    try {
      const { id: holdId } = hold.start("admin", 0);
      // the server ticks every 2 s; here the ticks are by hand
      await vi.waitFor(async () => {
        await hold.tick();
        expect(hold.view()?.state).toBe("ready");
      });
      const view = hold.view()!;
      expect(view.stopped).toEqual([id]);
      expect(view.finished).toEqual([]);
      expect(s.queue().active).toEqual([]);

      // the resume is saved in the queue file, so the bundle takes it along
      const saved = JSON.parse(readFileSync(queueFile, "utf8")) as QueuedJob[];
      expect(saved.find((q) => q.runId === id)?.job).toMatchObject({ kind: "resume", runId: id });

      const out = join(outDir, "bundle.tar");
      const result = await writeBundle({
        home,
        out,
        selection: { ...DEFAULT_SELECTION, state: true },
        stateIncluded: true,
        now: Date.now(),
        drain: { server: true, at: view.readyAt ?? view.since, drained: true, waitMinutes: 0, finished: view.finished, stopped: view.stopped },
        // the hold must still be there when the bundle gets its name
        beforeRename: async () => {
          if (!hold.active()) throw new Error("the hold was lost");
        },
      });
      expect(result.check.ok).toBe(true);
      expect(result.manifest.files.map((f) => f.path)).toContain("queue.json");
      expect(result.manifest.drain).toMatchObject({ server: true, drained: true, stopped: [id] });

      expect(hold.release(holdId, "admin")).toMatchObject({ released: true, stopped: [id] });
      await vi.waitFor(() => expect(engine.resumed).toContain(id));
    } finally {
      hold.stop();
      s.close();
    }
  });
});
