import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { decideBreaker } from "../src/monitor/breaker.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { evidenceLines, saveFindings, type Finding, type FindingInput } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { storyLabels } from "../src/monitor/report.js";
import { buildStory, markerFor } from "../src/monitor/story.js";
import { heavyTestFiles, previousDay, type TestTimeSample } from "../src/monitor/test-times.js";
import { ALL_DETECTORS, WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";

// Local times, as the days are local days.
const NOW = new Date(2026, 9, 10, 15);
const noon = (daysAgo: number) => new Date(2026, 9, 10 - daysAgo, 12).getTime();
const HEAVY = "tests/a.test.ts";

/** A report where HEAVY takes `heavy` seconds and nine other files share the rest of `total`. */
const files = (heavy: number, total = 100) => [{ file: HEAVY, time: heavy }, ...Array.from({ length: 9 }, (_, i) => ({ file: `tests/other-${i}.test.ts`, time: (total - heavy) / 9 }))];
const sample = (daysAgo: number, heavy = 15, over: Partial<TestTimeSample> = {}): TestTimeSample => ({ repo: "acme/app", runId: `r-${daysAgo}-${heavy}`, at: noon(daysAgo), files: files(heavy), ...over });
const three = (a = 15, b = 15, c = 15) => [sample(2, a), sample(1, b), sample(0, c)];
const judge = (samples: TestTimeSample[]) => heavyTestFiles(samples, { now: NOW.getTime() });

describe("heavyTestFiles", () => {
  it("wants more than 10% on each of the 3 days", () => {
    expect(judge(three(10, 10, 10))).toEqual([]);
    expect(judge(three(10.1, 10.1, 10.1))).toHaveLength(1);
    for (const days of [three(9.9, 15, 15), three(15, 9.9, 15), three(15, 15, 10)]) expect(judge(days)).toEqual([]);
  });

  it("gives the days oldest first, with rounded shares and times", () => {
    expect(judge([sample(0, 12.34), sample(2, 15), sample(1, 20)])).toEqual([{
      repo: "acme/app", file: HEAVY,
      days: [
        { day: "2026-10-08", percent: 15, seconds: 15, suiteSeconds: 100, reports: 1 },
        { day: "2026-10-09", percent: 20, seconds: 20, suiteSeconds: 100, reports: 1 },
        { day: "2026-10-10", percent: 12.3, seconds: 12.3, suiteSeconds: 100, reports: 1 },
      ],
    }]);
  });

  it("wants days in a row that end today or yesterday", () => {
    expect(judge([sample(3), sample(1), sample(0)])).toEqual([]);
    expect(judge([sample(4), sample(3), sample(2)])).toEqual([]);
    expect(judge([sample(3), sample(2), sample(1)])).toHaveLength(1);
    // Only the newest three days with data count.
    expect(judge([sample(5, 1), ...three()])).toHaveLength(1);
  });

  it("says nothing when data is missing", () => {
    expect(judge([sample(1), sample(0)])).toEqual([]);
    expect(judge([sample(2), sample(1, 15, { files: files(15).slice(1) }), sample(0)])).toEqual([]);
    for (const unusable of [[], [{ file: HEAVY, time: 0 }]]) expect(judge([sample(2), sample(1, 15, { files: unusable }), sample(0)])).toEqual([]);
  });

  it("judges small and fast suites too", () => {
    const small = [2, 1, 0].map((d) => sample(d, 0, { files: [{ file: HEAVY, time: 0.2 }, { file: "tests/b.test.ts", time: 0.8 }] }));
    expect(judge(small).map((f) => f.file)).toEqual(["tests/b.test.ts", HEAVY]);
    const fast = [2, 1, 0].map((d) => sample(d, 6, { files: files(6, 30) }));
    expect(judge(fast)).toMatchObject([{ file: HEAVY, days: [{ percent: 20, suiteSeconds: 30 }, {}, {}] }]);
  });

  it("takes the median of a day's reports", () => {
    const day = [sample(1, 40), sample(1, 5), sample(1, 5, { runId: "x" })];
    expect(judge([sample(2), ...day, sample(0)])).toEqual([]);
    expect(judge([sample(2), sample(1, 40), sample(1, 14), sample(1, 5), sample(0)])).toMatchObject([{ days: [{}, { percent: 14, reports: 3 }, {}] }]);
  });

  it("leaves out old and future samples, and keeps repositories apart in lower case", () => {
    expect(judge([sample(8), sample(1), sample(0)])).toEqual([]);
    expect(judge([sample(2), sample(1), sample(0, 15, { at: NOW.getTime() + 1000 })])).toEqual([]);
    expect(judge([sample(2, 15, { repo: "acme/other" }), sample(1), sample(0)])).toEqual([]);
    expect(judge([sample(2, 15, { repo: "Acme/App" }), sample(1), sample(0)])).toMatchObject([{ repo: "acme/app" }]);
  });
});

describe("previousDay", () => {
  it("crosses month, year and clock changes", () => {
    expect(previousDay("2026-03-01")).toBe("2026-02-28");
    expect(previousDay("2027-01-01")).toBe("2026-12-31");
    expect(previousDay("2026-03-30")).toBe("2026-03-29");
    expect(previousDay("2026-10-26")).toBe("2026-10-25");
  });
});

const detector = WORK_DETECTORS.find((d) => d.name === "slow-test-file")!;
const monitorConfig = (report_to?: string) => ConfigSchema.parse({ monitor: report_to ? { report_to } : {} }).monitor;
const input = (over: Partial<DetectorInput> = {}): DetectorInput =>
  ({ now: NOW, asleep: false, config: monitorConfig("Acme/App"), runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", testTimes: three(), ...over });

describe("the slow-test-file detector", () => {
  it("makes one finding per heavy file of the report_to repository", () => {
    expect(detector.run(input())).toEqual([{
      detector: "slow-test-file", fingerprint: `slow-test-file|acme/app|${HEAVY}`, severity: "major", about: "foundry", repo: "Acme/App",
      summary: `Test file ${HEAVY} took 15%, 15%, 15% of the test suite's time on the last 3 days.`,
      evidence: { counts: { lowest_share_percent: 15, file_seconds: 15, suite_seconds: 100, days: 3 }, testFile: { file: HEAVY, days: expect.any(Array) }, repos: ["Acme/App"] },
    }]);
    expect(ALL_DETECTORS).toContain(detector);
  });

  it("judges nothing without report_to, without test times or for another repository", () => {
    expect(detector.run(input({ config: monitorConfig() }))).toEqual([]);
    expect(detector.run(input({ testTimes: undefined }))).toEqual([]);
    expect(detector.run(input({ config: monitorConfig("acme/other") }))).toEqual([]);
  });

  it("reports every heavy file, the highest first", () => {
    const five = [19, 15, 17, 16, 18].map((time, i) => ({ file: `tests/h${i}.test.ts`, time }));
    const testTimes = [2, 1, 0].map((d) => sample(d, 0, { files: [...five, { file: "tests/rest.test.ts", time: 9 }] }));
    expect(detector.run(input({ testTimes })).map((f) => f.evidence.testFile!.file)).toEqual([0, 4, 2, 3, 1].map((i) => `tests/h${i}.test.ts`));
  });
});

describe("the circuit breaker and heavy test files", () => {
  const fresh = (detectorName: string, i: number): Finding =>
    ({ detector: detectorName, fingerprint: `${detectorName}|${i}`, severity: "major", summary: "s", about: "foundry", evidence: {}, firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), count: 1, gone: false });
  const decide = (findings: Finding[]) => decideBreaker({ findings, storyRuns: [], config: { new_findings: 5, within_minutes: 60, failed_fixes: 3 }, now: NOW });

  it("counts the heavy files of one hour as one new finding", () => {
    const heavy = Array.from({ length: 9 }, (_, i) => fresh("slow-test-file", i));
    expect(decide([...heavy, ...[0, 1, 2, 3].map((i) => fresh("restart-loop", i))])).toBeUndefined();
    expect(decide([...heavy, ...[0, 1, 2, 3, 4].map((i) => fresh("restart-loop", i))])).toMatchObject({ reason: "findings", count: 6 });
  });
});

const found = (): FindingInput => detector.run(input())[0]!;
const asFinding = (over: Partial<FindingInput> = {}): Finding => ({ ...found(), ...over, firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), count: 2, gone: false });
const story = (over: Partial<FindingInput> = {}) => buildStory(asFinding(over), { lines: [], builtinSteps: {} });

describe("the story of a heavy test file", () => {
  it("names the file, its share and its times", () => {
    const s = story();
    expect(s.title).toBe(`Speed up the test file ${HEAVY}`);
    expect(s.body).toContain(`Test file: \`${HEAVY}\``);
    for (const day of ["2026-10-08", "2026-10-09", "2026-10-10"]) expect(s.body).toContain(`${day}  15%  15 s of 100 s  (1 report)`);
    expect(s.body).toContain("- [ ] The file takes at most 10% of the test suite's time on the days after the change.");
    expect(s.body).toContain("- [ ] Every test of the file still runs and passes; none is skipped or deleted to save time.");
    expect(s.body).not.toContain("A test covers the situation");
    expect(s.body).toContain(markerFor(`slow-test-file|acme/app|${HEAVY}`));
    expect(s.body).not.toContain(found().summary);
  });

  it.each([["/Users/x/a.test.ts"], ["../a.test.ts"], ["tests/../a.ts"], ["a`b.ts"], ["a b.ts"], [`${"a".repeat(300)}.ts`], [7]])("leaves out the name %s", (file) => {
    const s = story({ evidence: { testFile: { file: file as string, days: found().evidence.testFile!.days } } });
    expect(s.title).toBe("A test file takes more than 10% of the test suite's time");
    expect(s.body).toContain("The name of the test file is left out: it is not a plain relative path.");
    expect(s.body).not.toContain(String(file).length > 3 ? String(file) : "Test file:");
  });

  it("leaves out day entries that are not what they should be", () => {
    const good = found().evidence.testFile!.days[0]!;
    const bad = [null, { ...good, day: "secret-value" }, { ...good, percent: 101 }, { ...good, seconds: -1 }, { ...good, suiteSeconds: "9" }, { ...good, reports: 0 }];
    const body = story({ evidence: { testFile: { file: HEAVY, days: [...bad, good] as never } } }).body;
    expect(body).not.toContain("secret-value");
    expect(body.match(/ s of /g)).toHaveLength(1);
  });

  it("keeps the usual criteria for other stories", () => {
    expect(story({ detector: "restart-loop" }).body).toContain("- [ ] The symptom no longer occurs.\n- [ ] A test covers the situation.");
  });

  it("gets the enhancement and the build label, never bug", () => {
    expect(storyLabels("slow-test-file", "Factory_go").map((l) => l.name)).toEqual(["enhancement", "Factory_go"]);
    expect(storyLabels("slow-test-file", undefined).map((l) => l.name)).toEqual(["enhancement"]);
    expect(storyLabels("restart-loop", "Factory_go").map((l) => l.name)).toEqual(["bug", "Factory_go"]);
    expect(storyLabels("restart-loop", "bug").map((l) => l.name)).toEqual(["bug"]);
    expect(storyLabels("constructor", undefined).map((l) => l.name)).toEqual(["bug"]);
  });

  it("shows the file and its shares in the Problems list, and ignores a malformed entry", () => {
    expect(evidenceLines(found().evidence)).toContain(`Test file: ${HEAVY}: 15% on 2026-10-08, 15% on 2026-10-09, 15% on 2026-10-10`);
    for (const testFile of [null, "x", { file: 1, days: [] }, { file: "a", days: "no" }, { file: "a", days: [null] }]) expect(evidenceLines({ testFile: testFile as never })).toEqual([]);
  });
});

describe("the monitor reads the test times", () => {
  let tmp: string;
  let scheduler: Scheduler;
  let seen: (TestTimeSample[] | undefined)[];
  let clock: Date;
  let report_to: string | undefined;
  let file: string;
  let n = 0;

  const addRun = (repo: string, over: { issue?: string } = {}) => {
    const runId = `20261010-1200${String(++n).padStart(2, "0")}-abcd`;
    const runDir = join(tmp, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    saveRun({ runId, flow: "f", task: "t", status: "succeeded", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), vars: { github_repo: repo, ...over }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, runDir } as unknown as RunSummary);
    writeFileSync(join(runDir, "test-times.json"), JSON.stringify({ version: 1, at: new Date().toISOString(), files: [{ file: HEAVY, time: 1 }] }));
    return runId;
  };
  const monitor = () =>
    new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => monitorConfig(report_to), log: () => {}, file, now: () => clock,
      detectors: [{ name: "spy", description: "test", run: (i) => (seen.push(i.testTimes), []) }],
    });
  const ids = (i: number) => seen[i]!.map((s) => s.runId).sort();

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-slow-"));
    file = join(tmp, "monitor-findings.json");
    scheduler = new Scheduler({ runsDir: join(tmp, "runs"), config: () => ConfigSchema.parse({}) });
    seen = [];
    report_to = "acme/app";
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("only of runs on report_to that do not build its own stories, and again after an hour", async () => {
    const mine = addRun("Acme/App");
    addRun("acme/other");
    addRun("acme/app", { issue: "7" });
    saveFindings([asFinding({ evidence: {} })].map((f) => ({ ...f, report: { repo: "acme/app", issue: 7, url: "u", at: f.firstSeen, seen: 0 } })), file);
    const m = monitor();
    const start = Date.now() + 1000;
    clock = new Date(start);
    await m.tick(true);
    expect(ids(0)).toEqual([mine]);
    const later = addRun("acme/app");
    clock = new Date(start + 30 * 60_000);
    await m.tick(true);
    expect(ids(1)).toEqual([mine]);
    clock = new Date(start + 61 * 60_000);
    await m.tick(true);
    expect(ids(2)).toEqual([mine, later].sort());
  });

  it("not at all without report_to", async () => {
    addRun("acme/app");
    report_to = undefined;
    clock = new Date(Date.now() + 1000);
    await monitor().tick(true);
    expect(seen).toEqual([undefined]);
  });
});
