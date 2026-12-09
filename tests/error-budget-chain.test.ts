// The whole chain of an error budget that is used up (#1275): a red branch → the red-branch incident → the budget service
// (reliabilityInputFor, spentFor, settleBudget) → the watcher's order → the budget incident → the budget back.
// Real modules in one process, with the fake gh and claude; the shared files are the data folder's own (no `sources.file`).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { checkIncidents } from "../src/monitor/incident-check.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { incidentsFile, readIncidents } from "../src/monitor/incidents.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { budgetFile, readBudgetFile } from "../src/reliability/budget-record.js";
import { budgetService } from "../src/server/budget-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const HOUR = 3_600_000;
const REPO = "acme/app";

/** What the budget chain uses of the server's context: the scheduler, the config, the notices and the diagnostic log. */
type ChainContext = Pick<ApiContext, "scheduler" | "config" | "diagLog"> & { notices: { record: (rows: { kind: string; text: string }[]) => void } };

/**
 * The only assertion in this file. budgetService, reliabilityInputFor, spentFor, ownRepoName and sendAlerts read nothing of
 * ApiContext but the four members of ChainContext (and `factsCacheOf`, which works without the rest), so the other members are left out.
 */
const asApiContext = (c: ChainContext): ApiContext => c as unknown as ApiContext;

describe("the error budget chain, from a red branch to the budget incident", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let saved: Record<"FACTORY_HOME" | "FACTORY_NO_NOTIFY", string | undefined>;
  let scheduler: Scheduler;
  let clock: Date;
  let notices: { kind: string; text: string }[];
  let acts: string[];
  const cfg = (): Config => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency: 0 });

  const redSince = (hours: number) => [{ repo: REPO, branch: "main", commit: "a".repeat(40), since: new Date(clock.getTime() - hours * HOUR).toISOString() }];
  const check = (reds: ReturnType<typeof redSince>) =>
    checkIncidents({
      now: clock, briefs: [], load: () => undefined, findings: [],
      sources: { baseReds: () => reds, ciReds: () => [], repairsFile: join(home, "repairs.json") },
      log: () => {}, act: (m) => acts.push(m),
    });
  const incidents = (kind: string) => readIncidents(incidentsFile()).file.incidents.filter((i) => i.kind === kind);
  const budgetNotices = () => notices.filter((n) => n.kind === "budget");
  const record = () => readBudgetFile(budgetFile(home));

  const watcher = () => {
    const ctx = asApiContext({ scheduler, config: cfg, notices: { record: (rows) => notices.push(...rows) }, diagLog: () => {} });
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: REPO, vars: { test_cmd: "test -f feature.txt" }, max_per_tick: 5, flow: oldFlowFor({}) }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {}, budget: budgetService(ctx, () => clock),
    });
  };
  const issues = (...list: [number, string[]?][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, extra]) => ({
      number, title: `issue ${number}`, createdAt: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
      labels: [{ name: "claude-factory" }, ...(extra ?? []).map((name) => ({ name }))],
    })));
  };
  const queued = () => scheduler.queue().pending.map((p) => p.issue);
  const holds = (w: Watcher) => (w.status.holds ?? []).filter((h) => h.next.kind === "budget_first");

  // The fake remote and gh are made once for the file; each case resets its own state below.
  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY };
    home = mkdtempSync(join(tmpdir(), "budget-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    gh = fakeGithub();
    mkdirSync(join(gh.tmp, "runs"), { recursive: true });
  });
  beforeEach(() => {
    rmSync(incidentsFile(), { force: true });
    rmSync(budgetFile(home), { force: true });
    rmSync(join(home, "repairs.json"), { force: true });
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    resetIssueListReads();
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: cfg, claudeBin });
    clock = new Date();
    notices = [];
    acts = [];
  });
  afterAll(() => {
    gh.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("a branch red for 5 hours uses up the budget, puts reliability work first and records one budget incident; when the budget is back, the normal order returns and the incident ends", async () => {
    const t0 = clock;
    const reds = redSince(5);
    issues([3], [5, ["bug"]], [7, ["reliability"]]);

    await check(reds);
    expect(incidents("red-branch").map((i) => ({ repo: i.repo, end: i.end })), "step 1: the red-branch incident is recorded").toEqual([{ repo: REPO, end: undefined }]);

    const w = watcher();
    await w.tick();
    expect(queued(), "step 2: the bug story and the reliability story are queued, the feature story is not").toEqual(["5", "7"]);
    expect(w.tracked.find((t) => t.issue === 7)?.priority, "step 2: the reliability story has priority").toBe(true);
    expect(scheduler.queue().pending.every((p) => p.priority), "step 2: all queued stories have priority").toBe(true);
    const hold = holds(w).find((h) => h.issue === 3);
    expect(hold?.reason, "step 2: the feature story is held for the budget").toContain("error budget is spent");
    const entry = record().repos[REPO];
    expect(entry?.since, "step 2: the budget record has since").toBeTruthy();
    expect(entry?.targets.some((t) => t.includes("develop and main not red")), "step 2: the branch target is spent").toBe(true);
    expect(budgetNotices().map((n) => n.text.includes(REPO)), "step 2: one budget notice").toEqual([true]);

    await check(reds);
    const budgetIncidents = incidents("budget");
    expect(budgetIncidents.map((i) => i.repo), "step 3: a budget incident is recorded").toEqual([REPO]);
    expect(budgetIncidents[0]?.evidence.targets?.[0], "step 3: it names the target").toContain("bad minutes");
    expect(acts.filter((a) => a.startsWith("incident recorded (budget)")), "step 3: it is announced once").toHaveLength(1);

    await w.tick();
    expect(budgetNotices(), "step 4: no second notice in the same period").toHaveLength(1);

    clock = new Date(t0.getTime() + HOUR);
    await check([]);
    expect(incidents("red-branch")[0]?.end, "step 5: the red-branch incident ends with the red branch").toBeTruthy();
    await w.tick();
    expect(holds(w).some((h) => h.issue === 3), "step 5: the budget is still spent, the feature story waits").toBe(true);
    expect(queued(), "step 5: the queue is unchanged").toEqual(["5", "7"]);

    clock = new Date(t0.getTime() + 8 * 24 * HOUR);
    await w.tick();
    expect(holds(w), "step 6: no hold when the budget is back").toEqual([]);
    expect(queued().map((q) => String(q)).sort((a, b) => a.localeCompare(b)), "step 6: the feature story is queued").toEqual(["3", "5", "7"]);
    expect(scheduler.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "step 6: the reliability story has no priority any more").toBe(false);
    expect(w.tracked.find((t) => t.issue === 7)?.priority ?? false, "step 6: it is not tracked as priority").toBe(false);
    expect(record().repos, "step 6: the budget record is cleared").toEqual({});
    expect(Object.keys(record().ended ?? {}), "step 6: the end is kept").toHaveLength(1);

    await check([]);
    expect(incidents("budget")[0]?.end, "step 7: the budget incident ends").toBe(clock.toISOString());
    expect(acts.some((a) => a.startsWith("incident over (budget)")), "step 7: it is announced").toBe(true);
  });

  it("a branch red for 2 hours leaves budget to spare: no hold and no budget incident", async () => {
    const reds = redSince(2);
    issues([3], [5, ["bug"]], [7, ["reliability"]]);
    await check(reds);
    const w = watcher();
    await w.tick();
    await check(reds);
    expect(queued(), "the stories are queued in the order of the queue, no one first").toEqual(["5", "3", "7"]);
    expect(scheduler.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "the reliability story has no priority").toBe(false);
    expect(holds(w)).toEqual([]);
    expect(record().repos).toEqual({});
    expect(incidents("budget")).toEqual([]);
    expect(budgetNotices()).toEqual([]);
  });
});
