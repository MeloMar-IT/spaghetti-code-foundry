import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Finding } from "../src/monitor/findings.js";
import type { StepFailure, StepStat } from "../src/monitor/step-stats.js";
import { readStepEvidence, stepTrends, trendsView, TREND_MIN_STEPS, type TrendSources } from "../src/monitor/trends.js";
import { parseTrendDays } from "../src/server/api-monitor.js";
import { HttpError } from "../src/server/http.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const iso = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
const stat = (daysAgo: number, o: Partial<StepStat> = {}): StepStat => ({
  v: 1, at: iso(daysAgo), runId: "20261201-000000-a", flow: "story", step: "build", visit: 1, type: "shell", ok: true, ms: 10_000, ...o,
});
const many = (n: number, daysAgo: number, o: Partial<StepStat> = {}): StepStat[] => Array.from({ length: n }, (_, i) => stat(daysAgo + i * 0.001, o));
const failing = (n: number, daysAgo: number, failure: StepFailure = "error"): StepStat[] => many(n, daysAgo, { ok: false, failure });

describe("stepTrends", () => {
  it("places steps in the current and the earlier window and ignores older ones", () => {
    const [row] = stepTrends([...many(6, 2), ...many(7, 10), ...many(9, 20)], NOW, 7);
    expect(row!.now.steps).toBe(6);
    expect(row!.before.steps).toBe(7);
  });

  it("does not count held, limit and network failures", () => {
    const stats = [...many(5, 2), ...many(5, 10), ...failing(3, 2, "held"), ...failing(3, 2, "limit"), ...failing(3, 10, "network")];
    const [row] = stepTrends(stats, NOW, 7);
    expect([row!.now.steps, row!.before.steps, row!.now.failed]).toEqual([5, 5, 0]);
  });

  it("gives few below the minimum on either side", () => {
    const small = TREND_MIN_STEPS - 1;
    const [a] = stepTrends([...many(small, 2), ...many(10, 10)], NOW, 7);
    const [b] = stepTrends([...many(10, 2), ...many(small, 10)], NOW, 7);
    expect([a!.failed, a!.median, b!.failed, b!.median]).toEqual(["few", "few", "few", "few"]);
  });

  it("gives worse, better and same with the thresholds of the setting outcomes", () => {
    const worse = stepTrends([...many(10, 2, { ms: 10_000 }), ...failing(4, 2), ...many(10, 10), ...many(0, 10)], NOW, 7)[0]!;
    // 4 of 14 failed now against 0 of 10 before: worse
    expect(worse.failed).toBe("worse");
    const better = stepTrends([...many(10, 2, { ms: 5000 }), ...many(10, 10, { ms: 10_000 })], NOW, 7)[0]!;
    expect(better.median).toBe("better");
    const same = stepTrends([...many(10, 2, { ms: 10_000 }), ...many(10, 10, { ms: 10_500 })], NOW, 7)[0]!;
    expect([same.failed, same.median]).toEqual(["same", "same"]);
  });

  it("lists worse rows first, then better, then the rest, then by flow and step", () => {
    const own = (step: string, now: StepStat[], before: StepStat[]) => [...now, ...before].map((s) => ({ ...s, step }));
    const stats = [
      ...own("b-same", many(6, 2), many(6, 10)),
      ...own("a-same", many(6, 2), many(6, 10)),
      ...own("c-better", many(6, 2, { ms: 4000 }), many(6, 10, { ms: 10_000 })),
      ...own("d-worse", many(6, 2, { ms: 20_000 }), many(6, 10, { ms: 10_000 })),
    ];
    expect(stepTrends(stats, NOW, 7).map((r) => r.step)).toEqual(["d-worse", "c-better", "a-same", "b-same"]);
  });

  it("gives no direction when step lines are known to be missing", () => {
    // 4 failures lost from the current window would read as "better" without the gap
    const stats = [...many(10, 2), ...failing(10, 10)];
    expect(stepTrends(stats, NOW, 7)[0]!.failed).toBe("better");
    const [row] = stepTrends(stats, NOW, 7, true);
    expect([row!.failed, row!.median]).toEqual(["unclear", "unclear"]);
  });

  it("leaves out a step that ran only in the earlier window", () => {
    expect(stepTrends(many(8, 10), NOW, 7)).toEqual([]);
  });
});

describe("trendsView", () => {
  const finding = (o: Partial<Finding>): Finding => ({ fingerprint: "f", gone: false, ...o }) as Finding;
  const sources = (over: Partial<TrendSources> = {}): TrendSources => ({
    stats: () => ({ stats: [] }),
    outcomes: () => [],
    findings: () => ({ findings: [] }),
    ...over,
  });

  it("sets days, from and to", () => {
    const v = trendsView({ now: NOW, days: 14, sources: sources() });
    expect([v.days, v.from, v.to]).toEqual([14, iso(28), NOW.toISOString()]);
    expect(v.changes).toEqual([]);
    expect(v.findings).toEqual({ open: 0, needsYou: 0 });
  });

  it("gives null for the changes when the history cannot be read", () => {
    const v = trendsView({ now: NOW, sources: sources({ outcomes: () => { throw new Error("boom"); } }) });
    expect(v.changes).toBeNull();
    expect(v.findings).not.toBeNull();
  });

  it("gives null for the findings when the file is broken, and counts open and waiting ones", () => {
    expect(trendsView({ now: NOW, sources: sources({ findings: () => ({ findings: [], broken: true }) }) }).findings).toBeNull();
    const list = [finding({ needsYou: true }), finding({ needsYou: true, gone: true }), finding({})];
    expect(trendsView({ now: NOW, sources: sources({ findings: () => ({ findings: list }) }) }).findings).toEqual({ open: 2, needsYou: 1 });
  });

  it("marks the steps incomplete when lines of the windows are lost or the read is incomplete", () => {
    const lost = (t: number) => trendsView({ now: NOW, days: 7, sources: sources({ stats: () => ({ stats: [], lostAt: [t] }) }) }).stepsIncomplete;
    expect(lost(NOW.getTime() - 3 * DAY)).toBe(true);
    expect(lost(NOW.getTime() - 20 * DAY)).toBe(false);
    expect(trendsView({ now: NOW, sources: sources({ stats: () => ({ stats: [], incomplete: true }) }) }).stepsIncomplete).toBe(true);
    expect(trendsView({ now: NOW, sources: sources({ stats: () => { throw new Error("x"); } }) }).stepsIncomplete).toBe(true);
  });
});

describe("readStepEvidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "trends-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("says incomplete when a line is lost and its time is unknown, and gives the times it knows", () => {
    const file = join(dir, "step-stats.jsonl");
    const good = JSON.stringify(stat(1));
    writeFileSync(file, [good, "not json at all", `{"at":"${iso(2)}","broken":`].join("\n"));
    const r = readStepEvidence(0, file);
    expect(r.stats).toHaveLength(1);
    expect(r.incomplete).toBe(true);
    expect(r.lostAt).toHaveLength(1);
  });

  it("gives unclear rows through trendsView when a real file has a lost line in the windows", () => {
    const file = join(dir, "chain.jsonl");
    const lines = [...many(10, 2), ...failing(10, 10)].map((s) => JSON.stringify(s));
    writeFileSync(file, [...lines, `{"at":"${iso(3)}","broken":`].join("\n"));
    const sources: TrendSources = { stats: (since) => readStepEvidence(since, file), outcomes: () => [], findings: () => ({ findings: [] }) };
    const v = trendsView({ now: NOW, days: 7, sources });
    expect(v.stepsIncomplete).toBe(true);
    expect(v.steps).toHaveLength(1);
    expect([v.steps[0]!.failed, v.steps[0]!.median]).toEqual(["unclear", "unclear"]);
  });

  it("says incomplete when a file cannot be read", () => {
    const r = readStepEvidence(0, dir);
    expect(r.incomplete).toBe(true);
  });
});

describe("parseTrendDays", () => {
  const p = (q: string) => parseTrendDays(new URLSearchParams(q));
  it("defaults to 7 and accepts 1 to 30", () => {
    expect(p("")).toBe(7);
    expect(p("days=30")).toBe(30);
    expect(p("days=1")).toBe(1);
  });
  it("refuses anything else with 400", () => {
    for (const bad of ["days=0", "days=31", "days=x", "days=7.5", "days="]) {
      expect(() => p(bad), bad).toThrow(HttpError);
      try {
        p(bad);
      } catch (e) {
        expect((e as HttpError).status).toBe(400);
      }
    }
  });
});
