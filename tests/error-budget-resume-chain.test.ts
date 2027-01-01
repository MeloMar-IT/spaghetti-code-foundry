// The chain of a resumed story (#2155, postmortem #2153; the fix of #2139): a story run fails at a gate step through the real
// scheduler and engine → it is resumed through the scheduler (by a watcher rule, or by a person) and pushes its branch → a restarted
// scheduler reads it back → the evidence reader → the Reliability numbers → the budget service → the watcher's order → the monitor's
// budget finding and incident. A resume the Foundry makes itself leaves "Stories done without help" alone; a resume by a person uses it up.
// Real modules in one process, with the fake gh and claude and a bare git repository as the remote. The monitor is built here with
// the deps of the manager's own monitor; its timer is not started.
// Not covered: a resume after a real server restart, the real tools/secret-scan of the postmortem (stubbed), the postmortem and gap
// stories, and the budget coming back (see error-budget-stories-chain.test.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { parseFlow } from "../src/flow/load.js";
import type { ErrorBudgetReading } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { incidentsFile, readIncidents } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { SETTLE_MS } from "../src/monitor/slo-input.js";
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
import { writePack } from "./fixtures/policy-pack.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const REPO = "acme/app";
const PACK = "chain-observe";
const FLOW = parseFlow([
  "name: chain-story-resumed",
  "workspace: empty",
  "steps:",
  "  - id: gate",
  "    type: shell",
  "    run: 'test -f \"$FACTORY_VAR_READY_FILE\" || { echo \"the service was away\"; exit 1; }'",
  "  - id: deliver",
  "    type: shell",
  "    run: 'git clone -q \"$FAKE_GH_REMOTE\" w && cd w && git checkout -q -b \"story-$FACTORY_VAR_ISSUE\" && git commit --allow-empty -qm story && git push -q origin \"story-$FACTORY_VAR_ISSUE\"'",
  "",
].join("\n"));
const FINGERPRINT = `error-budget-low|${REPO}|stories_unaided`;

/** What the budget chain uses of the server's context: the scheduler, the config, the notices and the diagnostic log. */
type ChainContext = Pick<ApiContext, "scheduler" | "config" | "diagLog"> & { notices: { record: (rows: { kind: string; text: string }[]) => void } };

/** The only assertion on the context: the budget service and the reliability reader use no other member of ApiContext. */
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

/** Waits until the watcher's running check has ended, for at most `ms`: a check that does not end in time fails the case. */
async function waitIdle(w: Watcher, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (w.busy()) {
    if (Date.now() > deadline) throw new Error("the watcher check did not end in time");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("the error budget chain, from a resumed story to the budget", { timeout: 60_000 }, () => {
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
    ...ConfigSchema.parse({
      protected_branches: [], policy: { packs: [PACK] },
      watchers: [
        { id: "mon", source: "monitor", every: "5m" },
        { id: "w", github_repo: REPO, vars: { test_cmd: "test -f feature.txt" }, max_per_tick: 5, flow: oldFlowFor({}) },
      ],
    }),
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
  const finding = () => loadFindings(findingsFile()).findings.filter((f) => f.detector === "error-budget-low");
  const ctxOf = () => asApiContext({ scheduler: queue, config: cfg, notices: { record: (rows) => notices.push(...rows) }, diagLog: () => {} });

  /**
   * One story run through the real scheduler and engine: it fails at `gate`, then is resumed through the scheduler
   * (as a watcher's rule, or as a person), pushes its branch and succeeds. A fresh scheduler reads it back, like a restart.
   */
  const storyResumed = async (by: "rule" | "owner", issue: number) => {
    const runner = new Scheduler({ runsDir: runsDir(), config: () => ({ ...cfg(), concurrency: 1 }) });
    runners.push(runner);
    const readyFile = join(dir, "ready");
    const id = runner.submit({ kind: "run", flow: FLOW, task: "t", repo: dir, vars: { github_repo: REPO, issue: String(issue), ready_file: readyFile } });
    ids.push({ s: runner, id });
    await settle(runner);
    const first = need(runner.get(id), "the first attempt");
    expect(first.status, "step 1: the first attempt failed").toBe("failed");
    expect(first.history.find((h) => h.id === "gate")?.output, "step 1: it failed at the gate step").toContain("the service was away");
    writeFileSync(readyFile, "ready\n");
    if (by === "rule") runner.submit({ kind: "resume", runId: id, from: "gate" }, { source: "watcher w resume" });
    else runner.submit({ kind: "resume", runId: id, from: "gate", healer: "owner" }, { source: "ui resume" });
    await settle(runner);
    runner.close();
    queue = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    queues.push(queue);
    const summary: RunSummary = need(await queue.getAsync(id), "the run, read back");
    const events = readFileSync(join(summary.runDir, "evidence.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => parseEvidenceEventLine(l));
    // the facts cache reads only a settled run: the clock goes past the settle time, the test does not wait
    clock = new Date(Date.parse(need(summary.finishedAt, "the end of the run")) + SETTLE_MS + 1000);
    return { id, summary, events };
  };

  /** The manager with its own monitor made and stopped; its budget is asked only once `armed`. */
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
    // The watcher is the one the manager made with its own wiring (the budget callback included). sync() starts it, which
    // runs its first check at once; that check ends before the test starts, and the test then ticks it itself.
    (m as unknown as { sync(): void }).sync();
    const real = need((m as unknown as { running: Map<string, { watcher: Watcher }> }).running.get("w"), "the manager's watcher").watcher;
    real.stop(); // clears the timer only: the watcher still ticks when the test asks
    await waitIdle(real);
    resetIssueListReads();
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    return { mon, watcher: () => real };
  };

  const remoteBranches = (issue: number) => execFileSync("git", ["-C", gh.remote, "branch", "--list", `story-${issue}`], { encoding: "utf8" }).trim();

  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY, FAKE_GH_ISSUES: process.env.FAKE_GH_ISSUES };
    home = mkdtempSync(join(tmpdir(), "budget-resume-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    // an observe-mode pack without rules: it allows and records the decision at the push
    writePack(home, PACK, { version: 1, policy: { id: PACK, version: "1" }, mode: "observe", defaultOutcome: "allow", rules: [] });
    gh = fakeGithub(); // one remote for both cases: each case pushes its own branch (story-11, story-12)
  });
  beforeEach(() => {
    dir = mkdtempSync(join(gh.tmp, "resume-"));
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
    // (the fake remote is shared by both cases and restored in afterAll)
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

  it("a story the Foundry resumed after a failure is done without help: the budget is left alone", async () => {
    // step 1 and 2: the run failed, was resumed by a rule and delivered
    const run = await storyResumed("rule", 11);
    expect(run.summary.status, "step 2: the resumed run succeeded").toBe("succeeded");
    expect(run.summary.resumes, "step 2: one resume").toBe(1);
    expect(run.events.filter((e) => e.type === "run.resumed").map((e) => (e.type === "run.resumed" ? e.healer : undefined)), "step 2: the evidence says a rule resumed it").toEqual(["rule"]);
    const push = run.events.flatMap((e) => (e.type === "policy.decided" && e.decision.boundary === "push" ? [e.decision.outcome] : []));
    expect(push.length, "step 2: a push decision is recorded").toBeGreaterThan(0);
    expect(push.includes("deny"), "step 2: the push was not denied").toBe(false);
    expect(remoteBranches(11), "step 2: the branch is on the fake remote").toContain("story-11");
    issues([3], [5, ["bug"]], [7, ["reliability"]]);

    // step 3: the Reliability numbers count one good story
    const card = await reliabilityFor(ctxOf(), clock);
    const week = card.targets.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7);
    expect(week, "step 3: the stories_unaided window counts one good story").toMatchObject({ good: 1, bad: 0, counted: 1, met: true });

    // step 4: the order is normal, nothing is recorded or told
    const { mon, watcher } = await manager();
    const w = watcher();
    await w.tick();
    await mon.tick(true);
    expect(queued(), "step 4: the queue is in the order of the queue").toEqual(["5", "3", "7"]);
    expect(queue.queue().pending.find((p) => p.issue === "7")?.priority ?? false, "step 4: the reliability story has no priority").toBe(false);
    expect(holds(w), "step 4: no hold").toEqual([]);
    expect(record().repos, "step 4: no budget record").toEqual({});
    expect(budgetNotices(), "step 4: no notice").toEqual([]);
    expect(finding(), "step 4: no finding").toEqual([]);
    expect(incidents("budget"), "step 4: no budget incident").toEqual([]);
  });

  it("a story a person resumed needed help: the budget is used up, feature stories wait, the incident is recorded", async () => {
    const run = await storyResumed("owner", 12);
    expect(run.summary.status, "step 2: the resumed run succeeded").toBe("succeeded");
    expect(run.events.filter((e) => e.type === "run.resumed").map((e) => (e.type === "run.resumed" ? e.healer : undefined)), "step 2: the evidence says a person resumed it").toEqual(["owner"]);
    expect(remoteBranches(12), "step 2: the branch is on the fake remote").toContain("story-12");
    issues([3], [5, ["bug"]], [7, ["reliability"]]);

    const card = await reliabilityFor(ctxOf(), clock);
    const week = card.targets.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7);
    expect(week, "step 3: the stories_unaided window counts one bad story").toMatchObject({ good: 0, bad: 1, counted: 1, met: false });

    const { mon, watcher } = await manager();
    const w = watcher();
    await w.tick();
    expect(queued(), "step 4: the bug story and the reliability story are queued, the feature story is not").toEqual(["5", "7"]);
    expect(queue.queue().pending.every((p) => p.priority), "step 4: all queued stories have priority").toBe(true);
    expect(holds(w).find((h) => h.issue === 3)?.reason, "step 4: the feature story is held for the budget").toContain("error budget is spent");
    expect(record().repos[REPO]?.targets.some((t) => t.includes("Stories done without help")), "step 4: the stories target is spent").toBe(true);
    expect(budgetNotices().map((n) => n.text.includes(REPO)), "step 4: one budget notice").toEqual([true]);

    await mon.tick(true);
    expect(finding().map((f) => ({ fingerprint: f.fingerprint, severity: f.severity, gone: f.gone })), "step 5: one major finding for the stories target").toEqual([{ fingerprint: FINGERPRINT, severity: "major", gone: false }]);
    expect(incidents("budget").map((i) => i.repo), "step 5: the monitor recorded a budget incident").toEqual([REPO]);
    expect(incidents("budget")[0]?.evidence.targets?.[0], "step 5: the incident names the target").toContain("bad stories");
    expect(budgetLog("recorded"), "step 5: the monitor announced it once").toHaveLength(1);

    await w.tick();
    await mon.tick(true);
    expect(budgetNotices(), "step 6: no second notice").toHaveLength(1);
    expect(incidents("budget"), "step 6: still one budget incident").toHaveLength(1);
  });
});
