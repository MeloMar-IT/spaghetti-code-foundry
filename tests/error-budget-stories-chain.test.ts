// The chain of an error budget used up by failed stories (#1521, from postmortem #1519): a story run fails through the real
// scheduler and engine → a restarted scheduler reads it back → the budget service (reliabilityInputFor, computeReliability,
// spentTargets, settleBudget) → the watcher's order → the Reliability numbers → the WatcherManager's readings → the monitor's
// finding and its own incident check → the postmortem one hour after the start → its two gap stories (detector, chain-test),
// each once (#2037, postmortem #2035) → the budget back 8 days later.
// Real modules in one process, with the fake gh and claude. The monitor is built here with the deps of the manager's own monitor
// (budget readings, watched repositories, incident sources), so its glue is part of the chain; its timer is not started.
// Not covered: the real tools/secret-scan (stubbed) and the gap epic.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import type { ErrorBudgetReading } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { incidentsFile, readIncidents } from "../src/monitor/incidents.js";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { Monitor } from "../src/monitor/monitor.js";
import { POSTMORTEM_LABEL, postmortemTitle } from "../src/monitor/postmortem.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { WatcherManager } from "../src/queue/watchers.js";
import type { RepoBudget } from "../src/reliability/budget.js";
import { budgetFile, readBudgetFile } from "../src/reliability/budget-record.js";
import { reliabilityFor } from "../src/server/api-reliability.js";
import { budgetService } from "../src/server/budget-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;
const REPO = "acme/app";
const OTHER = "acme/other";
const FLOW = parseFlow("name: chain-story-fails\nworkspace: empty\nsteps:\n  - id: build\n    type: shell\n    run: 'echo \"the build broke\"; exit 1'\n");
const FINGERPRINT = `error-budget-low|${REPO}|stories_unaided`;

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

describe("the error budget chain, from failed stories to the budget incident", { timeout: 60_000 }, () => {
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
  const pmDir = () => join(home, "docs", "postmortems"); // the default of postmortemsDir(): deps.incidents sets none
  const pmFiles = () => (existsSync(pmDir()) ? readdirSync(pmDir()) : []);
  const postmortems = () => gh.createdBodies().filter((b) => b.labels.includes(POSTMORTEM_LABEL));
  const gapStories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));
  const queued = () => queue.queue().pending.map((p) => p.issue);
  const holds = (w: Watcher) => (w.status.holds ?? []).filter((h) => h.next.kind === "budget_first");
  const budgetLog = (what: "recorded" | "over") => logs.filter((l) => l.includes(`incident ${what} (budget)`));
  const finding = () => loadFindings(findingsFile()).findings.filter((f) => f.detector === "error-budget-low");
  const ctxOf = () => asApiContext({ scheduler: queue, config: cfg, notices: { record: (rows) => notices.push(...rows) }, diagLog: () => {} });

  /** Fails one story run through the real scheduler and engine, then reads it back with a fresh scheduler, like a restart. */
  const failStory = async (repo: string, issue: number) => {
    const runner = new Scheduler({ runsDir: runsDir(), config: () => ({ ...cfg(), concurrency: 1 }) });
    runners.push(runner);
    const id = runner.submit({ kind: "run", flow: FLOW, task: "t", repo: dir, vars: { github_repo: repo, issue: String(issue) } });
    ids.push({ s: runner, id });
    await settle(runner);
    runner.close();
    queue = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    queues.push(queue);
    clock = new Date(); // after the run ended: a story that failed later than "now" would not count yet
    return { id, summary: need(await queue.getAsync(id), "the run, read back"), briefs: await queue.briefsAsync() };
  };

  /** The manager with its own monitor made and stopped; its budget is asked only once `armed`. The monitor's own check at the start must not see the budget early. */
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
    const deps = (own as unknown as { d: MonitorDeps }).d;
    armed = true;
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: queue, watchers: () => [], thresholds: () => ({ ...config.monitor, report_to: REPO }), log: (l) => logs.push(l),
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-low"), now: () => clock,
      errorBudgets: () => deps.errorBudgets(), budgetRepos: () => deps.budgetRepos(),
      // no release workflow is read from GitHub; the postmortem's secret scan is stubbed
      incidents: { ...deps.incidents, releaseRepo: () => undefined, clean: { scan: async (text: string) => text } },
    });
    stops.push(async () => { mon.stop(); await mon.busy(); });
    const watcher = () => new Watcher(WatcherSchema.parse({ id: "w", github_repo: REPO, vars: { test_cmd: "test -f feature.txt" }, max_per_tick: 5, flow: oldFlowFor({}) }), {
      scheduler: queue, runsDir: runsDir(), repo: gh.tmp, log: () => {}, budget: (repo) => m.budgetFor(repo),
    });
    return { mon, watcher };
  };

  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY, FAKE_GH_ISSUES: process.env.FAKE_GH_ISSUES };
    home = mkdtempSync(join(tmpdir(), "budget-stories-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    gh = fakeGithub();
  });
  beforeEach(() => {
    dir = mkdtempSync(join(gh.tmp, "stories-"));
    mkdirSync(runsDir(), { recursive: true });
    for (const f of [incidentsFile(), budgetFile(home), findingsFile(), join(home, "repairs.json")]) rmSync(f, { force: true });
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    rmSync(join(home, "docs"), { recursive: true, force: true });
    writeFileSync(join(gh.tmp, "gh.log"), "");
    gh.setBugIssues([]);
    gh.setLabels([]);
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

  it("a failed story run uses up the budget of stories done without help, puts reliability work first, is reported and recorded as an incident; an hour later the postmortem and its two gap stories are filed once; 8 days later the normal order returns and both end", async () => {
    // step 1: the story run fails in the engine, and a restarted scheduler reads it back
    const run = await failStory(REPO, 11);
    expect(run.summary.status, "step 1: the story run failed").toBe("failed");
    const build = run.summary.history.find((h) => h.id === "build");
    expect(build, "step 1: the build step ran and failed with exit code 1").toMatchObject({ ok: false, exitCode: 1 });
    expect(build?.output, "step 1: the build step printed its message").toContain("the build broke");
    expect(run.briefs.filter((b) => b.githubRepo === REPO && b.issue === "11" && b.status === "failed"), "step 1: the restarted scheduler lists the failed story").toHaveLength(1);
    const t0 = clock;
    issues([3], [5, ["bug"]], [7, ["reliability"]]);

    // step 2: the Reliability numbers count the failed story as bad, and the target is not met
    const card = await reliabilityFor(ctxOf(), clock);
    const week = card.targets.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7);
    expect(week, "step 2: the 7-day window counts one bad story").toMatchObject({ bad: 1, counted: 1, met: false });

    // step 3: the watcher holds the feature story, puts reliability work first, records the budget and tells the owner once
    const { mon, watcher } = await manager();
    const w = watcher();
    await w.tick();
    expect(queued(), "step 3: the bug story and the reliability story are queued, the feature story is not").toEqual(["5", "7"]);
    expect(w.tracked.find((t) => t.issue === 7)?.priority, "step 3: the reliability story has priority").toBe(true);
    expect(queue.queue().pending.every((p) => p.priority), "step 3: all queued stories have priority").toBe(true);
    expect(holds(w).find((h) => h.issue === 3)?.reason, "step 3: the feature story is held for the budget").toContain("error budget is spent");
    const entry = record().repos[REPO];
    expect(entry?.since, "step 3: the budget record has since").toBeTruthy();
    expect(entry?.targets.some((t) => t.includes("Stories done without help")), "step 3: the stories target is spent").toBe(true);
    expect(budgetNotices().map((n) => n.text.includes(REPO)), "step 3: one budget notice").toEqual([true]);

    // step 4: the monitor reads the budget through the manager, files one finding and records the budget incident itself
    await mon.tick(true);
    expect(finding().map((f) => ({ fingerprint: f.fingerprint, severity: f.severity, gone: f.gone })), "step 4: one major finding for the stories target").toEqual([{ fingerprint: FINGERPRINT, severity: "major", gone: false }]);
    expect(incidents("budget").map((i) => i.repo), "step 4: the monitor recorded a budget incident").toEqual([REPO]);
    expect(incidents("budget")[0]?.evidence.targets?.[0], "step 4: the incident names the target").toContain("bad stories");
    expect(budgetLog("recorded"), "step 4: the monitor announced it once").toHaveLength(1);

    // step 5: nothing is told twice in the same budget period
    await w.tick();
    await mon.tick(true);
    expect(budgetNotices(), "step 5: no second notice").toHaveLength(1);
    expect(budgetLog("recorded"), "step 5: no second incident line").toHaveLength(1);
    expect(incidents("budget"), "step 5: still one budget incident").toHaveLength(1);
    expect(queued(), "step 5: the queue is unchanged").toEqual(["5", "7"]);

    // step 6: one hour after the start, while the incident is open, the postmortem is filed and its two gap stories, each once
    clock = new Date(t0.getTime() + 61 * MIN);
    await mon.tick(true);
    const inc = need(incidents("budget")[0], "step 6: the budget incident");
    expect(inc.end, "step 6: the incident is still open").toBeUndefined();
    expect(postmortems().map((p) => p.title), "step 6: one postmortem issue").toEqual([postmortemTitle(inc)]);
    expect(postmortemTitle(inc), "step 6: the title").toMatch(/: An error budget was used up$/);
    expect(pmFiles(), "step 6: one postmortem file").toHaveLength(1);
    expect(pmFiles()[0], "step 6: the file is for the budget").toContain("-budget-");
    const ref = need(inc.postmortem, "step 6: the postmortem record");
    expect(ref, "step 6: the postmortem is in the repository").toMatchObject({ repo: REPO, gapsListed: true });
    const pmIssue = need(ref.issue, "step 6: the postmortem issue number");
    const gaps = gapStories();
    expect(gaps.map((g) => g.title), "step 6: the gap stories").toEqual([gapTitle("budget", "detector"), gapTitle("budget", "chain-test")]);
    expect(gaps[0]?.body, "step 6: the detector marker").toContain(gapMarker("budget", "detector"));
    expect(gaps[1]?.body, "step 6: the chain-test marker").toContain(gapMarker("budget", "chain-test"));
    for (const g of gaps) {
      expect(g.body, "step 6: the gap names the postmortem").toContain(`#${pmIssue}`);
      expect(g.body, "step 6: no failed runs to show").not.toContain("### What failed");
    }
    const numbers = (ref.gaps ?? []).map((g) => need(g.issue, "step 6: a gap issue number"));
    expect(numbers, "step 6: both gaps are linked").toHaveLength(2);
    const edit = gh.updatedBodies().filter((u) => u.issue === pmIssue).at(-1);
    const file = readFileSync(join(pmDir(), ref.file), "utf8");
    for (const n of numbers) {
      expect(edit?.body, `step 6: the postmortem issue lists gap #${n}`).toContain(`#${n}`);
      expect(file, `step 6: the postmortem file lists gap #${n}`).toContain(`#${n}`);
    }

    // step 7: 8 days later the story has left the 7-day window: the order is normal, the record is cleared, the finding and the incident end
    clock = new Date(t0.getTime() + 8 * DAY);
    await w.tick();
    expect(holds(w), "step 7: no hold when the budget is back").toEqual([]);
    expect(queued().map((q) => String(q)).sort((a, b) => a.localeCompare(b)), "step 7: the feature story is queued").toEqual(["3", "5", "7"]);
    expect(queue.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "step 7: the reliability story has no priority any more").toBe(false);
    expect(record().repos, "step 7: the budget record is cleared").toEqual({});
    expect(Object.keys(record().ended ?? {}), "step 7: the end is kept").toHaveLength(1);
    await mon.tick(true);
    expect(finding().map((f) => f.gone), "step 7: the finding is gone").toEqual([true]);
    expect(incidents("budget")[0]?.end, "step 7: the budget incident ends").toBe(clock.toISOString());
    expect(budgetLog("over"), "step 7: the monitor announced the end once").toHaveLength(1);
    expect(postmortems(), "step 7: no second postmortem at the end").toHaveLength(1);

    // step 8: a later check makes nothing twice
    clock = new Date(clock.getTime() + 20 * MIN);
    await mon.tick(true);
    expect(gh.createdBodies(), "step 8: still 1 postmortem and 2 gap stories").toHaveLength(3);
    expect(pmFiles(), "step 8: still one postmortem file").toHaveLength(1);
    expect(incidents("budget"), "step 8: still one budget incident").toHaveLength(1);
  });

  it("a failed story run of another repository leaves the budget of acme/app alone", async () => {
    const run = await failStory(OTHER, 11);
    expect(run.summary.status, "the story run of the other repository failed").toBe("failed");
    issues([3], [5, ["bug"]], [7, ["reliability"]]);
    const card = await reliabilityFor(ctxOf(), clock);
    expect(card.targets.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7), "the run was read and counted over all repositories").toMatchObject({ bad: 1, counted: 1 });

    const { mon, watcher } = await manager();
    const w = watcher();
    await w.tick();
    await mon.tick(true);
    expect(queued(), "the stories are queued in the order of the queue, no one first").toEqual(["5", "3", "7"]);
    expect(queue.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "the reliability story has no priority").toBe(false);
    expect(holds(w), "no hold").toEqual([]);
    expect(record().repos, "no budget record").toEqual({});
    expect(budgetNotices(), "no notice").toEqual([]);
    expect(incidents("budget"), "no budget incident").toEqual([]);
    expect(finding(), "no finding").toEqual([]);
    clock = new Date(clock.getTime() + 61 * MIN);
    await mon.tick(true);
    expect(gh.createdBodies(), "no postmortem and no story").toEqual([]);
    expect(pmFiles(), "no postmortem file").toEqual([]);
  });
});
