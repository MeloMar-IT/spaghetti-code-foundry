import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { markRunning, RESTART_INTERRUPTED, unmarkRunning } from "../src/engine/running.js";
import { loadRun, runFile, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler, type QueuedJob, type SchedulerOptions } from "../src/queue/scheduler.js";

/** The real chain: the real scheduler and engine, shell steps and the real area-lock tool. No fake in between. */
const areaLock = resolve("tools/area-lock");
let tmp: string;
let runsDir: string;
let queueFile: string;
let trace: string;
let flag: string;
let locks: string;
let savedLocks: Record<string, string | undefined>;
const schedulers: Scheduler[] = [];
const settled: RunSummary[] = [];
let wake: (() => void)[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "restart-pause-chain-"));
  [runsDir, queueFile, trace, flag, locks] = ["runs", "queue.json", "trace", "flag", "locks"].map((n) => join(tmp, n)) as [string, string, string, string, string];
  savedLocks = { FACTORY_LOCK_DIR: process.env.FACTORY_LOCK_DIR, SCF_LOCK_DIR: process.env.SCF_LOCK_DIR };
  process.env.FACTORY_LOCK_DIR = locks;
  delete process.env.SCF_LOCK_DIR;
});
afterEach(() => {
  for (const s of schedulers.splice(0)) s.close();
  settled.length = 0;
  wake = [];
  for (const [k, v] of Object.entries(savedLocks)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** A server: `saveResume` picks the runs that get a saved resume, `onPause` runs between the two writes of a pause. */
function server(o: { saveResume?: boolean; onPause?: () => void } & Partial<SchedulerOptions> = {}): Scheduler {
  const { saveResume = true, onPause, ...options } = o;
  const s = new Scheduler({
    runsDir, queueFile,
    config: () => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency: 3 }),
    onSettled: (summary) => {
      settled.push(summary);
      for (const fn of wake.splice(0)) fn();
    },
    ...options,
  });
  s.setRestartPause({ active: () => existsSync(flag), resume: () => { onPause?.(); return saveResume; } });
  schedulers.push(s);
  return s;
}

/** The n-th run that ended (counted over all servers of the test). */
async function ended(n: number): Promise<RunSummary> {
  while (settled.length < n) await new Promise<void>((r) => wake.push(r));
  return settled[n - 1]!;
}

const note = (id: string, more = "") => `echo ${id} >> "${trace}"${more}`;
const step = (id: string, run: string, extra = "") => `  - {id: ${id}, type: shell, run: ${JSON.stringify(run)}${extra}}\n`;
const flowOf = (steps: string[]) => parseFlow(`name: t\nworkspace: inplace\nsteps:\n${steps.join("")}`);
const submit = (s: Scheduler, steps: string[]) => s.submit({ kind: "run", flow: flowOf(steps), task: "t", repo: tmp, vars: {} }, { source: "ui" });
const traced = () => readFileSync(trace, "utf8").trim().split("\n");
const queued = () => JSON.parse(readFileSync(queueFile, "utf8")) as QueuedJob[];
const THREE = () => [step("a", note("a", `; touch "${flag}"`)), step("b", note("b")), step("c", note("c"))];

const lockEnv = () => `FACTORY_LOCK_DIR="${locks}" FACTORY_VAR_GITHUB_REPO=acme/app`;
const claim = () => step("claim_areas", `${lockEnv()} node "${areaLock}" acquire "$FACTORY_RUN_ID" "{{run.dir}}" src/x --wait-sec 0 || echo WAIT_AREA`, ", routes: [{if: '^WAIT_AREA$', goto: wait_for_area}]");
const waitForArea = () => step("wait_for_area", note("wait_for_area"), ", jump_only: true, resume_from: claim_areas, max_visits: 1000, on_success: stop");
const AREAS = () => [claim(), step("work1", note("work1", `; touch "${flag}"`)), step("work2", note("work2"), ", on_success: end"), waitForArea()];
/** The record of the other run: without one the engine's sweep removes its marker as that of a dead run. */
function otherRun(status: "running" | "succeeded"): void {
  mkdirSync(join(runsDir, "B"), { recursive: true });
  writeFileSync(join(runsDir, "B", "run.json"), JSON.stringify({ runId: "B", status, history: [], vars: {} }));
}
/** Another run takes the area, as a second run of the same repository would. */
function otherRunClaims(): string {
  otherRun("running");
  const token = markRunning("B")!;
  const env = { ...process.env, FACTORY_LOCK_DIR: locks, FACTORY_VAR_GITHUB_REPO: "acme/app" };
  expect(execFileSync("node", [areaLock, "acquire", "B", join(tmp, "b"), "src/x", "--wait-sec", "0"], { env, encoding: "utf8" })).toContain("LOCKED");
  return token;
}

describe("a restart pauses runs: the real chain", () => {
  it("saves one resume before the run ends, and the new server runs each step once", async () => {
    const s1 = server();
    const id = submit(s1, THREE());
    s1.drain();
    const first = await ended(1);
    expect([first.status, first.reason, first.pausedForUpdate?.step]).toEqual(["cancelled", RESTART_INTERRUPTED, "b"]);
    expect(queued().map((q) => [q.runId, q.job.kind])).toEqual([[id, "resume"]]);
    expect(traced()).toEqual(["a"]);
    rmSync(flag);
    server();
    const done = await ended(2);
    expect(done.status).toBe("succeeded");
    expect(traced()).toEqual(["a", "b", "c"]);
    expect(done.state.visits.a).toBe(1);
  });

  it("goes on in the same server when the restart is cancelled", async () => {
    const s = server();
    submit(s, THREE());
    s.drain();
    await ended(1);
    rmSync(flag);
    s.resume();
    expect((await ended(2)).status).toBe("succeeded");
    expect(traced()).toEqual(["a", "b", "c"]);
  });

  it("saves no resume for a watched run", async () => {
    const s = server({ saveResume: false });
    submit(s, THREE());
    s.drain();
    expect((await ended(1)).pausedForUpdate?.step).toBe("b");
    expect(queued()).toEqual([]);
  });

  // The snapshot is taken while the resume is queued and before run.json is written: what a process leaves when it dies between the two.
  it("goes on from disk when the process dies between the two writes", async () => {
    let snapshot = "";
    let file = "";
    const s = server({ onPause: () => { snapshot = readFileSync(file, "utf8"); } });
    const id = submit(s, THREE());
    file = runFile(join(runsDir, id));
    s.drain();
    await ended(1);
    writeFileSync(file, snapshot); // the dead process never wrote the pause
    expect(loadRun(runsDir, id)?.status).toBe("running");
    rmSync(flag);
    server();
    expect((await ended(2)).status).toBe("succeeded");
    expect(traced()).toEqual(["a", "b", "c"]);
  });

  it("takes its area again from the queued pause when the process dies between the two writes", async () => {
    let snapshot = "";
    let file = "";
    const s = server({ onPause: () => { snapshot = readFileSync(file, "utf8"); } });
    const id = submit(s, AREAS());
    file = runFile(join(runsDir, id));
    s.drain();
    await ended(1);
    writeFileSync(file, snapshot);
    rmSync(flag);
    server();
    const done = await ended(2);
    expect(done.status).toBe("succeeded");
    expect(traced()).toEqual(["work1", "work2"]);
    expect(done.state.visits.claim_areas).toBe(1);
  });

  it("takes its area again and goes on at once when it is free", async () => {
    const s = server();
    submit(s, AREAS());
    s.drain();
    expect((await ended(1)).retryStep).toBe("work2");
    rmSync(flag);
    s.resume();
    const done = await ended(2);
    expect(done.status).toBe("succeeded");
    expect(traced()).toEqual(["work1", "work2"]);
    expect(done.state.visits.claim_areas).toBe(1);
  });

  it("waits for the run that took its area and then goes on by itself", async () => {
    const s = server({ areaRecheckMs: 20 });
    const id = submit(s, AREAS());
    s.drain();
    await ended(1);
    const token = otherRunClaims();
    rmSync(flag);
    s.resume();
    const stepped = await ended(2);
    expect([stepped.status, stepped.retryStep, stepped.pausedForUpdate?.step]).toEqual(["stopped", "work2", "work2"]);
    expect(traced()).toEqual(["work1", "wait_for_area"]);
    expect(queued().map((q) => [q.runId, q.afterRun])).toEqual([[id, "B"]]);
    otherRun("succeeded");
    unmarkRunning("B", token);
    const done = await ended(3);
    expect(done.status).toBe("succeeded");
    expect(traced()).toEqual(["work1", "wait_for_area", "work2"]);
    expect(done.state.visits).toMatchObject({ claim_areas: 1, work1: 1 });
  });

  it("queues the wait for the area again when the process died before it was queued", async () => {
    const s = server({ areaRecheckMs: 20 });
    const id = submit(s, AREAS());
    s.drain();
    await ended(1);
    const token = otherRunClaims();
    rmSync(flag);
    s.resume();
    expect((await ended(2)).status).toBe("stopped");
    // what a process leaves when it dies after it saved the stopped run and before it saved the queue
    s.close();
    writeFileSync(queueFile, "[]");
    server({ areaRecheckMs: 20 });
    expect(queued().map((q) => [q.runId, q.afterRun])).toEqual([[id, "B"]]);
    otherRun("succeeded");
    unmarkRunning("B", token);
    expect((await ended(3)).status).toBe("succeeded");
    expect(traced()).toEqual(["work1", "wait_for_area", "work2"]);
  });

  it("stays paused when neither run.json nor the queued resume can be written, and goes on from the queue", async () => {
    let snapshot = "";
    let file = "";
    let writes = -1;
    const s = server({
      // run.json becomes a folder: the checkpoint that follows the queued resume cannot be written
      onPause: () => {
        snapshot = readFileSync(file, "utf8");
        rmSync(file);
        mkdirSync(file);
        writes = 0;
      },
    });
    // the one fault that cannot be made on disk between the two writes: the second queue write, the removal, fails
    const inner = s as unknown as { persist: () => void };
    const persist = inner.persist.bind(s);
    inner.persist = () => {
      if (writes >= 0 && ++writes === 2) {
        rmSync(file, { recursive: true });
        writeFileSync(file, snapshot);
        throw new Error("disk full");
      }
      persist();
    };
    const id = submit(s, THREE());
    file = runFile(join(runsDir, id));
    s.drain();
    expect((await ended(1)).reason).toBe(RESTART_INTERRUPTED);
    expect(traced()).toEqual(["a"]);
    expect(queued().map((q) => q.runId)).toEqual([id]);
    writeFileSync(file, snapshot); // and the process dies before the end of the run reaches the disk
    rmSync(flag);
    server();
    expect((await ended(2)).status).toBe("succeeded");
    expect(traced()).toEqual(["a", "b", "c"]);
  });

  it("holds its area again after a push that delivered nothing", async () => {
    const list = `${lockEnv()} node "${areaLock}" list >> "${trace}"`;
    const s = server();
    const id = submit(s, [
      claim(),
      step("push_develop", `echo LOCAL_BUSY; touch "${flag}"`),
      step("again", list, ", on_success: end"),
      waitForArea(),
    ]);
    s.drain();
    expect((await ended(1)).retryStep).toBe("again");
    rmSync(flag);
    s.resume();
    expect((await ended(2)).status).toBe("succeeded");
    expect(readFileSync(trace, "utf8")).toContain(id);
  });

  it("uses an approval decision first, then pauses before the next step", async () => {
    const s = server();
    const id = submit(s, [step("a", note("a")), '  - {id: ok, type: approval, message: "Go?"}\n', step("b", note("b"))]);
    expect((await ended(1)).status).toBe("waiting");
    writeFileSync(flag, "");
    s.submit({ kind: "resume", runId: id, decision: { approved: true, by: "t" } }, { source: "ui" });
    s.drain();
    const paused = await ended(2);
    expect(paused.pausedForUpdate?.step).toBe("b");
    expect(paused.history.find((h) => h.id === "ok")?.output).toContain("approved by t");
    rmSync(flag);
    s.resume();
    expect((await ended(3)).status).toBe("succeeded");
    expect(traced()).toEqual(["a", "b"]);
  });
});
