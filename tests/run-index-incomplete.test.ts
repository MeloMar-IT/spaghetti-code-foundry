import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunIndex } from "../src/engine/run-index.js";
import { indexSlotOf, saveRun, type RunsDirsListing, type RunSummary } from "../src/engine/state.js";

let data: string;
let runs: string;
let ws: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "run-index-incomplete-"));
  runs = join(data, "runs");
  ws = join(data, "workspaces", "team", "runs");
  mkdirSync(runs, { recursive: true });
  mkdirSync(ws, { recursive: true });
});
afterEach(() => {
  rmSync(data, { recursive: true, force: true });
});

const mk = (dir: string, id: string, flow = "f"): void => {
  const runDir = join(dir, id);
  mkdirSync(runDir, { recursive: true });
  saveRun({ runId: id, flow, task: "t", status: "succeeded", startedAt: "2026-10-01T10:00:00.000Z", totalCostUsd: 1, vars: {}, repo: "/r", runDir, history: [], state: { next: null, steps: {}, visits: {} } } as unknown as RunSummary);
};
const ids = (x: RunIndex): string[] => x.briefs().map((b) => b.runId);
const isRoot = process.getuid?.() === 0;

describe("RunIndex with an incomplete folder discovery (#1675)", () => {
  it("keeps the workspace folders and slots, does not confirm them, and recovers", async () => {
    mk(runs, "a");
    mk(ws, "b");
    let listing: RunsDirsListing = { dirs: [runs, ws], complete: true };
    const idx = new RunIndex(runs, { listDirs: () => listing });
    const server = new RunIndex(runs);
    await server.build();
    await idx.build();
    expect(ids(idx)).toEqual(["b", "a"]);

    listing = { dirs: [runs], complete: false };
    await idx.refresh();
    expect(ids(idx)).toEqual(["b", "a"]);
    expect(indexSlotOf(ws, "b")).toBeDefined();
    expect(idx.readAll).toBe(false);
    expect(idx.confirmedBriefs().map((b) => b.runId)).toEqual(["a"]);
    expect(ids(server)).toEqual(["b", "a"]);

    listing = { dirs: [runs, ws], complete: true };
    await idx.refresh();
    expect(idx.readAll).toBe(true);
    expect(idx.confirmedBriefs().map((b) => b.runId)).toEqual(["b", "a"]);

    listing = { dirs: [runs], complete: true };
    await idx.refresh();
    expect(ids(idx)).toEqual(["a"]);
    expect(indexSlotOf(ws, "b")).toBeUndefined();
  });

  it("keeps the earlier workspace's copy of a duplicate id when its folder cannot be listed (#1675)", async () => {
    const wsA = join(data, "workspaces", "a", "runs");
    const wsB = join(data, "workspaces", "b", "runs");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    mk(wsA, "dup", "from-a");
    mk(wsB, "dup", "from-b");
    let listing: RunsDirsListing = { dirs: [runs, wsA, wsB], complete: true };
    const idx = new RunIndex(runs, { listDirs: () => listing });
    await idx.build();
    expect(idx.briefs().map((b) => b.flow)).toEqual(["from-a"]);

    // a is left out of this listing: its kept copy must still win over b's, as it did in the complete pass
    listing = { dirs: [runs, wsB], complete: false };
    await idx.refresh();
    expect(idx.briefs().map((b) => b.flow)).toEqual(["from-a"]);
    expect(idx.confirmedBriefs()).toEqual([]);
  });

  it("is not ready after a first pass with an incomplete listing, and is when the listing completes", async () => {
    mk(runs, "a");
    let complete = false;
    const idx = new RunIndex(runs, { listDirs: () => ({ dirs: [runs], complete }) });
    await idx.whenReady();
    expect(idx.ready).toBe(false);
    complete = true;
    await idx.whenReady();
    expect(idx.ready).toBe(true);
  });

  it.each([
    ["a list", (d: string[]) => d],
    ["a promised list", (d: string[]) => Promise.resolve(d)],
  ])("still takes %s as a complete listing", async (_name, wrap) => {
    mk(runs, "a");
    mk(ws, "b");
    let dirs = [runs, ws];
    const idx = new RunIndex(runs, { listDirs: () => wrap(dirs) });
    await idx.whenReady();
    expect(idx.ready).toBe(true);
    expect(ids(idx)).toEqual(["b", "a"]);
    dirs = [runs];
    await idx.refresh();
    expect(ids(idx)).toEqual(["a"]);
  });

  it.skipIf(isRoot)("keeps the runs of a workspace whose runs folder cannot be looked at, through the real discovery", async () => {
    mk(runs, "a");
    mk(ws, "b");
    const other = join(data, "workspaces", "other", "runs");
    mk(other, "c");
    const server = new RunIndex(runs);
    await server.build();
    const idx = new RunIndex(runs);
    await idx.build();
    expect(ids(idx)).toEqual(["c", "b", "a"]);
    const team = join(data, "workspaces", "team");
    chmodSync(team, 0o000);
    try {
      await idx.refresh();
      expect(ids(idx)).toEqual(["c", "b", "a"]);
      expect(ids(server)).toEqual(["c", "b", "a"]);
      expect(indexSlotOf(ws, "b")).toBeDefined();
      expect(idx.readAll).toBe(false);
      expect(idx.confirmedBriefs().map((b) => b.runId)).toEqual(["c", "a"]);
    } finally {
      chmodSync(team, 0o755);
    }
    await idx.refresh();
    expect(idx.readAll).toBe(true);
    expect(idx.confirmedBriefs().map((b) => b.runId)).toEqual(["c", "b", "a"]);
  });

  it.skipIf(isRoot)("keeps the runs of every workspace when the workspaces folder cannot be read", async () => {
    mk(runs, "a");
    mk(ws, "b");
    const idx = new RunIndex(runs);
    await idx.build();
    const container = join(data, "workspaces");
    chmodSync(container, 0o000);
    try {
      await idx.refresh();
      expect(ids(idx)).toEqual(["b", "a"]);
      expect(idx.readAll).toBe(false);
    } finally {
      chmodSync(container, 0o755);
    }
  });
});
