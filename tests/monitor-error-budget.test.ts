// #1274: the error-budget readings, from the budget service through the manager to the monitor's finding.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { fixtureChain } from "./fixtures/evidence-runs.js";
import type { ErrorBudgetReading } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings, mergeFindings, saveFindings, type Finding } from "../src/monitor/findings.js";
import { incidentsFile, loadIncidents, saveIncidents } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { checkFixes, type FixOptions } from "../src/monitor/fix.js";
import { errorBudgetResolved, keptSeverity, SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { untilAborted, type BurningTarget, type LowTarget, type RepoBudget } from "../src/reliability/budget.js";
import { budgetFile, readBudgetFile } from "../src/reliability/budget-record.js";
import { recordDamaged, recordRelease, releasesFile, upFile, UpRecorder } from "../src/reliability/record.js";
import { budgetService, damagedTargets } from "../src/server/budget-service.js";
import type { ApiContext } from "../src/server/server.js";

let tmp: string;
let saved: string | undefined;
let runsDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "monitor-error-budget-"));
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = tmp;
  runsDir = join(tmp, "runs");
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const target: LowTarget = { id: "branches_green", label: "develop and main not red", counts: "minutes", used: 80, allowed: 100.8, left: 20.8, spent: false };
const answer = (over: Partial<RepoBudget> = {}): RepoBudget => ({ repo: "acme/app", active: false, targets: [], low: [target], ...over });
const config = ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "w", github_repo: "acme/app" }] });

type Deps = { errorBudgets: () => Promise<ErrorBudgetReading[]> };

/** The manager with its monitor made. The monitor's deps are private: they are read through a narrow type, as in monitor-bot-prs.test.ts. */
async function manager(next: (repo: string) => Promise<RepoBudget | undefined>, cfg: typeof config = config) {
  const m = new WatcherManager({ scheduler: new Scheduler({ runsDir, config: () => cfg }), config: () => cfg, runsDir, repo: tmp, log: () => {}, reliabilityBudget: next } as unknown as ConstructorParameters<typeof WatcherManager>[0]);
  // The manager's own monitor reads GitHub's request limit before a check (at most once a minute): say it was just read, so no `gh` starts.
  (m as unknown as { rateTried: number }).rateTried = Date.now();
  (m as unknown as { syncMonitor(cfg: unknown): void }).syncMonitor(cfg.watchers[0]);
  const mon = (m as unknown as { monitor: { monitor: Monitor } }).monitor.monitor;
  const deps = (mon as unknown as { d: Deps }).d;
  const stop = async () => { mon.stop(); await mon.busy(); };
  // The manager starts its monitor, which checks at once: let that check end, so it does not run next to the test's own calls.
  await stop();
  return { m, deps, stop };
}

describe("the budget answers kept for the monitor", () => {
  it("keeps the newest answer of a watched repository, ignores no answer, an older answer and an unwatched repository", async () => {
    const answers = new Map<string, RepoBudget | undefined>();
    const { m, deps, stop } = await manager(async (repo) => answers.get(repo.toLowerCase()));
    try {
      answers.set("acme/app", answer({ readAt: "2026-12-01T10:00:00.000Z" }));
      expect(await deps.errorBudgets()).toEqual([{ repo: "acme/app", at: "2026-12-01T10:00:00.000Z", low: [target] }]);
      answers.set("acme/app", undefined);
      expect(await m.budgetFor("acme/app")).toBeUndefined();
      expect((await deps.errorBudgets())[0]?.at).toBe("2026-12-01T10:00:00.000Z");
      // a check that finished late brings an older answer: it does not replace the newer one
      answers.set("acme/app", answer({ readAt: "2026-12-01T09:00:00.000Z", low: [] }));
      expect((await deps.errorBudgets())[0]).toMatchObject({ at: "2026-12-01T10:00:00.000Z", low: [target] });
      answers.set("acme/app", answer({ readAt: "2026-12-01T11:00:00.000Z", low: undefined }));
      expect((await deps.errorBudgets())[0]).toMatchObject({ at: "2026-12-01T11:00:00.000Z", low: [] });
      answers.set("other/repo", answer({ repo: "other/repo", readAt: "2026-12-01T11:00:00.000Z" }));
      await m.budgetFor("other/repo");
      expect((await deps.errorBudgets()).map((r) => r.repo)).toEqual(["acme/app"]);
    } finally {
      await stop();
    }
  });

  it("asks at every monitor check, and a budget that does not answer in time or throws does not hold the check", async () => {
    let calls = 0;
    const { deps, stop } = await manager(async () => { calls++; throw new Error("no answer"); });
    try {
      calls = 0;
      expect(await deps.errorBudgets()).toEqual([]);
      expect(await deps.errorBudgets()).toEqual([]);
      expect(calls).toBe(2);
    } finally {
      await stop();
    }
  });
});

describe("a stalled budget read", () => {
  it("holds a check for 30 seconds at the most, asks a stalled repository once, keeps asking the others, and gives the stalled one up after 5 minutes", async () => {
    const two = ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "a", github_repo: "acme/app" }, { id: "b", github_repo: "acme/other" }] });
    const asked: string[] = [];
    let release: (b: RepoBudget) => void = () => {};
    const stalled = new Promise<RepoBudget>((resolve) => { release = resolve; });
    let stall = false; // the monitor's own first check, made with the manager, is not stalled
    let appCalls = 0;
    const { deps, stop } = await manager((repo) => {
      asked.push(repo);
      if (repo === "acme/app" && stall && ++appCalls === 1) return stalled; // only the first request stalls
      return Promise.resolve(answer({ repo, readAt: "2026-12-01T10:00:02.000Z", low: repo === "acme/app" && stall ? [target] : [] }));
    }, two);
    asked.length = 0;
    stall = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // each check waits 30 seconds at the most, however many repositories there are, and answers with the readings it has
      const first = deps.errorBudgets();
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await first).map((r) => r.repo).sort((a, b) => a.localeCompare(b))).toEqual(["acme/app", "acme/other"]);
      const second = deps.errorBudgets();
      await vi.advanceTimersByTimeAsync(30_000);
      await second;
      expect(asked.filter((r) => r === "acme/app")).toHaveLength(1); // the stalled read is not started a second time
      expect(asked.filter((r) => r === "acme/other")).toHaveLength(2); // the others are asked at every check
      // after 5 minutes the stalled request is given up and asked again
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const third = deps.errorBudgets();
      await vi.advanceTimersByTimeAsync(1);
      const readings = await third;
      expect(asked.filter((r) => r === "acme/app")).toHaveLength(2);
      expect(readings.find((r) => r.repo === "acme/app")).toMatchObject({ at: "2026-12-01T10:00:02.000Z", low: [target] });
      // the given-up request answers at last with an older time: it does not replace the newer reading
      release(answer({ readAt: "2026-12-01T10:00:01.000Z", low: [] }));
      await vi.advanceTimersByTimeAsync(1);
      expect((await deps.errorBudgets()).find((r) => r.repo === "acme/app")).toMatchObject({ at: "2026-12-01T10:00:02.000Z", low: [target] });
    } finally {
      vi.useRealTimers();
      release(answer());
      await stop();
    }
  });
});

const ownConfig = ConfigSchema.parse({ self_update: { repo: "acme/app" }, watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "w", github_repo: "acme/app" }] });
const DAY = 24 * HOUR;
const sha = (c: string) => c.repeat(40);
const emptyScheduler = { whenIndexReady: async () => {}, briefsAsync: async () => [] };
const ctxOf = (scheduler: unknown = emptyScheduler) => ({ config: () => ownConfig, scheduler }) as unknown as ApiContext;
const redSince = (start: string) => ({ version: 1, incidents: [{ id: "i1", kind: "red-branch", repo: "acme/app", subject: "develop", key: "k", start, seenAt: start, summary: "red", evidence: {} }] }) as never;

describe("each record is judged on its own", () => {
  const sources = [
    ["release_installed", () => releasesFile(tmp), JSON.stringify({ version: 1, releases: [] }), JSON.stringify({ version: 1, releases: [{ commit: "nonsense" }] })],
    ["health_up", () => upFile(tmp), JSON.stringify({ version: 1, days: {} }), JSON.stringify({ version: 1, days: { "2026-12-01": "AA==" } })],
    ["branches_green", () => incidentsFile(), JSON.stringify({ version: 1, incidents: [] }), JSON.stringify({ version: 1, incidents: [{ kind: "red-branch" }] })],
    ["fault_found", () => findingsFile(), JSON.stringify({ findings: [] }), JSON.stringify({ findings: [{}] })],
  ] as const;

  it.each(sources)("%s: only this target is uncertain when its file is cut off, partly unusable or not readable", (id, file, sound, partly) => {
    expect(damagedTargets()).toEqual([]); // no file: no damage
    writeFileSync(file(), sound);
    expect(damagedTargets()).toEqual([]);
    // fault_found also reads the up record (#1916), so a damaged up record makes both targets uncertain
    const uncertain = id === "health_up" ? ["fault_found", "health_up"] : [id];
    for (const bad of ["{", partly]) {
      writeFileSync(file(), bad);
      expect(damagedTargets()).toEqual(uncertain);
    }
    writeFileSync(file(), sound);
    if (process.getuid?.() === 0) return; // root reads every file
    chmodSync(file(), 0);
    expect(damagedTargets()).toEqual(uncertain);
  });

  it("the writer of the minutes notes the loss before it replaces damaged data, once, and not for sound data", () => {
    new UpRecorder(upFile(tmp)).mark(new Date());
    new UpRecorder(upFile(tmp)).mark(new Date(Date.now() + 60_000));
    expect(damagedTargets()).toEqual([]);
    writeFileSync(upFile(tmp), "{");
    new UpRecorder(upFile(tmp)).mark(new Date());
    expect(recordDamaged(upFile(tmp), "days")).toBe(false); // replaced
    expect(damagedTargets()).toEqual(["fault_found", "health_up"]); // the faults are judged against the same minutes (#1916)
  });

  it("the writer of the releases notes the loss before it replaces a partly unusable file", () => {
    recordRelease(releasesFile(tmp), { main: sha("a"), now: new Date() });
    expect(damagedTargets()).toEqual([]);
    writeFileSync(releasesFile(tmp), JSON.stringify({ version: 1, releases: [{ commit: 5 }] }));
    recordRelease(releasesFile(tmp), { main: sha("b"), now: new Date() });
    expect(recordDamaged(releasesFile(tmp), "releases")).toBe(false);
    expect(damagedTargets()).toEqual(["release_installed"]);
  });

  it("the incident check notes an incident record it leaves out, before the next save drops it", () => {
    writeFileSync(incidentsFile(), JSON.stringify({ version: 1, incidents: [{ kind: "red-branch" }] }));
    saveIncidents(loadIncidents().file);
    expect(damagedTargets()).toEqual(["branches_green"]);
  });
});

describe("what a budget answer cannot judge", () => {
  const answerFor = async (scheduler?: unknown) => (await budgetService(ctxOf(scheduler))("acme/app"))!;

  it("the minutes of the server while none was counted", async () => {
    expect((await answerFor()).unknown).toEqual(["health_up"]);
    new UpRecorder(upFile(tmp)).mark(new Date(Date.now() - HOUR));
    expect((await answerFor()).unknown).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("the incidents when their file cannot be read at all: the other targets still answer, and nothing is saved", async () => {
    saveIncidents({ version: 1, incidents: [] });
    chmodSync(incidentsFile(), 0);
    recordRelease(releasesFile(tmp), { main: sha("a"), now: new Date(Date.now() - 2 * DAY) });
    const b = await answerFor();
    expect(b.unknown).toContain("branches_green");
    expect(b.low!.map((t) => t.id)).toContain("release_installed");
    expect(existsSync(budgetFile(tmp))).toBe(false);
  });

  const run = (over: Record<string, unknown> = {}) => {
    const dir = join(runsDir, "r1");
    mkdirSync(dir, { recursive: true });
    const at = new Date(Date.now() - HOUR).toISOString();
    writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: "r1", flow: "default", status: "succeeded", startedAt: at, finishedAt: at, totalCostUsd: 0, vars: { github_repo: "acme/app", issue_number: "1" }, history: [], runDir: dir, ...over }));
  };

  it("the stories while a finished run has no readable evidence", async () => {
    run();
    expect((await answerFor(new Scheduler({ runsDir, config: () => ownConfig }))).unknown).toContain("stories_unaided");
  });

  it("the stories while a run file cannot be used", async () => {
    run({ runId: undefined });
    const scheduler = new Scheduler({ runsDir, config: () => ownConfig });
    expect((await answerFor(scheduler)).unknown).toContain("stories_unaided");
    expect(scheduler.unreadableRunSince(Date.now() + HOUR)).toBe(false); // an old broken file does not count for ever
  });

  it("the stories while a run cannot be loaded", async () => {
    run();
    const real = new Scheduler({ runsDir, config: () => ownConfig });
    const lost = { whenIndexReady: async () => {}, briefsAsync: () => real.briefsAsync(), slimOf: () => undefined };
    expect((await answerFor(lost)).unknown).toContain("stories_unaided");
  });
});

describe("an uncertain target is neither over nor better", () => {
  const stored = [{ detector: "error-budget-low", fingerprint: "error-budget-low|acme/app|branches_green", repo: "acme/app", severity: "major", gone: false }] as never;
  const reading = (unknown: ErrorBudgetReading["unknown"]) => [{ repo: "acme/app", at: new Date().toISOString(), low: [], unknown }];
  const watched = new Set(["acme/app"]);

  it("ends only with a fresh reading that judged its own target", () => {
    expect(errorBudgetResolved(stored, reading(["branches_green"]), watched, new Date())).toEqual([]);
    expect(errorBudgetResolved(stored, reading(["health_up"]), watched, new Date())).toEqual(["error-budget-low|acme/app|branches_green"]);
  });

  it("does not drop from major to minor", () => {
    const minor = [{ fingerprint: "error-budget-low|acme/app|branches_green", severity: "minor" }] as never;
    expect(keptSeverity(minor, stored, reading(["branches_green"]))).toEqual([]);
    expect(keptSeverity(minor, stored, reading(undefined))).toEqual(minor);
    expect(keptSeverity(minor, [], reading(["branches_green"]))).toEqual(minor);
  });

  it("is no proof that a fix of its bug story worked while it is not seen", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const report = { repo: "acme/app", issue: 1, url: "u", at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-10T00:00:00.000Z", clockAt: "2026-12-11T00:00:00.000Z" };
    const open = { detector: "error-budget-low", fingerprint: "f", lastSeen: "2026-12-09T00:00:00.000Z", gone: false, report };
    const o = { target: "acme/app", now, waitDays: 7, worked: 30 * DAY } as never;
    expect(checkFixes([open] as never, o).events).toEqual([]);
    expect(checkFixes([{ ...open, gone: true }] as never, o).events.map((e) => e.event)).toEqual(["fixed"]);
  });
});

describe("an error-budget-burn finding is over only on a fresh reading that no longer shows it (#1520)", () => {
  const fp = "error-budget-burn|acme/app|branches_green";
  const now = new Date();
  const stored = [{ detector: "error-budget-burn", fingerprint: fp, repo: "acme/app", severity: "minor", gone: false, lastSeen: now.toISOString() }] as never;
  const watched = new Set(["acme/app"]);
  const fresh = (over: Record<string, unknown> = {}) => [{ repo: "acme/app", at: new Date().toISOString(), low: [], burning: [], ...over }] as never;
  const burning = { id: "branches_green", label: "develop and main not red", counts: "minutes", usedDay: 60, used: 60, allowed: 100.8, left: 40.8 };
  const lowNow = { id: "branches_green", label: "develop and main not red", counts: "minutes", used: 80, allowed: 100.8, left: 20.8, spent: false };

  it("stays open with no reading, a stale reading, or a reading that cannot judge the target", () => {
    expect(errorBudgetResolved(stored, undefined, watched, now)).toEqual([]);
    const stale = [{ repo: "acme/app", at: new Date(now.getTime() - 2 * DAY).toISOString(), low: [], burning: [] }] as never;
    expect(errorBudgetResolved(stored, stale, watched, now)).toEqual([]);
    expect(errorBudgetResolved(stored, fresh({ unknown: ["branches_green"] }), watched, now)).toEqual([]);
    const later = new Date(now.getTime() + 48 * HOUR);
    const held = mergeFindings(stored, [], later, new Set(errorBudgetResolved(stored, undefined, watched, later)));
    expect(held.findings[0]).toMatchObject({ gone: false, streak: 0 });
  });

  it("is over on a fresh reading that shows the target neither burning nor low", () => {
    expect(errorBudgetResolved(stored, fresh(), watched, now)).toEqual([fp]);
    expect(errorBudgetResolved(stored, fresh({ burning: [burning] }), watched, now)).toEqual([]);
    const later = new Date(now.getTime() + 48 * HOUR);
    const ended = mergeFindings(stored, [], later, new Set(errorBudgetResolved(stored, [{ repo: "acme/app", at: new Date(later.getTime() - 60_000).toISOString(), low: [], burning: [] }] as never, watched, later)));
    expect(ended.findings[0]).toMatchObject({ gone: true });
  });

  it("stays open, and its closed story is not fixed, while the target is low for good", () => {
    const at = new Date("2026-12-20T12:00:00.000Z");
    const report = { repo: "acme/app", issue: 1, url: "u", at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-10T00:00:00.000Z", clockAt: "2026-12-11T00:00:00.000Z" };
    const burnOpen = [{ detector: "error-budget-burn", fingerprint: fp, repo: "acme/app", severity: "minor", gone: false, lastSeen: "2026-12-09T00:00:00.000Z", report }] as never;
    const reading = [{ repo: "acme/app", at: new Date(at.getTime() - 60_000).toISOString(), low: [lowNow], burning: [] }] as never;
    expect(errorBudgetResolved(burnOpen, reading, watched, at)).toEqual([]);
    const merged = mergeFindings(burnOpen, [], at, new Set(errorBudgetResolved(burnOpen, reading, watched, at)));
    expect(merged.findings[0]).toMatchObject({ gone: false });
    expect(checkFixes(merged.findings, { target: "acme/app", now: at, waitDays: 7, worked: 30 * DAY } as never).events).toEqual([]);
  });

  it("is no proof that a fix of its bug story worked while it is not seen", () => {
    const at = new Date("2026-12-20T12:00:00.000Z");
    const report = { repo: "acme/app", issue: 1, url: "u", at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-10T00:00:00.000Z", clockAt: "2026-12-11T00:00:00.000Z" };
    const open = { detector: "error-budget-burn", fingerprint: fp, lastSeen: "2026-12-09T00:00:00.000Z", gone: false, report };
    const o = { target: "acme/app", now: at, waitDays: 7, worked: 30 * DAY } as never;
    expect(checkFixes([open] as never, o).events).toEqual([]);
    expect(checkFixes([{ ...open, gone: true }] as never, o).events.map((e) => e.event)).toEqual(["fixed"]);
  });
});

describe("a damaged record that the monitor put aside", () => {
  it("is no recovery at the next refresh, nor after a restart, until its lost days leave the 7-day window", async () => {
    const now = { t: new Date("2026-12-06T12:00:00.000Z") };
    const ctx = { config: () => config, scheduler: { whenIndexReady: async () => {}, briefsAsync: async () => [] } } as unknown as ApiContext;
    const start = new Date(now.t.getTime() - 140 * 60_000).toISOString();
    saveIncidents({ version: 1, incidents: [{ id: "i1", kind: "red-branch", repo: "acme/app", subject: "develop", key: "k", start, seenAt: start, summary: "red", evidence: {} }] } as never);
    const service = budgetService(ctx, () => now.t);
    const { deps, stop } = await manager(service);
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => config }), watchers: () => [{ cfg: config.watchers[1]!, status: { id: "w" } }] as never, thresholds: () => config.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-low"), now: () => now.t,
      errorBudgets: () => deps.errorBudgets(),
    });
    const first = () => loadFindings(findingsFile()).findings[0];
    try {
      await mon.tick(true);
      expect(first()).toMatchObject({ gone: false });
      // the incident file is damaged, and the monitor's incident check keeps it as .broken and starts a new, empty one
      writeFileSync(incidentsFile(), "{ \"version\": 1, \"incidents\": [");
      expect(loadIncidents().broken).toBe(true);
      saveIncidents({ version: 1, incidents: [] });
      for (let i = 0; i < 2; i++) { // the first refresh after the damage, and the next one: the file is sound now, the history is not
        now.t = new Date(now.t.getTime() + 6 * 60_000);
        await mon.tick(true);
        expect(first()).toMatchObject({ gone: false });
      }
      // a restart: the marker is a file, so it stays
      const again = await manager(service);
      try {
        expect(damagedTargets(now.t)).toContain("branches_green");
      } finally {
        await again.stop();
      }
      // the lost days leave the window: the empty history is a fresh healthy reading now
      now.t = new Date(statSync(`${incidentsFile()}.broken`).ctimeMs + 8 * 86_400_000);
      await mon.tick(true);
      expect(first()).toMatchObject({ gone: true });
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
    }
  });
});

describe("lost history, in the whole chain with the real writers", () => {
  it("keeps the finding of the lost record, also after a restart, while another target still ends, until the lost days leave the window", async () => {
    const now = { t: new Date() };
    const ago = (ms: number) => new Date(now.t.getTime() - ms);
    // a release that is not installed after 2 days, and a red branch since 5 hours: both budgets are used up
    recordRelease(releasesFile(tmp), { main: sha("a"), now: ago(2 * DAY) });
    saveIncidents(redSince(ago(5 * HOUR).toISOString()));
    const service = budgetService(ctxOf(), () => now.t);
    const open = () => loadFindings(findingsFile()).findings.map((f) => [f.fingerprint.split("|")[2], f.gone] as const).sort((a, b) => a[0]!.localeCompare(b[0]!));
    const start = async () => {
      const { deps, stop } = await manager(service, ownConfig);
      const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
        scheduler: new Scheduler({ runsDir, config: () => ownConfig }), watchers: () => [], budgetRepos: () => new Set(["acme/app"]),
        thresholds: () => ownConfig.monitor, log: () => {}, file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-low"),
        now: () => now.t, errorBudgets: () => deps.errorBudgets(),
      });
      return { mon, stop: async () => { mon.stop(); await mon.busy(); await stop(); } };
    };
    let running = await start();
    try {
      await running.mon.tick(true);
      expect(open()).toEqual([["branches_green", false], ["release_installed", false]]);

      // the releases file is damaged, and the self-update writes the next release over it
      writeFileSync(releasesFile(tmp), "{");
      recordRelease(releasesFile(tmp), { main: sha("b"), now: now.t });
      saveIncidents({ version: 1, incidents: [] }); // the branch was green again all along
      await running.stop();
      running = await start(); // a restart: no readings, no memory of the damage but the files
      now.t = new Date(now.t.getTime() + 6 * 60_000);
      await running.mon.tick(true);
      expect(open()).toEqual([["branches_green", true], ["release_installed", false]]);

      // 8 days after the loss the record is complete again: the new release, installed in time, is a healthy reading
      now.t = new Date(statSync(`${releasesFile(tmp)}.lost`).ctimeMs + 8 * DAY);
      recordRelease(releasesFile(tmp), { running: sha("b"), installedAt: now.t.toISOString(), now: now.t });
      await running.mon.tick(true);
      expect(open()).toEqual([["branches_green", true], ["release_installed", true]]);
    } finally {
      await running.stop();
    }
  });
});

describe("a budget request that is given up", () => {
  it("saves and tells nothing when it ends late, and one that is not given up does", async () => {
    const hold: { open: () => void } = { open: () => {} };
    const gate = new Promise<void>((resolve) => { hold.open = resolve; });
    const ctx = { config: () => config, scheduler: { whenIndexReady: () => gate, briefsAsync: async () => [] } } as unknown as ApiContext;
    const t0 = new Date("2026-12-06T12:00:00.000Z");
    // a red branch since 5 hours: the budget is used up, which settleBudget records
    const start = new Date(t0.getTime() - 5 * HOUR).toISOString();
    saveIncidents({ version: 1, incidents: [{ id: "i1", kind: "red-branch", repo: "acme/app", subject: "develop", key: "k", start, seenAt: start, summary: "red", evidence: {} }] } as never);
    const ctl = new AbortController();
    const given = budgetService(ctx, () => t0)("acme/app", ctl.signal);
    ctl.abort(new Error("too long"));
    expect(await given).toBeUndefined(); // it ends at once, though the read of the records is still stuck
    hold.open();
    const kept = await budgetService(ctx, () => t0)("acme/app"); // a request that is not given up, with the records read now
    expect(kept?.active).toBe(true);
    expect(readBudgetFile(budgetFile(tmp)).repos["acme/app"]?.since).toBeDefined();
  });

  it("untilAborted ends at the abort, also when the request never answers", async () => {
    const ctl = new AbortController();
    const stuck = untilAborted(new Promise<never>(() => {}), ctl.signal);
    ctl.abort(new Error("too long"));
    await expect(stuck).rejects.toThrow("too long");
    await expect(untilAborted(Promise.resolve(1), new AbortController().signal)).resolves.toBe(1);
    await expect(untilAborted(Promise.resolve(1), ctl.signal)).rejects.toThrow("too long");
  });
});

describe("a repository without an issue watcher", () => {
  it("gets no reading: the monitor judges only the repositories an issue watcher checks", async () => {
    const monitorOnly = ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "p", github_repo: "acme/app", source: "pr-feedback" }] });
    const { m, deps, stop } = await manager(async () => answer(), monitorOnly);
    try {
      await m.budgetFor("acme/app");
      expect(await deps.errorBudgets()).toEqual([]);
    } finally {
      await stop();
    }
  });
});

describe("the whole chain: records, budget service, manager, monitor", () => {
  const red = (start: string, end?: string) => ({ version: 1, incidents: [{ id: "i1", kind: "red-branch", repo: "acme/app", subject: "develop", key: "k", start, ...(end ? { end } : {}), seenAt: start, summary: "red", evidence: {} }] }) as never;

  it("reports 79% used, then used up, keeps the finding while no reading comes (also after a restart), and ends it on a fresh healthy reading", async () => {
    const now = { t: new Date("2026-12-06T12:00:00.000Z") };
    const ctx = {
      config: () => config,
      scheduler: { whenIndexReady: async () => {}, briefsAsync: async () => [] },
    } as unknown as ApiContext;
    // A red develop branch of acme/app for 2 h 20 min: 80 bad minutes of the 100.8 allowed.
    saveIncidents(red(new Date(now.t.getTime() - 140 * 60_000).toISOString()));
    const real = budgetService(ctx, () => now.t);
    let broken = false;
    const service = (repo: string) => (broken ? Promise.resolve(undefined) : real(repo));
    const watchers = [{ cfg: config.watchers[1]!, status: { id: "w" } }];
    const first = await manager(service);
    const monitorOf = (deps: Deps) => new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => config }), watchers: () => watchers as never, thresholds: () => config.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-low"), now: () => now.t,
      errorBudgets: () => deps.errorBudgets(),
    });
    const mon = monitorOf(first.deps);
    const open = () => loadFindings(findingsFile()).findings;
    const second = await manager(service); // a restart: no readings yet
    const again = monitorOf(second.deps);
    try {
      // no watcher check ran: the monitor asks the budget itself
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ fingerprint: "error-budget-low|acme/app|branches_green", severity: "minor", gone: false, repo: "acme/app" });
      expect(open()[0]!.evidence.counts).toMatchObject({ bad: 80, used_percent: 79 });

      // 3 hours later the branch is still red: the budget is used up, still one finding, now major
      now.t = new Date(now.t.getTime() + 3 * HOUR);
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ severity: "major", gone: false });

      // the incident file is damaged: it reads as empty, which must not look like a healthy repository
      writeFileSync(incidentsFile(), "{ \"version\": 1, \"incidents\": [");
      now.t = new Date(now.t.getTime() + 6 * 60_000); // past the 5 minutes the budget service keeps its records
      await mon.tick(true);
      expect(open()[0]).toMatchObject({ gone: false, severity: "major" });

      // no answer for 30 hours: the reading is too old to judge, but that is no recovery
      broken = true;
      now.t = new Date(now.t.getTime() + 30 * HOUR);
      await mon.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });
      // and a restart in this state has no reading at all: still no recovery
      await again.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });

      // the branch was repaired long ago and the budget answers again: a fresh healthy reading ends it
      broken = false;
      const long = new Date(now.t.getTime() - 20 * 24 * HOUR);
      saveIncidents(red(long.toISOString(), new Date(long.getTime() + 2 * HOUR).toISOString()));
      // The monitor's own incident check put the damaged file aside at its checks above. Its lost days leave the 7-day window 7 days later.
      const aside = statSync(`${incidentsFile()}.broken`).ctimeMs;
      now.t = new Date(Math.max(now.t.getTime() + 6 * 60_000, aside + 8 * 86_400_000)); // also past the 5 minutes the budget service keeps its records
      await mon.tick(true);
      expect(open()[0]).toMatchObject({ fingerprint: "error-budget-low|acme/app|branches_green", gone: true });
    } finally {
      await first.stop();
      await second.stop();
      mon.stop();
      again.stop();
      await mon.busy();
      await again.busy();
    }
  });
});

describe("a target one bad event from a used-up budget (#1527)", () => {
  const T0 = new Date("2026-12-06T12:00:00.000Z");
  /** `n` stored fault findings of the last hour, the first `late` of them found too late. They are over, so only the records count. */
  const seedFaults = (n: number, late: number) => {
    const seen = new Date(T0.getTime() - HOUR).toISOString();
    saveFindings(Array.from({ length: n }, (_, i) => ({
      detector: "restart-loop", fingerprint: `seed-${i}`, severity: "minor", summary: "seed", about: "foundry", repo: "acme/app", evidence: {},
      firstSeen: seen, detectableAt: i < late ? new Date(T0.getTime() - 6 * HOUR).toISOString() : seen, lastSeen: seen, count: 1, gone: true,
    })));
  };

  it("is in the budget answer for a late fault of 15, and left out when all were in time", async () => {
    seedFaults(15, 1);
    expect((await budgetService(ctxOf(), () => T0)("acme/app"))!.edge).toMatchObject([{ id: "fault_found", used: 1, allowed: 1.5 }]);
    seedFaults(15, 0);
    expect((await budgetService(ctxOf(), () => T0)("acme/app"))!.edge).toBeUndefined();
  });

  it("is kept in the reading the manager gives the monitor, and left out when there is none", async () => {
    const edge = [{ id: "fault_found" as const, label: "Fault found in time", counts: "faults" as const, used: 1, allowed: 1.5, left: 0.5 }];
    const answers = new Map<string, RepoBudget | undefined>();
    const { deps, stop } = await manager(async (repo) => answers.get(repo));
    try {
      answers.set("acme/app", answer({ readAt: "2026-12-01T10:00:00.000Z", low: [], edge }));
      expect(await deps.errorBudgets()).toEqual([{ repo: "acme/app", at: "2026-12-01T10:00:00.000Z", low: [], edge }]);
      answers.set("acme/app", answer({ readAt: "2026-12-01T11:00:00.000Z", low: [] }));
      expect((await deps.errorBudgets())[0]).toEqual({ repo: "acme/app", at: "2026-12-01T11:00:00.000Z", low: [] });
    } finally {
      await stop();
    }
  });

  it("is no proof that a fix of its bug story worked while it is not seen", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const report = { repo: "acme/app", issue: 1, url: "u", at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-10T00:00:00.000Z", clockAt: "2026-12-11T00:00:00.000Z" };
    const open = { detector: "error-budget-edge", fingerprint: "f", lastSeen: "2026-12-09T00:00:00.000Z", gone: false, report };
    const o = { target: "acme/app", now, waitDays: 7, worked: 30 * DAY } as never;
    expect(checkFixes([open] as never, o).events).toEqual([]);
    expect(checkFixes([{ ...open, gone: true }] as never, o).events.map((e) => e.event)).toEqual(["fixed"]);
  });

  it("judges stored stories only while every run can be read: no finding from the rest, and an open one stays", async () => {
    const now = { t: T0 };
    const ended = new Date(T0.getTime() - HOUR).toISOString();
    // 14 delivered stories (an allowed push in the evidence) and 1 failed one, each a stored run
    const decision = { policy: { id: "baseline", version: "1" }, boundary: "push", mode: "enforce", outcome: "allow", reasonCode: "policy.no-rule-matched", version: 1, packSha256: "a".repeat(64), inputSha256: "b".repeat(64), evaluatedAt: ended };
    for (let i = 0; i < 15; i++) {
      const runDir = join(runsDir, `story-${i}`);
      mkdirSync(runDir, { recursive: true });
      saveRun({ runId: `story-${i}`, flow: "f", task: "t", repo: tmp, runDir, workspace: join(runDir, "workspace"), vars: { github_repo: "acme/app", issue: String(i + 1) }, status: i ? "succeeded" : "failed", startedAt: ended, finishedAt: ended, history: [], visits: {} } as unknown as RunSummary);
      const { lines } = fixtureChain([{ type: "policy.decided", time: ended, decision, step: { id: "push", visit: 1, type: "shell" } }], `story-${i}`);
      writeFileSync(join(runDir, "evidence.jsonl"), lines.map((l) => `${l}\n`).join(""));
    }
    // one more stored run that cannot be read
    const broken = join(runsDir, "broken");
    const breakRun = () => { mkdirSync(broken, { recursive: true }); writeFileSync(join(broken, "run.json"), "{"); };
    const scheduler = new Scheduler({ runsDir, config: () => ownConfig });
    const real = budgetService(ctxOf(scheduler), () => now.t);
    const { deps, stop } = await manager(real, ownConfig);
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], budgetRepos: () => new Set(["acme/app"]), thresholds: () => ownConfig.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-edge"), now: () => now.t, errorBudgets: () => deps.errorBudgets(),
    });
    const open = () => loadFindings(findingsFile()).findings;
    const tick = async () => { now.t = new Date(now.t.getTime() + 6 * 60_000); await mon.tick(true); };
    try {
      breakRun();
      await tick();
      const reading = (await deps.errorBudgets())[0]!;
      expect(reading.unknown).toContain("stories_unaided");
      expect(reading.edge).toMatchObject([{ id: "stories_unaided" }]);
      expect(open()).toEqual([]);

      // the run is repaired (it is of another repository): now every run can be read
      saveRun({ runId: "broken", flow: "f", task: "t", repo: tmp, runDir: broken, workspace: join(broken, "workspace"), vars: {}, status: "failed", startedAt: ended, finishedAt: ended, history: [], visits: {} } as unknown as RunSummary);
      await tick();
      expect(open()).toMatchObject([{ fingerprint: "error-budget-edge|acme/app|stories_unaided", gone: false, count: 1 }]);

      breakRun();
      await tick();
      expect(open()).toMatchObject([{ gone: false, count: 1 }]);
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
      scheduler.close();
    }
  });

  it("finds stories that already needed help and are still running, from stored runs to one open finding (#2036)", async () => {
    const now = { t: T0 };
    const ended = new Date(T0.getTime() - HOUR).toISOString();
    const decision = { policy: { id: "baseline", version: "1" }, boundary: "push", mode: "enforce", outcome: "allow", reasonCode: "policy.no-rule-matched", version: 1, packSha256: "a".repeat(64), inputSha256: "b".repeat(64), evaluatedAt: ended };
    const store = (id: string, issue: number, status: string, finished: boolean, evidence: boolean) => {
      const runDir = join(runsDir, id);
      mkdirSync(runDir, { recursive: true });
      saveRun({ runId: id, flow: "f", task: "t", repo: tmp, runDir, workspace: join(runDir, "workspace"), vars: { github_repo: "acme/app", issue: String(issue) }, status, startedAt: ended, ...(finished ? { finishedAt: ended } : {}), history: [], visits: {} } as unknown as RunSummary);
      if (!evidence) return;
      const { lines } = fixtureChain([{ type: "policy.decided", time: ended, decision, step: { id: "push", visit: 1, type: "shell" } }], id);
      writeFileSync(join(runDir, "evidence.jsonl"), lines.map((l) => `${l}\n`).join(""));
    };
    // 9 delivered stories; issue 10 has a waiting run (the scheduler would turn a stored "running" one into failed)
    for (let i = 1; i <= 9; i++) store(`story-${i}`, i, "succeeded", true, true);
    store("ten-waiting", 10, "waiting", false, false);
    const scheduler = new Scheduler({ runsDir, config: () => ownConfig });
    const real = budgetService(ctxOf(scheduler), () => now.t);
    const { deps, stop } = await manager(real, ownConfig);
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], budgetRepos: () => new Set(["acme/app"]), thresholds: () => ownConfig.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-pending"), now: () => now.t, errorBudgets: () => deps.errorBudgets(),
    });
    const open = () => loadFindings(findingsFile()).findings;
    const tick = async () => { now.t = new Date(now.t.getTime() + 6 * 60_000); await mon.tick(true); };
    try {
      // control: the story did not need help yet
      await tick();
      expect((await deps.errorBudgets())[0]!.pending).toBeUndefined();
      expect(open()).toEqual([]);

      // an earlier run of the story failed
      store("ten-failed", 10, "failed", true, false);
      await tick();
      expect((await deps.errorBudgets())[0]!.pending).toMatchObject([{ id: "stories_unaided", pending: 1, issues: [10] }]);
      expect(open()).toMatchObject([{ fingerprint: "error-budget-pending|acme/app|stories_unaided", gone: false }]);
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
      scheduler.close();
    }
  });

  it("keeps an open pending finding while a corrupt run stays unreadable, however old it is, and clears once it is readable (#2036)", async () => {
    const now = { t: T0 };
    const ended = new Date(T0.getTime() - HOUR).toISOString();
    const decision = { policy: { id: "baseline", version: "1" }, boundary: "push", mode: "enforce", outcome: "allow", reasonCode: "policy.no-rule-matched", version: 1, packSha256: "a".repeat(64), inputSha256: "b".repeat(64), evaluatedAt: ended };
    const store = (id: string, issue: number, status: string, finished: boolean) => {
      const runDir = join(runsDir, id);
      mkdirSync(runDir, { recursive: true });
      saveRun({ runId: id, flow: "f", task: "t", repo: tmp, runDir, workspace: join(runDir, "workspace"), vars: { github_repo: "acme/app", issue: String(issue) }, status, startedAt: ended, ...(finished ? { finishedAt: ended } : {}), history: [], visits: {} } as unknown as RunSummary);
      // a finished run needs readable evidence, or it is uncertain (storiesUncertain)
      if (!finished) return;
      const { lines } = fixtureChain([{ type: "policy.decided", time: ended, decision, step: { id: "push", visit: 1, type: "shell" } }], id);
      writeFileSync(join(runDir, "evidence.jsonl"), lines.map((l) => `${l}\n`).join(""));
    };
    // 9 delivered stories, issue 10 failed and then waiting again: pending
    for (let i = 1; i <= 9; i++) store(`story-${i}`, i, "succeeded", true);
    store("ten-failed", 10, "failed", true);
    store("ten-waiting", 10, "waiting", false);
    const scheduler = new Scheduler({ runsDir, config: () => ownConfig });
    const real = budgetService(ctxOf(scheduler), () => now.t);
    const { deps, stop } = await manager(real, ownConfig);
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], budgetRepos: () => new Set(["acme/app"]), thresholds: () => ownConfig.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-pending"), now: () => now.t, errorBudgets: () => deps.errorBudgets(),
    });
    const open = () => loadFindings(findingsFile()).findings;
    const tick = async () => { now.t = new Date(now.t.getTime() + 6 * 60_000); await mon.tick(true); };
    try {
      await tick();
      expect(open()).toMatchObject([{ fingerprint: "error-budget-pending|acme/app|stories_unaided", gone: false }]);

      // a run file that cannot be read, last written 20 days before the clock moves on: it may hide a pending story
      const broken = join(runsDir, "broken-pending");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, "run.json"), "{");
      const old = (T0.getTime() - 20 * DAY) / 1000;
      utimesSync(join(broken, "run.json"), old, old);
      now.t = new Date(T0.getTime() + 8 * DAY);
      await tick();
      expect((await deps.errorBudgets())[0]!.pendingUnsure).toBe(true);
      expect(open()).toMatchObject([{ fingerprint: "error-budget-pending|acme/app|stories_unaided", gone: false }]);

      // the run is repaired: the reading is sure again, and the pending story is still pending
      saveRun({ runId: "broken-pending", flow: "f", task: "t", repo: tmp, runDir: broken, workspace: join(broken, "workspace"), vars: { github_repo: "other/repo", issue: "99" }, status: "succeeded", startedAt: ended, finishedAt: ended, history: [], visits: {} } as unknown as RunSummary);
      await tick();
      expect((await deps.errorBudgets())[0]!.pendingUnsure).toBeUndefined();
      expect(open()).toMatchObject([{ fingerprint: "error-budget-pending|acme/app|stories_unaided", gone: false }]);
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
      scheduler.close();
    }
  });

  it("runs from stored faults to one saved finding, keeps it without a reading, and ends it on a fresh healthy one", async () => {
    const now = { t: T0 };
    seedFaults(15, 1);
    const real = budgetService(ctxOf(), () => now.t);
    let broken = false;
    const service = (repo: string) => (broken ? Promise.resolve(undefined) : real(repo));
    const monitorOf = (deps: Deps) => new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => ownConfig }), watchers: () => [], budgetRepos: () => new Set(["acme/app"]),
      thresholds: () => ownConfig.monitor, log: () => {}, file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-edge"),
      now: () => now.t, errorBudgets: () => deps.errorBudgets(),
    });
    const open = () => loadFindings(findingsFile()).findings.filter((f) => f.detector === "error-budget-edge");
    const first = await manager(service, ownConfig);
    const second = await manager(service, ownConfig); // a restart: no readings yet
    const mon = monitorOf(first.deps);
    const again = monitorOf(second.deps);
    try {
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ fingerprint: "error-budget-edge|acme/app|fault_found", severity: "minor", gone: false, repo: "acme/app" });
      now.t = new Date(now.t.getTime() + 6 * 60_000);
      await mon.tick(true);
      expect(open()).toHaveLength(1);

      broken = true;
      now.t = new Date(now.t.getTime() + 7 * HOUR);
      await mon.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });
      await again.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });

      // the faults have left the 7-day window and the budget answers again
      broken = false;
      now.t = new Date(T0.getTime() + 9 * DAY);
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ gone: true });
    } finally {
      mon.stop();
      again.stop();
      await mon.busy();
      await again.busy();
      await first.stop();
      await second.stop();
    }
  });
});

describe("a target whose budget runs out as old events leave the window (#2154)", () => {
  const T0 = new Date("2026-12-06T12:00:00.000Z");
  /** `old` good stored faults found 6.5 days ago and `recent` of the last hour, the first `late` of them found too late. */
  const seedFaults = (recent: number, late: number, old: number) => {
    const seen = new Date(T0.getTime() - HOUR).toISOString();
    const oldSeen = new Date(T0.getTime() - 6.5 * DAY).toISOString();
    const make = (i: number, firstSeen: string, detectableAt: string) => ({
      detector: "restart-loop", fingerprint: `seed-${i}`, severity: "minor" as const, summary: "seed", about: "foundry" as const, repo: "acme/app", evidence: {},
      firstSeen, detectableAt, lastSeen: firstSeen, count: 1, gone: true,
    });
    saveFindings([
      ...Array.from({ length: old }, (_, i) => make(i, oldSeen, oldSeen)),
      ...Array.from({ length: recent }, (_, i) => make(old + i, seen, i < late ? new Date(T0.getTime() - 6 * HOUR).toISOString() : seen)),
    ]);
  };

  it("is in the budget answer for 11 old faults, 9 recent and 1 late, and left out when all were recent", async () => {
    seedFaults(9, 1, 11);
    expect((await budgetService(ctxOf(), () => T0)("acme/app"))!.shrink).toMatchObject([{ id: "fault_found", used: 1, allowed: 2, usedNext: 1, leaving: 11 }]);
    seedFaults(20, 1, 0);
    expect((await budgetService(ctxOf(), () => T0)("acme/app"))!.shrink).toBeUndefined();
  });

  it("is kept in the reading the manager gives the monitor, and left out when there is none", async () => {
    const shrink = [{ id: "fault_found" as const, label: "Fault found in time", counts: "faults" as const, used: 1, allowed: 2, left: 1, usedNext: 1, allowedNext: 0.9, leaving: 11 }];
    const answers = new Map<string, RepoBudget | undefined>();
    const { deps, stop } = await manager(async (repo) => answers.get(repo));
    try {
      answers.set("acme/app", answer({ readAt: "2026-12-01T10:00:00.000Z", low: [], shrink }));
      expect(await deps.errorBudgets()).toEqual([{ repo: "acme/app", at: "2026-12-01T10:00:00.000Z", low: [], shrink }]);
      answers.set("acme/app", answer({ readAt: "2026-12-01T11:00:00.000Z", low: [] }));
      expect((await deps.errorBudgets())[0]).toEqual({ repo: "acme/app", at: "2026-12-01T11:00:00.000Z", low: [] });
    } finally {
      await stop();
    }
  });

  it("is no proof that a fix of its bug story worked while it is not seen", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const report = { repo: "acme/app", issue: 1, url: "u", at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-10T00:00:00.000Z", clockAt: "2026-12-11T00:00:00.000Z" };
    const open: Finding = { detector: "error-budget-shrink", fingerprint: "f", severity: "minor", summary: "s", about: "foundry", repo: "acme/app", evidence: {}, firstSeen: "2026-12-09T00:00:00.000Z", lastSeen: "2026-12-09T00:00:00.000Z", count: 1, gone: false, report };
    const o: FixOptions = { target: "acme/app", now, waitDays: 7, worked: 30 * DAY };
    expect(checkFixes([open], o).events).toEqual([]);
    expect(checkFixes([{ ...open, gone: true }], o).events.map((e) => e.event)).toEqual(["fixed"]);
  });

  it("runs from stored faults to one saved finding, keeps it without a reading, and ends it on a fresh healthy one", async () => {
    const now = { t: T0 };
    seedFaults(9, 1, 11);
    const real = budgetService(ctxOf(), () => now.t);
    let broken = false;
    const service = (repo: string) => (broken ? Promise.resolve(undefined) : real(repo));
    const monitorOf = (deps: Deps) => new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => ownConfig }), watchers: () => [], budgetRepos: () => new Set(["acme/app"]),
      thresholds: () => ownConfig.monitor, log: () => {}, file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name === "error-budget-shrink"),
      now: () => now.t, errorBudgets: () => deps.errorBudgets(),
    });
    const open = () => loadFindings(findingsFile()).findings.filter((f) => f.detector === "error-budget-shrink");
    const first = await manager(service, ownConfig);
    const second = await manager(service, ownConfig); // a restart: no readings yet
    const mon = monitorOf(first.deps);
    const again = monitorOf(second.deps);
    try {
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ fingerprint: "error-budget-shrink|acme/app|fault_found", severity: "minor", gone: false, repo: "acme/app" });
      now.t = new Date(now.t.getTime() + 6 * 60_000);
      await mon.tick(true);
      expect(open()).toHaveLength(1);

      broken = true;
      now.t = new Date(now.t.getTime() + 7 * HOUR);
      await mon.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });
      await again.tick(true);
      expect(open()[0]).toMatchObject({ gone: false });

      // every fault has left the 7-day window and the budget answers again
      broken = false;
      now.t = new Date(T0.getTime() + 9 * DAY);
      await mon.tick(true);
      expect(open()).toHaveLength(1);
      expect(open()[0]).toMatchObject({ gone: true });
    } finally {
      mon.stop();
      again.stop();
      await mon.busy();
      await again.busy();
      await first.stop();
      await second.stop();
    }
  });
});

describe("a target that burns its budget fast", () => {
  const burnTarget: BurningTarget = { id: "branches_green", label: "develop and main not red", counts: "minutes", usedDay: 60, used: 60, allowed: 100.8, left: 40.8 };

  it("is in the budget answer for a branch that turned red 2 hours ago, and not for a repository without incidents", async () => {
    saveIncidents(redSince(new Date(Date.now() - 2 * HOUR).toISOString()));
    const b = (await budgetService(ctxOf())("acme/app"))!;
    expect(b.burning?.[0]).toMatchObject({ id: "branches_green" });
    expect(b.burning?.[0]?.usedDay).toBeGreaterThanOrEqual(59);
    expect(b.low).toBeUndefined();
    saveIncidents({ version: 1, incidents: [] });
    expect((await budgetService(ctxOf())("acme/app"))!.burning).toBeUndefined();
  });

  it("is kept in the reading the manager gives the monitor, and left out when there is none", async () => {
    const answers = new Map<string, RepoBudget | undefined>();
    const { deps, stop } = await manager(async (repo) => answers.get(repo));
    try {
      answers.set("acme/app", answer({ readAt: "2026-12-01T10:00:00.000Z", low: [], burning: [burnTarget] }));
      expect(await deps.errorBudgets()).toEqual([{ repo: "acme/app", at: "2026-12-01T10:00:00.000Z", low: [], burning: [burnTarget] }]);
      answers.set("acme/app", answer({ readAt: "2026-12-01T11:00:00.000Z", low: [] }));
      expect((await deps.errorBudgets())[0]).toEqual({ repo: "acme/app", at: "2026-12-01T11:00:00.000Z", low: [] });
    } finally {
      await stop();
    }
  });

  it("gives a burn finding, then a low finding and no new burn sighting, then nothing for a healthy reading", async () => {
    const now = { t: new Date("2026-12-06T12:00:00.000Z") };
    const ctx = { config: () => config, scheduler: { whenIndexReady: async () => {}, briefsAsync: async () => [] } } as unknown as ApiContext;
    saveIncidents(redSince(new Date(now.t.getTime() - 2 * HOUR).toISOString()));
    const service = budgetService(ctx, () => now.t);
    const { deps, stop } = await manager((repo) => service(repo));
    const mon = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => config }), watchers: () => [{ cfg: config.watchers[1]!, status: { id: "w" } }] as never, thresholds: () => config.monitor, log: () => {},
      file: findingsFile(), detectors: SLO_DETECTORS.filter((d) => d.name.startsWith("error-budget-")), now: () => now.t,
      errorBudgets: () => deps.errorBudgets(),
    });
    const open = (name: string) => loadFindings(findingsFile()).findings.filter((f) => f.detector === name);
    try {
      await mon.tick(true);
      expect(open("error-budget-burn")).toHaveLength(1);
      expect(open("error-budget-burn")[0]).toMatchObject({ fingerprint: "error-budget-burn|acme/app|branches_green", severity: "minor", gone: false });
      expect(open("error-budget-low")).toEqual([]);
      const seen = open("error-budget-burn")[0]!.count;

      // 30 minutes later the branch is still red: 150 bad minutes, more than 75% used
      now.t = new Date(now.t.getTime() + 30 * 60_000);
      await mon.tick(true);
      expect(open("error-budget-low")).toHaveLength(1);
      expect(open("error-budget-burn")[0]!.count).toBe(seen);

      // the incident ended long ago: a fresh healthy reading reports nothing new
      const long = new Date(now.t.getTime() - 20 * 24 * HOUR);
      saveIncidents({ version: 1, incidents: [{ id: "i1", kind: "red-branch", repo: "acme/app", subject: "develop", key: "k", start: long.toISOString(), end: new Date(long.getTime() + 2 * HOUR).toISOString(), seenAt: long.toISOString(), summary: "red", evidence: {} }] } as never);
      now.t = new Date(now.t.getTime() + 6 * 60_000);
      const lowCount = open("error-budget-low")[0]!.count;
      await mon.tick(true);
      const fresh = (await deps.errorBudgets())[0]!;
      expect(fresh.low).toEqual([]);
      expect(fresh.burning).toBeUndefined();
      expect(open("error-budget-burn")[0]!.count).toBe(seen);
      expect(open("error-budget-low")[0]!.count).toBe(lowCount);
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
    }
  });
});
