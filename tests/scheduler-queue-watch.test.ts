import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunIndex } from "../src/engine/run-index.js";
import { parseFlow } from "../src/flow/load.js";
import { readyWork } from "../src/monitor/work-detectors.js";
import { queuedNext } from "../src/next-step.js";
import { setCap } from "../src/ops/caps.js";
import { QUEUE_WATCH_MS, QueueWatch, STUCK_AFTER_MS, STUCK_QUIET_MS } from "../src/queue/queue-watch.js";
import { Scheduler, type Job, type SchedulerOptions } from "../src/queue/scheduler.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";
import { waitForFile } from "./helpers/gate-wait.js";

const isRoot = process.getuid?.() === 0;

// #913: the queue starts jobs when a cap goes up, and says so when it does not start them for no known reason.
describe("scheduler: a free slot and a job that does not start", () => {
  let tmp: string;
  let home: string | undefined;
  let s: Scheduler;
  let problems: string[];
  beforeEach(() => {
    problems = [];
    tmp = mkdtempSync(join(tmpdir(), "queue-watch-"));
    mkdirSync(join(tmp, "gates"));
    home = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmp, "home");
  });
  afterEach(async () => {
    setCap("load", undefined);
    for (const p of s.queue().pending) s.cancel(p.runId);
    for (const a of s.queue().active) writeFileSync(join(tmp, "gates", a.runId), "");
    await waitFor(() => s.queue().active.length === 0);
    s.close();
    if (home === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = home;
    rmSync(tmp, { recursive: true, force: true });
  });

  const waitFor = async (fn: () => boolean) => {
    for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(fn()).toBe(true);
  };
  const job = (): Job => ({
    kind: "run", task: "t", repo: tmp, vars: {},
    flow: parseFlow(`name: slow\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: '${waitForFile(join(tmp, "gates"), "$FACTORY_RUN_ID")}'}\n`),
  });
  const mk = (extra: Partial<SchedulerOptions> = {}) =>
    (s = new Scheduler({ runsDir: join(tmp, "runs"), config: () => ({ ...ConfigSchema.parse({}), concurrency: 3 }), ...extra }));
  /** Every job of acc-1 fails its check, so the queue keeps it back and can name no reason. */
  const broken = (): Partial<SchedulerOptions> => ({
    userLimits: () => ({ maxRunsPerDay: 5 }),
    runIndex: { ready: true, live: false, briefs: () => { throw new Error("index broke"); }, entryOf: () => undefined } as unknown as RunIndex,
    onProblem: () => {},
  });
  const watch = () => {
    const lines: string[] = [];
    let now = Date.parse("2026-11-22T11:40:00Z");
    const w = new QueueWatch({ scheduler: s, log: (l) => lines.push(l), now: () => now });
    /** Looks once a minute for this long, as the timer does. */
    const pass = (ms: number) => { for (let t = 0; t < ms; t += QUEUE_WATCH_MS) { now += QUEUE_WATCH_MS; w.tick(); } };
    w.tick();
    return { w, lines, pass, sleep: (ms: number) => { now += ms; } };
  };

  it("a cap that goes up from 1 to 3 starts the waiting jobs without another event", async () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    setCap("load", { runs: 1, until, why: "test" });
    mk({ capRecheckMs: 10 });
    for (const source of ["a", "b", "c"]) s.submit(job(), { source });
    expect(s.queue().active).toHaveLength(1);
    setCap("load", { runs: 3, until, why: "test" });
    await waitFor(() => s.queue().active.length === 3);
    expect(s.queue().pending).toEqual([]);
  });

  it("logs the reason, marks the job as held for no known reason and tells the owner", () => {
    mk(broken());
    const id = s.submit(job(), { source: "ui", owner: "acc-1" });
    const pumped = s.lastPump();
    const t = watch();
    t.pass(STUCK_AFTER_MS - QUEUE_WATCH_MS);
    expect(t.lines).toEqual([]);
    expect(t.w.notice()).toBeUndefined();
    expect(queuedNext(s.queue().pending[0]!).kind).toBe("queued");

    t.pass(QUEUE_WATCH_MS);
    expect(t.lines).toContain(`queue watchdog: job ${id}: held by none`);
    expect(t.w.notice()).toMatchObject({ jobs: 1 });
    expect(queuedNext(s.queue().pending[0]!).kind).toBe("held_unknown");
    // the watchdog outside the server still sees a queue that does not move
    expect(s.lastPump()).toBe(pumped);

    const items = turnFor(stubCtx(t.w)).all.filter((i) => i.key === "queue|stuck");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ what: "Queue: 1 job does not start although a slot is free", dismissable: true, next: { kind: "held_unknown" }, acts: [] });

    // the same stall is not logged every minute
    const said = t.lines.length;
    t.pass(5 * QUEUE_WATCH_MS);
    expect(t.lines).toHaveLength(said);

    s.cancel(id);
    t.pass(QUEUE_WATCH_MS);
    expect(t.w.notice()).toBeUndefined();
    expect(turnFor(stubCtx(t.w)).all).toEqual([]);

    // quiet period: a stall that comes back soon is shown on the queue, but not told again at once
    s.submit(job(), { source: "ui", owner: "acc-1" });
    t.pass(STUCK_AFTER_MS + QUEUE_WATCH_MS);
    expect(queuedNext(s.queue().pending[0]!).kind).toBe("held_unknown");
    expect(t.w.notice()).toBeUndefined();
    t.pass(STUCK_QUIET_MS);
    expect(t.w.notice()).toMatchObject({ jobs: 1 });
  });

  it("names a blocked account and writes no notice", () => {
    mk({ accountActive: () => false });
    const id = s.submit(job(), { source: "ui", queuedBy: "acc-1" });
    const t = watch();
    t.pass(STUCK_AFTER_MS);
    expect(t.lines).toContain(`queue watchdog: job ${id}: held by account`);
    expect(t.w.notice()).toBeUndefined();
    expect(s.queue().pending[0]).not.toHaveProperty("stuck");
  });

  it("starts a job that the queue forgot to look at", async () => {
    let active = false; // changes with no event
    mk({ accountActive: () => active });
    const id = s.submit(job(), { source: "ui", queuedBy: "acc-1" });
    const t = watch();
    t.pass(STUCK_AFTER_MS - QUEUE_WATCH_MS);
    active = true;
    t.pass(QUEUE_WATCH_MS);
    expect(s.isActive(id)).toBe(true);
    expect(t.lines).toContain(`queue watchdog: job ${id}: held by none; started now`);
    expect(t.w.notice()).toBeUndefined();
  });

  it("is quiet during a drain, and waits the full time again after the drain or a sleep", () => {
    mk(broken());
    s.submit(job(), { source: "ui", owner: "acc-1" });
    const t = watch();
    s.drain();
    t.pass(STUCK_QUIET_MS);
    expect(t.lines).toEqual([]);
    s.resume();
    t.pass(STUCK_AFTER_MS - QUEUE_WATCH_MS);
    t.sleep(STUCK_QUIET_MS);
    t.pass(STUCK_AFTER_MS);
    expect(t.lines).toEqual([]);
    t.pass(QUEUE_WATCH_MS);
    expect(t.w.notice()).toMatchObject({ jobs: 1 });
  });

  // #2208: a resume held for the run that took its code area names that wait; it is not a job that could start
  it("names the run a resume waits for, does not count it as ready, and starts it when that run ends", async () => {
    mk({ areaRecheckMs: 10 });
    const flow = parseFlow("name: appr\nworkspace: empty\nsteps:\n  - {id: ok, type: approval, message: \"Go?\"}\n  - {id: b, type: shell, run: 'true'}\n");
    const id = s.submit({ kind: "run", task: "t", repo: tmp, vars: {}, flow }, { source: "ui" });
    await waitFor(() => !s.isActive(id) && s.get(id)?.status === "waiting");
    const other = join(tmp, "runs", "B");
    mkdirSync(other, { recursive: true });
    const record = (status: string) => writeFileSync(join(other, "run.json"), JSON.stringify({ runId: "B", status, history: [], vars: {} }));
    record("running");
    s.submit({ kind: "resume", runId: id, decision: { approved: true, by: "t" } }, { source: "ui", afterRun: "B" });

    expect(s.queue().pending.map((p) => [p.runId, p.waitingFor])).toEqual([[id, "B"]]);
    expect(readyWork(s.queue()).ready).toEqual([]);
    expect(s.holdReasons().get(id)).toBe("lock");
    expect(queuedNext(s.queue().pending[0]!)).toMatchObject({ kind: "one_at_a_time", data: { blockingRun: "B" } });
    const t = watch();
    t.pass(STUCK_AFTER_MS + QUEUE_WATCH_MS);
    expect(t.lines.some((l) => l.includes("held by none"))).toBe(false);
    expect(t.w.notice()).toBeUndefined();
    expect(s.queue().pending[0]).not.toHaveProperty("stuck");

    record("succeeded");
    await waitFor(() => s.get(id)?.status === "succeeded");
    expect(s.queue().pending.find((p) => p.runId === id)).toBeUndefined();
  });

  // #2208 review F1: a run.json that cannot be read keeps the wait; the job is not reported as ready
  it("keeps the wait for a run whose run.json cannot be read", async () => {
    mk({ areaRecheckMs: 10, onProblem: (l) => problems.push(l) });
    const flow = parseFlow("name: appr\nworkspace: empty\nsteps:\n  - {id: ok, type: approval, message: \"Go?\"}\n  - {id: b, type: shell, run: 'true'}\n");
    const id = s.submit({ kind: "run", task: "t", repo: tmp, vars: {}, flow }, { source: "ui" });
    await waitFor(() => !s.isActive(id) && s.get(id)?.status === "waiting");
    const other = join(tmp, "runs", "C");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "run.json"), "{not json");
    s.submit({ kind: "resume", runId: id, decision: { approved: true, by: "t" } }, { source: "ui", afterRun: "C" });

    expect(s.queue().pending.map((p) => [p.runId, p.waitingFor])).toEqual([[id, "C"]]);
    expect(readyWork(s.queue()).ready).toEqual([]);
    expect(s.holdReasons().get(id)).toBe("lock");
    s.kick();
    s.queue();
    expect(problems.filter((l) => l.includes("C"))).toHaveLength(1);
    expect(problems.join("\n")).not.toContain("not json");
  });

  /** A waiting approval run, and a resume of it queued after the run `holder`. */
  const resumeAfter = async (holder: string, status: string) => {
    mk({ areaRecheckMs: 10, onProblem: (l) => problems.push(l) });
    const flow = parseFlow("name: appr\nworkspace: empty\nsteps:\n  - {id: ok, type: approval, message: \"Go?\"}\n  - {id: b, type: shell, run: 'true'}\n");
    const id = s.submit({ kind: "run", task: "t", repo: tmp, vars: {}, flow }, { source: "ui" });
    await waitFor(() => !s.isActive(id) && s.get(id)?.status === "waiting");
    const dir = join(tmp, "runs", holder);
    mkdirSync(dir, { recursive: true });
    const record = (st: string) => writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: holder, status: st, history: [], vars: {} }));
    record(status);
    return { id, dir, record, submit: () => s.submit({ kind: "resume", runId: id, decision: { approved: true, by: "t" } }, { source: "ui", afterRun: holder }) };
  };

  // #2211: a holder whose folder cannot be looked at keeps the wait, and is reported once
  it.skipIf(isRoot)("keeps the wait and reports once while the holder's run folder cannot be looked at", async () => {
    const t = await resumeAfter("D", "running");
    chmodSync(t.dir, 0o000);
    try {
      t.submit();
      expect(s.queue().pending.map((p) => [p.runId, p.waitingFor])).toEqual([[t.id, "D"]]);
      expect(readyWork(s.queue()).ready).toEqual([]);
      expect(s.holdReasons().get(t.id)).toBe("lock");
      for (let i = 0; i < 3; i++) { s.kick(); s.queue(); }
      expect(problems.filter((l) => l.includes("D"))).toHaveLength(1);
      expect(problems.join("\n")).toContain("EACCES");
    } finally {
      chmodSync(t.dir, 0o755);
    }
    t.record("succeeded");
    await waitFor(() => s.get(t.id)?.status === "succeeded");
  });

  function stubCtx(queueWatch: QueueWatch): ApiContext {
    const config = ConfigSchema.parse({});
    return {
      queueWatch,
      config: () => config,
      opts: { watchers: false },
      scheduler: { list: () => [], slimRuns: () => [], slimOf: () => undefined, briefs: () => [], ownerOf: () => undefined, queue: () => ({ pending: [], active: [] }), runIndexReady: () => true, isActive: () => false },
      watchers: { tracked: () => [], statuses: () => [] },
    } as unknown as ApiContext;
  }
});
