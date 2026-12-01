import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { DRIVER_LOCK_FILE, DRIVER_LOST, RUN_HELD_PREFIX, takeRunDriver } from "../src/engine/run-driver.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { markRunInterrupted } from "../src/engine/running.js";
import { loadRun, readLiveLog, saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { startResume } from "../src/server/api-runs.js";
import type { ApiContext } from "../src/server/server.js";
import type { User } from "../src/auth/users.js";

const DEAD = 999999;
const config = () => ConfigSchema.parse({ protected_branches: [] });

let tmp: string;
/** The files a step and its test signal each other with: not in the data folder, where only the Foundry writes. */
let flags: string;
let runsDir: string;
let savedHome: string | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "resume-driver-"));
  flags = mkdtempSync(join(tmpdir(), "resume-driver-flags-"));
  runsDir = join(tmp, "runs");
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = tmp;
});
afterEach(() => {
  writeFileSync(join(flags, "go"), ""); // a step that still waits ends
  process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
  rmSync(flags, { recursive: true, force: true });
});

/**
 * A run that failed at `wait`. From the next try on, `wait` writes `started` and waits for the file `go`; then `after`
 * runs.
 */
async function failedRun(): Promise<RunSummary> {
  const flow = parseFlow(`name: waits
workspace: empty
steps:
  - id: wait
    type: shell
    run: |
      [ -f "${flags}/tried" ] || { touch "${flags}/tried"; exit 1; }
      touch "${flags}/started"
      while [ -d "${flags}" ] && [ ! -f "${flags}/go" ]; do sleep 0.05; done
      if [ -f "${flags}/fail" ]; then exit 1; fi
  - {id: after, type: shell, run: "echo after"}
`);
  const run = await runFlow(flow, { task: "t", repo: tmp, runsDir, config: config() });
  expect(run.status).toBe("failed");
  return run;
}

const lockFile = (r: RunSummary) => join(r.runDir, DRIVER_LOCK_FILE);
const writeLock = (r: RunSummary, pid: number, token = "other") =>
  writeFileSync(lockFile(r), JSON.stringify({ version: 1, pid, host: hostname(), startedAt: new Date().toISOString(), token }));
const bytes = (r: RunSummary) => readFileSync(join(r.runDir, "run.json"), "utf8");
const logText = (r: RunSummary) => readLiveLog(r.runDir).join("\n");
const resumes = (r: RunSummary) => readLiveLog(r.runDir).filter((l) => l.startsWith("↻ resuming")).length;
const resume = (r: RunSummary) => resumeRun({ runsDir, runId: r.runId, config: config() });
const go = () => writeFileSync(join(flags, "go"), "");
/** Waits for the event itself: a file that the step writes. */
const until = async (what: () => boolean) => {
  while (!what()) await new Promise((r) => setTimeout(r, 20));
};
const started = () => until(() => existsSync(join(flags, "started")));

describe("one driver per run", () => {
  it("a new run holds the lock while it runs and removes it at its end", async () => {
    let held = false;
    const flow = parseFlow(`name: q\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "test -f ../${DRIVER_LOCK_FILE} && echo held"}\n`);
    const run = await runFlow(flow, { task: "t", repo: tmp, runsDir, config: config(), onUpdate: (s) => (held ||= existsSync(lockFile(s))) });
    expect(run.status).toBe("succeeded");
    expect(held).toBe(true);
    expect(existsSync(lockFile(run))).toBe(false);
  });

  it("of two resumes at the same moment one runs; the other is refused with the holder named", async () => {
    const run = await failedRun();
    const first = resume(run);
    const second = resume(run);
    await expect(second).rejects.toThrow(new RegExp(`^${RUN_HELD_PREFIX} \\(process ${process.pid}, since .+Z\\)$`));
    go();
    expect((await first).status).toBe("succeeded");
    expect(resumes(run)).toBe(1);
    expect(loadRun(runsDir, run.runId)!.resumes).toBe(1);
    expect(existsSync(lockFile(run))).toBe(false);
  });

  it.each([["no lock", false], ["a left-over lock", true]])("of two processes that resume a run with %s, one wins", async (_name, stale) => {
    const run = await failedRun();
    if (stale) writeLock(run, DEAD);
    const children = [0, 1].map(() => {
      const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixtures/driver-resume.ts"), runsDir, run.runId], { stdio: ["pipe", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      const ended = new Promise<{ pid: number; status?: string; refused?: string }>((done, fail) => {
        child.on("error", fail);
        child.on("close", (code) => (code === 0 ? done(JSON.parse(out.trim().split("\n").at(-1)!)) : fail(new Error(`exit ${code}`))));
      });
      return { child, ended, ready: () => out.startsWith("ready") };
    });
    try {
      await until(() => children.every((c) => c.ready()));
      for (const c of children) c.child.stdin.end("go\n");
      // the winner waits in its step, so the first to end is the refused one
      const loser = await Promise.race(children.map((c) => c.ended));
      go();
      const results = await Promise.all(children.map((c) => c.ended));
      const winner = results.find((r) => r.pid !== loser.pid)!;
      expect(winner.status).toBe("succeeded");
      expect(loser.refused).toContain(`${RUN_HELD_PREFIX} (process ${winner.pid}, since `);
      expect(resumes(run)).toBe(1);
      expect(logText(run).includes("took over the run")).toBe(stale);
      const stored = loadRun(runsDir, run.runId)!;
      expect(stored.resumes).toBe(1);
      expect(stored.history.map((h) => h.id)).toEqual(["wait", "wait", "after"]);
      expect(existsSync(lockFile(run))).toBe(false);
    } finally {
      for (const c of children) c.child.kill("SIGKILL");
    }
  });

  it("takes over the lock of a process that is gone, and logs it", async () => {
    const run = await failedRun();
    writeLock(run, DEAD);
    go();
    expect((await resume(run)).status).toBe("succeeded");
    expect(logText(run)).toMatch(new RegExp(`! took over the run of process ${DEAD} \\(since .+\\): that process is gone`));
    expect(existsSync(lockFile(run))).toBe(false);
  });

  it("removes the lock after a failure, a stop and a refusal, so a later resume works", async () => {
    const run = await failedRun();
    writeFileSync(join(flags, "fail"), "");
    go();
    expect((await resume(run)).status).toBe("failed");
    expect(existsSync(lockFile(run))).toBe(false);
    expect((await resumeRun({ runsDir, runId: run.runId, config: config(), stopBefore: () => "later" })).status).toBe("stopped");
    expect(existsSync(lockFile(run))).toBe(false);
    await expect(resumeRun({ runsDir, runId: run.runId, config: config(), from: "nope" })).rejects.toThrow('unknown step "nope"');
    expect(existsSync(lockFile(run))).toBe(false);
    rmSync(join(flags, "fail"));
    expect((await resume(run)).status).toBe("succeeded");
  });

  it("removes the lock of a run that waits for approval", async () => {
    const flow = parseFlow(`name: asks\nworkspace: empty\nsteps:\n  - {id: ok, type: approval, message: "go?"}\n`);
    const run = await runFlow(flow, { task: "t", repo: tmp, runsDir, config: config() });
    expect(run.status).toBe("waiting");
    expect(existsSync(lockFile(run))).toBe(false);
    expect((await resumeRun({ runsDir, runId: run.runId, config: config(), decision: { approved: true } })).status).toBe("succeeded");
  });

  it("refuses the service, the routes and a direct resume while a live process holds the run, and changes nothing", async () => {
    const run = await failedRun();
    writeLock(run, process.ppid);
    const before = bytes(run);
    const log = logText(run);
    const scheduler = new Scheduler({ runsDir, config });
    const ctx = { scheduler, watchers: { tracked: () => [] }, diagLog: () => {} } as unknown as ApiContext;
    expect(() => scheduler.submit({ kind: "resume", runId: run.runId })).toThrow(RUN_HELD_PREFIX);
    for (const action of ["resume", "approve", "reject"] as const) {
      expect(() => startResume(ctx, { id: "u", role: "admin" } as User, run.runId, run, action)).toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining(`process ${process.ppid}`) }));
    }
    await expect(resume(run)).rejects.toThrow(`${RUN_HELD_PREFIX} (process ${process.ppid}`);
    await expect(resumeRun({ runsDir, runId: run.runId, config: config(), decision: { approved: true } })).rejects.toThrow(RUN_HELD_PREFIX);
    expect(scheduler.queue().pending).toEqual([]);
    expect(bytes(run)).toBe(before);
    expect(logText(run)).toBe(log);
  });

  it("refuses a command-line resume while the service drives the run", async () => {
    const run = await failedRun();
    const scheduler = new Scheduler({ runsDir, config });
    scheduler.submit({ kind: "resume", runId: run.runId });
    await started();
    expect(scheduler.heldBy(run.runId)).toBeUndefined(); // its own job
    await expect(resumeRun({ runsDir, runId: run.runId, config: config(), actor: { kind: "cli" } })).rejects.toThrow(`${RUN_HELD_PREFIX} (process ${process.pid}`);
    go();
    expect((await scheduler.wait(run.runId))!.status).toBe("succeeded");
    expect(resumes(run)).toBe(1);
  });

  it("leaves a run another process drives past `report` as it is, and shows it as running", async () => {
    const run = await failedRun();
    Object.assign(run, { status: "running", pid: process.ppid, reason: undefined, finishedAt: undefined });
    run.state.next = "report";
    saveRun(run);
    // a driver of an older version, without a lock file; then one with its lock, whatever pid run.json holds
    for (const withLock of [false, true]) {
      if (withLock) {
        saveRun({ ...run, pid: DEAD });
        writeLock(run, process.ppid);
      }
      const before = bytes(run);
      const scheduler = new Scheduler({ runsDir, config }); // as after a restart
      expect(markRunInterrupted(run.runDir, { ownPidDead: true })).toBe(false);
      expect(scheduler.markInterrupted(run.runId, { ownPidDead: true })).toBeUndefined();
      expect(() => scheduler.submit({ kind: "resume", runId: run.runId })).toThrow(RUN_HELD_PREFIX);
      expect(scheduler.get(run.runId)!.status).toBe("running");
      expect((await scheduler.getAsync(run.runId))!.status).toBe("running");
      expect(scheduler.statusOf(run.runId)).toBe("running");
      expect(scheduler.slimOf(run.runId)!.status).toBe("running");
      expect(scheduler.slimRuns()[0]!.status).toBe("running");
      const brief = scheduler.briefs()[0]!;
      expect(brief.status).toBe("running");
      expect(brief.interrupted).toBeUndefined();
      expect(bytes(run)).toBe(before);
    }
    writeLock(run, DEAD);
    const after = new Scheduler({ runsDir, config });
    expect(after.briefs()[0]).toMatchObject({ status: "failed", interrupted: true });
    expect(after.slimOf(run.runId)!.status).toBe("failed");
    expect(after.markInterrupted(run.runId)).toBeDefined();
  });

  it("saves an answer and queues its job while no other process can take the run", async () => {
    const run = await failedRun();
    Object.assign(run, { status: "stopped" });
    saveRun(run);
    const scheduler = new Scheduler({ runsDir, config });
    scheduler.drain();
    const before = bytes(run);
    const tries: string[] = [];
    const tryToTake = () => {
      try {
        takeRunDriver(run.runDir, 0).release();
        tries.push("taken");
      } catch (e) {
        tries.push((e as Error).message);
      }
    };
    // another process comes in after the answer is written, while the job is saved, and the save fails: the old bytes go back
    const inner = scheduler as unknown as { persist(): void };
    const persist = inner.persist;
    inner.persist = () => {
      tryToTake();
      throw new Error("disk full");
    };
    expect(() => scheduler.answer(run.runId, "use B", "u")).toThrow("disk full");
    expect(tries).toEqual([expect.stringContaining("another scf process is writing")]);
    expect(bytes(run)).toBe(before);
    inner.persist = persist;
    // a process that has the run: the answer is refused and nothing is written
    const other = takeRunDriver(run.runDir);
    expect(() => scheduler.answer(run.runId, "use B", "u")).toThrow(RUN_HELD_PREFIX);
    expect(bytes(run)).toBe(before);
    expect(scheduler.queue().pending).toEqual([]);
    other.release();
    scheduler.answer(run.runId, "use B", "u");
    expect(loadRun(runsDir, run.runId)!.answers).toHaveLength(1);
    expect(scheduler.queue().pending).toHaveLength(1);
  });

  it("a driver that lost its lock writes nothing more: the other driver's records stay byte for byte", async () => {
    const run = await failedRun();
    const lines: string[] = [];
    const losing = resumeRun({ runsDir, runId: run.runId, config: config(), log: (l) => lines.push(l) });
    await started();
    // another driver takes the run and ends it
    writeLock(run, process.ppid);
    const winner = JSON.stringify({ ...loadRun(runsDir, run.runId)!, status: "succeeded", pid: process.ppid });
    writeFileSync(join(run.runDir, "run.json"), winner);
    const log = logText(run);
    const evidence = () => readFileSync(join(run.runDir, "evidence.jsonl"), "utf8");
    const events = evidence();
    go();
    expect((await losing).status).toBe("succeeded"); // as the other driver stored it
    expect(bytes(run)).toBe(winner);
    expect(logText(run)).toBe(log);
    expect(evidence()).toBe(events);
    expect(lines.join("\n")).toContain(DRIVER_LOST);
    expect(lines.join("\n")).not.toContain("▶ after");
    expect(JSON.parse(readFileSync(lockFile(run), "utf8")).token).toBe("other");
  });
});
