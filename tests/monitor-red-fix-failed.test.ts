import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ciReds as readCiReds, type CiRed } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunBrief, type RunSummary } from "../src/engine/state.js";
import { mergeKeepingUnknown, redFixFailed, redStoryRuns } from "../src/monitor/branch-red.js";
import type { DetectorInput, FixRun } from "../src/monitor/detectors.js";
import { mergeFindings, readFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { buildStory } from "../src/monitor/story.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { liveReds, writeRed, type LiveRed, type RedState } from "../src/red-base.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString();
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const FP = "red-fix-failed|acme/app|develop";
const config = ConfigSchema.parse({}).monitor;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const base = (over: Partial<LiveRed> = {}): LiveRed => ({ repo: "acme/app", branch: "develop", commit: SHA, since: ago(20), fix: 77, ...over });
const ci = (over: Partial<CiRed> = {}): CiRed => ({ repo: "acme/app", workflow: 9, name: "CI", branch: "develop", since: ago(10), runId: 5, story: 12, ...over });
const fixRun = (over: Partial<FixRun> = {}): FixRun => ({ repo: "acme/app", issue: 77, status: "failed", finishedAt: ago(5), step: "implement", error: "boom", ...over });
const run = (over: Partial<DetectorInput> = {}) => redFixFailed.run(input({ baseReds: [base()], fixRuns: [fixRun()], ...over }));

describe("red-fix-failed", () => {
  it("reports a red base branch whose fix story failed, with the story, step and error", () => {
    const f = run();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "red-fix-failed", fingerprint: FP, severity: "major", about: "project", repo: "acme/app", evidence: { sources: ["base"], counts: { sources: 1, red_minutes: 20 }, steps: ["implement"] } });
    for (const t of ["develop", "acme/app", "abcdef0", "#77", "implement", "boom"]) expect(f[0]!.summary).toContain(t);
  });

  it("reports a CI bug story that failed, with the workflow name", () => {
    const f = redFixFailed.run(input({ ciReds: [ci({ repo: "Acme/App" })], fixRuns: [fixRun({ issue: 12 })] }));
    expect(f).toMatchObject([{ fingerprint: FP, evidence: { sources: ["ci"] } }]);
    expect(f[0]!.summary).toContain("GitHub CI workflow CI fails, and bug story #12 failed at step implement");
  });

  it("gives one finding for both sources, with the earlier time", () => {
    const f = run({ ciReds: [ci()], fixRuns: [fixRun(), fixRun({ issue: 12 })] });
    expect(f).toMatchObject([{ evidence: { sources: ["base", "ci"], times: [ago(20)], counts: { sources: 2 } } }]);
    expect(f[0]!.evidence.lines).toHaveLength(2);
  });

  it.each<[string, Partial<DetectorInput>]>([
    ["no red", { baseReds: [] }],
    ["no story number", { baseReds: [base({ fix: undefined })] }],
    ["no run", { fixRuns: [] }],
    ["unknown history", { fixRuns: undefined }],
    ["succeeded", { fixRuns: [fixRun({ status: "succeeded" })] }],
    ["running", { fixRuns: [fixRun({ status: "running" })] }],
    ["stopped", { fixRuns: [fixRun({ status: "stopped" })] }],
    ["cancelled", { fixRuns: [fixRun({ status: "cancelled" })] }],
    ["interrupted", { fixRuns: [fixRun({ interrupted: true })] }],
    ["busy", { fixRuns: [fixRun({ busy: true })] }],
    ["no end", { fixRuns: [fixRun({ finishedAt: undefined })] }],
    ["invalid end", { fixRuns: [fixRun({ finishedAt: "nope" })] }],
    ["ended before red", { fixRuns: [fixRun({ finishedAt: ago(21) })] }],
    ["ends in the future", { fixRuns: [fixRun({ finishedAt: ago(-1) })] }],
    ["another repository", { fixRuns: [fixRun({ repo: "acme/other" })] }],
    ["another issue", { fixRuns: [fixRun({ issue: 78 })] }],
  ])("is quiet: %s", (_name, over) => {
    expect(run(over)).toEqual([]);
  });

  it("reports a run that finished when the branch went red, and one without step or error", () => {
    expect(run({ fixRuns: [fixRun({ finishedAt: ago(20) })] })).toHaveLength(1);
    const [f] = run({ fixRuns: [fixRun({ step: undefined, error: undefined })] });
    expect(f!.summary).toContain("fix story #77 failed.");
    expect(f!.summary).not.toContain("at step");
  });

  it("keeps only the first line of a long error, and no run id", () => {
    const placeholder = "placeholder-value";
    const [f] = run({ fixRuns: [fixRun({ error: `\n  push refused for ${placeholder} ${"long ".repeat(100)}\nsecond line` })] });
    expect(f!.summary).toContain("push refused");
    expect(f!.summary).not.toContain("second line");
    expect(f!.summary.length).toBeLessThan(500);
    expect(JSON.stringify(f!.evidence)).not.toContain("runId");
  });

  it("has a story template", () => {
    const [found] = run();
    const { title, body } = buildStory({ ...found!, firstSeen: ago(5), lastSeen: ago(0), count: 1, gone: false }, { lines: [], builtinSteps: {} });
    expect(title).toBe("The fix story of a red branch failed");
    for (const h of ["What happened", "Evidence", "How to see it again", "Where to look in the code"]) expect(body).toContain(`## ${h}`);
  });

  it("is kept while a red source or the run history is unknown, and ends when the branch is green", () => {
    const stored = mergeFindings([], run(), NOW).findings;
    const later = new Date(NOW.getTime() + 48 * 60 * MIN);
    for (const reds of [{ baseReds: undefined, fixRuns: [] }, { baseReds: [base()], fixRuns: undefined }]) {
      const merged = mergeKeepingUnknown(stored, [], reds, later);
      expect(merged.findings).toEqual(stored);
      expect(merged.unknown.has(FP)).toBe(true);
    }
    expect(mergeKeepingUnknown(stored, [], { baseReds: [], fixRuns: undefined }, later).findings).toMatchObject([{ gone: true }]);
  });
});

const brief = (name: string, over: Partial<RunBrief> = {}): RunBrief => ({ runId: name, dirName: name, flow: "f", status: "failed", startedAt: ago(10), finishedAt: ago(5), runDir: `/x/${name}`, updatedAt: ago(5), githubRepo: "Acme/App", issue: "77", ...over });
const loaded = (name: string, over: Partial<RunSummary> = {}): RunSummary => ({ runId: name, status: "failed", finishedAt: ago(5), history: [{ id: "implement", ok: false, error: "boom" }], ...over }) as unknown as RunSummary;
const idle = { pending: [], active: [] };
const collect = (briefs: RunBrief[], load: (dir: string) => RunSummary | undefined = (d) => loaded(d), queue: Parameters<typeof redStoryRuns>[2] = idle) =>
  redStoryRuns({ baseReds: [base()] }, briefs, queue, load);
const older = brief("a", { startedAt: ago(30) });

describe("redStoryRuns", () => {
  it("takes only the newest run, with its step", () => {
    expect(collect([brief("b")])).toEqual([{ repo: "acme/app", issue: 77, status: "failed", finishedAt: ago(5), step: "implement", error: "boom" }]);
    expect(collect([older, brief("b", { status: "succeeded" })])).toMatchObject([{ status: "succeeded" }]);
    const load = vi.fn((d: string) => loaded(d));
    collect([brief("c"), brief("b")], load);
    expect(load.mock.calls).toEqual([["c"]]);
  });

  it("ignores runs that are not of the story", () => {
    const others = [
      brief("r", { source: "refinement x" }), brief("l", { localTest: true }), brief("o", { githubRepo: "acme/other" }),
      brief("i", { issue: "78" }), brief("t", { startedAt: "nope" }),
    ];
    expect(collect(others)).toEqual([]);
  });

  it.each<[string, (dir: string) => RunSummary | undefined]>([
    ["throws", () => { throw new Error("x"); }],
    ["gives nothing", () => undefined],
    ["gives another run", () => loaded("other")],
  ])("marks a failed run unknown when the load %s, and reports nothing new", (_name, load) => {
    const fixRuns = collect([brief("b")], load);
    expect(fixRuns).toEqual([{ repo: "acme/app", issue: 77, status: "failed", finishedAt: ago(5), unknown: true }]);
    expect(run({ fixRuns })).toEqual([]);
  });

  it("keeps a stored finding only for the branch whose story run is unknown", () => {
    const stored = mergeFindings([], run(), NOW).findings;
    const later = new Date(NOW.getTime() + 48 * 60 * MIN);
    const unknown = mergeKeepingUnknown(stored, [], { baseReds: [base()], fixRuns: [fixRun({ unknown: true })] }, later);
    expect(unknown.findings).toEqual(stored);
    expect(unknown.unknown.has(FP)).toBe(true);
    for (const other of [fixRun({ unknown: true, issue: 78 }), fixRun({ status: "succeeded" })]) {
      expect(mergeKeepingUnknown(stored, [], { baseReds: [base()], fixRuns: [other] }, later).findings).toMatchObject([{ gone: true }]);
    }
  });

  it("lets the loaded run win over its brief", () => {
    expect(collect([brief("b")], (d) => loaded(d, { status: "running", finishedAt: undefined }))).toEqual([{ repo: "acme/app", issue: 77, status: "running" }]);
    expect(collect([brief("b")], (d) => loaded(d, { reason: "interrupted by a restart" }))).toMatchObject([{ interrupted: true }]);
    expect(collect([brief("b")], (d) => loaded(d, { finishedAt: ago(1) }))).toMatchObject([{ finishedAt: ago(1) }]);
  });

  it.each<[string, Parameters<typeof redStoryRuns>[2], RunBrief[]]>([
    ["a new run of the issue is queued", { active: [], pending: [{ runId: "n", githubRepo: "ACME/app", issue: "77" }] }, []],
    ["a resume of the newest run is queued", { active: [], pending: [{ runId: "b" }] }, []],
    ["a resume of an older run is queued", { active: [], pending: [{ runId: "a" }] }, [older]],
    ["a resume of an older run is active", { active: [{ runId: "a" }], pending: [] }, [older]],
    ["an older run is driven elsewhere", idle, [brief("a", { startedAt: ago(30), status: "running" })]],
  ])("is busy when %s", (_name, queue, more) => {
    const load = vi.fn((d: string) => loaded(d));
    expect(collect([brief("b"), ...more], load, queue)).toMatchObject([{ busy: true }]);
    expect(load).not.toHaveBeenCalled();
  });

  it("is not known while a changed run cannot be read, and loads nothing without a story", () => {
    const unreadable = vi.fn(() => true);
    expect(redStoryRuns({ baseReds: [base()] }, [brief("b")], idle, () => undefined, unreadable)).toBeUndefined();
    expect(unreadable).toHaveBeenCalledWith(Date.parse(ago(20)));
    const load = vi.fn(() => undefined);
    expect(redStoryRuns({ baseReds: [base({ fix: undefined })], ciReds: [] }, [brief("b")], idle, load, unreadable)).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("red-fix-failed, from the stored files", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (n: string) => join(dir, n);
  const tmp = () => (dir = mkdtempSync(join(tmpdir(), "red-fix-failed-")));

  const save = (name: string, over: Partial<RunSummary>) => {
    const runDir = join(file("runs"), name);
    mkdirSync(runDir, { recursive: true });
    saveRun({ runId: name, flow: "f", task: "t", status: "failed", startedAt: ago(10), finishedAt: ago(5), vars: { github_repo: "acme/app", issue: "77" }, runDir, history: [{ id: "implement", ok: false, error: "boom" }], ...over } as unknown as RunSummary);
    return join(runDir, "run.json");
  };
  /** `afterIndex` runs once the check has read the run list, before it loads the fix run. */
  const check = async (afterIndex?: () => void) => {
    const scheduler = new Scheduler({ runsDir: file("runs"), config: () => ConfigSchema.parse({}) });
    const queue = scheduler.queue.bind(scheduler);
    scheduler.queue = () => {
      afterIndex?.();
      return queue();
    };
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => config, log: () => {},
      file: file("findings.json"), now: () => NOW, incidents: { file: file("incidents.json"), baseReds: () => liveReds(file("red-base.json")) },
    });
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    return readFindings(file("findings.json")).findings.filter((f) => f.detector === "red-fix-failed");
  };
  const state = (over: Partial<RedState> = {}): RedState => ({ branch: "develop", commit: SHA, failing: ["a.B.c"], assertions: [], since: ago(20), held: true, fix: { issue: 77 } as RedState["fix"], ...over });
  const red = () => writeRed(file("red-base.json"), "acme/app", "develop", state());

  it("stores a finding with the failed step", async () => {
    tmp();
    save("old", {});
    red();
    expect(await check()).toMatchObject([{ fingerprint: FP, gone: false, evidence: { steps: ["implement"] } }]);
  });

  it("judges nothing when the run cannot be read between the run list and the load, and tries again", async () => {
    tmp();
    const path = save("old", {});
    const good = readFileSync(path, "utf8");
    const spoil = () => writeFileSync(path, "{broken");
    red();
    expect(await check(spoil)).toEqual([]);

    writeFileSync(path, good);
    const stored = await check();
    expect(stored).toMatchObject([{ fingerprint: FP, gone: false, count: 1 }]);
    // The stored finding stays as it was: not seen again, not gone.
    expect(await check(spoil)).toEqual(stored);
  });

  it("stores none after a newer success, also while that run.json cannot be read", async () => {
    tmp();
    save("old", { startedAt: ago(15) });
    const newer = save("new", { status: "succeeded", history: [] });
    red();
    expect(await check()).toEqual([]);
    const good = readFileSync(newer, "utf8");
    writeFileSync(newer, "{broken");
    expect(await check()).toEqual([]);
    writeFileSync(newer, good);
    expect(await check()).toEqual([]);
  });

  it("liveReds passes on only a positive whole story number", () => {
    tmp();
    for (const [issue, want] of [[77, 77], [0, undefined], ["7", undefined]] as const) {
      writeRed(file("red-base.json"), "acme/app", "develop", state({ fix: { issue } as unknown as RedState["fix"] }));
      expect(liveReds(file("red-base.json"))[0]!.fix).toBe(want);
    }
    writeRed(file("red-base.json"), "acme/app", "develop", state({ fix: undefined }));
    expect(liveReds(file("red-base.json"))[0]).not.toHaveProperty("fix");
  });

  it("ciReds passes on the story of a red branch, not while it is closed or only failing", () => {
    tmp();
    const failure = { runId: 1, since: ago(20) };
    const write = (closing?: object) => writeFileSync(file("ci-watch.json"), JSON.stringify({ version: 1, repos: { "github.com/acme/app": {
      repo: "acme/app", main: "main", develop: "develop", checkedAt: ago(1), readAt: ago(1),
      workflows: { 9: { name: "CI", path: "", first: 1, since: ago(20), red: { develop: failure }, named: ["develop"], story: { issue: 12, label: "go", listed: ["develop"] }, ...(closing ? { closing } : {}) } },
      failing: { main: { 9: { name: "CI", ...failure } } },
    } } }));
    write();
    const reds = readCiReds(file("ci-watch.json"));
    expect(reds.find((r) => r.branch === "develop")?.story).toBe(12);
    expect(reds.find((r) => r.branch === "main")).not.toHaveProperty("story");
    write({});
    expect(readCiReds(file("ci-watch.json")).find((r) => r.branch === "develop")).not.toHaveProperty("story");
  });
});
