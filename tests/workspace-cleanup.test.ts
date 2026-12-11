import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// git is faked in-process: the clean-up's execFileSync calls are spied on, and pass through to the real function by default.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});
import { cleanWorkspaces, keepDays, WorkspaceCleaner, type WorkspaceCleanerOptions, type WorkspaceCleanupOptions } from "../src/engine/workspace-cleanup.js";
import { listRunBriefs, loadRun, saveRun, type RunStatus, type RunSummary } from "../src/engine/state.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

let tmp: string;
let runsDir: string;
let n = 0;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ws-clean-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A run on disk with a workspace folder that holds a file. */
function makeRun(status: RunStatus, endedDaysAgo: number, over: Partial<RunSummary> = {}, withWorkspace = true): RunSummary {
  const runId = `20261201-1200${String(++n).padStart(2, "0")}-abcd`;
  const runDir = join(runsDir, runId);
  const workdir = join(runDir, "workspace");
  mkdirSync(runDir);
  if (withWorkspace) {
    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(join(workdir, "src", "big.txt"), "x".repeat(1000));
  }
  const s = {
    runId, flow: "f", task: "t", status, startedAt: ago(endedDaysAgo + 0.1), finishedAt: status === "running" ? undefined : ago(endedDaysAgo),
    vars: {}, history: [], totalCostUsd: 0, runDir, workdir, state: { next: null, steps: {}, visits: {} }, flowDef: { name: "f", workspace: "empty", steps: [] }, ...over,
  } as unknown as RunSummary;
  saveRun(s);
  return s;
}

const opts = (over: Partial<WorkspaceCleanupOptions> = {}): WorkspaceCleanupOptions => ({
  runsDir, days: () => 3, now: () => NOW, isBusy: () => false, holders: () => new Set(), yieldTurn: async () => {},
  candidates: (match) => listRunBriefs(runsDir).filter(match),
  ...over,
});
const hasWorkspace = (s: RunSummary) => existsSync(join(s.runDir, "workspace"));

describe("cleanWorkspaces", () => {
  it("removes the workspace of an ended run older than the limit and keeps its record, logs and evidence", async () => {
    const s = makeRun("succeeded", 5);
    writeFileSync(join(s.runDir, "live.log"), "log");
    writeFileSync(join(s.runDir, "evidence.json"), "{}");
    const r = await cleanWorkspaces(opts());
    expect(r.removed).toEqual([s.runId]);
    expect(hasWorkspace(s)).toBe(false);
    expect(readFileSync(join(s.runDir, "live.log"), "utf8")).toBe("log");
    expect(existsSync(join(s.runDir, "evidence.json"))).toBe(true);
    const after = loadRun(runsDir, s.runId)!;
    expect(after.status).toBe("succeeded");
    expect(after.workspaceRemovedAt).toBe(new Date(NOW).toISOString());
  });

  it("removes failed, cancelled and stopped runs too once they are older than the limit", async () => {
    const runs = [makeRun("failed", 4), makeRun("cancelled", 4), makeRun("stopped", 4)];
    const r = await cleanWorkspaces(opts());
    expect(r.removed.sort()).toEqual(runs.map((x) => x.runId).sort());
  });

  it("keeps a run that ended within the limit, so a failed or stopped run can still be resumed", async () => {
    const runs = [makeRun("failed", 1), makeRun("stopped", 2), makeRun("succeeded", 2.9)];
    const r = await cleanWorkspaces(opts());
    expect(r.removed).toEqual([]);
    for (const s of runs) expect(hasWorkspace(s)).toBe(true);
  });

  it("never touches a running run or a run that waits for a decision, however old", async () => {
    const running = makeRun("running", 30);
    const waiting = makeRun("waiting", 30);
    const r = await cleanWorkspaces(opts());
    expect(r.removed).toEqual([]);
    expect(hasWorkspace(running)).toBe(true);
    expect(hasWorkspace(waiting)).toBe(true);
  });

  it("keeps a run that is queued, active or driven by another process", async () => {
    const busy = makeRun("failed", 10);
    const r = await cleanWorkspaces(opts({ isBusy: (id) => id === busy.runId }));
    expect(r.removed).toEqual([]);
    expect(r.kept).toEqual([{ runId: busy.runId, why: "running or queued" }]);
    expect(hasWorkspace(busy)).toBe(true);
  });

  it("keeps a run that holds a code area, found by its id or its folder", async () => {
    const byId = makeRun("failed", 10);
    const byDir = makeRun("failed", 10);
    const free = makeRun("failed", 10);
    const r = await cleanWorkspaces(opts({ holders: () => new Set([byId.runId, byDir.runDir]) }));
    expect(r.removed).toEqual([free.runId]);
    expect(hasWorkspace(byId)).toBe(true);
    expect(hasWorkspace(byDir)).toBe(true);
  });

  it("never touches a folder that is not the run's own workspace folder (a local project's own folder)", async () => {
    const project = join(tmp, "my-project");
    mkdirSync(project);
    writeFileSync(join(project, "keep.txt"), "mine");
    const inPlace = makeRun("succeeded", 10, { workdir: project, flowDef: { name: "f", workspace: "inplace", steps: [] } as never });
    // the run also has a workspace folder of its own that is not the run's workdir: it is not touched either
    const r = await cleanWorkspaces(opts());
    expect(r.removed).toEqual([]);
    expect(readFileSync(join(project, "keep.txt"), "utf8")).toBe("mine");
    expect(hasWorkspace(inPlace)).toBe(true);
  });

  it("does not follow a link named workspace", async () => {
    const project = join(tmp, "elsewhere");
    mkdirSync(project);
    writeFileSync(join(project, "keep.txt"), "mine");
    const s = makeRun("succeeded", 10, {}, false);
    symlinkSync(project, join(s.runDir, "workspace"));
    const r = await cleanWorkspaces(opts());
    expect(r.removed).toEqual([]);
    expect(readFileSync(join(project, "keep.txt"), "utf8")).toBe("mine");
  });

  it("is off with 0 days", async () => {
    const s = makeRun("succeeded", 100);
    expect((await cleanWorkspaces(opts({ days: () => 0 }))).removed).toEqual([]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("reads no run.json of a run that has no workspace folder", async () => {
    const gone = makeRun("succeeded", 10, {}, false);
    const old = makeRun("succeeded", 10);
    const briefs = listRunBriefs(runsDir); // the run index would hold these
    writeFileSync(join(gone.runDir, "run.json"), "{ not json"); // read now, it would be a problem
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ candidates: (m) => briefs.filter(m), log: (l) => lines.push(l) }));
    expect(r.removed).toEqual([old.runId]);
    expect(lines.filter((l) => l.startsWith("✘"))).toEqual([]);
  });

  it("looks at the briefs of the run index once and one run at a time", async () => {
    const a = makeRun("succeeded", 10);
    const b = makeRun("failed", 10);
    let asked = 0;
    let turns = 0;
    const r = await cleanWorkspaces(opts({ candidates: (m) => (asked++, listRunBriefs(runsDir).filter(m)), yieldTurn: async () => void turns++ }));
    expect(asked).toBe(1);
    expect(turns).toBe(2);
    expect(r.removed.sort()).toEqual([a.runId, b.runId].sort());
  });

  it("goes on after a run that cannot be removed", async () => {
    const a = makeRun("succeeded", 10);
    const b = makeRun("succeeded", 10);
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), remove: async (dir) => { if (dir.includes(a.runId)) throw new Error("denied"); rmSync(dir, { recursive: true, force: true }); } }));
    expect(r.removed).toEqual([b.runId]);
    expect(lines.some((l) => l.includes(a.runId) && l.includes("denied"))).toBe(true);
  });

  it("does not clean twice: a run whose workspace is gone is left alone", async () => {
    makeRun("succeeded", 10);
    expect((await cleanWorkspaces(opts())).removed).toHaveLength(1);
    expect((await cleanWorkspaces(opts())).removed).toEqual([]);
  });
});

describe("cleanWorkspaces while the disk is nearly full", () => {
  it("shortens the keep time to at most 1 day, and leaves 0 off", () => {
    expect(keepDays(3, true)).toBe(1);
    expect(keepDays(3, false)).toBe(3);
    expect(keepDays(0, true)).toBe(0);
    expect(keepDays(0.5, true)).toBe(0.5);
  });

  it("removes a run that ended more than 1 day ago, keeps a newer one, and says why", async () => {
    const old = makeRun("failed", 2);
    const fresh = makeRun("stopped", 0.5);
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ diskLow: () => true, log: (l) => lines.push(l) }));
    expect(r.removed).toEqual([old.runId]);
    expect(hasWorkspace(fresh)).toBe(true);
    expect(lines).toEqual(["removed the workspace of 1 run that ended more than 1 day ago (the disk is nearly full)"]);
  });

  it("keeps the configured days while the disk is not low", async () => {
    const s = makeRun("failed", 2);
    expect((await cleanWorkspaces(opts({ diskLow: () => false }))).removed).toEqual([]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("removes nothing with 0 days", async () => {
    const s = makeRun("failed", 100);
    expect((await cleanWorkspaces(opts({ days: () => 0, diskLow: () => true }))).removed).toEqual([]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("counts a disk check that throws as not low", async () => {
    const recent = makeRun("failed", 2);
    const old = makeRun("failed", 10);
    const r = await cleanWorkspaces(opts({ diskLow: () => { throw new Error("no disk"); } }));
    expect(r.removed).toEqual([old.runId]);
    expect(hasWorkspace(recent)).toBe(true);
  });

  it("still keeps a busy run", async () => {
    const busy = makeRun("failed", 2);
    const r = await cleanWorkspaces(opts({ diskLow: () => true, isBusy: (id) => id === busy.runId }));
    expect(r.kept).toEqual([{ runId: busy.runId, why: "running or queued" }]);
    expect(hasWorkspace(busy)).toBe(true);
  });
});

describe("cleanWorkspaces with a git command that takes too long", () => {
  it("passes a time limit and a kill signal to git, says so, and still removes the workspace", async () => {
    const s = makeRun("failed", 5, { branch: "feature/x", repo: tmp });
    const timeout = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
    vi.mocked(execFileSync).mockClear();
    // Each git call fails as a timed-out call does; after these two, the real function is used again.
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw timeout; }).mockImplementationOnce(() => { throw timeout; });
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ gitTimeoutMs: 100, log: (l) => lines.push(l) }));
    expect(r.removed).toEqual([s.runId]);
    expect(hasWorkspace(s)).toBe(false);
    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls.map((c) => c[1])).toEqual([["-C", tmp, "worktree", "remove", "--force", join(s.runDir, "workspace")], ["-C", tmp, "worktree", "prune"]]);
    for (const c of calls) expect(c[2]).toMatchObject({ timeout: 100, killSignal: "SIGKILL" });
    expect(lines).toContain(`✘ git worktree remove for run ${s.runId} took too long and was stopped`);
    expect(lines).toContain(`✘ git worktree prune for run ${s.runId} took too long and was stopped`);
  });
});

describe("WorkspaceCleaner", () => {
  const cleaner = (clock: { t: number }, calls: string[], extra: Partial<WorkspaceCleanerOptions> = {}) =>
    new WorkspaceCleaner({ ...opts({ now: () => clock.t, candidates: (m) => (calls.push("clean"), listRunBriefs(runsDir).filter(m)) }), ...extra });

  it("cleans at the first call, then at most once an hour", async () => {
    const clock = { t: NOW };
    const calls: string[] = [];
    const c = cleaner(clock, calls);
    makeRun("succeeded", 10);
    expect(await c.tick()).toBeDefined();
    clock.t += 59 * 60_000;
    expect(await c.tick()).toBeUndefined();
    clock.t += 2 * 60_000;
    expect(await c.tick()).toBeDefined();
    expect(calls).toHaveLength(2);
    c.stop();
  });

  it("waits for the run index before it looks at the runs", async () => {
    const clock = { t: NOW };
    const calls: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const c = cleaner(clock, calls, { ready: () => ready });
    makeRun("succeeded", 10);
    const p = c.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([]);
    release();
    expect((await p)?.removed).toHaveLength(1);
    c.stop();
  });

  it("runs one clean-up at a time and never throws", async () => {
    const clock = { t: NOW };
    const lines: string[] = [];
    const c = new WorkspaceCleaner({ ...opts({ now: () => clock.t, log: (l) => lines.push(l) }), ready: async () => { throw new Error("index failed"); } });
    expect(await c.tick()).toBeUndefined();
    expect(lines.join("\n")).toContain("index failed");
    c.stop();
  });
});
