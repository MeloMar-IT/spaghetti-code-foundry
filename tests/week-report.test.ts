// The weekly reliability report (#1035): unit tests with fixed records. No server, no git, no child process.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import type { Incident } from "../src/monitor/incidents.js";
import { runDigest } from "../src/ops/cli.js";
import type { OutcomeFacts } from "../src/outcome-facts.js";
import { readWeekReport, saveWeekReport, weekDigestLines, weekFile } from "../src/reliability/week-record.js";
import { changeText, finishedStories, storiesNote, MAX_ROWS, mondayOf, reportDue, weekReport, type WeekReportInput } from "../src/reliability/week-report.js";
import { DEFAULT_SETTINGS, type ReliabilityInput } from "../src/reliability/targets.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A Monday, 06:30 on this machine's clock.
const NOW = new Date(2026, 11, 7, 6, 30);
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

let n = 0;
function run(issue: number, endedAgo: number, over: Partial<RunSummary> = {}): RunSummary {
  return { runId: `r${++n}`, flow: "story", flowDef: {} as never, task: "", vars: { github_repo: "o/a", issue: String(issue) }, repo: "o/a", status: "succeeded", runDir: `/x/r${n}`, startedAt: ago(endedAgo + HOUR), finishedAt: ago(endedAgo), totalCostUsd: 0, history: [], state: {} as never, ...over } as RunSummary;
}
const facts = (runs: RunSummary[]): Map<string, OutcomeFacts> => new Map(runs.map((r) => [r.runId, {
  runId: r.runId, evidence: { stream: true, read: true, manifest: true, incomplete: false }, pushed: true, delivered: r.status === "succeeded", policyBlocks: 0, observeDenies: 0,
  policyBadAt: [], linesSkipped: 0, models: [], policies: [], approvals: { decided: 0, totalMs: 0, maxMs: 0 }, resumes: 0,
} as OutcomeFacts]));
const inputOf = (runs: RunSummary[] = []): ReliabilityInput => ({ now: NOW, runs, facts: facts(runs), releases: [], incidents: [], findings: [], up: { version: 1, days: {} } });
const report = (over: Partial<WeekReportInput> = {}, runs: RunSummary[] = []) => weekReport({ now: NOW, settings: DEFAULT_SETTINGS, input: inputOf(runs), incidents: [], ...over });
const inc = (id: string, over: Partial<Incident> = {}): Incident => ({ id, kind: "red-branch", repo: "acme/app", subject: "s", key: `k${id}`, start: ago(2 * DAY), seenAt: ago(2 * DAY), summary: "x", evidence: {}, ...over });

describe("the targets against last week", () => {
  it("gives this week and last week side by side, and says up, down or the same in words", () => {
    // this week: two stories done unaided; last week: one done after a failed run
    const thisWeek = [run(1, 2 * DAY), run(2, 3 * DAY)];
    const failed = run(3, 9 * DAY + HOUR, { status: "failed" });
    const helped = run(3, 9 * DAY);
    const r = report({}, [...thisWeek, failed, helped]);
    const row = r.targets.find((t) => t.id === "stories_unaided")!;
    expect(row).toMatchObject({ value: 1, previous: 0, met: true });
    expect(r.targets).toHaveLength(5);
    const line = r.lines.find((l) => l.includes("Stories done without help"))!;
    expect(line).toContain("100%");
    expect(line).toContain("last week 0%, up 100 points");
    expect(changeText(0.95, 0.96)).toBe("last week 96%, down 1 point");
    expect(changeText(0.9, 0.9)).toBe("last week 90%, the same");
    expect(changeText(null, 0.9)).toBe("last week: no data");
  });

  it("names the date the stories rule changed, and the stories that count as helped only because no maker is recorded (#2169)", () => {
    const storiesLine = (r: ReturnType<typeof report>) => r.lines.find((l) => l.includes("Stories done without help"))!;
    // the week of 7 December 2026 is before the rule: no note
    expect(storiesLine(report())).not.toContain("rule of");
    // a week that spans 1 January 2027
    const later = new Date(2027, 0, 4, 6, 30);
    expect(storiesLine(weekReport({ now: later, settings: DEFAULT_SETTINGS, input: { ...inputOf(), now: later }, incidents: [] }))).toContain("rule of 2027-01-01");
    // a delivered run whose evidence is damaged, with a resume of no recorded maker
    const old = run(1, 2 * DAY, { resumes: 1 });
    const fx = facts([old]);
    fx.get(old.runId)!.evidence.incomplete = true;
    const r = report({ input: { ...inputOf([old]), facts: fx } });
    expect(storiesLine(r)).toContain("1 this week and 0 last week count as helped only because their runs do not record who resumed them");
    expect(r.targets.find((t) => t.id === "stories_unaided")).not.toHaveProperty("assumed"); // the saved format does not change
    expect(storiesNote(NOW.getTime() - 7 * DAY, NOW.getTime(), { now: 0, before: 0 })).toBe("");
  });

  it("shows no data instead of a number when nothing was counted", () => {
    const row = report().targets.find((t) => t.id === "release_installed")!;
    expect(row).toMatchObject({ value: null, previous: null, met: null, budgetLeft: null });
    expect(report().lines.join("\n")).toContain("Release installed in time: no data");
  });
});

describe("incidents, stories, tests and cost", () => {
  it("uses the incidents of the week (#1135) and says when there are none", () => {
    expect(report().lines).toContain("- No incidents this week.");
    const r = report({ stateOf: () => "closed", incidents: [inc("aaaaaaaaaaaa", { postmortem: { file: "f.md", at: ago(DAY), url: "https://github.com/acme/app/issues/7", repo: "acme/app", issue: 7, gaps: [{ kind: "detector", repo: "acme/app", issue: 8, url: "https://github.com/acme/app/issues/8" }] } }), inc("old", { start: ago(9 * DAY) })] });
    expect(r.incidents.incidents).toHaveLength(1);
    const text = r.lines.join("\n");
    expect(text).toContain("[postmortem](https://github.com/acme/app/issues/7)");
    expect(text).toContain("closed");
  });

  it("asks the caller for the state of each gap story", () => {
    const asked: string[] = [];
    report({ incidents: [inc("aaaaaaaaaaaa", { postmortem: { file: "f.md", at: ago(DAY), gaps: [{ kind: "retry", repo: "acme/app", issue: 8, url: "https://github.com/acme/app/issues/8" }] } })], stateOf: (repo, issue) => { asked.push(`${repo}#${issue}`); return "open"; } });
    expect(asked).toEqual(["acme/app#8"]);
  });

  it("counts the reliability stories a run delivered this week, and not those of other weeks", () => {
    const runs = [run(8, 2 * DAY), run(9, 10 * DAY), run(10, DAY)];
    const r = report({ reliabilityStories: [{ repo: "O/A", issue: 8 }, { repo: "o/a", issue: 9 }] }, runs);
    expect(r.stories).toEqual([{ repo: "o/a", issue: 8 }]);
    expect(r.lines.join("\n")).toContain("Stories built for reliability: 1 delivered (o/a#8)");
    expect(report().lines.join("\n")).toContain("Stories built for reliability: none delivered this week.");
  });

  it("names the cost of a finished story over all its runs, with last week next to it", () => {
    const failed = run(1, 2 * DAY + HOUR, { status: "failed", totalCostUsd: 1 });
    const done = run(1, 2 * DAY, { totalCostUsd: 2 });
    const lastWeek = run(2, 9 * DAY, { totalCostUsd: 1 });
    const r = report({}, [failed, done, lastWeek]);
    expect(r.cost).toEqual({ stories: 1, previousStories: 1, perStory: 3, previousPerStory: 1 });
    expect(r.lines.join("\n")).toContain("Cost per finished story: $3.00 over 1 story (last week $1.00).");
    expect(report().lines.join("\n")).toContain("no story was finished this week");
    expect(finishedStories([done], facts([done]), NOW.getTime() - DAY, NOW.getTime())).toEqual([]);
  });

  it("lists the slowest and most failing tests, at most 5 of each, and counts the rest", () => {
    const slowTests = Array.from({ length: 8 }, (_, i) => ({ repo: "o/a", file: `t${i}.test.ts`, seconds: 10 - i }));
    const failingTests = [{ test: "a.test.ts", failedIn: 3 }, { test: "b.test.ts", failedIn: 1 }];
    const r = report({ slowTests, failingTests });
    expect(r.slowTests).toHaveLength(MAX_ROWS);
    expect(r.slowTestsMore).toBe(3);
    const text = r.lines.join("\n");
    expect(text).toContain("Slowest tests: t0.test.ts (o/a, 10 s)");
    expect(text).toContain("Most failing tests: a.test.ts (failed in 3 stories); b.test.ts (failed in 1 story).");
    expect(report().lines.join("\n")).toContain("Slowest tests: no test times this week.");
  });

  it("cleans names from records before they go into a line", () => {
    const r = report({ slowTests: [{ repo: "o/a", file: "x](http://evil)\n# hi", seconds: 1 }] });
    expect(r.lines.join("\n")).not.toContain("](http://evil)");
    expect(r.lines.every((l) => !l.includes("\n"))).toBe(true);
  });
});

describe("when the report is due", () => {
  it("is the Monday of the week, from 06:00, once", () => {
    expect(mondayOf(NOW)).toBe("2026-12-07");
    expect(mondayOf(new Date(2026, 11, 13, 23, 0))).toBe("2026-12-07");
    expect(mondayOf(new Date(2026, 11, 14, 0, 0))).toBe("2026-12-14");
    expect(reportDue(new Date(2026, 11, 7, 5, 59), undefined)).toBe(false);
    expect(reportDue(new Date(2026, 11, 7, 6, 0), undefined)).toBe(true);
    expect(reportDue(new Date(2026, 11, 7, 6, 0), "2026-12-07")).toBe(false);
    // the server was off on Monday: the report is made when it is up again
    expect(reportDue(new Date(2026, 11, 9, 12, 0), "2026-11-30")).toBe(true);
  });
});

describe("the saved report and the digest", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "week-report-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const save = (at = NOW) => saveWeekReport(weekFile(home), weekReport({ now: at, settings: DEFAULT_SETTINGS, input: inputOf(), incidents: [] }));

  it("is saved and read back, and a broken file is no report", () => {
    save();
    expect(readWeekReport(weekFile(home))?.day).toBe("2026-12-07");
    writeFileSync(weekFile(home), "{ not json");
    expect(readWeekReport(weekFile(home))).toBeUndefined();
    writeFileSync(weekFile(home), JSON.stringify({ version: 1, day: "2026-12-07", at: NOW.toISOString(), lines: "no" }));
    expect(readWeekReport(weekFile(home))).toBeUndefined();
  });

  it("shows in the digest of that Monday, with its lines as plain lines", () => {
    save();
    const digestAt = new Date(NOW.getTime() + 90 * 60_000);
    const text = runDigest({ runs: [], home, now: digestAt }).text;
    expect(text).toContain("## Weekly reliability report");
    expect(text).toContain("- Targets, the last 7 days against the 7 days before:");
    expect(text).toContain("- Stories done without help: no data");
    expect(text).not.toContain("- - ");
  });

  it("is left out when it is from another week, older than a day or missing", () => {
    save(new Date(2026, 11, 7, 6, 30));
    expect(weekDigestLines(weekFile(home), new Date(2026, 11, 14, 7, 30))).toEqual([]);
    expect(weekDigestLines(weekFile(home), new Date(2026, 11, 8, 9, 0))).toEqual([]);
    expect(weekDigestLines(join(home, "nothing.json"), NOW)).toEqual([]);
    expect(runDigest({ runs: [], home, now: new Date(2026, 11, 8, 9, 0) }).text).not.toContain("Weekly reliability report");
  });
});
