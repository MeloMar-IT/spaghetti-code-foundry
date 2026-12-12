// cleanRuns keeps the workspaces of runs a restart interrupted, and removes workspaces of run folders without run.json (#1454).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanRuns } from "../src/clean.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { drive } from "./containers-helpers.js";

let tmp: string;
const runsDir = () => join(tmp, "runs");
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-clean-left-"));
  mkdirSync(runsDir());
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);

/** A run folder with a workspace (and a run.json when `run` is given, finished `days` ago). */
function makeRun(id: string, days: number, run?: object): { dir: string; ws: string } {
  const dir = join(runsDir(), id);
  const ws = join(dir, "workspace");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "f.txt"), "x");
  if (run) {
    const when = daysAgo(days).toISOString();
    writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: id, startedAt: when, finishedAt: when, workdir: ws, ...run }));
  }
  return { dir, ws };
}
const old = (p: string, days: number) => utimesSync(p, daysAgo(days), daysAgo(days));

describe("runs with a run.json", () => {
  it("keeps the workspace of a restart-interrupted run, and removes it with includePaused", () => {
    const { ws } = makeRun("i1", 10, { status: "failed", reason: RESTART_INTERRUPTED });
    const kept = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
    expect(kept.workspaces).toEqual([]);
    expect(kept.kept).toContainEqual({ runId: "i1", why: "interrupted (can be resumed)" });
    expect(existsSync(ws)).toBe(true);
    const gone = cleanRuns({ runsDir: runsDir(), olderThanDays: 2, includePaused: true });
    expect(gone.workspaces).toEqual([ws]);
    expect(existsSync(ws)).toBe(false);
  });

  it("keeps the workspace of a waiting run", () => {
    const { ws } = makeRun("w1", 10, { status: "waiting" });
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
    expect(r.kept).toContainEqual({ runId: "w1", why: "waiting (can be resumed)" });
    expect(existsSync(ws)).toBe(true);
  });

  it("applies the 2-day rule to an ended run", () => {
    const a = makeRun("a1", 3, { status: "succeeded" });
    const b = makeRun("b1", 1, { status: "succeeded" });
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
    expect(r.workspaces).toEqual([a.ws]);
    expect(existsSync(a.ws)).toBe(false);
    expect(existsSync(b.ws)).toBe(true);
  });
});

describe("run folders without a run.json", () => {
  it("removes an old workspace, lists it, and respects dryRun", () => {
    const { ws } = makeRun("n1", 0);
    old(ws, 3);
    const dry = cleanRuns({ runsDir: runsDir(), olderThanDays: 2, dryRun: true });
    expect(dry.workspaces).toEqual([ws]);
    expect(existsSync(ws)).toBe(true);
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
    expect(r.workspaces).toEqual([ws]);
    expect(existsSync(ws)).toBe(false);
  });

  it("keeps a new workspace and one a live driver holds", () => {
    const fresh = makeRun("n2", 0);
    const held = makeRun("n3", 0);
    old(held.ws, 5);
    drive(held.dir);
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
    expect(r.workspaces).toEqual([]);
    expect(existsSync(fresh.ws)).toBe(true);
    expect(existsSync(held.ws)).toBe(true);
  });

  it("does not follow a workspace link", () => {
    const target = join(tmp, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "x");
    const dir = join(runsDir(), "n4");
    mkdirSync(dir);
    symlinkSync(target, join(dir, "workspace"));
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 0 });
    expect(r.workspaces).toEqual([]);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("does not list a workspace that could not be removed", () => {
    const good = makeRun("n5", 0);
    const bad = makeRun("n6", 0);
    old(good.ws, 3);
    old(bad.ws, 3);
    chmodSync(bad.dir, 0o500); // its workspace folder cannot be unlinked
    try {
      const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 2 });
      expect(r.workspaces).toEqual([good.ws]);
      expect(existsSync(bad.ws)).toBe(true);
      expect(r.kept.some((k) => k.runId === "n6")).toBe(true);
    } finally {
      chmodSync(bad.dir, 0o700);
    }
  });
});
