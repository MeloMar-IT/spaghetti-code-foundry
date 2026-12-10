// The error budget in the watcher (#1032): reliability work goes first and no new feature story starts while it waits.
// The budget is given by a stub; how it is worked out is tested in error-budget.test.ts.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { budgetOf, type RepoBudget, type SpentTarget } from "../src/reliability/budget.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const TARGET: SpentTarget = { id: "stories_unaided", label: "Stories done without help", used: 4, allowed: 1.5, over: 2.5, counts: "stories" };

describe("the error budget in the queue", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let budget: RepoBudget | undefined | "throws";
  const cfg = (): Config => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency: 0 });
  const spent = (override?: RepoBudget["override"]) => budgetOf("acme/app", [TARGET], override, new Date());
  const watcher = (over: Record<string, unknown> = {}) =>
    new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: { test_cmd: "test -f feature.txt" }, ...over, flow: oldFlowFor(over) }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {},
      budget: async () => { if (budget === "throws") throw new Error("no answer"); return budget; },
    });
  const issues = (...list: [number, string[]?][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, extra]) => ({
      number, title: `issue ${number}`, createdAt: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
      labels: [{ name: "claude-factory" }, ...(extra ?? []).map((name) => ({ name }))],
    })));
  };
  const queued = () => scheduler.queue().pending.map((p) => p.issue);

  beforeEach(() => {
    gh = fakeGithub();
    mkdirSync(join(gh.tmp, "runs"), { recursive: true });
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: cfg, claudeBin });
  });
  afterEach(() => { gh.restore(); rmSync(gh.tmp, { recursive: true, force: true }); });

  it("puts bug stories and stories with the reliability label before feature stories, and starts no feature story while they wait", async () => {
    budget = spent();
    issues([3], [5, ["bug"]], [7, ["reliability"]], [9]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toEqual(["5", "7"]);
    expect(scheduler.queue().pending.every((p) => p.priority)).toBe(true);
    for (const n of [3, 9]) {
      const hold = w.status.holds!.find((h) => h.issue === n)!;
      expect(hold.next.kind).toBe("budget_first");
      expect(hold.reason).toContain("error budget is spent");
    }
    expect(w.tracked.find((t) => t.issue === 7)!.priority).toBe(true);
  });

  it("lets a feature story that is already queued go on", async () => {
    budget = undefined;
    issues([3]);
    const w = watcher();
    await w.tick();
    expect(queued()).toEqual(["3"]);
    budget = spent();
    issues([3], [5, ["bug"]]);
    await w.tick();
    expect(queued().sort()).toEqual(["3", "5"]);
    expect(w.status.holds!.some((h) => h.issue === 3)).toBe(false);
  });

  it("starts feature stories as usual when no reliability work waits", async () => {
    budget = spent();
    issues([3], [9]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toEqual(["3", "9"]);
    expect(w.status.holds ?? []).toEqual([]);
  });

  it("does not count reliability work that is done or failed as waiting", async () => {
    budget = spent();
    issues([4, ["bug", "factory:done"]], [3]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toEqual(["3"]);
  });

  it("does not count reliability work that waits for its owner's answer", async () => {
    budget = spent();
    issues([4, ["bug", "factory:needs-info"]], [3]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toContain("3");
    expect(w.status.holds?.some((h) => h.issue === 3)).toBeFalsy();
  });

  it("builds in the normal order while an admin override holds", async () => {
    budget = spent({ until: new Date(Date.now() + 3_600_000).toISOString(), by: "admin", at: new Date().toISOString() });
    issues([3], [5, ["reliability"]]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toEqual(["3", "5"]);
    expect(scheduler.queue().pending.some((p) => p.priority)).toBe(false);
  });

  it("returns to the normal order when the target is back within budget", async () => {
    budget = spent();
    issues([3], [5, ["reliability"]]);
    const w = watcher({ max_per_tick: 5 });
    await w.tick();
    expect(queued()).toEqual(["5"]);
    budget = budgetOf("acme/app", [], undefined, new Date());
    await w.tick();
    expect(queued().sort()).toEqual(["3", "5"]);
    expect(w.status.holds!.some((h) => h.next.kind === "budget_first")).toBe(false);
  });

  it("keeps the normal order when there is no answer", async () => {
    budget = "throws";
    issues([3], [5, ["reliability"]]);
    await watcher({ max_per_tick: 5 }).tick();
    expect(queued()).toEqual(["3", "5"]);
  });
});
