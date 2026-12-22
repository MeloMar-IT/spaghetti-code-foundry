import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CiRed } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunBrief, type RunSummary } from "../src/engine/state.js";
import { mergeKeepingUnknown, redFixFailed, redFixWaiting, redStoryRuns } from "../src/monitor/branch-red.js";
import type { DetectorInput, FixRun } from "../src/monitor/detectors.js";
import { mergeFindings, readFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { buildStory } from "../src/monitor/story.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { liveReds, writeRed, type LiveRed, type RedFix, type RedState } from "../src/red-base.js";
import { parseFlow } from "../src/flow/load.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString();
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const FP = "red-fix-waiting|acme/app|develop";
const config = ConfigSchema.parse({}).monitor;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const base = (over: Partial<LiveRed> = {}): LiveRed => ({ repo: "acme/app", branch: "develop", commit: SHA, since: ago(20), fix: 77, ...over });
const ci = (over: Partial<CiRed> = {}): CiRed => ({ repo: "acme/app", workflow: 9, name: "CI", branch: "develop", since: ago(10), runId: 5, story: 12, ...over });
const fixRun = (over: Partial<FixRun> = {}): FixRun => ({ repo: "acme/app", issue: 77, status: "waiting", waitStep: "approve_plan", waitSince: ago(8), ...over });
const run = (over: Partial<DetectorInput> = {}) => redFixWaiting.run(input({ baseReds: [base()], fixRuns: [fixRun()], ...over }));

describe("red-fix-waiting", () => {
  it("reports a red base branch whose fix story waits, with the step and the minutes", () => {
    const f = run();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "red-fix-waiting", fingerprint: FP, severity: "major", about: "project", repo: "acme/app", evidence: { sources: ["base"], counts: { red_minutes: 20, wait_minutes: 8, sources: 1 }, steps: ["approve_plan"] } });
    for (const t of ["develop", "acme/app", "abcdef0", "#77", "approve_plan", "8 minutes"]) expect(f[0]!.summary).toContain(t);
  });

  it("reports a CI bug story that waits, with the workflow name", () => {
    const f = redFixWaiting.run(input({ ciReds: [ci({ repo: "Acme/App" })], fixRuns: [fixRun({ issue: 12 })] }));
    expect(f).toMatchObject([{ fingerprint: FP, evidence: { sources: ["ci"] } }]);
    expect(f[0]!.summary).toContain("GitHub CI workflow CI fails, and bug story #12 waits for a person at step approve_plan");
  });

  it("gives one finding for both sources, with the earlier time", () => {
    const f = run({ ciReds: [ci()], fixRuns: [fixRun(), fixRun({ issue: 12 })] });
    expect(f).toMatchObject([{ evidence: { sources: ["base", "ci"], times: [ago(20)], counts: { sources: 2 } } }]);
    expect(f[0]!.evidence.lines).toHaveLength(2);
  });

  it.each<[string, Partial<FixRun>]>([
    ["no step or time", { waitStep: undefined, waitSince: undefined }],
    ["an invalid time", { waitSince: "nope" }],
    ["a time in the future", { waitSince: ago(-5) }],
  ])("still reports with %s, without minutes", (_name, over) => {
    const [f] = run({ fixRuns: [fixRun(over)] });
    expect(f).toBeDefined();
    expect(f!.summary).not.toContain("minutes");
    expect(f!.evidence.counts).not.toHaveProperty("wait_minutes");
    expect(f!.summary.includes("at step")).toBe("waitStep" in over ? false : true);
  });

  it.each<[string, Partial<DetectorInput>]>([
    ["no red", { baseReds: [] }],
    ["no story number", { baseReds: [base({ fix: undefined })] }],
    ["no run", { fixRuns: [] }],
    ["unknown history", { fixRuns: undefined }],
    ["succeeded", { fixRuns: [fixRun({ status: "succeeded" })] }],
    ["running", { fixRuns: [fixRun({ status: "running" })] }],
    ["failed", { fixRuns: [fixRun({ status: "failed" })] }],
    ["stopped", { fixRuns: [fixRun({ status: "stopped" })] }],
    ["cancelled", { fixRuns: [fixRun({ status: "cancelled" })] }],
    ["busy", { fixRuns: [fixRun({ busy: true })] }],
    ["interrupted", { fixRuns: [fixRun({ interrupted: true })] }],
    ["unknown run", { fixRuns: [fixRun({ unknown: true })] }],
    ["another repository", { fixRuns: [fixRun({ repo: "acme/other" })] }],
    ["another issue", { fixRuns: [fixRun({ issue: 78 })] }],
  ])("is quiet: %s", (_name, over) => {
    expect(run(over)).toEqual([]);
  });

  it("is not reported by red-fix-failed", () => {
    expect(redFixFailed.run(input({ baseReds: [base()], fixRuns: [fixRun()] }))).toEqual([]);
  });

  it("has no run id, and stays short with a long step id", () => {
    const [f] = run({ fixRuns: [fixRun({ waitStep: "s".repeat(400) })] });
    expect(f!.summary.length).toBeLessThan(500);
    expect(JSON.stringify(f!.evidence)).not.toContain("runId");
  });

  it("has a story template", () => {
    const [found] = run();
    const { title, body } = buildStory({ ...found!, firstSeen: ago(5), lastSeen: ago(0), count: 1, gone: false }, { lines: [], builtinSteps: {} });
    expect(title).toBe("The fix story of a red branch waits for a person");
    for (const h of ["What happened", "Evidence", "How to see it again", "Where to look in the code"]) expect(body).toContain(`## ${h}`);
  });

  it("is kept while a red source or the run history is unknown, and ends when the branch is green", () => {
    const stored = mergeFindings([], run(), NOW).findings;
    const later = new Date(NOW.getTime() + 48 * 60 * MIN);
    for (const reds of [{ baseReds: undefined, fixRuns: [] }, { baseReds: [base()], fixRuns: undefined }, { baseReds: [base()], fixRuns: [fixRun({ unknown: true })] }]) {
      const merged = mergeKeepingUnknown(stored, [], reds, later);
      expect(merged.findings).toEqual(stored);
      expect(merged.unknown.has(FP)).toBe(true);
    }
    expect(mergeKeepingUnknown(stored, [], { baseReds: [], fixRuns: undefined }, later).findings).toMatchObject([{ gone: true }]);
  });
});

const brief = (name: string, over: Partial<RunBrief> = {}): RunBrief => ({ runId: name, dirName: name, flow: "f", status: "waiting", startedAt: ago(10), runDir: `/x/${name}`, updatedAt: ago(5), githubRepo: "Acme/App", issue: "77", ...over });
/** A complete run record, as the loader returns it: the fields a check reads, no cast. */
const runOf = (name: string, over: Partial<RunSummary> = {}): RunSummary => ({
  runId: name, flow: "f", flowDef: parseFlow("name: f\nsteps:\n  - {id: approve_plan, type: shell, run: 'true'}\n"), task: "t", vars: {}, repo: "acme/app",
  status: "waiting", runDir: join(tmpdir(), name), startedAt: ago(10), totalCostUsd: 0,
  history: [], state: { next: null, steps: {}, visits: {} },
  waiting: { stepId: "approve_plan", message: "secret-looking rendered text", since: ago(8) },
  ...over,
});
const loaded = (name: string, over: Partial<RunSummary> = {}): RunSummary => runOf(name, over);
const idle = { pending: [], active: [] };
const collect = (briefs: RunBrief[], load: (dir: string) => RunSummary | undefined = (d) => loaded(d), queue: Parameters<typeof redStoryRuns>[2] = idle) =>
  redStoryRuns({ baseReds: [base()] }, briefs, queue, load);

describe("redStoryRuns, for a waiting run", () => {
  it("gives the step and the time, and not the message", () => {
    const out = collect([brief("b")]);
    expect(out).toEqual([{ repo: "acme/app", issue: 77, status: "waiting", waitStep: "approve_plan", waitSince: ago(8) }]);
    expect(JSON.stringify(out)).not.toContain("rendered");
    expect(run({ fixRuns: out })).toHaveLength(1);
  });

  it.each<[string, (dir: string) => RunSummary | undefined]>([
    ["throws", () => { throw new Error("x"); }],
    ["gives nothing", () => undefined],
    ["gives another run", () => loaded("other")],
  ])("marks the run unknown when the load %s, and reports nothing", (_name, load) => {
    const fixRuns = collect([brief("b")], load);
    expect(fixRuns).toEqual([{ repo: "acme/app", issue: 77, status: "waiting", unknown: true }]);
    expect(run({ fixRuns })).toEqual([]);
  });

  it("loads nothing when the story is busy", () => {
    const load = vi.fn((d: string) => loaded(d));
    expect(collect([brief("b")], load, { active: [], pending: [{ runId: "b" }] })).toMatchObject([{ busy: true }]);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("red-fix-waiting, from the stored files", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (n: string) => join(dir, n);

  it("stores a finding for a saved waiting run", async () => {
    dir = mkdtempSync(join(tmpdir(), "red-fix-waiting-"));
    const runDir = join(file("runs"), "old");
    mkdirSync(runDir, { recursive: true });
    saveRun(runOf("old", { runDir, vars: { github_repo: "acme/app", issue: "77" }, waiting: { stepId: "approve_plan", message: "m", since: ago(8) } }));
    const fix: RedFix = { issue: 77, tests: ["a.B.c"], commit: SHA, label: "go" };
    const state: RedState = { branch: "develop", commit: SHA, failing: ["a.B.c"], assertions: [], since: ago(20), held: true, fix };
    writeRed(file("red-base.json"), "acme/app", "develop", state);
    const scheduler = new Scheduler({ runsDir: file("runs"), config: () => ConfigSchema.parse({}) });
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => config, log: () => {},
      file: file("findings.json"), now: () => NOW, incidents: { file: file("incidents.json"), baseReds: () => liveReds(file("red-base.json")) },
    });
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    const found = readFindings(file("findings.json")).findings.filter((f) => f.detector === "red-fix-waiting");
    expect(found).toMatchObject([{ fingerprint: FP, gone: false }]);
  });
});
