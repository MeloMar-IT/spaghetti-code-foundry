// Races of the run index (#1700): a run saved while the folders are listed, and a pass that expired (stopped) while it was held.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunIndex } from "../src/engine/run-index.js";
import { indexSlotOf, runFile, saveRun, type RunSummary } from "../src/engine/state.js";
import { untilReady } from "../src/server/warm-up.js";

// A call of `op` on `gate.path` waits for `gate.wait` (set by a test); `entered` says that a call arrived there.
const gate = vi.hoisted(() => ({ op: "", path: "", wait: undefined as Promise<void> | undefined, entered: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  const held = async (op: string, path: unknown): Promise<void> => {
    if (gate.wait && gate.op === op && String(path) === gate.path) {
      gate.entered?.();
      await gate.wait;
    }
  };
  return {
    ...real,
    readdir: (async (path: string, o?: never) => {
      await held("readdir", path);
      return real.readdir(path, o);
    }) as typeof real.readdir,
    stat: (async (path: string, o?: never) => {
      await held("stat", path);
      return real.stat(path, o);
    }) as typeof real.stat,
    readFile: (async (path: string, o?: never) => {
      await held("readFile", path);
      return real.readFile(path, o);
    }) as typeof real.readFile,
  };
});

/** Holds the next `op` on `path`; `entered` resolves when a call is there, `release` lets it go on. */
function hold(op: string, path: string): { entered: Promise<void>; release: () => void } {
  let release!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  gate.op = op;
  gate.path = path;
  gate.wait = new Promise<void>((r) => (release = r));
  gate.entered = enter;
  return { entered, release };
}

let data: string;
let runs: string;
let ws: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "run-index-races-"));
  runs = join(data, "runs");
  ws = join(data, "workspaces", "team", "runs");
  mkdirSync(runs, { recursive: true });
  mkdirSync(ws, { recursive: true });
});
afterEach(() => {
  gate.wait = undefined;
  gate.entered = undefined;
  rmSync(data, { recursive: true, force: true });
});

const body = (id: string, task = "t") => ({ runId: id, flow: "f", task, status: "succeeded", startedAt: "2026-10-01T10:00:00.000Z", totalCostUsd: 1, vars: {}, repo: "/r", history: [], state: { next: null, steps: {}, visits: {} } });
// saveRun: the shared store is updated at once
const mk = (dir: string, id: string): void => {
  const runDir = join(dir, id);
  mkdirSync(runDir, { recursive: true });
  saveRun({ ...body(id), runDir } as unknown as RunSummary);
};
// on disk only: the store is not touched
const seed = (dir: string, id: string, task = "t"): void => {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(runFile(join(dir, id)), JSON.stringify({ ...body(id, task), runDir: join(dir, id) }));
};
const ids = (x: RunIndex): string[] => x.briefs().map((b) => b.runId);
const both = () => ({ dirs: [runs, ws], complete: true });

describe("a run saved while a pass lists the folders (#1700)", () => {
  it("keeps its slot and shows it", async () => {
    mk(runs, "a");
    const idx = new RunIndex(runs, { listDirs: both });
    await idx.build();
    expect(ids(idx)).toEqual(["a"]);
    const h = hold("readdir", ws);
    const p = idx.refresh();
    await h.entered;
    mk(runs, "n");
    h.release();
    await p;
    expect(indexSlotOf(runs, "n")).toBeDefined();
    expect(ids(idx)).toContain("n");
    await idx.refresh();
    expect(ids(idx)).toContain("n");
  });

  it("still drops the slot of a run removed before the pass", async () => {
    mk(runs, "a");
    mk(runs, "gone");
    const idx = new RunIndex(runs, { listDirs: both });
    await idx.build();
    expect(indexSlotOf(runs, "gone")).toBeDefined();
    rmSync(join(runs, "gone"), { recursive: true });
    await idx.refresh();
    expect(indexSlotOf(runs, "gone")).toBeUndefined();
    expect(ids(idx)).toEqual(["a"]);
  });
});

describe("an expired pass publishes nothing (#1700)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not become ready after the listing is released", async () => {
    seed(runs, "a");
    let free!: () => void;
    const listing = new Promise<{ dirs: string[]; complete: boolean }>((r) => (free = () => r({ dirs: [runs], complete: true })));
    let listed = false;
    const idx = new RunIndex(runs, {
      listDirs: () => {
        listed = true;
        return listing;
      },
    });
    const outcome = expect(untilReady(idx, { deadlineMs: 20 })).rejects.toThrow("not complete");
    await vi.advanceTimersByTimeAsync(20);
    await outcome;
    expect(listed).toBe(true);
    free();
    await idx.build();
    expect(idx.ready).toBe(false);
    expect(indexSlotOf(runs, "a")).toBeUndefined();
  });

  it("adds no slot when it expires while a run.json is read", async () => {
    seed(runs, "a");
    const idx = new RunIndex(runs, { listDirs: () => ({ dirs: [runs], complete: true }) });
    const h = hold("readFile", runFile(join(runs, "a")));
    const p = idx.build();
    await h.entered;
    idx.stop();
    h.release();
    await p;
    expect(indexSlotOf(runs, "a")).toBeUndefined();
    expect(idx.ready).toBe(false);
  });

  it("replaces no slot when it expires while a changed run.json is read", async () => {
    seed(runs, "a");
    const idx = new RunIndex(runs, { listDirs: () => ({ dirs: [runs], complete: true }) });
    await idx.build();
    const old = indexSlotOf(runs, "a");
    expect(old).toBeDefined();
    seed(runs, "a", "a longer task, so the size changes");
    const h = hold("readFile", runFile(join(runs, "a")));
    const p = idx.refresh();
    await h.entered;
    idx.stop();
    h.release();
    await p;
    expect(indexSlotOf(runs, "a")).toBe(old);
  });

  it("removes no slot when it expires while a stat is pending", async () => {
    seed(runs, "a");
    const idx = new RunIndex(runs, { listDirs: () => ({ dirs: [runs], complete: true }) });
    await idx.build();
    const old = indexSlotOf(runs, "a");
    expect(old).toBeDefined();
    const h = hold("stat", runFile(join(runs, "a")));
    const p = idx.refresh();
    await h.entered;
    rmSync(join(runs, "a"), { recursive: true });
    idx.stop();
    h.release();
    await p;
    expect(indexSlotOf(runs, "a")).toBe(old);
  });
});
