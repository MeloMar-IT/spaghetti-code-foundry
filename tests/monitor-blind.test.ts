import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Monitor } from "../src/monitor/monitor.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { blindFindings, detectAll, detectorStateLines, MONITOR_BLIND, repairBlind, stoppedMeasures, uncovered, type BlindMeasure, type BlindOptions, type StoppedMeasure } from "../src/monitor/blind.js";
import type { DetectorInput, DetectorLike } from "../src/monitor/detectors.js";
import type { FindingInput } from "../src/monitor/findings.js";
import { repairFile, resetRepairMemory, subjectHash } from "../src/monitor/repair-log.js";
import { readRepairSubjects, repairStateFile } from "../src/monitor/repair-state.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";

const MIN = 60_000;
const NOW = new Date("2026-11-22T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const opts: BlindOptions = { everyMs: 5 * MIN, logKnown: false };
const job = (over: object = {}) => ({ runId: "q1", enqueuedAt: ago(5 * 60 * MIN), kind: "run" as const, ...over });
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const ready = (over: Partial<DetectorInput> = {}) => input({ queue: { pending: [job()], active: [], concurrency: 2 } as never, lastStart: ago(90 * MIN), ...over });
const watcher = (lastTick: string | undefined, over: Record<string, unknown> = {}) => ({ cfg: WatcherSchema.parse({ id: "w1", source: "issues", github_repo: "acme/app", every: "5m", ...over }), status: { id: "w1", lastActions: [], lastTick } });
const measures = (i: DetectorInput, o = opts) => stoppedMeasures(i, o).map((m) => m.measure);
const f = (detector: string, fingerprint = detector): FindingInput => ({ detector, fingerprint, severity: "major", summary: "x", evidence: {}, about: "foundry" });

describe("stoppedMeasures: runs started", () => {
  it("is found after the limit with a ready job and a free slot, also while a restart waits", () => {
    expect(measures(ready())).toEqual(["runs-started"]);
    expect(measures(ready({ restart: { why: "new_version", since: ago(85 * MIN) } }))).toEqual(["runs-started"]);
    expect(measures(ready({ lastStart: ago(59 * MIN) }))).toEqual([]);
    expect(measures(ready({ config: ConfigSchema.parse({ monitor: { monitor_blind: { minutes: 120 } } }).monitor }))).toEqual([]);
  });

  it("is not judged without a ready job, a free slot or a known last start, or while asleep", () => {
    expect(measures(input({ lastStart: ago(90 * MIN) }))).toEqual([]);
    expect(measures(ready({ queue: { pending: [job({ waitingFor: "a" }), job({ limit: "per_day" }), job({ capped: true })], active: [], concurrency: 2 } as never }))).toEqual([]);
    expect(measures(ready({ queue: { pending: [job()], active: [{ runId: "a" }, { runId: "b" }], concurrency: 2 } as never }))).toEqual([]);
    expect(measures(ready({ lastStart: undefined }))).toEqual([]);
    expect(measures(ready({ asleep: true }))).toEqual([]);
  });

  it("uses the slot rule of the scheduler: architect runs and chores use no slot", () => {
    const active = [{ runId: "a", source: "refinement session" }, { runId: "b", source: "watcher w schedule" }];
    // both slots are still free: the ready job is stalled
    expect(measures(ready({ queue: { pending: [job()], active, concurrency: 2 } as never }))).toEqual(["runs-started"]);
    // two story runs fill the slots: not stalled
    const stories = [{ runId: "a", source: "watcher w" }, { runId: "b", source: "watcher w" }, ...active];
    expect(measures(ready({ queue: { pending: [job()], active: stories, concurrency: 2 } as never }))).toEqual([]);
  });

  it("counts from the wake-up and from the oldest ready job", () => {
    expect(measures(ready({ wokeAt: ago(10 * MIN) }))).toEqual([]);
    expect(measures(ready({ queue: { pending: [job({ enqueuedAt: ago(10 * MIN) })], active: [], concurrency: 2 } as never }))).toEqual([]);
  });
});

describe("stoppedMeasures: watcher checks and log lines", () => {
  it("watcher checks: limit is the larger of the setting and the silent limit", () => {
    expect(measures(input({ watchers: [watcher(ago(61 * MIN))] }))).toEqual(["watcher-checks"]);
    expect(measures(input({ watchers: [watcher(ago(59 * MIN))] }))).toEqual([]);
    // 5 intervals of 1 hour = 300 minutes
    expect(measures(input({ watchers: [watcher(ago(200 * MIN), { every: "1h" })] }))).toEqual([]);
    expect(measures(input({ watchers: [watcher(ago(301 * MIN), { every: "1h" })] }))).toEqual(["watcher-checks"]);
    const m = stoppedMeasures(input({ watchers: [watcher(ago(70 * MIN))] }), opts)[0]!;
    expect(m).toMatchObject({ measure: "watcher-checks", minutes: 70, limitMinutes: 60, watchers: ["w1"] });
  });

  it("watcher checks: skipped for disabled watchers, without a time, and while the data folder moves", () => {
    expect(measures(input({ watchers: [watcher(ago(90 * MIN), { enabled: false })] }))).toEqual([]);
    expect(measures(input({ watchers: [watcher(undefined)] }))).toEqual([]);
    expect(measures(input({ watchers: [watcher(ago(90 * MIN))], restart: { why: "data_folder", since: ago(80 * MIN) } }))).toEqual([]);
    expect(measures(input({ watchers: [watcher(ago(90 * MIN))], restart: { why: "new_version", since: ago(80 * MIN) } }))).toEqual(["watcher-checks"]);
  });

  it("log lines: not judged without a server log, and uses twice the interval when that is longer", () => {
    const log = [{ at: ago(90 * MIN), text: "x" }];
    expect(measures(input({ log }))).toEqual([]);
    expect(measures(input({ log }), { ...opts, logKnown: true })).toEqual(["log-lines"]);
    expect(measures(input({ log: [{ at: ago(59 * MIN), text: "x" }] }), { ...opts, logKnown: true })).toEqual([]);
    expect(measures(input({ log }), { ...opts, logKnown: true, everyMs: 60 * MIN })).toEqual([]);
    expect(measures(input({ log }), { ...opts, logKnown: true, everyMs: 40 * MIN })).toEqual(["log-lines"]);
  });

  it("log lines: an empty log is judged from the start of the monitor", () => {
    expect(measures(input(), { ...opts, logKnown: true })).toEqual([]);
    expect(measures(input(), { ...opts, logKnown: true, startedAt: ago(90 * MIN) })).toEqual(["log-lines"]);
  });
});

describe("uncovered and blindFindings", () => {
  const stopped = (measure: StoppedMeasure["measure"]): StoppedMeasure => ({ measure, since: ago(90 * MIN), minutes: 90, limitMinutes: 60 });

  it("a covering finding hides the measure, also a crashed covering detector", () => {
    expect(uncovered([stopped("runs-started")], [])).toHaveLength(1);
    expect(uncovered([stopped("runs-started")], [f("queue-stalled")])).toEqual([]);
    expect(uncovered([stopped("runs-started")], [f("restart-overdue")])).toEqual([]);
    expect(uncovered([stopped("runs-started")], [f("detector-failed", "detector-failed|queue-stalled")])).toEqual([]);
    expect(uncovered([stopped("runs-started")], [f("watcher-silent")])).toHaveLength(1);
    expect(uncovered([stopped("watcher-checks")], [f("github-limit")])).toEqual([]);
    expect(uncovered([stopped("log-lines")], [f("queue-stalled"), f("watcher-silent")])).toHaveLength(1);
  });

  it("the finding is major, about the foundry and holds no run id", () => {
    const [x] = blindFindings([{ ...stopped("watcher-checks"), watchers: ["w1"] }]);
    expect(x).toMatchObject({ detector: "monitor-blind", fingerprint: "monitor-blind|watcher-checks", severity: "major", about: "foundry", evidence: { counts: { stopped_minutes: 90, limit_minutes: 60 }, watchers: ["w1"] } });
  });
});

describe("repairBlind", () => {
  beforeEach(() => {
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
  });
  const quiet: DetectorLike = { name: "quiet", description: "d", run: () => [] };
  let tick = 0;
  const run = (i: DetectorInput, o: { again?: () => DetectorInput; log?: (l: string) => void; detectors?: DetectorLike[]; blind?: BlindOptions } = {}) => {
    const now = new Date(NOW.getTime() + ++tick * 5 * MIN);
    const detectors = o.detectors ?? [quiet];
    const blind = o.blind ?? opts;
    const lines: string[] = [];
    const first = detectAll(detectors, i, blind);
    const out = repairBlind(first, { detectors, input: i, blind, now, again: o.again ?? (() => i), log: o.log ?? ((l) => lines.push(l)) });
    return { out, lines, first };
  };
  const fps = (list: FindingInput[]) => list.map((x) => x.fingerprint);
  const failures = () => readRepairSubjects().map((s) => s.fails);

  it("does nothing when nothing is blind", () => {
    const { out, lines } = run(input());
    expect(out).toEqual([]);
    expect(lines).toEqual([]);
    expect(readRepairSubjects()).toEqual([]);
  });

  it("logs a state line per detector, runs again, and records failed while the stop persists", () => {
    const { out, lines } = run(ready());
    expect(fps(out)).toEqual(["monitor-blind|runs-started"]);
    expect(lines.filter((l) => l.startsWith("detector "))).toEqual(["detector quiet: 0 findings"]);
    expect(lines.some((l) => l.startsWith("inputs: 1 queued, 1 ready"))).toBe(true);
    expect(failures()).toEqual([1]);
  });

  it("states a failed detector", () => {
    const bad: DetectorLike = { name: "bad", description: "d", run: () => { throw new Error("boom"); } };
    const { lines } = run(ready(), { detectors: [quiet, bad] });
    expect(lines).toContain("detector bad: failed");
  });

  it("records done and gives no blind finding when the second run covers the measure or it moves", () => {
    let late = false;
    const second: DetectorLike = { name: "queue-stalled", description: "d", run: () => (late ? [f("queue-stalled")] : []) };
    const i = ready();
    const first = detectAll([second], i, opts);
    late = true;
    expect(first.blind).toHaveLength(1);
    const out = repairBlind(first, { detectors: [second], input: i, blind: opts, now: NOW, again: () => i, log: () => {} });
    expect(fps(out)).toEqual(["queue-stalled"]);
    expect(failures()).toEqual([0]);
    // the measure moved: a job started
    const moved = run(ready(), { again: () => ready({ lastStart: ago(MIN) }) });
    expect(moved.out).toEqual([]);
  });

  it("makes repair-failed at the second failure in a row, resolves it when movement resumes, and counts again from one", () => {
    expect(fps(run(ready()).out)).toEqual(["monitor-blind|runs-started"]);
    const second = fps(run(ready()).out);
    expect(second).toHaveLength(2);
    expect(second.some((x) => x.startsWith("repair-failed|"))).toBe(true);
    expect(failures()).toEqual([2]);
    // movement resumes: a healthy check closes the failures
    expect(run(input()).out).toEqual([]);
    expect(failures()).toEqual([0]);
    expect(readRepairSubjects()[0]!.done).toBeDefined();
    // a later failure starts at one
    expect(fps(run(ready()).out)).toEqual(["monitor-blind|runs-started"]);
    expect(failures()).toEqual([1]);
  });

  it("recovers each measure on its own: a measure that moves closes its failures while another stays blind", () => {
    const blind = { ...opts, logKnown: true, startedAt: ago(90 * MIN) };
    const stale = ready({ log: [{ at: ago(90 * MIN), text: "old" }] });
    const sub = (m: BlindMeasure) => readRepairSubjects().find((s) => s.subject === subjectHash(`${MONITOR_BLIND}|${m}`));
    run(stale, { blind });
    run(stale, { blind });
    expect(sub("log-lines")?.fails).toBe(2);
    expect(sub("runs-started")?.fails).toBe(2);
    // the log moves again, the job still waits
    const r = run(ready({ log: [{ at: ago(MIN), text: "new" }] }), { blind });
    expect(sub("log-lines")?.fails).toBe(0);
    expect(sub("log-lines")?.done).toBeDefined();
    expect(sub("runs-started")?.fails).toBe(3);
    expect(fps(r.out).filter((x) => x.startsWith("repair-failed|"))).toEqual([`repair-failed|${sub("runs-started")!.subject}`]);
    // a new stop of the log counts from one again
    run(stale, { blind });
    expect(sub("log-lines")?.fails).toBe(1);
  });

  it("a stopped log stays stopped although the repair writes lines", () => {
    const ring: { at: string; text: string }[] = [{ at: ago(90 * MIN), text: "old" }];
    const blind = { ...opts, logKnown: true };
    const i = input({ log: [...ring] });
    const { out } = run(i, { blind, log: (l) => ring.push({ at: NOW.toISOString(), text: l }), again: () => ({ ...i, now: NOW }) });
    expect(fps(out)).toEqual(["monitor-blind|log-lines"]);
    expect(ring.length).toBeGreaterThan(1);
  });

  it("a throwing logger or second run keeps the first findings and adds detector-failed", () => {
    const i = ready();
    for (const o of [{ log: () => { throw new Error("log gone"); } }, { again: () => { throw new Error("no input"); } }]) {
      const { out } = run(i, o);
      expect(fps(out)).toContain("monitor-blind|runs-started");
      expect(fps(out)).toContain("detector-failed|monitor-blind");
    }
  });

  it("with the real detectors, restart-overdue explains the stall of a pending restart", () => {
    const i = ready({ restart: { why: "new_version", since: ago(85 * MIN) } });
    const r = detectAll(ALL_DETECTORS, i, opts);
    expect(r.found.map((x) => x.detector)).not.toContain("queue-stalled");
    expect(r.found.map((x) => x.detector)).toContain("restart-overdue");
    expect(r.blind).toEqual([]);
    expect(detectorStateLines(ALL_DETECTORS, r.found, i).length).toBe(ALL_DETECTORS.length + 1);
  });

  it.each(["new_version", "data_folder", "settings", "health"] as const)("covers every standstill of runs-started while a restart for %s waits", (why) => {
    for (const minutes of [59, 60, 90, 150]) {
      const i = ready({ lastStart: ago((minutes + 60) * MIN), restart: { why, since: ago(minutes * MIN) } });
      const stopped = stoppedMeasures(i, opts);
      expect(stopped.map((s) => s.measure)).toEqual(minutes < 60 ? [] : ["runs-started"]);
      expect(uncovered(stopped, detectAll(ALL_DETECTORS, i, opts).found)).toEqual([]);
    }
    // a restart that began recently: the old last start does not count
    const young = ready({ lastStart: ago(150 * MIN), restart: { why, since: ago(10 * MIN) } });
    expect(stoppedMeasures(young, opts)).toEqual([]);
    expect(detectAll(ALL_DETECTORS, young, opts).found.map((x) => x.detector)).not.toContain("restart-overdue");
  });
});

describe("a Monitor check", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => {
    gh = fakeGithub();
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
  });
  afterEach(() => gh.restore());

  // A stand-in; the real Scheduler → safeRestartFor → Monitor wiring is tested in tests/queue-stall-drain.test.ts.
  const scheduler = (pending: object[], lastStart?: string) => ({
    briefs: () => [], get: () => undefined,
    queue: () => ({ pending, active: [], concurrency: 2 }) as never,
    lastStart: () => lastStart,
  });

  /** Two checks, 5 minutes apart; returns the open findings after each. */
  const twoChecks = async (over: Pick<ConstructorParameters<typeof Monitor>[1], "scheduler" | "restart" | "serverLog">) => {
    const file = join(gh.tmp, "monitor-findings.json");
    let clock = NOW;
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      watchers: () => [], thresholds: () => config, log: () => {}, file, now: () => clock, ...over,
    });
    const open = () => loadFindings(file).findings.filter((x) => !x.gone).map((x) => x.fingerprint);
    await m.tick(true);
    const first = open();
    clock = new Date(NOW.getTime() + 5 * MIN);
    await m.tick(true);
    return { first, second: open() };
  };

  it("saves restart-overdue, not monitor-blind, while the fixture's restart started 65 minutes back and its last start is 120 minutes back", async () => {
    const { first, second } = await twoChecks({ scheduler: scheduler([job()], ago(2 * 60 * MIN)), restart: () => ({ why: "new_version", since: ago(65 * MIN) }) });
    expect(first).toContain("restart-overdue");
    expect([...first, ...second].filter((x) => x.startsWith("monitor-blind|") || x.startsWith("repair-failed|"))).toEqual([]);
  });

  it("saves monitor-blind for a stopped server log, and repair-failed at the second check", async () => {
    const { first, second } = await twoChecks({ scheduler: scheduler([]), serverLog: () => [{ at: ago(120 * MIN), text: "old" }] });
    expect(first).toContain("monitor-blind|log-lines");
    expect(second.some((x) => x.startsWith("repair-failed|"))).toBe(true);
  });
});

describe("the monitor keeps running during a data-folder drain", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => (gh = fakeGithub()));
  afterEach(() => gh.restore());

  it("stopAll(true), as the drain calls it, stops the watchers but not the monitor; stopAll() stops both", async () => {
    const cfg = ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "1h" }] });
    const manager = new WatcherManager({ scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => cfg }), runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => cfg, log: () => {} });
    manager.sync();
    manager.stopAll(true);
    const status = await manager.runNow("mon");
    expect(status.lastTick).toBeDefined();
    manager.stopAll();
    await expect(manager.runNow("mon")).rejects.toThrow();
  });
});
