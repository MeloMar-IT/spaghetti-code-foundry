// #1274: the error-budget readings, from the budget service through the manager to the monitor's finding.
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { ErrorBudgetReading } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import { incidentsFile, loadIncidents, saveIncidents } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { untilAborted, type LowTarget, type RepoBudget } from "../src/reliability/budget.js";
import { budgetFile, readBudgetFile } from "../src/reliability/budget-record.js";
import { recordDamaged, releasesFile, upFile } from "../src/reliability/record.js";
import { budgetService, sourcesDamaged } from "../src/server/budget-service.js";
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

describe("damaged records", () => {
  it.each([["releases", "monitor-releases.json"], ["days", "monitor-up.json"]] as const)("sourcesDamaged sees a damaged %s record, and not a missing one", (field, _name) => {
    const file = field === "releases" ? releasesFile(tmp) : upFile(tmp);
    expect(recordDamaged(file, field)).toBe(false); // no file: no damage
    writeFileSync(file, JSON.stringify(field === "releases" ? { version: 1, releases: [] } : { version: 1, days: {} }));
    expect(recordDamaged(file, field)).toBe(false);
    writeFileSync(file, "{ \"version\": 1, ");
    expect(recordDamaged(file, field)).toBe(true);
    writeFileSync(file, JSON.stringify({ version: 2 }));
    expect(recordDamaged(file, field)).toBe(true);
    expect(sourcesDamaged()).toBe(true);
    rmSync(file);
    expect(sourcesDamaged()).toBe(false);
  });

  it.each(["releases", "up"] as const)("a damaged %s file does not end a budget finding, in the whole chain", async (which) => {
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
    try {
      await mon.tick(true);
      expect(loadFindings(findingsFile()).findings[0]).toMatchObject({ gone: false });
      // the incident that made the finding is lost with the damaged file: the answer must not look healthy
      saveIncidents({ version: 1, incidents: [] });
      writeFileSync(which === "releases" ? releasesFile(tmp) : upFile(tmp), "not json");
      now.t = new Date(now.t.getTime() + 6 * 60_000); // past the 5 minutes the budget service keeps its records
      await mon.tick(true);
      expect(loadFindings(findingsFile()).findings[0]).toMatchObject({ gone: false });
      // with the file sound again, the same empty incidents are a fresh healthy reading
      rmSync(which === "releases" ? releasesFile(tmp) : upFile(tmp));
      now.t = new Date(now.t.getTime() + 6 * 60_000);
      await mon.tick(true);
      expect(loadFindings(findingsFile()).findings[0]).toMatchObject({ gone: true });
    } finally {
      mon.stop();
      await mon.busy();
      await stop();
    }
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
        expect(sourcesDamaged(now.t)).toBe(true);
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
