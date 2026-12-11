import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GB } from "../src/disk.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";

// The start-up wiring of the workspace clean-up and of the free-space limit: a real server with a fake disk and a fake clock.
describe("the server removes old workspaces and holds new runs under the free-space limit", () => {
  const start = async (freeGb: { value: number }, now: number) => {
    writeFileSync(join(process.env.FACTORY_HOME!, "config.yaml"), "protected_branches: []\n");
    const dir = mkdtempSync(join(tmpdir(), "factory-disk-"));
    const runsDir = join(dir, "runs");
    mkdirSync(runsDir);
    const runId = "20261201-120000-abcd";
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "workspace", "big.txt"), "x");
    saveRun({
      runId, flow: "f", task: "t", status: "failed", startedAt: "2026-12-01T12:00:00Z", finishedAt: "2026-12-01T12:05:00Z", vars: {}, history: [], totalCostUsd: 0,
      runDir, workdir: join(runDir, "workspace"), state: { next: "a", steps: {}, visits: {} }, flowDef: { name: "f", workspace: "empty", steps: [] },
    } as unknown as RunSummary);
    // Ended 2 days before the fake clock: within the 3 days that are kept while there is enough disk space.
    const recentId = "20261208-120000-abcd";
    const recentDir = join(runsDir, recentId);
    mkdirSync(join(recentDir, "workspace"), { recursive: true });
    saveRun({
      runId: recentId, flow: "f", task: "t", status: "failed", startedAt: "2026-12-08T11:55:00Z", finishedAt: "2026-12-08T12:00:00Z", vars: {}, history: [], totalCostUsd: 0,
      runDir: recentDir, workdir: join(recentDir, "workspace"), state: { next: "a", steps: {}, visits: {} }, flowDef: { name: "f", workspace: "empty", steps: [] },
    } as unknown as RunSummary);
    const lines: string[] = [];
    const { startServer } = await import("../src/server/server.js");
    const server = await startServer({
      repo: dir, runsDir, port: 0, log: (m: string) => lines.push(m), watchers: false,
      freeSpace: () => ({ freeBytes: freeGb.value * GB, totalBytes: 100 * GB }), cleanupNow: () => now,
    });
    return { server, lines, runsDir, runId, runDir, recentId, recentDir };
  };

  it("cleans at start, and holds a new run while little disk space is free", async () => {
    const free = { value: 2 };
    const { server, lines, runsDir, runId, runDir, recentId, recentDir } = await start(free, Date.parse("2026-12-10T12:00:00Z"));
    try {
      // The summary line is written after the last run, so everything is looked at in one wait.
      await vi.waitFor(() => {
        expect(existsSync(join(runDir, "workspace"))).toBe(false);
        expect(existsSync(join(recentDir, "workspace"))).toBe(false);
        expect(loadRun(runsDir, runId)?.workspaceRemovedAt).toBe("2026-12-10T12:00:00.000Z");
        expect(loadRun(runsDir, recentId)?.workspaceRemovedAt).toBe("2026-12-10T12:00:00.000Z");
        expect(lines.some((l) => l.includes("[clean-up]") && l.includes("removed the workspace of 2 runs") && l.includes("(the disk is nearly full)"))).toBe(true);
      }, { timeout: 10_000, interval: 20 });

      const flow = parseFlow("name: quick\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: 'echo hi'}\n");
      const id = server.ctx.scheduler.submit({ kind: "run", flow, task: "t", repo: runsDir, vars: {} }, { source: "test" });
      expect(server.ctx.scheduler.queue().pending.find((p) => p.runId === id)?.limit).toBe("disk");
      free.value = 50; // the queue looks again by itself
      server.ctx.scheduler.recheck();
      expect(server.ctx.scheduler.queue().pending.find((p) => p.runId === id)).toBeUndefined();
      await server.ctx.scheduler.wait(id);
    } finally {
      server.close();
    }
  });
});
