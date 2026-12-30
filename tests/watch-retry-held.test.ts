// test-budget: every case runs real watcher checks against the fake gh (about 0.7 s each).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { RetryAsks, retryAsksFile } from "../src/queue/retry-asks.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { StatusComments } from "../src/queue/status-comment.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const TRIGGER = "claude-factory";
const FAILED = "factory:failed";
const WAITING = "factory:waiting";

describe("a retry asked for by removing the failed label (#2063)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let submit: ReturnType<typeof vi.spyOn>;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    process.env.FAKE_GH_PERMISSION = "write";
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.FAKE_GH_PERMISSION;
    gh.restore();
  });

  const watcher = (over: Record<string, unknown> = {}) => {
    const sc = new StatusComments("acme/app", () => {});
    vi.spyOn(sc, "report").mockResolvedValue(undefined as never);
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), ...over }), {
      scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {}, statusComments: sc,
    });
  };
  const issues = (...list: [number, string[]][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, labels]) => ({ number, title: `issue ${number}`, state: "OPEN", labels: labels.map((name) => ({ name })) })));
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
  const hold = (w: Watcher, n: number) => w.status.holds?.find((h) => h.issue === n);
  const asks = () => new RetryAsks(retryAsksFile(runsDir(), "w"), "acme/app");
  const submitsFor = (n: number) => submit.mock.calls.filter((c) => JSON.stringify(c).includes(`"issue":"${n}"`) || JSON.stringify(c).includes(`#${n}`));

  describe("held by the per-check limit", () => {
    it("keeps the waiting label over checks and a restart, and starts when the hold ends", async () => {
      plantFailed("r2", 5);
      const fresh: [number, string[]] = [3, [TRIGGER]];
      issues(fresh, [5, [TRIGGER]]);
      let w = watcher({ max_per_tick: 1 });
      await w.tick();
      expect(gh.ghLog()).toContain(`--add-label ${WAITING}`);
      expect(hold(w, 5)?.next.kind).toBe("starting");
      expect(asks().get(5)).toBe("r2");

      issues(fresh, [5, [TRIGGER, WAITING]]);
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(hold(w, 5)?.next.kind).toBe("starting");
      expect(w.tracked.find((t) => t.issue === 5)?.labelOff).toBeUndefined();

      w = watcher({ max_per_tick: 1 }); // a restart
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(hold(w, 5)?.next.kind).toBe("starting");
      expect(asks().get(5)).toBe("r2");

      // the hold ends: issue 3 is gone, the retry gets the one start
      issues([5, [TRIGGER, WAITING]]);
      const before = submit.mock.calls.length;
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(submit.mock.calls.length).toBeGreaterThan(before);
      expect(submitsFor(5).length).toBeGreaterThan(0);
      expect(asks().get(5)).toBeUndefined();
    });
  });

  describe("held by the base check", () => {
    it("keeps the waiting label over checks and a restart, and starts when the base check is done", async () => {
      plantFailed("r1", 4);
      let gate: "wait" | "go" = "wait";
      vi.spyOn(Watcher.prototype as never, "redFlow").mockReturnValue({ branch: "develop", hotfix: [], vars: {}, check: true } as never);
      vi.spyOn(Watcher.prototype as never, "baseGate").mockImplementation((() => Promise.resolve(gate)) as never);
      issues([4, [TRIGGER]]);
      let w = watcher();
      await w.tick();
      expect(gh.ghLog()).toContain(`--add-label ${WAITING}`);
      expect(hold(w, 4)?.next.kind).toBe("checking");
      expect(asks().get(4)).toBe("r1");
      expect(submit).not.toHaveBeenCalled();

      issues([4, [TRIGGER, WAITING]]);
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(w.tracked.find((t) => t.issue === 4)?.labelOff).toBeUndefined();

      w = watcher(); // a restart
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(asks().get(4)).toBe("r1");
      expect(submit).not.toHaveBeenCalled();

      gate = "go";
      await w.tick();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(asks().get(4)).toBeUndefined();
    });
  });

  describe("edges", () => {
    it("a stale issue list does not cancel a retry the store has confirmed (read succeeds, or fails)", async () => {
      plantFailed("r2", 5);
      issues([3, [TRIGGER]], [5, [TRIGGER]]);
      const w = watcher({ max_per_tick: 1 });
      await w.tick();
      expect(asks().get(5)).toBe("r2");
      // the list still shows the failed label, but GitHub has the waiting label
      issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
      process.env.FAKE_GH_FRESH = JSON.stringify([{ number: 5, state: "OPEN", labels: [{ name: TRIGGER }, { name: WAITING }] }]);
      await w.tick();
      expect(asks().get(5)).toBe("r2");
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      // the read fails: nothing changes and the retry is kept
      process.env.FAKE_GH_FAIL = "issue view";
      await w.tick();
      delete process.env.FAKE_GH_FAIL;
      delete process.env.FAKE_GH_FRESH;
      expect(asks().get(5)).toBe("r2");
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(JSON.stringify(submit.mock.calls)).not.toContain("issue #5");
    });

    it("putting the failed label back keeps the retry and puts the waiting label back", async () => {
      plantFailed("r2", 5);
      issues([3, [TRIGGER]], [5, [TRIGGER]]);
      const w = watcher({ max_per_tick: 1 });
      await w.tick();
      expect(asks().get(5)).toBe("r2");
      issues([3, [TRIGGER]], [5, [TRIGGER, FAILED]]);
      process.env.FAKE_GH_FRESH = JSON.stringify([{ number: 5, state: "OPEN", labels: [{ name: TRIGGER }, { name: FAILED }] }]);
      await w.tick();
      delete process.env.FAKE_GH_FRESH;
      expect(asks().get(5)).toBe("r2");
      expect(gh.ghLog()).toContain(`--add-label ${WAITING}`);
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
    });

    it("a waiting label on a failed run that was not asked for is corrected to failed", async () => {
      plantFailed("r2", 5);
      issues([5, [TRIGGER, WAITING]]);
      await watcher({ max_per_tick: 1 }).tick();
      expect(gh.ghLog()).toContain(`--add-label ${FAILED}`);
    });

    it("one_at_a_time: the waiting label stays while the lock is held", async () => {
      plantFailed("r2", 5);
      vi.spyOn(scheduler, "isLocked").mockReturnValue(true);
      issues([5, [TRIGGER]]);
      const w = watcher({ one_at_a_time: true });
      await w.tick();
      expect(gh.ghLog()).toContain(`--add-label ${WAITING}`);
      expect(hold(w, 5)?.next.kind).toBe("one_at_a_time");
      issues([5, [TRIGGER, WAITING]]);
      await w.tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(hold(w, 5)?.next.kind).toBe("one_at_a_time");
      expect(submit).not.toHaveBeenCalled();
    });

    it("when the retry cannot be saved, no waiting label goes on, and the problem is shown", async () => {
      plantFailed("r2", 5);
      const file = retryAsksFile(runsDir(), "w");
      mkdirSync(dirname(dirname(file)), { recursive: true });
      writeFileSync(dirname(file), "a file where the folder should be");
      issues([3, [TRIGGER]], [5, [TRIGGER]]);
      const w = watcher({ max_per_tick: 1 });
      await w.tick();
      await w.tick();
      expect(gh.ghLog()).not.toContain("issue edit 5");
      expect(w.status.lastActions.some((a) => a.includes("retries asked for cannot be"))).toBe(true);
      expect(hold(w, 5)?.next.kind).toBe("starting");
    });

    it("an unreadable file leaves a waiting label on a failed run alone", async () => {
      plantFailed("r2", 5);
      const file = retryAsksFile(runsDir(), "w");
      mkdirSync(file, { recursive: true }); // a folder: it cannot be read
      issues([5, [TRIGGER, WAITING]]);
      await watcher({ max_per_tick: 1 }).tick();
      expect(gh.ghLog()).not.toContain(`--add-label ${FAILED}`);
      expect(submit).not.toHaveBeenCalled();
    });
  });
});
