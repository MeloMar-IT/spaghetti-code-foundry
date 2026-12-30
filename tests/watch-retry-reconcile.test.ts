// test-budget: one fake gh repository per file (beforeAll); each case runs real watcher checks against it (under 1 s each).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { RetryAsks, retryAsksFile } from "../src/queue/retry-asks.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { StatusComments } from "../src/queue/status-comment.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const TRIGGER = "claude-factory";
const FAILED = "factory:failed";
const WAITING = "factory:waiting";
const CONFIG = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });

describe("saved retries are cleared and kept correctly (#2069)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let submit: ReturnType<typeof vi.spyOn>;
  let queueFile: string;
  const runsDir = () => join(gh.tmp, "runs");

  // One fake repository for the whole file; each case starts from an empty state (see reset()).
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => {
    gh.restore();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    reset();
    process.env.FAKE_GH_PERMISSION = "write";
    queueFile = join(gh.tmp, "queue.json");
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => CONFIG, claudeBin });
    submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ["FAKE_GH_PERMISSION", "FAKE_GH_FRESH", "FAKE_GH_FAIL", "FAKE_GH_ISSUES"]) delete process.env[k];
  });

  /** Empties what a case may have left behind in the shared fake repository. */
  function reset() {
    const ghLog = join(gh.tmp, "gh.log");
    writeFileSync(ghLog, "");
    rmSync(`${ghLog}.issues.json`, { force: true });
    rmSync(`${ghLog}.labels`, { force: true });
    rmSync(runsDir(), { recursive: true, force: true });
    rmSync(join(gh.tmp, "retry-asks"), { recursive: true, force: true });
    rmSync(join(gh.tmp, "queue.json"), { force: true });
    rmSync(join(gh.tmp, "status-comments.json"), { force: true });
    rmSync(join(gh.tmp, "issue-states"), { recursive: true, force: true });
    rmSync(join(gh.tmp, "issue-lists"), { recursive: true, force: true });
    resetIssueListReads();
    for (const k of ["FAKE_GH_PERMISSION", "FAKE_GH_FRESH", "FAKE_GH_FAIL", "FAKE_GH_ISSUES"]) delete process.env[k];
  }

  const watcher = (over: Record<string, unknown> = {}, sched: Scheduler = scheduler) => {
    const sc = new StatusComments("acme/app", () => {});
    vi.spyOn(sc, "report").mockResolvedValue(undefined as never);
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), ...over }), {
      scheduler: sched, runsDir: runsDir(), repo: gh.tmp, log: () => {}, statusComments: sc,
    });
  };
  const issues = (...list: [number, string[]][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, labels]) => ({ number, title: `issue ${number}`, state: "OPEN", labels: labels.map((name) => ({ name })) })));
  };
  const fresh = (state: string, labels: string[]) => {
    process.env.FAKE_GH_FRESH = JSON.stringify([{ number: 5, state, labels: labels.map((name) => ({ name })) }]);
  };
  const plantFailed = (runId: string, issue: number) => {
    const runDir = join(runsDir(), runId);
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId, flow: oldFlowFor({}), flowDef: { name: oldFlowFor({}), steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: String(issue) }, repo: gh.tmp,
      status: "failed", runDir, reason: "boom", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [],
      state: { next: "a", steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  const asks = () => new RetryAsks(retryAsksFile(runsDir(), "w"), "acme/app");
  const holdRetry = async (w: Watcher) => {
    plantFailed("r2", 5);
    issues([3, [TRIGGER]], [5, [TRIGGER]]);
    await w.tick();
    expect(asks().get(5)).toBe("r2");
  };

  it("an unlisted retry of a closed issue is forgotten, and the activity says so", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    issues([3, [TRIGGER]]);
    fresh("CLOSED", [TRIGGER, WAITING]);
    await w.tick();
    expect(asks().get(5)).toBeUndefined();
    expect(w.status.lastActions.some((a) => a.includes("#5 is closed"))).toBe(true);
  });

  it("an unlisted retry is kept while the read fails, and forgotten when the trigger label is gone", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    issues([3, [TRIGGER]]);
    process.env.FAKE_GH_FAIL = "issue view";
    await w.tick();
    delete process.env.FAKE_GH_FAIL;
    expect(asks().get(5)).toBe("r2");
    fresh("OPEN", [WAITING]);
    await w.tick();
    expect(asks().get(5)).toBeUndefined();
    expect(w.status.lastActions.some((a) => a.includes(`has no ${TRIGGER} label`))).toBe(true);
  });

  it("a check that was given up while reading saves no retry and puts no waiting label on", async () => {
    plantFailed("r2", 5);
    issues([3, [TRIGGER]], [5, [TRIGGER]]);
    const w = watcher({ max_per_tick: 1 });
    vi.spyOn(Watcher.prototype as never, "reallyStartable").mockImplementation((async () => {
      (w as unknown as { tickToken: number }).tickToken++; // a newer check took over
      return true;
    }) as never);
    await w.tick();
    expect(asks().get(5)).toBeUndefined();
    expect(gh.ghLog()).not.toContain("issue edit 5");
  });

  it("a failed label put back (an older watcher) keeps the retry and puts the waiting label back, once per watcher (#2071)", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    fresh("OPEN", [TRIGGER, FAILED]);
    await w.tick();
    expect(asks().get(5)).toBe("r2");
    const count = () => gh.ghLog().split("\n").filter((l) => l.includes("issue edit 5") && l.includes(`--add-label ${WAITING}`)).length;
    expect(count()).toBe(1);
    expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
    expect(w.status.lastActions.some((a) => a.includes("its retry is kept") && a.includes("take it back"))).toBe(true);
    // the failed label comes back again: no second write, said once
    await w.tick();
    await w.tick();
    expect(count()).toBe(1);
    expect(asks().get(5)).toBe("r2");
    expect(w.status.lastActions.filter((a) => a.includes("the label is left")).length).toBe(1);
    // a restart may put it back once more
    await watcher({ max_per_tick: 1 }).tick();
    expect(count()).toBe(2);
    expect(asks().get(5)).toBe("r2");
  });

  it.each([
    ["closed", "CLOSED", [TRIGGER, FAILED]],
    ["no trigger label", "OPEN", [FAILED]],
    ["done label", "OPEN", [TRIGGER, "factory:done"]],
    ["failed and done labels", "OPEN", [TRIGGER, FAILED, "factory:done"]],
  ])("a retry is taken back when GitHub shows: %s", async (_name, state, labels) => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    fresh(state, labels);
    await w.tick();
    expect(asks().get(5)).toBeUndefined();
    expect(w.status.lastActions.some((a) => a.includes("taken back") && a.includes("ask for it again"))).toBe(true);
    expect(gh.ghLog()).not.toContain("issue edit 5");
    expect(JSON.stringify(submit.mock.calls)).not.toContain("issue #5");
  });

  it("a malformed GitHub reply keeps the retry and writes no label", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    const store = (w as unknown as { store: { stateAndLabels: (n: number, ms?: number) => Promise<unknown> } }).store;
    let answer: unknown;
    vi.spyOn(store, "stateAndLabels").mockImplementation(async () => answer);
    for (const bad of [[], undefined, "x", { state: "OPEN" }, { labels: [] }, { state: "OPEN", labels: [{}] }, { state: "", labels: [] }, { state: "OPENED", labels: [] }]) {
      answer = bad;
      await w.tick();
      expect(asks().get(5)).toBe("r2");
      expect(gh.ghLog()).not.toContain("issue edit 5");
    }
  });

  it("a failed label write keeps the retry; the next check puts the waiting label back", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    fresh("OPEN", [TRIGGER, FAILED]);
    process.env.FAKE_GH_FAIL = "issue edit";
    await w.tick();
    delete process.env.FAKE_GH_FAIL;
    expect(asks().get(5)).toBe("r2");
    await w.tick();
    expect(gh.ghLog()).toContain(`--add-label ${WAITING}`);
    expect(asks().get(5)).toBe("r2");
  });

  it("a check given up while the fresh read is pending writes no waiting label (#2071)", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    const self = w as unknown as { retryCancelled: (n: number) => Promise<unknown>; tickToken: number };
    const real = self.retryCancelled.bind(w);
    let calls = 0;
    vi.spyOn(self, "retryCancelled").mockImplementation(async (n: number) => {
      // the first call is the check's own read; the second is the fresh read of the restore
      if (n === 5 && ++calls === 2) self.tickToken++; // a newer check took over while this read was pending
      return real(n);
    });
    await w.tick();
    expect(calls).toBe(2);
    expect(gh.ghLog().split("\n").some((l) => l.includes("issue edit 5"))).toBe(false);
    expect(asks().get(5)).toBe("r2");
  });

  it("a retry restored after a failed label goes through the real persisted queue: one job, kept over a restart (#2071)", async () => {
    const real = new Scheduler({ runsDir: runsDir(), queueFile, config: () => CONFIG, claudeBin });
    real.drain();
    const w = watcher({ max_per_tick: 1 }, real);
    await holdRetry(w);
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    process.env.FAKE_GH_FRESH = JSON.stringify([{ number: 5, state: "OPEN", labels: [{ name: TRIGGER }, { name: FAILED }] }]);
    await w.tick();
    delete process.env.FAKE_GH_FRESH;
    const wroteWaiting = () => gh.ghLog().split("\n").some((l) => l.includes("issue edit 5") && l.includes(`--add-label ${WAITING}`));
    expect(wroteWaiting()).toBe(true);
    expect(asks().get(5)).toBe("r2");
    // the restored label now releases the retry through the real queue: exactly one job for #5
    issues([3, [TRIGGER]], [5, [TRIGGER, WAITING]]);
    await w.tick();
    expect(real.queue().pending.filter((p) => p.issue === "5")).toHaveLength(1);
    expect(asks().get(5)).toBeUndefined();
    const before = real.queue().pending.length;
    const onFile = () => JSON.parse(readFileSync(queueFile, "utf8")) as unknown[];
    expect(onFile()).toHaveLength(before);
    // a restart: a new scheduler and watcher on the same files add no second job
    const again = new Scheduler({ runsDir: runsDir(), queueFile, config: () => CONFIG, claudeBin });
    again.drain();
    await watcher({ max_per_tick: 1 }, again).tick();
    expect(again.queue().pending.filter((p) => p.issue === "5")).toHaveLength(1);
    expect(again.queue().pending.length).toBe(before);
    expect(gh.ghLog().split("\n").some((l) => l.includes("issue edit 5") && l.includes(`--add-label ${FAILED}`))).toBe(false);
  });

  it("the second read says closed: nothing is written and the retry is not forgotten in that check", async () => {
    const w = watcher({ max_per_tick: 1 });
    await holdRetry(w);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
    const store = (w as unknown as { store: { stateAndLabels: (n: number, ms?: number) => Promise<unknown> } }).store;
    const real = store.stateAndLabels.bind(store);
    let reads = 0;
    vi.spyOn(store, "stateAndLabels").mockImplementation(async (n: number, ms?: number) => {
      reads++;
      return reads === 1 ? { state: "OPEN", labels: [{ name: TRIGGER }, { name: FAILED }] } : reads === 2 ? { state: "CLOSED", labels: [] } : real(n, ms);
    });
    await w.tick();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(gh.ghLog()).not.toContain("issue edit 5");
    expect(asks().get(5)).toBe("r2");
  });

  it("the held retry goes through the real persisted queue: one job, kept over a restart, no failed label", async () => {
    // draining: submitted jobs stay queued (nothing starts), and the queue file is written
    const real = new Scheduler({ runsDir: runsDir(), queueFile, config: () => CONFIG, claudeBin });
    real.drain();
    const w = watcher({ max_per_tick: 1 }, real);
    await holdRetry(w);
    issues([3, [TRIGGER]], [5, [TRIGGER, WAITING]]);
    await w.tick();
    // issue 3 (fresh) is queued in the same check; only issue 5 is counted here
    const onFile = () => JSON.parse(readFileSync(queueFile, "utf8")) as unknown[];
    expect(real.queue().pending.filter((p) => p.issue === "5")).toHaveLength(1);
    expect(onFile()).toHaveLength(real.queue().pending.length);
    const before = real.queue().pending.length;
    expect(asks().get(5)).toBeUndefined();

    // a restart: a new scheduler and watcher on the same files
    const again = new Scheduler({ runsDir: runsDir(), queueFile, config: () => CONFIG, claudeBin });
    again.drain();
    const w2 = watcher({ max_per_tick: 1 }, again);
    await w2.tick();
    expect(again.queue().pending.filter((p) => p.issue === "5")).toHaveLength(1);
    expect(again.queue().pending.length).toBe(before); // the restart tick adds no second job
    expect(onFile()).toHaveLength(before);
    expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
  });
});
