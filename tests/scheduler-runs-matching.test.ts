import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { storyHasRun } from "../src/queue/watchers.js";

// The lookup of the runs of one story (#1805): "no run" must be told from "the runs could not all be looked at". Real folders, real Scheduler.

let data: string;
let runs: string;
const locked: string[] = [];

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "runs-matching-"));
  runs = join(data, "runs");
  mkdirSync(runs, { recursive: true });
});
afterEach(() => {
  for (const p of locked.splice(0)) chmodSync(p, 0o755); // so the folder can be removed
  rmSync(data, { recursive: true, force: true });
});

const sched = () => new Scheduler({ runsDir: runs, config: () => ConfigSchema.parse({}) });
const make = (dir: string, id: string, vars: Record<string, string>) => {
  const runDir = join(dir, id);
  mkdirSync(runDir, { recursive: true });
  saveRun({ runId: id, flow: "f", task: "t", status: "cancelled", startedAt: "2026-10-01T10:00:00.000Z", totalCostUsd: 0, vars, repo: "/r", runDir, history: [], state: { next: null, steps: {}, visits: {} } } as unknown as RunSummary);
  return runDir;
};
const lock = (p: string) => {
  chmodSync(p, 0o000);
  locked.push(p);
};
/** A superuser is not held back by folder permissions, so the two cases that need a folder nobody can open cannot be shown for it. */
const superuser = process.getuid?.() === 0;

describe("runsMatching and storyHasRun", () => {
  it("finds the run of the story among newer runs of other stories, and says nothing is unreadable", () => {
    make(runs, "a-run", { github_repo: "acme/shop", issue: "7" });
    make(runs, "b-run", { github_repo: "acme/shop", issue: "8" });
    expect(sched().runsMatching((b) => b.issue === "7")).toMatchObject({ found: [{ issue: "7" }], unreadable: 0 });
    expect(storyHasRun(sched(), "acme/shop", 7)).toBe(true);
    expect(storyHasRun(sched(), "acme/shop", 9)).toBe(false);
  });

  it.skipIf(superuser)("counts a run folder whose run.json cannot be looked at (no permission), and holds instead of answering no", () => {
    make(runs, "a-other", { github_repo: "acme/shop", issue: "8" });
    const dir = make(runs, "b-parked", { github_repo: "acme/shop", issue: "7" });
    lock(dir);
    expect(sched().runsMatching((b) => b.issue === "7").unreadable).toBeGreaterThan(0);
    expect(() => storyHasRun(sched(), "acme/shop", 7)).toThrow(/cannot be read/);
  });

  it.skipIf(superuser)("counts a workspace listing that cannot be read", () => {
    make(runs, "a-other", { github_repo: "acme/shop", issue: "8" });
    const ws = join(data, "workspaces");
    mkdirSync(join(ws, "team", "runs"), { recursive: true });
    lock(ws);
    expect(sched().runsMatching(() => false).unreadable).toBeGreaterThan(0);
    expect(() => storyHasRun(sched(), "acme/shop", 7)).toThrow(/cannot be read/);
  });

  it("finds a run in a workspace's runs folder", () => {
    make(join(data, "workspaces", "team", "runs"), "w-run", { github_repo: "acme/shop", issue: "7" });
    expect(storyHasRun(sched(), "acme/shop", 7)).toBe(true);
  });
});
