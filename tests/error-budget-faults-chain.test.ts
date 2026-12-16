// The chain of an error budget used up by a fault found late (#1528, from postmortem #1526): a run fails through the real
// scheduler and engine → the monitor's `unexplained-failure` detector finds it → the findings file → the Reliability numbers →
// the budget service → the watcher's order → the WatcherManager's readings → the monitor's finding and its own incident check →
// the budget back 8 days later.
// Real modules in one process, with the fake gh and claude. The monitor is built here with the deps of the manager's own monitor
// (budget readings, watched repositories, incident sources), so its glue is part of the chain; its timer is not started. Its two
// detectors are taken from ALL_DETECTORS, the list the real monitor runs.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import type { ErrorBudgetReading } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { incidentsFile, readIncidents } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { WatcherManager } from "../src/queue/watchers.js";
import type { RepoBudget } from "../src/reliability/budget.js";
import { budgetFile, readBudgetFile } from "../src/reliability/budget-record.js";
import { reliabilityFor } from "../src/server/api-reliability.js";
import { BUDGET_CACHE_MS, budgetService } from "../src/server/budget-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REPO = "acme/app";
// The step ends with exit code 0 and fails on pass_if: no rule of the Foundry explains that error.
const FLOW = parseFlow("name: chain-fault-late\nworkspace: empty\nsteps:\n  - id: check\n    type: shell\n    run: 'echo \"the check said no\"'\n    pass_if: 'all good'\n");
const FINGERPRINT = `error-budget-low|${REPO}|fault_found`;

/** What the budget chain uses of the server's context: the scheduler, the config, the notices and the diagnostic log. */
type ChainContext = Pick<ApiContext, "scheduler" | "config" | "diagLog"> & { notices: { record: (rows: { kind: string; text: string }[]) => void } };

/** The only assertion on the context: the budget service and the reliability reader use no other member of ApiContext (see error-budget-chain.test.ts). */
const asApiContext = (c: ChainContext): ApiContext => c as unknown as ApiContext;

/** The monitor's deps are private: read through a narrow type, as in monitor-error-budget.test.ts. */
interface MonitorDeps {
  errorBudgets: () => Promise<ErrorBudgetReading[]>;
  budgetRepos: () => ReadonlySet<string>;
  incidents: IncidentSources;
}

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits until the scheduler has no job left, for at most `ms`. A job that does not stop in time fails the case. */
async function settle(s: Scheduler, ms = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the runs did not stop in time")), ms);
  });
  try {
    await Promise.race([s.idle(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

describe("the error budget chain, from a fault found late to the budget incident", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let saved: Record<"FACTORY_HOME" | "FACTORY_NO_NOTIFY" | "FAKE_GH_ISSUES", string | undefined>;
  let dir: string;
  let queue: Scheduler;
  let clock: Date;
  let notices: { kind: string; text: string }[];
  let logs: string[];
  let armed: boolean;
  let stops: (() => Promise<void>)[];
  const runners: Scheduler[] = [];
  const queues: Scheduler[] = []; // concurrency 0: they never start a job and keep the pending stories, so they are closed, not waited for
  const ids: { s: Scheduler; id: string }[] = [];
  const runsDir = () => join(dir, "runs");
  // concurrency 0: the queue only keeps the stories (the schema allows 1 and more, so it is set after the parse)
  const cfg = (): Config => ({
    ...ConfigSchema.parse({ protected_branches: [], watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "w", github_repo: REPO }] }),
    concurrency: 0,
  });

  const incidents = (kind: string) => readIncidents(incidentsFile()).file.incidents.filter((i) => i.kind === kind);
  const budgetNotices = () => notices.filter((n) => n.kind === "budget");
  const record = () => readBudgetFile(budgetFile(home));
  const issues = (...list: [number, string[]?][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, extra]) => ({
      number, title: `issue ${number}`, createdAt: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
      labels: [{ name: "claude-factory" }, ...(extra ?? []).map((name) => ({ name }))],
    })));
  };
  const queued = () => queue.queue().pending.map((p) => p.issue);
  const holds = (w: Watcher) => (w.status.holds ?? []).filter((h) => h.next.kind === "budget_first");
  const budgetLog = (what: "recorded" | "over") => logs.filter((l) => l.includes(`incident ${what} (budget)`));
  const findings = (detector: string) => loadFindings(findingsFile()).findings.filter((f) => f.detector === detector);
  const ctxOf = () => asApiContext({ scheduler: queue, config: cfg, notices: { record: (rows) => notices.push(...rows) }, diagLog: () => {} });

  /** Fails one run of the repository (no story) through the real scheduler and engine, then reads it back with a fresh scheduler, like a restart. */
  const failRun = async () => {
    const runner = new Scheduler({ runsDir: runsDir(), config: () => ({ ...cfg(), concurrency: 1 }) });
    runners.push(runner);
    const id = runner.submit({ kind: "run", flow: FLOW, task: "t", repo: dir, vars: { github_repo: REPO } });
    ids.push({ s: runner, id });
    await settle(runner);
    runner.close();
    queue = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    queues.push(queue);
    const summary = need(await queue.getAsync(id), "the run, read back");
    const ended = Date.parse(need(summary.finishedAt, "the end of the run"));
    return { summary, ended, briefs: await queue.briefsAsync() };
  };

  /** The manager with its own monitor made and stopped; its budget is asked only once `armed`. The monitor's own check at the start must not see the budget or the fault early. */
  const manager = async () => {
    const service = budgetService(ctxOf(), () => clock);
    const config = cfg();
    const m = new WatcherManager({
      scheduler: queue, config: () => config, runsDir: runsDir(), repo: gh.tmp, log: () => {},
      reliabilityBudget: (repo: string, signal?: AbortSignal): Promise<RepoBudget | undefined> => (armed ? service(repo, signal) : Promise.resolve(undefined)),
    } as unknown as ConstructorParameters<typeof WatcherManager>[0]);
    // The manager's monitor reads GitHub's request limit before a check (at most once a minute): say it was just read, so no `gh` starts.
    (m as unknown as { rateTried: number }).rateTried = Date.now();
    (m as unknown as { syncMonitor(c: unknown): void }).syncMonitor(config.watchers[0]);
    const own = (m as unknown as { monitor: { monitor: Monitor } }).monitor.monitor;
    const stop = async () => { own.stop(); await own.busy(); };
    stops.push(stop);
    await stop(); // its first check runs at once: let it end before the test's own calls
    rmSync(findingsFile(), { force: true }); // that check ran at the real time: the test's monitor is the first to see the fault
    const deps = (own as unknown as { d: MonitorDeps }).d;
    armed = true;
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: queue, watchers: () => [], thresholds: () => config.monitor, log: (l) => logs.push(l),
      file: findingsFile(), now: () => clock,
      detectors: [
        need(ALL_DETECTORS.find((d) => d.name === "unexplained-failure"), "step 2: unexplained-failure in ALL_DETECTORS"),
        need(ALL_DETECTORS.find((d) => d.name === "error-budget-low"), "step 5: error-budget-low in ALL_DETECTORS"),
      ],
      errorBudgets: () => deps.errorBudgets(), budgetRepos: () => deps.budgetRepos(),
      incidents: { ...deps.incidents, releaseRepo: () => undefined }, // no release workflow is read from GitHub
    });
    stops.push(async () => { mon.stop(); await mon.busy(); });
    const watcher = () => new Watcher(WatcherSchema.parse({ id: "w", github_repo: REPO, vars: { test_cmd: "test -f feature.txt" }, max_per_tick: 5, flow: oldFlowFor({}) }), {
      scheduler: queue, runsDir: runsDir(), repo: gh.tmp, log: () => {}, budget: (repo) => m.budgetFor(repo),
    });
    return { mon, watcher, budget: () => m.budgetFor(REPO) };
  };

  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY, FAKE_GH_ISSUES: process.env.FAKE_GH_ISSUES };
    home = mkdtempSync(join(tmpdir(), "budget-faults-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    gh = fakeGithub();
  });
  beforeEach(() => {
    dir = mkdtempSync(join(gh.tmp, "faults-"));
    mkdirSync(runsDir(), { recursive: true });
    for (const f of [incidentsFile(), budgetFile(home), findingsFile(), join(home, "repairs.json")]) rmSync(f, { force: true });
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    resetIssueListReads();
    clock = new Date();
    notices = [];
    logs = [];
    armed = false;
    stops = [];
  });
  afterEach(async () => {
    // A run still going when a case ends (a failed case, a timeout) is cancelled, and nothing starts any more.
    // The case waits until they have stopped, so no run writes into the next case or after gh.restore().
    for (const stop of stops.splice(0)) await stop();
    for (const { s, id } of ids.splice(0)) s.cancel(id);
    for (const q of queues.splice(0)) q.close();
    const all = runners.splice(0);
    for (const s of all) s.close();
    for (const s of all) await settle(s);
  });
  afterAll(() => {
    gh.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("a fault the monitor finds 2 hours late uses up the budget of faults found in time, puts reliability work first, is reported and recorded as an incident; 8 days later the normal order returns and both end", async () => {
    // step 1: the run fails in the engine with an error no rule explains, and a restarted scheduler reads it back
    const run = await failRun();
    expect(run.summary.status, "step 1: the run failed").toBe("failed");
    const check = run.summary.history.find((h) => h.id === "check");
    expect(check, "step 1: the check step failed").toMatchObject({ ok: false });
    expect(check?.error, "step 1: the step failed on pass_if").toMatch(/^output did not match pass_if/);
    expect(run.briefs.filter((b) => b.githubRepo === REPO && b.status === "failed"), "step 1: the restarted scheduler lists the failed run").toHaveLength(1);
    issues([3], [5, ["bug"]], [7, ["reliability"]]);

    // step 2: the monitor's first check, 2 hours after the run, finds the fault and saves both times
    const { mon, watcher } = await manager();
    clock = new Date(run.ended + 2 * HOUR);
    const t0 = clock;
    await mon.tick(true);
    expect(findings("unexplained-failure").map((f) => ({ repo: f.repo, firstSeen: f.firstSeen, evidenceAt: f.evidenceAt })), "step 2: one finding, first seen 2 hours after its evidence")
      .toEqual([{ repo: REPO, firstSeen: t0.toISOString(), evidenceAt: new Date(run.ended).toISOString() }]);

    // step 3: the Reliability numbers count the fault as found late, and no story
    const card = await reliabilityFor(ctxOf(), clock);
    const week = (id: string) => card.targets.find((t) => t.id === id)?.windows.find((w) => w.days === 7);
    expect(week("fault_found"), "step 3: the 7-day window counts one fault found late").toMatchObject({ bad: 1, counted: 1, met: false });
    expect(week("stories_unaided"), "step 3: a run without an issue is no story").toMatchObject({ counted: 0 });

    // step 4: the watcher holds the feature story, puts reliability work first, records the budget and tells the owner once.
    // The monitor's check above read the budget before it saved the finding, and that reading is kept for a while.
    clock = new Date(clock.getTime() + BUDGET_CACHE_MS + 1);
    const w = watcher();
    await w.tick();
    expect(queued(), "step 4: the bug story and the reliability story are queued, the feature story is not").toEqual(["5", "7"]);
    expect(queue.queue().pending.every((p) => p.priority), "step 4: all queued stories have priority").toBe(true);
    expect(holds(w).find((h) => h.issue === 3)?.reason, "step 4: the feature story is held for the budget").toContain("error budget is spent");
    expect(record().repos[REPO]?.targets.some((t) => t.includes("Fault found in time")), "step 4: the target of faults found in time is spent").toBe(true);
    expect(budgetNotices().map((n) => n.text.includes(REPO)), "step 4: one budget notice").toEqual([true]);

    // step 5: the monitor reads the budget through the manager, files one finding and records the budget incident itself
    await mon.tick(true);
    expect(findings("error-budget-low").map((f) => ({ fingerprint: f.fingerprint, severity: f.severity, gone: f.gone })), "step 5: one major finding for the target").toEqual([{ fingerprint: FINGERPRINT, severity: "major", gone: false }]);
    expect(incidents("budget").map((i) => i.repo), "step 5: the monitor recorded a budget incident").toEqual([REPO]);
    expect(incidents("budget")[0]?.evidence.targets?.[0], "step 5: the incident names the target").toContain("bad faults");
    expect(budgetLog("recorded"), "step 5: the monitor announced it once").toHaveLength(1);

    // step 6: nothing is told twice in the same budget period
    await w.tick();
    await mon.tick(true);
    expect(budgetNotices(), "step 6: no second notice").toHaveLength(1);
    expect(budgetLog("recorded"), "step 6: no second incident line").toHaveLength(1);
    expect(incidents("budget"), "step 6: still one budget incident").toHaveLength(1);
    expect(queued(), "step 6: the queue is unchanged").toEqual(["5", "7"]);

    // step 7: 8 days later the fault has left the 7-day window: the order is normal, the record is cleared, the finding and the incident end
    clock = new Date(t0.getTime() + 8 * DAY);
    await w.tick();
    expect(holds(w), "step 7: no hold when the budget is back").toEqual([]);
    expect(queued().map((q) => String(q)).sort((a, b) => a.localeCompare(b)), "step 7: the feature story is queued").toEqual(["3", "5", "7"]);
    expect(queue.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "step 7: the reliability story has no priority any more").toBe(false);
    expect(record().repos, "step 7: the budget record is cleared").toEqual({});
    expect(Object.keys(record().ended ?? {}), "step 7: the end is kept").toHaveLength(1);
    await mon.tick(true);
    expect(findings("error-budget-low").map((f) => f.gone), "step 7: the finding is gone").toEqual([true]);
    expect(incidents("budget")[0]?.end, "step 7: the budget incident ends").toBe(clock.toISOString());
    expect(budgetLog("over"), "step 7: the monitor announced the end once").toHaveLength(1);
  });

  it("a fault found 10 minutes after the run leaves the budget alone", async () => {
    const run = await failRun();
    expect(run.summary.status, "the run failed").toBe("failed");
    issues([3], [5, ["bug"]], [7, ["reliability"]]);
    const { mon, watcher, budget } = await manager();
    clock = new Date(run.ended + HOUR / 6);
    await mon.tick(true);
    expect(findings("unexplained-failure").map((f) => f.firstSeen), "the fault was found, so the chain ran").toEqual([clock.toISOString()]);
    const card = await reliabilityFor(ctxOf(), clock);
    expect(card.targets.find((t) => t.id === "fault_found")?.windows.find((w) => w.days === 7), "the fault counts as found in time").toMatchObject({ bad: 0, counted: 1, met: true });

    clock = new Date(clock.getTime() + BUDGET_CACHE_MS + 1); // past the reading of the monitor's check, so the finding is read
    const w = watcher();
    await w.tick();
    expect((await budget())?.readAt, "the budget was worked out after the finding was saved").toBe(clock.toISOString());
    await mon.tick(true);
    expect(queued(), "the stories are queued in the order of the queue, no one first").toEqual(["5", "3", "7"]);
    expect(queue.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "the reliability story has no priority").toBe(false);
    expect(holds(w), "no hold").toEqual([]);
    expect(record().repos, "no budget record").toEqual({});
    expect(budgetNotices(), "no notice").toEqual([]);
    expect(incidents("budget"), "no budget incident").toEqual([]);
    expect(findings("error-budget-low"), "no finding").toEqual([]);
  });
});
