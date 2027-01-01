import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRIVER_LOCK_FILE, RunHeldError, takeRunDriver } from "../src/engine/run-driver.js";
import { acquireLock, releaseLock } from "../src/home-migrate.js";
import { cleanWorkspaces, keepDays, WORKSPACE_REMOVING_DIR, WorkspaceCleaner, type WorkspaceCleanerOptions, type WorkspaceCleanupOptions } from "../src/engine/workspace-cleanup.js";
import type { LockGaps } from "../src/monitor/detectors.js";
import { lockReadComplete, MAX_LOCK_BYTES } from "../src/monitor/lock-scan.js";
import { readAllAreaLocks } from "../src/monitor/monitor.js";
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
afterEach(() => {
  vi.useRealTimers();
  rmSync(tmp, { recursive: true, force: true });
});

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
  runsDir, days: () => 3, now: () => NOW, isBusy: () => false, isScheduled: () => false, holders: () => new Set(), yieldTurn: async () => {},
  candidates: (match) => listRunBriefs(runsDir).filter(match),
  // in this process: only the cases about the delete itself start the default child process
  remove: (dir) => rm(dir, { recursive: true, force: true }),
  ...over,
});
const hasWorkspace = (s: RunSummary) => existsSync(join(s.runDir, "workspace"));
const hasLeftover = (s: RunSummary) => existsSync(join(s.runDir, WORKSPACE_REMOVING_DIR));
const hasDriverLock = (s: RunSummary) => existsSync(join(s.runDir, DRIVER_LOCK_FILE));
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** A shell script in the temporary folder that stands in for a program. */
function script(name: string, body: string): string {
  const file = join(tmp, name);
  writeFileSync(file, `#!/bin/sh\n${body}`);
  chmodSync(file, 0o755);
  return file;
}
/**
 * Runs `work` on fake timers: each deadline that is set fires at once, so no real time passes. Only setTimeout and
 * clearTimeout are faked; the file system keeps its real turns, and the loop waits for them with setImmediate.
 */
async function withFiredDeadlines<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const run = work().finally(() => (settled = true));
  for (let turns = 0; !settled; turns++) {
    if (turns > 10_000) throw new Error("the clean-up did not settle");
    if (vi.getTimerCount() > 0) vi.advanceTimersByTime(60_000);
    else await new Promise((done) => setImmediate(done));
  }
  return run;
}

const readPid = (file: string): number => (existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0);
function killLeft(pidFile: string): void {
  const pid = readPid(pidFile);
  if (pid && alive(pid)) process.kill(pid, "SIGKILL");
}
function makeLeftover(s: RunSummary): void {
  mkdirSync(join(s.runDir, WORKSPACE_REMOVING_DIR));
  writeFileSync(join(s.runDir, WORKSPACE_REMOVING_DIR, "old.txt"), "old");
}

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

  it("removes the caches in home/ of an ended run past its keep time and keeps the agents' folders, credentials, record, logs and evidence", async () => {
    const s = makeRun("succeeded", 5);
    const files = ["home/.cache/pw/big.bin", "home/.npm/_npx/a/b.js", "home/.claude/projects/p.jsonl", "home/.claude.json", "home/.codex/sessions/s.jsonl", "home/.ssh/id", "live.log", "evidence.json"];
    for (const f of files) {
      mkdirSync(dirname(join(s.runDir, f)), { recursive: true });
      writeFileSync(join(s.runDir, f), "x");
    }
    const r = await cleanWorkspaces(opts());
    expect(r.homes).toEqual([s.runId]);
    expect(existsSync(join(s.runDir, "home", ".cache"))).toBe(false);
    expect(existsSync(join(s.runDir, "home", ".npm"))).toBe(false);
    expect(existsSync(join(s.runDir, "home.removing"))).toBe(false);
    for (const f of files.filter((x) => !x.startsWith("home/.cache") && !x.startsWith("home/.npm"))) expect(existsSync(join(s.runDir, f))).toBe(true);
    expect(loadRun(runsDir, s.runId)!.status).toBe("succeeded");
  });

  it("removes the caches in home/ of a run whose workspace was removed earlier", async () => {
    const s = makeRun("failed", 10, {}, false);
    mkdirSync(join(s.runDir, "home", ".cache"), { recursive: true });
    writeFileSync(join(s.runDir, "home", ".cache", "x"), "x");
    const r = await cleanWorkspaces(opts());
    expect(r.homes).toEqual([s.runId]);
    expect(r.removed).toEqual([]);
    expect(existsSync(join(s.runDir, "home", ".cache"))).toBe(false);
    expect(existsSync(join(s.runDir, "home"))).toBe(true);
  });

  it("removes the caches in home/ of an archived run past its keep time, not of one within it", async () => {
    const old = makeRun("succeeded", 5, {}, false);
    const young = makeRun("succeeded", 1, {}, false);
    for (const s of [old, young]) {
      mkdirSync(join(s.runDir, "home", ".cache"), { recursive: true });
      mkdirSync(join(s.runDir, "home", ".codex"), { recursive: true });
    }
    mkdirSync(join(tmp, "runs-archive"));
    for (const s of [old, young]) renameSync(s.runDir, join(tmp, "runs-archive", s.runId));
    const r = await cleanWorkspaces(opts({ candidates: () => [] }));
    expect(r.archivedHomes).toEqual([old.runId]);
    expect(existsSync(join(tmp, "runs-archive", old.runId, "home", ".cache"))).toBe(false);
    expect(existsSync(join(tmp, "runs-archive", old.runId, "home", ".codex"))).toBe(true);
    expect(existsSync(join(tmp, "runs-archive", young.runId, "home", ".cache"))).toBe(true);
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

  it("keeps every workspace while a lock folder could not be read, and removes again once the lock is readable", async () => {
    const run = makeRun("failed", 10);
    const lockDir = join(tmp, "locks");
    mkdirSync(join(lockDir, "acme_app"), { recursive: true });
    // an oversized lock that names the run's area: it is not parsed, so the run cannot be seen as a holder
    const body = JSON.stringify({ runId: run.runId, runDir: run.runDir, areas: ["src"], at: ago(0), pad: "x".repeat(MAX_LOCK_BYTES) });
    writeFileSync(join(lockDir, "acme_app", "big.json"), body);
    const saved = process.env.FACTORY_LOCK_DIR;
    process.env.FACTORY_LOCK_DIR = lockDir;
    try {
      const holders = () => {
        const gaps: LockGaps = { all: 0, folders: [] };
        const locks = readAllAreaLocks(gaps);
        return { ids: new Set(locks.flatMap((l) => [l.runId, resolve(l.runDir)])), complete: lockReadComplete(locks, gaps) };
      };
      const kept = await cleanWorkspaces(opts({ holders }));
      expect(kept.removed).toEqual([]);
      expect(kept.kept).toEqual([{ runId: run.runId, why: "a lock folder could not be read" }]);
      expect(hasWorkspace(run)).toBe(true);
      writeFileSync(join(lockDir, "acme_app", "big.json"), JSON.stringify({ runId: run.runId, runDir: run.runDir, areas: ["src"], at: ago(0) }));
      const holding = await cleanWorkspaces(opts({ holders }));
      expect(holding.kept).toEqual([{ runId: run.runId, why: "holds a code area" }]);
      rmSync(join(lockDir, "acme_app", "big.json"));
      expect((await cleanWorkspaces(opts({ holders }))).removed).toEqual([run.runId]);
    } finally {
      if (saved === undefined) delete process.env.FACTORY_LOCK_DIR;
      else process.env.FACTORY_LOCK_DIR = saved;
    }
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

  it("goes on after a folder that cannot be deleted, and deletes it at the next clean-up", async () => {
    const a = makeRun("succeeded", 10);
    const b = makeRun("succeeded", 10);
    const lines: string[] = [];
    const remove = async (dir: string) => {
      if (dir.includes(a.runId)) throw new Error("denied");
      rmSync(dir, { recursive: true, force: true });
    };
    const r = await cleanWorkspaces(opts({ log: (l) => lines.push(l), remove }));
    expect(r.removed.sort()).toEqual([a.runId, b.runId].sort());
    expect(r.leftovers).toEqual([a.runId]);
    expect(hasWorkspace(a)).toBe(false);
    expect(hasLeftover(a)).toBe(true);
    expect(loadRun(runsDir, a.runId)!.workspaceRemovedAt).toBeDefined();
    expect(lines).toContain(`✘ the old workspace of run ${a.runId} could not be deleted: denied; the next clean-up tries again`);
    expect((await cleanWorkspaces(opts())).leftovers).toEqual([]);
    expect(hasLeftover(a)).toBe(false);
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

  /** Ended 10, 2.5 and 1.5 days ago, listed newest first. */
  const three = () => {
    const [a, b, c] = [makeRun("failed", 10), makeRun("failed", 2.5), makeRun("failed", 1.5)];
    const candidates: WorkspaceCleanupOptions["candidates"] = (m) => listRunBriefs(runsDir).filter(m).sort((x, y) => (x.finishedAt! < y.finishedAt! ? 1 : -1));
    return { a, b, c, candidates };
  };

  it("removes runs past the configured days first and stops once the disk has room", async () => {
    const { a, b, c, candidates } = three();
    const low = [true, true, false];
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ candidates, diskLow: () => low.shift() ?? false, log: (l) => lines.push(l) }));
    expect(r.removed).toEqual([a.runId, b.runId]);
    expect(hasWorkspace(c)).toBe(true);
    expect(lines).toEqual([
      "the disk has room again: the other workspaces are kept until they are 3 days old",
      "removed the workspace of 2 runs that ended more than 1 day ago (the disk is nearly full)",
    ]);
  });

  it("removes the younger runs oldest first while the disk stays low", async () => {
    const { a, b, c, candidates } = three();
    const r = await cleanWorkspaces(opts({ candidates, diskLow: () => true }));
    expect(r.removed).toEqual([a.runId, b.runId, c.runId]);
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

describe("cleanWorkspaces with a delete that stalls", () => {
  it("kills the delete process after the time limit, keeps the folder, cleans the other runs and tries again", async () => {
    const a = makeRun("failed", 10);
    const b = makeRun("failed", 10);
    const pidFile = join(tmp, "pid");
    // stands in for node: it stalls for run a only
    const removeBin = script("node", `case "$FACTORY_REMOVE_DIR" in *${a.runId}*) echo $$ > '${pidFile}'; exec sleep 30;; esac\nexec '${process.execPath}' "$@"\n`);
    const candidates: WorkspaceCleanupOptions["candidates"] = (m) => listRunBriefs(runsDir).filter(m).sort((x, y) => (x.runId < y.runId ? -1 : 1));
    const lines: string[] = [];
    try {
      const r = await cleanWorkspaces(opts({ candidates, remove: undefined, removeBin, removeTimeoutMs: 3_000, log: (l) => lines.push(l) }));
      expect(r.removed).toEqual([a.runId, b.runId]);
      expect(r.leftovers).toEqual([a.runId]);
      expect([hasLeftover(a), hasWorkspace(b), hasLeftover(b)]).toEqual([true, false, false]);
      expect(readPid(pidFile)).toBeGreaterThan(0);
      expect(alive(readPid(pidFile))).toBe(false);
      expect(lines).toContain(`✘ the old workspace of run ${a.runId} could not be deleted: it took too long and was stopped; the next clean-up tries again`);
      expect((await cleanWorkspaces(opts({ remove: undefined }))).leftovers).toEqual([]);
      expect(hasLeftover(a)).toBe(false);
    } finally {
      killLeft(pidFile);
    }
  }, 30_000);

  it("removes a real folder with the default delete", async () => {
    const s = makeRun("failed", 10);
    const r = await cleanWorkspaces(opts({ remove: undefined }));
    expect([r.removed, r.leftovers]).toEqual([[s.runId], []]);
    expect([hasWorkspace(s), hasLeftover(s)]).toEqual([false, false]);
  });

  it("logs a rejection that is not an Error", async () => {
    const s = makeRun("failed", 10);
    const lines: string[] = [];
    const r = await cleanWorkspaces(opts({ remove: () => Promise.reject("plain words"), log: (l) => lines.push(l) }));
    expect(r.leftovers).toEqual([s.runId]);
    expect(lines.join("\n")).toContain("could not be deleted: plain words;");
  });

  it("takes a rejection that comes after the time limit", async () => {
    const s = makeRun("failed", 10);
    let fail!: (e: Error) => void;
    const late = new Promise<void>((_, reject) => (fail = reject));
    const r = await withFiredDeadlines(() => cleanWorkspaces(opts({ remove: () => late, removeTimeoutMs: 10 })));
    expect(r.leftovers).toEqual([s.runId]);
    fail(new Error("too late")); // vitest fails the run when nothing handles this
    await new Promise((done) => setImmediate(done));
    expect(hasLeftover(s)).toBe(true);
  });
});

describe("cleanWorkspaces with a git command that takes too long", () => {
  it("answers meanwhile, holds the driver lock until the record is written, and still removes the workspace", async () => {
    const s = makeRun("failed", 5, { branch: "feature/x", repo: tmp });
    const pidFile = join(tmp, "pid");
    const gitBin = script("git", `echo $$ > '${pidFile}'\nexec sleep 30\n`);
    const lines: string[] = [];
    try {
      let settled = false;
      const cleaning = cleanWorkspaces(opts({ gitBin, gitTimeoutMs: 3_000, log: (l) => lines.push(l) })).finally(() => (settled = true));
      await vi.waitFor(() => expect(readPid(pidFile)).toBeGreaterThan(0), { timeout: 2_500, interval: 10 });
      await new Promise((done) => setTimeout(done, 0));
      expect(settled).toBe(false);
      expect(() => takeRunDriver(s.runDir, 0)).toThrow(RunHeldError);
      expect(loadRun(runsDir, s.runId)!.workspaceRemovedAt).toBeUndefined();
      expect(hasWorkspace(s)).toBe(false);
      expect((await cleaning).removed).toEqual([s.runId]);
      expect(lines.filter((l) => l.includes("took too long"))).toEqual([`✘ git worktree prune for run ${s.runId} took too long and was stopped`]);
      expect(alive(readPid(pidFile))).toBe(false);
      expect(hasDriverLock(s)).toBe(false);
      expect(loadRun(runsDir, s.runId)!.workspaceRemovedAt).toBe(new Date(NOW).toISOString());
    } finally {
      killLeft(pidFile);
    }
  }, 30_000);
});

describe("cleanWorkspaces and the driver lock", () => {
  it("keeps a run that another holder drives, and leaves that holder's lock", async () => {
    const s = makeRun("failed", 10);
    const other = takeRunDriver(s.runDir);
    const r = await cleanWorkspaces(opts());
    expect(r.kept).toEqual([{ runId: s.runId, why: "driven by another process" }]);
    expect(hasWorkspace(s)).toBe(true);
    expect(other.lost()).toBe(false);
    other.release();
  });

  it("keeps a run whose state lock is held", async () => {
    const s = makeRun("failed", 10);
    const lock = join(s.runDir, ".state.lock");
    expect(acquireLock(lock)).toBe(true);
    try {
      expect((await cleanWorkspaces(opts())).kept).toEqual([{ runId: s.runId, why: "its record is being written" }]);
      expect(hasWorkspace(s)).toBe(true);
    } finally {
      releaseLock(lock);
    }
  });

  it("holds the driver lock while it moves the workspace, and releases it", async () => {
    const s = makeRun("failed", 10);
    const seen: unknown[] = [];
    const isScheduled = () => {
      try {
        takeRunDriver(s.runDir, 0);
      } catch (e) {
        seen.push(e);
      }
      return false;
    };
    expect((await cleanWorkspaces(opts({ isScheduled }))).removed).toEqual([s.runId]);
    expect(seen[0]).toBeInstanceOf(RunHeldError);
    expect(hasDriverLock(s)).toBe(false);
  });

  it("keeps a run that was queued before the check under the lock", async () => {
    const s = makeRun("failed", 10);
    const r = await cleanWorkspaces(opts({ isScheduled: () => true }));
    expect(r.kept).toEqual([{ runId: s.runId, why: "running or queued" }]);
    expect(hasWorkspace(s)).toBe(true);
    expect(hasDriverLock(s)).toBe(false);
  });

  it("keeps a run that is running again under the lock", async () => {
    const s = makeRun("failed", 10);
    const isScheduled = () => {
      saveRun({ ...s, status: "running" });
      return false;
    };
    expect((await cleanWorkspaces(opts({ isScheduled }))).kept).toEqual([{ runId: s.runId, why: "not ended" }]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("keeps a run that ended again since it was listed", async () => {
    const s = makeRun("failed", 10);
    const isScheduled = () => {
      saveRun({ ...s, finishedAt: ago(0) });
      return false;
    };
    expect((await cleanWorkspaces(opts({ isScheduled }))).kept).toEqual([{ runId: s.runId, why: "ended again since it was listed" }]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("uses the time of run.json under the lock when the run has no finishedAt", async () => {
    const s = makeRun("failed", 10, { finishedAt: undefined });
    const touch = (daysAgo: number) => utimesSync(join(s.runDir, "run.json"), new Date(ago(daysAgo)), new Date(ago(daysAgo)));
    touch(10);
    const isScheduled = () => {
      touch(0);
      return false;
    };
    expect((await cleanWorkspaces(opts({ isScheduled }))).kept).toEqual([{ runId: s.runId, why: "ended again since it was listed" }]);
    expect(hasWorkspace(s)).toBe(true);
  });

  it("does not wait for the state lock when it releases the driver lock", async () => {
    const s = makeRun("failed", 10);
    const lock = join(s.runDir, ".state.lock");
    const isScheduled = () => {
      acquireLock(lock);
      return false;
    };
    try {
      const started = performance.now();
      expect((await cleanWorkspaces(opts({ isScheduled }))).removed).toEqual([s.runId]);
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(hasDriverLock(s)).toBe(false);
    } finally {
      releaseLock(lock);
    }
  });
});

describe("cleanWorkspaces and leftovers of an earlier removal", () => {
  it("deletes the leftover before it moves the workspace", async () => {
    const s = makeRun("failed", 10);
    makeLeftover(s);
    expect((await cleanWorkspaces(opts())).removed).toEqual([s.runId]);
    expect(hasLeftover(s)).toBe(false);
    expect(hasWorkspace(s)).toBe(false);
  });

  it("keeps the workspace when the leftover cannot be deleted", async () => {
    const s = makeRun("failed", 10);
    makeLeftover(s);
    const r = await cleanWorkspaces(opts({ remove: async () => { throw new Error("denied"); } }));
    expect(r.kept).toEqual([{ runId: s.runId, why: "an earlier removal is not finished" }]);
    expect(r.leftovers).toEqual([s.runId]);
    expect(readFileSync(join(s.runDir, "workspace", "src", "big.txt"), "utf8")).toHaveLength(1000);
  });

  it("deletes the leftover of an old run that has no workspace folder", async () => {
    const s = makeRun("failed", 10, {}, false);
    makeLeftover(s);
    await cleanWorkspaces(opts());
    expect(hasLeftover(s)).toBe(false);
  });
});

describe("cleanWorkspaces of a git worktree", () => {
  it("unregisters the worktree and keeps its branch", async () => {
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => String(execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" }));
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const s = makeRun("failed", 10, { branch: "feature/x", repo }, false);
    git("worktree", "add", "-q", "-b", "feature/x", join(s.runDir, "workspace"));
    expect(git("worktree", "list", "--porcelain")).toContain("refs/heads/feature/x");
    expect((await cleanWorkspaces(opts())).removed).toEqual([s.runId]);
    expect(git("worktree", "list", "--porcelain")).not.toContain("refs/heads/feature/x");
    expect(git("rev-parse", "--verify", "feature/x")).toMatch(/^[0-9a-f]{40}/);
  });
});

describe("cleanWorkspaces with a git process that hangs", () => {
  it("kills each git child after the time limit and goes on", async () => {
    const runs = [makeRun("failed", 5, { branch: "feature/x", repo: tmp }), makeRun("failed", 5, { branch: "feature/y", repo: tmp })];
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), '#!/bin/sh\necho $$ >> "$FAKE_GIT_PIDS"\nexec sleep 30\n', { mode: 0o755 });
    const pidFile = join(tmp, "pids");
    const pids = (): number[] => (existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split("\n").map(Number) : []);
    // In its own process, with git found on PATH and every default, under an outer time limit.
    const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixtures/hung-git-cleanup.ts"), runsDir, String(NOW), "1000"], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_GIT_PIDS: pidFile }, stdio: ["ignore", "pipe", "inherit"],
    });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
    try {
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      const code = await new Promise((done, fail) => child.once("error", fail).once("close", done));
      expect(code).toBe(0);
      const { result, lines } = JSON.parse(out) as { result: { removed: string[] }; lines: string[] };
      expect(result.removed.sort()).toEqual(runs.map((s) => s.runId).sort());
      for (const s of runs) expect(hasWorkspace(s)).toBe(false);
      expect(lines.filter((l) => l.includes("took too long"))).toHaveLength(2);
      expect(pids()).toHaveLength(2);
      expect(pids().filter(alive)).toEqual([]);
    } finally {
      clearTimeout(watchdog);
      child.kill("SIGKILL");
      for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL");
    }
  }, 30_000);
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
    expect(calls).toHaveLength(3); // the first clean-up lists once more, for the leftovers
    c.stop();
  });

  it("deletes leftovers of any run at its first clean-up, also with 0 days, and lists the runs only once", async () => {
    const clock = { t: NOW };
    const calls: string[] = [];
    const recent = makeRun("failed", 0.1);
    const bare = makeRun("running", 0, {}, false);
    makeLeftover(recent);
    makeLeftover(bare);
    const c = cleaner(clock, calls, { days: () => 0 });
    await c.tick();
    expect([hasLeftover(recent), hasLeftover(bare), hasWorkspace(recent)]).toEqual([false, false, true]);
    clock.t += 2 * 3_600_000;
    await c.tick();
    expect(calls).toHaveLength(1);
    c.stop();
  });

  it("tries a leftover that could not be deleted again on a later tick", async () => {
    const clock = { t: NOW };
    const s = makeRun("failed", 0.1);
    makeLeftover(s);
    let fail = true;
    const remove = async (dir: string) => {
      if (fail) throw new Error("denied");
      rmSync(dir, { recursive: true, force: true });
    };
    const c = cleaner(clock, [], { days: () => 0, remove });
    await c.tick();
    expect(hasLeftover(s)).toBe(true);
    fail = false;
    clock.t += 2 * 3_600_000;
    await c.tick();
    expect(hasLeftover(s)).toBe(false);
    c.stop();
  });

  const never = () => new Promise<void>(() => {});

  it("finishes when the delete of a leftover stalls at the first sweep, and deletes it at a later tick", async () => {
    const clock = { t: NOW };
    const x = makeRun("failed", 0.1, {}, false);
    makeLeftover(x);
    const y = makeRun("failed", 10);
    let stall = true;
    const remove = (dir: string) => (stall && dir.includes(x.runId) ? never() : rm(dir, { recursive: true, force: true }));
    const c = cleaner(clock, [], { remove, removeTimeoutMs: 50 });
    expect((await withFiredDeadlines(() => c.tick()))?.removed).toEqual([y.runId]);
    expect(hasLeftover(x)).toBe(true);
    stall = false;
    clock.t += 2 * 3_600_000;
    await c.tick();
    expect(hasLeftover(x)).toBe(false);
    c.stop();
  });

  it("finishes when the delete of a moved workspace stalls, and deletes it at a later tick", async () => {
    const clock = { t: NOW };
    const s = makeRun("failed", 10);
    let stall = true;
    const remove = (dir: string) => (stall ? never() : rm(dir, { recursive: true, force: true }));
    const c = cleaner(clock, [], { remove, removeTimeoutMs: 50 });
    expect((await withFiredDeadlines(() => c.tick()))?.leftovers).toEqual([s.runId]);
    expect(hasLeftover(s)).toBe(true);
    stall = false;
    clock.t += 2 * 3_600_000;
    await c.tick();
    expect(hasLeftover(s)).toBe(false);
    c.stop();
  });

  it("looks for leftovers again when the runs could not be listed", async () => {
    const clock = { t: NOW };
    const s = makeRun("failed", 0.1);
    makeLeftover(s);
    let fail = true;
    const c = cleaner(clock, [], {
      days: () => 0,
      candidates: (m) => {
        if (fail) throw new Error("no index");
        return listRunBriefs(runsDir).filter(m);
      },
    });
    await c.tick();
    fail = false;
    clock.t += 2 * 3_600_000;
    await c.tick();
    expect(hasLeftover(s)).toBe(false);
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
