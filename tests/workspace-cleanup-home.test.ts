import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homeExtras, HOME_REMOVING_DIR, moveHomeExtras } from "../src/engine/home-cleanup.js";
import { takeRunDriver } from "../src/engine/run-driver.js";
import { listRunBriefs, saveRun, type RunStatus, type RunSummary } from "../src/engine/state.js";
import { cleanWorkspaces, WorkspaceCleaner, type WorkspaceCleanupOptions } from "../src/engine/workspace-cleanup.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

let tmp: string;
let runsDir: string;
let n = 0;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ws-home-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** An ended run with a workspace folder of its own (and home/ not made). */
function makeRunWithWorkspace(endedDaysAgo: number): RunSummary {
  const s = makeRun("succeeded", endedDaysAgo, []);
  mkdirSync(join(s.runDir, "workspace"));
  writeFileSync(join(s.runDir, "workspace", "a.txt"), "x");
  return s;
}

/** An ended run without a workspace whose home/ holds the given folders. */
function makeRun(status: RunStatus, endedDaysAgo: number, dirs: string[] = [".cache"], over: Partial<RunSummary> = {}): RunSummary {
  const runId = `20261201-1300${String(++n).padStart(2, "0")}-abcd`;
  const runDir = join(runsDir, runId);
  mkdirSync(runDir);
  for (const d of dirs) {
    mkdirSync(join(runDir, "home", d), { recursive: true });
    writeFileSync(join(runDir, "home", d, "f"), "x");
  }
  const s = {
    runId, flow: "f", task: "t", status, startedAt: ago(endedDaysAgo + 0.1), finishedAt: ago(endedDaysAgo),
    vars: {}, history: [], totalCostUsd: 0, runDir, workdir: join(runDir, "workspace"), state: { next: null, steps: {}, visits: {} }, flowDef: { name: "f", workspace: "empty", steps: [] }, ...over,
  } as unknown as RunSummary;
  saveRun(s);
  return s;
}

const opts = (over: Partial<WorkspaceCleanupOptions> = {}): WorkspaceCleanupOptions => ({
  runsDir, days: () => 3, now: () => NOW, isBusy: () => false, isScheduled: () => false, holders: () => new Set(), yieldTurn: async () => {},
  candidates: (match) => listRunBriefs(runsDir).filter(match),
  remove: (dir) => rm(dir, { recursive: true, force: true }),
  ...over,
});
const cache = (s: RunSummary) => join(s.runDir, "home", ".cache");

describe("home clean-up: runs that are kept", () => {
  it("keeps home/ within the keep time, and cleans it at 1.5 days while the disk is low", async () => {
    const s = makeRun("succeeded", 1.5);
    expect((await cleanWorkspaces(opts())).homes).toEqual([]);
    expect(existsSync(cache(s))).toBe(true);
    expect((await cleanWorkspaces(opts({ diskLow: () => true }))).homes).toEqual([s.runId]);
    expect(existsSync(cache(s))).toBe(false);
  });

  it("keeps home/ of a busy run, of a holder of a code area and of a run that waits for an answer", async () => {
    const busy = makeRun("succeeded", 5);
    const holder = makeRun("succeeded", 5);
    const waits = makeRun("stopped", 5, [".cache"], { reason: 'stopped at step "reliability_question"' } as never);
    const r = await cleanWorkspaces(opts({ isBusy: (id) => id === busy.runId, holders: () => new Set([holder.runId]) }));
    expect(r.homes).toEqual([]);
    for (const s of [busy, holder, waits]) expect(existsSync(cache(s))).toBe(true);
    expect(r.kept.map((k) => k.why).sort()).toEqual(["holds a code area", "running or queued", "waits for an answer to a reliability question"]);
  });

  it("keeps home/ while the driver lock is held", async () => {
    const s = makeRun("succeeded", 5);
    const driver = takeRunDriver(s.runDir, 0);
    try {
      const r = await cleanWorkspaces(opts());
      expect(r.homes).toEqual([]);
      expect(r.kept).toEqual([{ runId: s.runId, why: "driven by another process" }]);
      expect(existsSync(cache(s))).toBe(true);
    } finally {
      driver.release(0);
    }
  });

  it("reads no run.json of a run whose home/ holds only kept names and has no workspace", async () => {
    const s = makeRun("succeeded", 5, [".claude", ".ssh"]);
    writeFileSync(join(s.runDir, "run.json"), "{ broken");
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), candidates: () => [{ runId: s.runId, dirName: s.runId, status: "succeeded", updatedAt: ago(5), finishedAt: ago(5) } as never] }));
    expect(r.homes).toEqual([]);
    expect(lines.filter((l) => l.startsWith("✘"))).toEqual([]);
  });
});

describe("home clean-up: links", () => {
  it("does not follow a home/ link", async () => {
    const s = makeRun("succeeded", 5, []);
    const outside = join(tmp, "outside");
    mkdirSync(join(outside, ".cache"), { recursive: true });
    symlinkSync(outside, join(s.runDir, "home"));
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l) }));
    expect(r.homes).toEqual([]);
    expect(existsSync(join(outside, ".cache"))).toBe(true);
    expect(lines.join("\n")).toContain("could not read home/");
  });

  it("removes a link inside home/ as a link and leaves its target", async () => {
    const s = makeRun("succeeded", 5, []);
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "mine");
    mkdirSync(join(s.runDir, "home"));
    symlinkSync(outside, join(s.runDir, "home", "dl"));
    const r = await cleanWorkspaces(opts());
    expect(r.homes).toEqual([s.runId]);
    expect(existsSync(join(s.runDir, "home", "dl"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("touches no leftover of a linked run folder: nothing outside the data folder is deleted", async () => {
    const id = "20261201-140001-abcd";
    const outside = join(tmp, "outside-run");
    mkdirSync(join(outside, HOME_REMOVING_DIR, ".cache"), { recursive: true });
    writeFileSync(join(outside, "run.json"), "{}");
    symlinkSync(outside, join(runsDir, id));
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), candidates: () => [{ runId: id, dirName: id, status: "succeeded", updatedAt: ago(5), finishedAt: ago(5) } as never] }));
    expect(r.leftovers).toEqual([]);
    expect(existsSync(join(outside, HOME_REMOVING_DIR, ".cache"))).toBe(true);
    expect(lines.join("\n")).toContain("is not a real folder");
  });

  it("does not follow a linked run folder in runs-archive", async () => {
    const outside = join(tmp, "outside-run");
    mkdirSync(join(outside, "home", ".cache"), { recursive: true });
    writeFileSync(join(outside, "run.json"), "{}");
    mkdirSync(join(tmp, "runs-archive"));
    symlinkSync(outside, join(tmp, "runs-archive", "20261201-130000-abcd"));
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), candidates: () => [] }));
    expect(r.archivedHomes).toEqual([]);
    expect(existsSync(join(outside, "home", ".cache"))).toBe(true);
    expect(lines.some((l) => l.startsWith("✘"))).toBe(true);
  });
});

describe("home clean-up: moves and passes", () => {
  it("refuses to move an entry when home/ was swapped for a link, and touches nothing outside", () => {
    const s = makeRun("succeeded", 5, [".cache"]);
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, ".cache"), "mine");
    const m = moveHomeExtras(s.runDir, () => {
      rmSync(join(s.runDir, "home"), { recursive: true, force: true });
      symlinkSync(outside, join(s.runDir, "home"));
    });
    expect(m.why).toBe("home/ is no longer a real folder");
    expect(readFileSync(join(outside, ".cache"), "utf8")).toBe("mine");
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR, ".cache"))).toBe(false);
  });

  it("gives the event loop a turn every 50 archived runs, also for runs with nothing to clean", async () => {
    mkdirSync(join(tmp, "runs-archive"));
    for (let i = 0; i < 120; i++) {
      const d = join(tmp, "runs-archive", `20261201-15${String(i).padStart(4, "0")}-abcd`);
      mkdirSync(d);
      writeFileSync(join(d, "run.json"), "{}");
    }
    let turns = 0;
    await cleanWorkspaces(opts({ candidates: () => [], yieldTurn: async () => void turns++ }));
    expect(turns).toBeGreaterThanOrEqual(2);
  });

  it("cleans the workspace of a run whose home/ cannot be read, and reports home/", async () => {
    const s = makeRunWithWorkspace(5);
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "mine");
    symlinkSync(outside, join(s.runDir, "home"));
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l) }));
    expect(r.removed).toEqual([s.runId]);
    expect(existsSync(join(s.runDir, "workspace"))).toBe(false);
    expect(lines.join("\n")).toContain(`could not read home/ of run ${s.runId}`);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine");
  });

  it("rechecks the disk before each archived home: a disk that recovers in the pass keeps the younger ones", async () => {
    let low = true;
    // the newer id is listed first, so the older run is cleaned first and the disk gets room
    const young = makeRun("succeeded", 2, [".cache"]);
    const old = makeRun("succeeded", 5, [".cache"]);
    mkdirSync(join(tmp, "runs-archive"));
    for (const s of [young, old]) renameSync(s.runDir, join(tmp, "runs-archive", s.runId));
    const r = await cleanWorkspaces(opts({
      candidates: () => [],
      diskLow: () => low,
      remove: async (d) => {
        low = false;
        await rm(d, { recursive: true, force: true });
      },
    }));
    expect(r.archivedHomes).toEqual([old.runId]);
    expect(existsSync(join(tmp, "runs-archive", young.runId, "home", ".cache"))).toBe(true);
  });
});

describe("home clean-up: failures", () => {
  it("reports an unreadable home/ and still cleans the next run", async () => {
    const bad = makeRun("succeeded", 6);
    const good = makeRun("succeeded", 5);
    chmodSync(join(bad.runDir, "home"), 0o000);
    const lines: string[] = [];
    try {
      const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l) }));
      expect(r.homes).toEqual([good.runId]);
      expect(lines.join("\n")).toContain(`✘ could not read home/ of run ${bad.runId}`);
    } finally {
      chmodSync(join(bad.runDir, "home"), 0o755);
    }
  });

  it("reports a failed delete as a leftover and deletes it at the next clean-up", async () => {
    const s = makeRun("succeeded", 5);
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), remove: async () => { throw new Error("denied"); } }));
    expect(r.leftovers).toEqual([s.runId]);
    expect(lines.join("\n")).toContain(`✘ the caches in home/ of run ${s.runId} could not be deleted: denied; the next clean-up tries again`);
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR, ".cache"))).toBe(true);
    const again = await cleanWorkspaces(opts());
    expect(again.leftovers).toEqual([]);
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR))).toBe(false);
  });

  it("moves nothing when the staging folder cannot be made", () => {
    const s = makeRun("succeeded", 5);
    writeFileSync(join(s.runDir, HOME_REMOVING_DIR), "a file");
    const m = moveHomeExtras(s.runDir);
    expect(m.why).toBe("an earlier removal is not finished");
    expect(existsSync(cache(s))).toBe(true);
  });

  it("keeps home/ of a run whose earlier removal cannot be deleted", async () => {
    const s = makeRun("succeeded", 5);
    mkdirSync(join(s.runDir, HOME_REMOVING_DIR));
    const r = await cleanWorkspaces(opts({ remove: async () => { throw new Error("denied"); } }));
    expect(r.leftovers).toEqual([s.runId]);
    expect(existsSync(cache(s))).toBe(true);
  });

  it("stops at the first rename that fails, keeps the rest in home/ and finishes at the next clean-up", async () => {
    const s = makeRun("succeeded", 5, [".aaa", ".bbb", ".ccc"]);
    // a folder without write permission cannot move to another parent
    chmodSync(join(s.runDir, "home", ".bbb"), 0o500);
    const lines: string[] = [];
    try {
      const m = moveHomeExtras(s.runDir);
      expect(m.why).toBeDefined();
      expect(readdirSync(join(s.runDir, HOME_REMOVING_DIR))).toEqual([".aaa"]);
      expect(readdirSync(join(s.runDir, "home")).sort()).toEqual([".bbb", ".ccc"]);
    } finally {
      chmodSync(join(s.runDir, "home", ".bbb"), 0o755);
    }
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l) }));
    expect(r.homes).toEqual([s.runId]);
    expect(readdirSync(join(s.runDir, "home"))).toEqual([]);
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR))).toBe(false);
  });

  it("is idempotent: a second clean-up finds nothing", async () => {
    const s = makeRun("succeeded", 5);
    expect((await cleanWorkspaces(opts())).homes).toEqual([s.runId]);
    expect((await cleanWorkspaces(opts())).homes).toEqual([]);
  });

  it("homeExtras lists what is not kept, sorted, and none for a missing home", () => {
    const s = makeRun("succeeded", 5, [".npm", ".claude", ".cache"]);
    expect(homeExtras(s.runDir)).toEqual({ names: [".cache", ".npm"] });
    expect(homeExtras(join(tmp, "nowhere"))).toEqual({ names: [] });
  });

  it("deletes with the default child remover", async () => {
    const s = makeRun("succeeded", 5);
    const { remove: _unused, ...rest } = opts();
    const r = await cleanWorkspaces(rest);
    expect(r.homes).toEqual([s.runId]);
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR))).toBe(false);
    expect(existsSync(cache(s))).toBe(false);
  });
});

describe("home clean-up: leftovers after a restart", () => {
  it("deletes a home.removing of a run without a workspace at the first tick, also with the clean-up off", async () => {
    const s = makeRun("succeeded", 5, []);
    mkdirSync(join(s.runDir, HOME_REMOVING_DIR, ".cache"), { recursive: true });
    const c = new WorkspaceCleaner(opts({ days: () => 0 }));
    await c.tick();
    c.stop();
    expect(existsSync(join(s.runDir, HOME_REMOVING_DIR))).toBe(false);
  });

  it("keeps a failed archived delete as a leftover and a new cleaner deletes it with the clean-up off", async () => {
    const s = makeRun("succeeded", 5);
    mkdirSync(join(tmp, "runs-archive"));
    const dir = join(tmp, "runs-archive", s.runId);
    renameSync(s.runDir, dir);
    const failing = opts({ candidates: () => [], remove: async () => { throw new Error("denied"); } });
    const r = await cleanWorkspaces(failing);
    expect(r.archivedHomes).toEqual([s.runId]);
    expect(r.leftovers).toEqual([s.runId]);
    expect(existsSync(join(dir, HOME_REMOVING_DIR))).toBe(true);
    const c = new WorkspaceCleaner(opts({ candidates: () => [], days: () => 0 }));
    await c.tick();
    c.stop();
    expect(existsSync(join(dir, HOME_REMOVING_DIR))).toBe(false);
  });
});
