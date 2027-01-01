import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAreaLocks } from "../src/monitor/monitor.js";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import type { ActiveRun, DetectorInput, DevelopLock, LockGaps } from "../src/monitor/detectors.js";
import { episodeOf } from "../src/monitor/findings.js";
import { withoutStoryRuns, storyKey } from "../src/monitor/breaker.js";
import { developTurnHeld, developTurnLong, developTurnOf, developTurnTimeout, lockFolder, MAX_EXTERNAL_LOADS } from "../src/monitor/develop-turn.js";
import { ALL_DETECTORS, WORK_DETECTORS } from "../src/monitor/work-detectors.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;

const HOLDER = "20261001-110000-aaaa";
const timeoutOutput = (areas = "@develop", id = HOLDER) => `waiting for run ${id} (${areas})\nTIMEOUT: waiting for run ${id} (${areas})\ndevelop stayed locked for 8 hours`;

let n = 0;
const rec = (over: Partial<StepRecord> = {}): StepRecord =>
  ({ id: "wait_develop", type: "shell", visit: 1, ok: false, error: "exit 1", output: timeoutOutput(), startedAt: ago(MIN), durationMs: 1, logFile: "x", ...over }) as StepRecord;
const flowDef = { name: "issue-gitflow", defaults: {}, steps: [{ id: "wait_develop", type: "shell", run: "x", on_failure: "fail" }, { id: "fail", type: "shell", run: "x" }] } as never;
const failed = (over: Partial<RunSummary> = {}, first: Partial<StepRecord> = {}): RunSummary =>
  ({
    runId: `20261001-1000${String(++n).padStart(2, "0")}-bbbb`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: ago(10 * HOUR), finishedAt: ago(5 * MIN),
    vars: { github_repo: "acme/app", issue: String(n) }, history: [rec(first), rec({ id: "fail", output: "", error: "failed" })], totalCostUsd: 0,
    state: { next: null, steps: {}, visits: {} }, runDir: "/tmp/none", flowDef, ...over,
  }) as unknown as RunSummary;
const holder = (over: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: HOLDER, flow: "issue-gitflow", task: "t", status: "running", startedAt: ago(9 * HOUR), vars: { github_repo: "acme/app", issue: "7" }, history: [], state: { next: "test_develop", steps: {}, visits: {} }, flowDef, ...over }) as unknown as RunSummary;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const find = (over: Partial<DetectorInput> = {}) => developTurnHeld.run(input(over));

describe("developTurnTimeout", () => {
  it("returns the holder of a TIMEOUT line of wait_develop, also with CRLF line ends", () => {
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput() })).toBe(HOLDER);
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput().replace(/\n/g, "\r\n") })).toBe(HOLDER);
  });

  it("returns nothing for other steps, types, areas and outputs", () => {
    expect(developTurnTimeout({ step: "build", type: "shell", output: timeoutOutput() })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "claude", output: timeoutOutput() })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput("src/a, src/b") })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput("@release-build") })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "" })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell" })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "could not take the merge turn of develop" })).toBeUndefined();
  });

  it("is fast on a very long line", () => {
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "TIMEOUT: waiting for run " + "a".repeat(200_000) })).toBeUndefined();
  });
});

describe("develop-turn-held", () => {
  const live = (r: RunSummary = holder()): ActiveRun => ({ run: r });

  it("names a running holder by issue, flow and step, with no run id", () => {
    const f = find({ runs: [failed()], active: [live()] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "develop-turn-held", fingerprint: "develop-turn-held|acme/app", severity: "major", about: "foundry", repo: "acme/app" });
    const line = (f[0]!.evidence as { lines: string[] }).lines[0]!;
    expect(line).toContain("#7");
    expect(line).toContain("issue-gitflow");
    expect(line).toContain("test_develop");
    expect(line).toContain("still running");
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("names a holder that is a monitor repair run, which the filtered lists leave out", () => {
    // The repair story is issue 7 of acme/app: withoutStoryRuns removes it from runs and active, as Monitor.check does.
    const runsAll: RunSummary[] = [failed({ vars: { github_repo: "acme/app", issue: "3" } })];
    const activeAll: ActiveRun[] = [{ run: holder() }];
    const seen = withoutStoryRuns({ runs: runsAll, active: activeAll, watchers: [], locks: [] } as never, new Set([storyKey("acme/app", 7)]));
    expect(seen.active).toEqual([]);
    const withHolders = find({ runs: seen.runs, active: seen.active, holders: { runs: runsAll, active: activeAll } });
    expect((withHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("#7");
    expect((withHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("still running");
    const withoutHolders = find({ runs: seen.runs, active: seen.active });
    expect((withoutHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("not known");
  });

  it("keeps a five-digit issue number", () => {
    const f = find({ runs: [failed()], active: [live(holder({ vars: { github_repo: "acme/app", issue: "12345" } }))] });
    expect((f[0]!.evidence as { lines: string[] }).lines[0]).toContain("#12345");
  });

  it("says when the holder's run ended, and when it is not known", () => {
    const ended = find({ runs: [failed(), holder({ status: "failed", finishedAt: ago(HOUR) })] });
    expect((ended[0]!.evidence as { lines: string[] }).lines[0]).toContain("its run ended (failed)");
    const unknown = find({ runs: [failed()] });
    expect((unknown[0]!.evidence as { lines: string[] }).lines[0]).toContain("not known");
    expect(JSON.stringify(unknown)).not.toMatch(/20261001-/);
  });

  it("gives one finding per repository, counts issues and joins equal holder lines", () => {
    const f = find({ runs: [failed(), failed(), failed({ vars: { github_repo: "acme/other", issue: "99" } })], active: [live()] });
    expect(f.map((x) => x.fingerprint).sort()).toEqual(["develop-turn-held|acme/app", "develop-turn-held|acme/other"]);
    const app = f.find((x) => x.repo === "acme/app")!.evidence as { counts: { issues: number }; lines: string[] };
    expect(app.counts.issues).toBe(2);
    expect(app.lines).toHaveLength(1);
  });

  it("finds nothing outside the window, for a run that did not fail, without a TIMEOUT line, without an issue, or at another step", () => {
    expect(find({ runs: [failed({ finishedAt: ago(30 * HOUR) })] })).toEqual([]);
    expect(find({ runs: [failed({ status: "succeeded" })] })).toEqual([]);
    expect(find({ runs: [failed({}, { output: "could not take the merge turn of develop" })] })).toEqual([]);
    expect(find({ runs: [failed({ vars: { github_repo: "acme/app" } })] })).toEqual([]);
    expect(find({ runs: [failed({}, { id: "other" })] })).toEqual([]);
  });

  it("asks a person and is registered", () => {
    expect(developTurnHeld.repair).toBe("ask");
    expect(developTurnHeld.ask?.length).toBeGreaterThan(10);
    expect(ALL_DETECTORS).toContain(developTurnHeld);
    expect(WORK_DETECTORS).toContain(developTurnHeld);
  });
});

describe("develop-turn-long", () => {
  const HID = "20261001-090000-hold";
  const lockAt = (at: string, over: Partial<DevelopLock> = {}): DevelopLock => ({ repo: "acme_app", runId: HID, at, workspace: "default", ...over });
  const hold = (over: Partial<RunSummary> = {}): ActiveRun => ({ run: holder({ runId: HID, startedAt: ago(3 * HOUR), stepStartedAt: ago(50 * MIN), ...over }), lastWrite: ago(MIN) });
  let w = 0;
  const waiter = (issue = "3", over: Partial<RunSummary> = {}): ActiveRun => ({
    run: holder({ runId: `20261001-100000-w${++w}`, startedAt: ago(HOUR), vars: { github_repo: "acme/app", issue }, state: { next: "wait_develop", steps: {}, visits: {} }, ...over } as Partial<RunSummary>),
  });
  const long = (over: Partial<DetectorInput> = {}) =>
    developTurnLong.run(input({ developLocks: [lockAt(ago(121 * MIN))], active: [hold(), waiter()], ...over }));
  const lines = (f: { evidence: unknown }) => (f.evidence as { lines: string[] }).lines;
  const next = (step: string) => ({ state: { next: step, steps: {}, visits: {} } }) as Partial<RunSummary>;

  it("names the holder, its step and the waiter, with no run id", () => {
    const f = long();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "develop-turn-long", fingerprint: "develop-turn-long|acme/app", severity: "major", about: "foundry", repo: "acme/app" });
    const text = lines(f[0]!).join("\n");
    expect(text).toContain("#7");
    expect(text).toContain("issue-gitflow");
    expect(text).toContain("test_develop");
    expect(text).toContain("tests on the merged develop");
    expect(f[0]!.summary).toContain("2 h 1 min");
    expect(f[0]!.summary).toContain("#3");
    expect(f[0]!.summary).toContain("50 min at its step");
    expect(f[0]!.reportableAt).toBe(ago(MIN));
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("keeps the lines the same while the hold goes on, so the investigation stays", () => {
    const a = long({ active: [hold(), waiter("3")] });
    const b = long({ now: new Date(NOW.getTime() + 30 * MIN), active: [hold({ stepStartedAt: ago(20 * MIN) }), waiter("4"), waiter("5")] });
    expect(lines(b[0]!)).toEqual(lines(a[0]!));
    expect(episodeOf(b[0]!)).toBe(episodeOf(a[0]!));
    expect(b[0]!.summary).not.toBe(a[0]!.summary);
  });

  it("finds nothing at exactly 120 minutes, without a waiter, or when the waiter is the holder", () => {
    expect(long({ developLocks: [lockAt(ago(120 * MIN))] })).toEqual([]);
    expect(long({ active: [hold()] })).toEqual([]);
    expect(long({ active: [hold(next("wait_develop"))] })).toEqual([]);
  });

  it("does not count waiters of another step, repository or workspace", () => {
    expect(long({ active: [hold(), waiter("3", next("build"))] })).toEqual([]);
    expect(long({ active: [hold(), waiter("3", { vars: { github_repo: "acme/other", issue: "3" } })] })).toEqual([]);
    expect(long({ active: [hold(), waiter("3", { workspace: "team" })] })).toEqual([]);
  });

  it("treats a run without a workspace as the default workspace, on both sides", () => {
    expect(long({ active: [hold({ workspace: "default" }), waiter()] })).toHaveLength(1);
    expect(long({ active: [hold(), waiter("3", { workspace: "default" })] })).toHaveLength(1);
  });

  it("does not attribute a lock of another workspace to the holder", () => {
    expect(long({ developLocks: [lockAt(ago(200 * MIN), { workspace: "team" })] })).toEqual([]);
    const team = long({ developLocks: [lockAt(ago(200 * MIN), { workspace: "team" })], active: [hold({ workspace: "team" }), waiter("3", { workspace: "team" })] });
    expect(team).toHaveLength(1);
  });

  it("finds nothing for a holder that is not running or not active, or a lock of another folder", () => {
    expect(long({ active: [hold({ status: "waiting" }), waiter()] })).toEqual([]);
    expect(long({ active: [waiter()] })).toEqual([]);
    expect(long({ developLocks: [lockAt(ago(200 * MIN), { repo: "acme_other" })] })).toEqual([]);
  });

  it("ignores a time that does not parse or lies in the future, and stays silent when asleep or not known", () => {
    expect(long({ developLocks: [lockAt("nope")] })).toEqual([]);
    expect(long({ developLocks: [lockAt(new Date(NOW.getTime() + HOUR).toISOString())] })).toEqual([]);
    expect(long({ asleep: true })).toEqual([]);
    expect(long({ developLocks: undefined })).toEqual([]);
  });

  it("counts the hold from the latest of the lock, the start and the wake-up", () => {
    expect(long({ developLocks: [lockAt(ago(300 * MIN))], active: [hold({ startedAt: ago(100 * MIN) }), waiter()] })).toEqual([]);
    expect(long({ developLocks: [lockAt(ago(200 * MIN))], wokeAt: ago(30 * MIN) })).toEqual([]);
  });

  it("uses the oldest of two locks of the same holder", () => {
    const f = long({ developLocks: [lockAt(ago(121 * MIN)), lockAt(ago(150 * MIN))] });
    expect((f[0]!.evidence as { counts: { minutes: number } }).counts.minutes).toBe(150);
  });

  it("names a holder that withoutStoryRuns leaves out, through holders.active", () => {
    const all = [hold(), waiter()];
    const seen = withoutStoryRuns({ runs: [], active: all, watchers: [], locks: [] } as never, new Set([storyKey("acme/app", 7)]));
    expect(seen.active.map((a) => a.run.runId)).not.toContain(HID);
    expect(long({ active: seen.active, holders: { runs: [], active: all } })).toHaveLength(1);
    expect(long({ active: seen.active })).toEqual([]);
  });

  it("says the holder may hang when its logs are quiet for 30 minutes", () => {
    expect(long({ active: [{ ...hold(), lastWrite: ago(45 * MIN) }, waiter()] })[0]!.summary).toContain("may hang");
    expect(long({ active: [{ ...hold(), lastWrite: ago(5 * MIN) }, waiter()] })[0]!.summary).not.toContain("may hang");
  });

  it("gives a general sentence for a step it does not know", () => {
    const f = long({ active: [hold(next("push_main")), waiter()] });
    expect(lines(f[0]!)).toContain("Its step gives the turn up only when it ends.");
  });

  it("counts two waiters", () => {
    const f = long({ active: [hold(), waiter("3"), waiter("4")] });
    expect((f[0]!.evidence as { counts: { waiting: number } }).counts.waiting).toBe(2);
    expect(f[0]!.summary).toContain("2 other runs wait");
  });

  it("keeps the longest hold when two workspaces have a holder of the same repository", () => {
    const team: ActiveRun = { run: holder({ runId: "20261001-090000-team", startedAt: ago(5 * HOUR), workspace: "team" }) };
    const f = long({
      developLocks: [lockAt(ago(121 * MIN)), lockAt(ago(250 * MIN), { runId: "20261001-090000-team", workspace: "team" })],
      active: [hold(), waiter(), team, waiter("5", { workspace: "team" })],
    });
    expect(f).toHaveLength(1);
    expect((f[0]!.evidence as { counts: { minutes: number } }).counts.minutes).toBe(250);
  });

  it("uses the local fingerprint and no repo for runs without a repository", () => {
    const f = long({
      developLocks: [lockAt(ago(121 * MIN), { repo: "local" })],
      active: [hold({ vars: { issue: "7" } }), waiter("3", { vars: { issue: "3" } })],
    });
    expect(f).toHaveLength(1);
    expect(f[0]!.fingerprint).toBe("develop-turn-long|local");
    expect(f[0]).not.toHaveProperty("repo");
  });

  it("clears only when it could judge", () => {
    expect(developTurnLong.clears?.(input({ developLocks: [] }), "x")).toBe(true);
    expect(developTurnLong.clears?.(input({ developLocks: [], asleep: true }), "x")).toBe(false);
    expect(developTurnLong.clears?.(input(), "x")).toBe(false);
  });

  it("asks a person and is registered", () => {
    expect(developTurnLong.repair).toBe("ask");
    expect(developTurnLong.ask?.length).toBeGreaterThan(10);
    expect(ALL_DETECTORS).toContain(developTurnLong);
    expect(WORK_DETECTORS).toContain(developTurnLong);
  });
});

describe("developTurnOf and lockFolder", () => {
  const lk = (over: Partial<{ key: string; repo: string; runId: string; areas: string[]; at: string }> = {}) => ({ key: "acme_app/a.json", repo: "acme_app", runId: "r1", areas: ["@develop"], at: "2026-10-01T10:00:00Z", ...over });
  const loaded = (...ids: string[]): ActiveRun[] => ids.map((id) => ({ run: holder({ runId: id }) }));
  const turnOf = (over: Partial<Parameters<typeof developTurnOf>[0]> = {}) =>
    developTurnOf({ locks: [lk()], max: 500, gaps: { all: 0, folders: [] }, loaded: loaded("r1"), activeIds: ["r1"], loadRun: () => undefined, lastWriteOf: () => undefined, ...over });

  it("keeps only @develop locks, with their workspace", () => {
    const out = turnOf({ locks: [lk(), lk({ areas: ["src/a"] }), lk({ key: "workspaces/team/acme_app/b.json", runId: "r2" })], loaded: loaded("r1", "r2"), activeIds: ["r1", "r2"] });
    expect(out?.locks).toEqual([
      { repo: "acme_app", runId: "r1", at: "2026-10-01T10:00:00Z", workspace: "default" },
      { repo: "acme_app", runId: "r2", at: "2026-10-01T10:00:00Z", workspace: "team" },
    ]);
  });

  it("marks everything unsure, and keeps the locks it read, when the list is full, a whole list could not be read, or an active run without a lock could not be loaded", () => {
    const cut = turnOf({ locks: [lk(), lk()], max: 2 });
    expect(cut.unsure).toEqual(["*"]);
    expect(cut.locks).toHaveLength(2);
    const whole = turnOf({ gaps: { all: 1, folders: [] } });
    expect(whole.unsure).toEqual(["*"]);
    expect(whole.locks).toHaveLength(1);
    const lost = turnOf({ loaded: [], activeIds: ["w1"] });
    expect(lost.unsure).toContain("*");
    expect(lost.locks).toHaveLength(1);
  });

  it("leaves only the folder unsure when one of its lock files could not be read, and keeps the other folders", () => {
    const out = turnOf({ locks: [lk(), lk({ key: "acme_other/a.json", repo: "acme_other", runId: "r2", at: "2026-10-01T09:00:00Z" })], loaded: loaded("r1", "r2"), activeIds: ["r1", "r2"], gaps: { all: 0, folders: ["default/acme_broken"] } });
    expect(out?.unsure).toEqual(["default/acme_broken"]);
    expect(out?.locks.map((l) => l.repo)).toEqual(["acme_app", "acme_other"]);
  });

  it("leaves the folder of an active holder that could not be loaded unsure", () => {
    const out = turnOf({ loaded: [], activeIds: ["r1"] });
    expect(out?.unsure).toEqual(["default/acme_app"]);
    expect(out?.locks).toHaveLength(1);
  });

  it("loads a holder of another process once, and names it as external when it runs", () => {
    const out = turnOf({ locks: [lk({ runId: "r7" })], loaded: [], activeIds: [], loadRun: () => holder({ runId: "r7" }), lastWriteOf: () => "2026-10-01T11:59:00.000Z" });
    expect(out?.external.map((a) => a.run.runId)).toEqual(["r7"]);
    expect(out?.external[0]?.lastWrite).toBe("2026-10-01T11:59:00.000Z");
    expect(out?.unsure).toEqual([]);
  });

  it("does not name an external holder that has ended, and leaves its folder sure", () => {
    const out = turnOf({ locks: [lk({ runId: "r7" })], loaded: [], activeIds: [], loadRun: () => holder({ runId: "r7", status: "succeeded" }) });
    expect(out?.external).toEqual([]);
    expect(out?.unsure).toEqual([]);
  });

  it("keeps an external holder that cannot be read as an anonymous holder (the tool counts an unreadable run as running), and leaves the folder unsure when it loads as another run", () => {
    const thrown = turnOf({ locks: [lk({ runId: "r7" })], loaded: [], activeIds: [], loadRun: () => { throw new Error("unreadable"); } });
    expect(thrown?.unsure).toEqual([]);
    expect(thrown?.anonymous).toEqual([{ repo: "acme_app", runId: "r7", at: "2026-10-01T10:00:00Z", workspace: "default" }]);
    const other = turnOf({ locks: [lk({ runId: "r7" })], loaded: [], activeIds: [], loadRun: () => holder({ runId: "r8" }) });
    expect(other?.unsure).toEqual(["default/acme_app"]);
  });

  it("loads at most MAX_EXTERNAL_LOADS external holders per check and leaves the rest unsure", () => {
    const locks = Array.from({ length: MAX_EXTERNAL_LOADS + 1 }, (_, i) => lk({ runId: `e${i}`, key: `acme_app/e${i}.json` }));
    const out = turnOf({ locks, loaded: [], activeIds: [], loadRun: (id) => holder({ runId: id }) });
    expect(out?.external).toHaveLength(MAX_EXTERNAL_LOADS);
    expect(out?.unsure).toEqual(["default/acme_app"]);
  });

  it("counts the lock files it could not read, by folder, and not a lock that is simply gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-gaps-"));
    try {
      mkdirSync(join(dir, "acme_app"));
      writeFileSync(join(dir, "acme_app", "a.json"), JSON.stringify({ runId: "r1", runDir: "/tmp/x", areas: ["@develop"], at: "2026-10-01T10:00:00Z" }));
      writeFileSync(join(dir, "stray.txt"), "a file, not a repository folder");
      const clean: LockGaps = { all: 0, folders: [] };
      expect(readAreaLocks(dir, clean)).toHaveLength(1);
      expect(clean).toEqual({ all: 0, folders: [] });
      writeFileSync(join(dir, "acme_app", "b.json"), "{ half");
      writeFileSync(join(dir, "acme_app", "c.json"), JSON.stringify({ runId: 5 }));
      const broken: LockGaps = { all: 0, folders: [] };
      expect(readAreaLocks(dir, broken)).toHaveLength(1);
      expect(broken.folders).toEqual(["acme_app", "acme_app"]);
      expect(broken.all).toBe(0);
      const none: LockGaps = { all: 0, folders: [] };
      expect(readAreaLocks(join(dir, "missing"), none)).toEqual([]);
      expect(none).toEqual({ all: 0, folders: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the lock folder like the lock tool", () => {
    expect(lockFolder(holder({ vars: { github_repo: "acme/app" } }))).toBe("acme_app");
    expect(lockFolder(holder({ vars: {} }))).toBe("local");
    expect(lockFolder(holder({ vars: { github_repo: "a b/c" } }))).toBe("a_b_c");
  });
});

describe("develop-turn-long after a wake-up, for other folders, and for external holders", () => {
  const FP = "develop-turn-long|acme/app";
  const held = (over: Partial<DetectorInput> = {}) => input({
    developLocks: [{ repo: "acme_app", runId: "h1", at: ago(200 * MIN), workspace: "default" }],
    active: [{ run: holder({ runId: "h1", startedAt: ago(3 * HOUR), stepStartedAt: ago(50 * MIN) }), lastWrite: ago(MIN) }, { run: holder({ runId: "w1", startedAt: ago(HOUR), vars: { github_repo: "acme/app", issue: "3" }, state: { next: "wait_develop", steps: {}, visits: {} } } as Partial<RunSummary>) }],
    ...over,
  });

  it("keeps an open finding through the grace after a wake-up, and closes it only after the grace", () => {
    const wake = ago(10 * MIN);
    // The check after a sleep: the hold clock restarts at the wake-up, so the finding is not reported, and it is not closed either.
    const delayed = held({ wokeAt: wake });
    expect(developTurnLong.run(delayed)).toEqual([]);
    expect(developTurnLong.clears?.(delayed, FP)).toBe(false);
    // A normal check later in the grace, with the holder still there: still nothing is closed.
    const later = held({ now: new Date(NOW.getTime() + 30 * MIN), wokeAt: wake });
    expect(developTurnLong.clears?.(later, FP)).toBe(false);
    // Well after the grace, with the hold released: the finding is closed.
    const released = input({ now: new Date(NOW.getTime() + 200 * MIN), developLocks: [], wokeAt: wake });
    expect(developTurnLong.clears?.(released, FP)).toBe(true);
  });

  it("reports the hold before any wake-up, as before", () => {
    expect(developTurnLong.run(held())).toHaveLength(1);
  });

  it("keeps a healthy repository's hold when another folder is unsure, and closes only the sure one", () => {
    const f = developTurnLong.run(held({ developUnsure: ["default/acme_other"] }));
    expect(f.map((x) => x.fingerprint)).toEqual([FP]);
    expect(developTurnLong.clears?.(held({ developUnsure: ["default/acme_other"], developLocks: [] }), FP)).toBe(true);
    expect(developTurnLong.clears?.(held({ developUnsure: ["default/acme_other"], developLocks: [] }), "develop-turn-long|acme/other")).toBe(false);
    expect(developTurnLong.clears?.(held({ developUnsure: ["workspaces/team/acme_app"], developLocks: [] }), FP)).toBe(false);
  });

  it("names an external holder that blocks a waiter of this server", () => {
    const turn = developTurnOf({
      locks: [{ key: "acme_app/h1.json", repo: "acme_app", runId: "h1", areas: ["@develop"], at: ago(200 * MIN) }],
      max: 500, gaps: { all: 0, folders: [] }, loaded: [], activeIds: [],
      loadRun: () => holder({ runId: "h1", startedAt: ago(3 * HOUR), vars: { github_repo: "acme/app", issue: "7" } }),
      lastWriteOf: () => ago(MIN),
    });
    const w = { run: holder({ runId: "w1", startedAt: ago(HOUR), vars: { github_repo: "acme/app", issue: "3" }, state: { next: "wait_develop", steps: {}, visits: {} } } as Partial<RunSummary>) };
    const f = developTurnLong.run(input({ developLocks: turn?.locks, developUnsure: turn?.unsure, developExternal: turn?.external, active: [w] }));
    expect(f).toHaveLength(1);
    expect(f[0]!.summary).toContain("#3");
    expect((f[0]!.evidence as { lines: string[] }).lines.join("\n")).toContain("#7");
    expect(JSON.stringify(f)).not.toMatch(/h1|w1/);
  });
});
