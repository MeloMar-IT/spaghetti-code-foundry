// The error budget changes what is built first (#1032): unit tests of the pure rules, the record and the override route. No server, no git, no child process.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { auditPath } from "../src/auth/audit.js";
import { backText, budgetOf, burnPercent, burningTargets, burnText, daysLeft, edgeTargets, edgeText, holdsFeature, inputForRepo, isReliabilityWork, lowText, lowTargets, noticeText, pendingTargets, pendingText, SHRINK_DAYS, shrinkTargets, shrinkText, usedPercent, reliabilityEpics, spentFor, spentTargets } from "../src/reliability/budget.js";
import { backLines, readBudgetFile, setOverride, settleBudget } from "../src/reliability/budget-record.js";
import { healingAtEnd, healingRunOf, inheritedHealing, storyKeyOf } from "../src/monitor/healing.js";
import { markUp, type UpRecord } from "../src/reliability/record.js";
import { DEFAULT_SETTINGS, computeReliability, pendingAnalysis, pendingBadStories, type ReliabilityInput } from "../src/reliability/targets.js";
import { deliveryEvidenceUncertain } from "../src/server/budget-service.js";
import type { EvidenceEvent } from "../src/evidence/schema.js";
import { EVIDENCE_EVENT_VERSION } from "../src/evidence/version.js";
import { outcomeFactsOf, type OutcomeFacts } from "../src/outcome-facts.js";
import { reliabilityRoutes } from "../src/server/api-reliability.js";
import { epicOf } from "../src/queue/issue-list.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const SELF = "o/foundry";

const empty = (): ReliabilityInput => ({ now: NOW, runs: [], facts: new Map(), releases: [], incidents: [], findings: [], up: { version: 1, days: {} } });
/** A red branch incident of `repo` that started `since` ms ago (and ended `end` ms ago, or is open): its bad time starts one hour after it started. */
const red = (repo: string | undefined, since: number, end?: number) => ({ kind: "red-branch" as const, start: ago(since), ...(end !== undefined ? { end: ago(end) } : {}), ...(repo ? { repo } : {}) });
const withRed = (...incidents: ReturnType<typeof red>[]): ReliabilityInput => ({ ...empty(), incidents: incidents as never });

/** An up record with every minute of [from, to) marked, except those of `gap`. */
const upFor = (from: number, to: number, gap?: [number, number]): UpRecord => {
  const rec: UpRecord = { version: 1, days: {} };
  for (let m = from; m < to; m += 60_000) {
    if (gap && m >= gap[0] && m < gap[1]) continue;
    markUp(rec, new Date(m));
  }
  return rec;
};

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "budget-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("when one more bad event would use up a budget (#1527)", () => {
  /** `n` fault records of the last day, the first `late` of them found too late. */
  const faults = (n: number, late: number): ReliabilityInput => ({
    ...empty(),
    findings: Array.from({ length: n }, (_, i) => ({ firstSeen: ago(HOUR), detectableAt: ago(i < late ? 5 * HOUR : HOUR) })),
  });
  const edges = (input: ReliabilityInput) => edgeTargets(computeReliability(input, DEFAULT_SETTINGS));

  it("reports 1 late fault of 15, in words", () => {
    const found = edges(faults(15, 1));
    expect(found).toMatchObject([{ id: "fault_found", used: 1, allowed: 1.5, left: 0.5 }]);
    expect(edgeText(found[0]!)).toBe("Fault found in time: 1 bad faults in 7 days, 1.5 allowed, 0.5 left; one more bad one uses up the budget");
  });

  it("reports 1 late fault of 19, where the next one uses up exactly the budget", () => {
    expect(edges(faults(19, 1))).toMatchObject([{ id: "fault_found", left: 0.9 }]);
  });

  it.each([[15, 0], [20, 1], [12, 1], [10, 1], [0, 0]])("reports nothing for %i faults with %i late", (n, late) => {
    expect(edges(faults(n, late))).toEqual([]);
  });

  it.each([[15, true], [19, true], [20, false]])("is right about the next late fault after %i faults", (n, spends) => {
    const next = faults(n, 1);
    const after = { ...next, findings: [...next.findings, { firstSeen: ago(HOUR), detectableAt: ago(5 * HOUR) }] };
    expect(spentTargets(computeReliability(after, DEFAULT_SETTINGS)).length > 0).toBe(spends);
  });

  it("does not judge a target counted in minutes", () => {
    const results = computeReliability(faults(15, 1), DEFAULT_SETTINGS).filter((t) => t.id === "fault_found");
    expect(edgeTargets(results)).toHaveLength(1);
    expect(edgeTargets(results.map((t) => ({ ...t, counts: "minutes" as const })))).toEqual([]);
  });
});

describe("when old events leave the window (#2154)", () => {
  const WINDOWS = [7, 30, 1, SHRINK_DAYS];
  /** `recent` fault records of the last hour (the first `late` found too late) and `old` good ones found 6.5 days ago. */
  const faults = (recent: number, late: number, old: number): ReliabilityInput => ({
    ...empty(),
    findings: [
      ...Array.from({ length: old }, () => ({ firstSeen: ago(6.5 * DAY), detectableAt: ago(6.5 * DAY) })),
      ...Array.from({ length: recent }, (_, i) => ({ firstSeen: ago(HOUR), detectableAt: ago(i < late ? 5 * HOUR : HOUR) })),
    ],
  });
  const shrinks = (input: ReliabilityInput) => shrinkTargets(computeReliability(input, DEFAULT_SETTINGS, WINDOWS));

  it("reports a budget that is used up once 10 good faults leave, and the forecast comes true", () => {
    const input = faults(10, 1, 10);
    const found = shrinks(input);
    expect(found).toMatchObject([{ id: "fault_found", used: 1, allowed: 2, left: 1, usedNext: 1, allowedNext: 1, leaving: 10 }]);
    expect(shrinkText(found[0]!)).toBe("Fault found in time: 1 bad faults in 7 days, 2 allowed; 10 older than 6 days leave the window within 24 hours, then 1 bad, 1 allowed: the budget is used up");
    const results = computeReliability(input, DEFAULT_SETTINGS, WINDOWS);
    expect(edgeTargets(results)).toEqual([]);
    expect(burningTargets(results)).toEqual([]);
    expect(lowTargets(results)).toEqual([]);
    expect(spentTargets(computeReliability({ ...input, now: new Date(NOW.getTime() + DAY) }, DEFAULT_SETTINGS)).map((t) => t.id)).toContain("fault_found");
  });

  it.each([["healthy", 20, 1, 0], ["room left", 11, 1, 10], ["nothing bad", 10, 0, 10], ["low already", 12, 1, 0], ["empty", 0, 0, 0]])("reports nothing for %s", (_name, recent, late, old) => {
    expect(shrinks(faults(recent, late, old))).toEqual([]);
  });

  it("reports nothing when the budget is used up mid-day but has room again at the 24-hour mark (a known limit)", () => {
    const input: ReliabilityInput = {
      ...empty(),
      findings: [
        ...Array.from({ length: 10 }, () => ({ firstSeen: ago(6.8 * DAY), detectableAt: ago(6.8 * DAY) })),
        { firstSeen: ago(6.1 * DAY), detectableAt: ago(6.1 * DAY - 5 * HOUR) },
        ...Array.from({ length: 9 }, () => ({ firstSeen: ago(HOUR), detectableAt: ago(HOUR) })),
      ],
    };
    expect(shrinks(input)).toEqual([]);
  });

  it("needs the 6-day window, and judges only stories and faults", () => {
    const input = faults(10, 1, 10);
    expect(shrinkTargets(computeReliability(input, DEFAULT_SETTINGS))).toEqual([]);
    const results = computeReliability(input, DEFAULT_SETTINGS, WINDOWS).filter((t) => t.id === "fault_found");
    expect(shrinkTargets(results)).toHaveLength(1);
    expect(shrinkTargets(results.map((t) => ({ ...t, counts: "minutes" as const })))).toEqual([]);
    expect(shrinkTargets(results.map((t) => ({ ...t, counts: "releases" as const })))).toEqual([]);
  });
});

describe("stories still running that already needed help (#2036)", () => {
  let k = 0;
  const story = (issue: string | number, over: Partial<RunSummary> = {}): RunSummary => ({
    runId: `p${++k}`, flow: "story", flowDef: {}, task: "", vars: { github_repo: "o/a", issue: String(issue) }, repo: "o/a", status: "succeeded", runDir: `/x/p${k}`,
    startedAt: ago(5 * HOUR), finishedAt: ago(4 * HOUR), totalCostUsd: 0, history: [], state: {}, ...over,
  } as unknown as RunSummary);
  const failedRun = (issue: number) => story(issue, { status: "failed" });
  const openRun = (issue: number | string, status: string = "running", over: Partial<RunSummary> = {}) => story(issue, { status, finishedAt: undefined, ...over } as Partial<RunSummary>);
  const factsFor = (runs: RunSummary[], over: Record<string, Record<string, unknown>> = {}) => new Map(runs.map((r) => [r.runId, {
    runId: r.runId, evidence: { stream: true, read: true, manifest: true, incomplete: false }, pushed: true, delivered: r.status === "succeeded", policyBlocks: 0, observeDenies: 0,
    policyBadAt: [], linesSkipped: 0, models: [], policies: [], approvals: { decided: 0, totalMs: 0, maxMs: 0 }, resumes: 0, ...over[r.runId],
  } as unknown as OutcomeFacts]));
  const pendingOf = (runs: RunSummary[], over: Record<string, Record<string, unknown>> = {}) => pendingBadStories(runs, factsFor(runs, over));

  it("finds a story with a failed run and a stopped run", () => {
    expect(pendingOf([failedRun(10), openRun(10, "stopped")])).toEqual({ count: 1, issues: [10] });
  });

  it("does not list a running story whose failure a rule restarted, but lists one a person restarted (#2174)", () => {
    const FAILED_AT = ago(8 * HOUR);
    const build = (by: "rule" | "owner"): RunSummary[] => {
      const r0 = story(50, { status: "failed", startedAt: ago(9 * HOUR), finishedAt: FAILED_AT });
      r0.healing = healingAtEnd(undefined, { outcome: "failed", envFailed: true }, { at: FAILED_AT, runId: r0.runId, interrupted: false });
      const r1 = openRun(50, "running", { startedAt: ago(7 * HOUR) });
      r1.healing = inheritedHealing([healingRunOf(r0)], storyKeyOf(healingRunOf(r0)) ?? "", { at: ago(7 * HOUR), by });
      return [r0, r1];
    };
    const byRule = build("rule");
    const rule = pendingAnalysis(byRule, factsFor(byRule));
    expect(rule.count).toBe(0);
    expect(rule.openKeys).toHaveLength(1);
    expect(pendingOf(build("owner"))).toEqual({ count: 1, issues: [50] });
  });

  it("finds a story with a cancelled run and a running run", () => {
    expect(pendingOf([story(11, { status: "cancelled" }), openRun(11)])).toEqual({ count: 1, issues: [11] });
  });

  it("finds a waiting run that was resumed, with no facts", () => {
    const r = openRun(12, "waiting", { resumes: 1 });
    expect(pendingBadStories([r], new Map())).toEqual({ count: 1, issues: [12] });
  });

  it("does not count resumes the Foundry made itself on a running run (#2163)", () => {
    const own = openRun(50, "running", { resumes: 2, resumesBy: { rule: 2, owner: 0 } });
    expect(pendingBadStories([own], new Map())).toEqual({ count: 0, issues: [] });
    expect(pendingBadStories([openRun(51, "waiting", { resumes: 2, resumesBy: { rule: 1, owner: 1 } })], new Map())).toEqual({ count: 1, issues: [51] });
  });

  it("keeps the cautious count when the record is not whole or malformed (#2163)", () => {
    for (const [n, over] of [[52, { resumes: 2, resumesBy: { rule: 1, owner: 0 } }], [53, { resumes: 2, resumesBy: { rule: "2", owner: 0 } }], [54, { resumes: 1 }], [55, { resumes: 1, resumesBy: "x" }]] as const) {
      expect(pendingBadStories([openRun(n, "running", over as Partial<RunSummary>)], new Map()).count).toBe(1);
    }
  });

  it("counts more observed resumes than the record holds as help (#2163)", () => {
    const r = openRun(56, "running", { resumes: 1, resumesBy: { rule: 1, owner: 0 } });
    expect(pendingBadStories([r], new Map([[r.runId, { runId: r.runId, resumes: 2, evidence: { read: false } } as unknown as OutcomeFacts]])).count).toBe(1);
  });

  it("counts only the resumes a person made on an ended run (#2139)", () => {
    const own = [story(40), openRun(40)];
    expect(pendingOf(own, { [own[0]!.runId]: { delivered: false, resumes: 1, personResumes: 0 } }).count).toBe(0);
    const person = [story(41), openRun(41)];
    expect(pendingOf(person, { [person[0]!.runId]: { delivered: false, resumes: 1, personResumes: 1 } })).toEqual({ count: 1, issues: [41] });
  });

  it("counts the recorded resumes when the evidence of an ended run lost one (#2139)", () => {
    const ended = story(42, { resumes: 1 });
    const evs = [
      { version: EVIDENCE_EVENT_VERSION, id: "e1", seq: 1, runId: ended.runId, time: ago(5 * HOUR), type: "run.started" },
      { version: EVIDENCE_EVENT_VERSION, id: "e2", seq: 2, runId: ended.runId, time: ago(4 * HOUR), type: "run.completed" },
    ] satisfies EvidenceEvent[];
    const lost = { ...outcomeFactsOf(ended, evs, { stream: true, read: true, manifest: true, incomplete: false }), delivered: false };
    const open = openRun(42);
    expect(pendingBadStories([ended, open], new Map([[ended.runId, lost], ...factsFor([open])]))).toEqual({ count: 1, issues: [42] });
  });

  it("finds an undelivered run with a decided approval plus a running run", () => {
    const a = story(13, { status: "succeeded" });
    const b = openRun(13);
    expect(pendingOf([a, b], { [a.runId]: { delivered: false, approvals: { decided: 1, totalMs: 1, maxMs: 1 } } })).toEqual({ count: 1, issues: [13] });
  });

  it("does not find stories that did not need help, ended, were delivered, or are refinements", () => {
    const runningOnly = openRun(1);
    const approvalOnOpen = openRun(2);
    expect(pendingOf([runningOnly])).toEqual({ count: 0, issues: [] });
    expect(pendingOf([approvalOnOpen], { [approvalOnOpen.runId]: { approvals: { decided: 1, totalMs: 1, maxMs: 1 } } }).count).toBe(0);
    expect(pendingOf([failedRun(3), failedRun(3)]).count).toBe(0);
    expect(pendingOf([failedRun(4), story(4), openRun(4)]).count).toBe(0); // delivered
    expect(pendingOf([failedRun(5), openRun(5, "running", { source: "refinement x" })].map((r, i) => (i === 0 ? { ...r, source: "refinement x" } : r))).count).toBe(0);
    expect(pendingOf([failedRun(6), openRun(6)].map((r) => ({ ...r, vars: { github_repo: "o/a", pr: "6" } }))).count).toBe(0);
  });

  it("counts malformed issue suffixes but does not list them, and sorts the rest", () => {
    const runs = ["12junk", "12.5", "9999999999999999999999"].flatMap((s) => [story(s, { status: "failed" }), openRun(s)]);
    expect(pendingOf(runs)).toEqual({ count: 3, issues: [] });
    expect(pendingOf([failedRun(30), openRun(30), failedRun(20), openRun(20)])).toEqual({ count: 2, issues: [20, 30] });
  });

  it("names the open stories, whose delivery decides them", () => {
    const runs = [failedRun(10), openRun(10), story(11)];
    expect(pendingAnalysis(runs, factsFor(runs)).openKeys).toEqual(["o/a#issue:10"]);
  });

  it("looks for unreadable evidence only of the stories that are open", () => {
    const old = (issue: number, status: string, read: boolean) => {
      const r = story(issue, { status, finishedAt: ago(20 * DAY) } as Partial<RunSummary>);
      return { r, f: { evidence: { read, incomplete: false }, linesSkipped: 0 } as unknown as OutcomeFacts };
    };
    const unrelated = old(1, "succeeded", false);
    const own = old(10, "succeeded", false);
    const input = (rows: { r: RunSummary; f: OutcomeFacts }[]) => ({ runs: rows.map((x) => x.r), facts: new Map(rows.map((x) => [x.r.runId, x.f])) });
    const openKeys = new Set(["o/a#issue:10"]);
    expect(deliveryEvidenceUncertain(input([unrelated]), openKeys)).toBe(false);
    expect(deliveryEvidenceUncertain(input([unrelated, own]), openKeys)).toBe(true);
    expect(deliveryEvidenceUncertain(input([own]), new Set())).toBe(false);
    expect(deliveryEvidenceUncertain(input([old(10, "succeeded", true)]), openKeys)).toBe(false);
  });

  it("says it failed, not that nothing is pending, when it cannot work", () => {
    const bad = { get: () => { throw new Error("boom"); } } as unknown as ReadonlyMap<string, OutcomeFacts>;
    expect(pendingBadStories([failedRun(1), openRun(1)], bad)).toEqual({ count: 0, issues: [], failed: true });
  });

  const withGood = (good: number, extra: RunSummary[]): ReliabilityInput => {
    const runs = [...Array.from({ length: good }, (_, i) => story(100 + i)), ...extra];
    return { ...empty(), runs, facts: factsFor(runs) };
  };
  const pendingFor = (input: ReliabilityInput) => pendingTargets(computeReliability(input, DEFAULT_SETTINGS), pendingBadStories(input.runs, input.facts));

  it("lists the stories target for 9 good stories and 1 pending one, and for none counted", () => {
    const extra = [failedRun(10), openRun(10, "waiting")];
    expect(pendingFor(withGood(9, extra))).toMatchObject([{ id: "stories_unaided", used: 0, allowed: 0.9, pending: 1, issues: [10] }]);
    expect(pendingFor(withGood(0, extra))).toMatchObject([{ id: "stories_unaided", pending: 1 }]);
  });

  it("lists nothing for 19 good stories, nothing pending, or a budget that is used up", () => {
    expect(pendingFor(withGood(19, [failedRun(10), openRun(10)]))).toEqual([]);
    expect(pendingFor(withGood(9, [openRun(10)]))).toEqual([]);
    expect(pendingFor(withGood(4, [failedRun(1), failedRun(10), openRun(10)]))).toEqual([]);
  });

  it("only judges the stories target, and shows at most 5 issues", () => {
    const results = computeReliability(withGood(0, []), DEFAULT_SETTINGS);
    const found = pendingTargets(results, { count: 7, issues: [1, 2, 3, 4, 5, 6, 7] });
    expect(found.map((t) => t.id)).toEqual(["stories_unaided"]);
    expect(found[0]!.issues).toEqual([1, 2, 3, 4, 5]);
    expect(pendingTargets(results, { count: 0, issues: [] })).toEqual([]);
  });

  it("predicts the spent budget: it is spent once the story ends failed", () => {
    expect(spentTargets(computeReliability(withGood(9, [failedRun(10), openRun(10, "waiting")]), DEFAULT_SETTINGS))).toEqual([]);
    const ended = withGood(9, [failedRun(10), story(10, { status: "failed", finishedAt: ago(HOUR) })]);
    expect(spentTargets(computeReliability(ended, DEFAULT_SETTINGS)).map((t) => t.id)).toEqual(["stories_unaided"]);
  });

  it("says it in words", () => {
    const [t] = pendingFor(withGood(9, [failedRun(10), openRun(10)]));
    expect(pendingText(t!)).toBe("Stories done without help: 0 bad stories in 7 days, 0.9 allowed, 1 more already needed help and are still running (#10); if they end as bad, the budget is used up");
    expect(pendingText({ ...t!, issues: [] })).not.toContain("(#");
  });
});

describe("when a target burns its budget fast", () => {
  const MIN = 60_000;
  const burns = (input: ReliabilityInput, share?: number) => burningTargets(computeReliability(input, DEFAULT_SETTINGS, [7, 30, 1]), share);

  it("reports a red branch that is bad for 60 minutes in the last day", () => {
    const found = burns(withRed(red("o/a", 2 * HOUR)));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: "branches_green", usedDay: 60, used: 60, allowed: 100.8 });
    expect(burnPercent(found[0]!)).toBe(60);
    expect(daysLeft(found[0]!)).toBe(0.7);
    expect(burnText(found[0]!)).toBe("develop and main not red: 60 bad minutes in the last 24 hours, 60 in 7 days, 100.8 allowed in 7 days, 60% of the budget used in one day");
  });

  it("reports nothing when healthy, small, old, low or spent", () => {
    expect(burns(empty())).toEqual([]);
    expect(burns(withRed(red("o/a", 80 * MIN)))).toEqual([]);
    expect(burns(withRed(red("o/a", 4 * DAY + 2 * HOUR, 4 * DAY)))).toEqual([]);
    expect(burns(withRed(red("o/a", 140 * MIN)))).toEqual([]);
    expect(burns(withRed(red("o/a", 5 * HOUR)))).toEqual([]);
  });

  it("needs the one-day window, and the default windows stay 7 and 30 days", () => {
    const results = computeReliability(withRed(red("o/a", 2 * HOUR)));
    expect(burningTargets(results)).toEqual([]);
    expect(results[0]!.windows.map((w) => w.days)).toEqual([7, 30]);
  });

  it("takes another share", () => {
    expect(burns(withRed(red("o/a", 2 * HOUR)), 0.7)).toEqual([]);
  });

  it("does not burn on faults first seen right after a server gap (#1916), and still burns without the gap", () => {
    const t = NOW.getTime();
    const gap: [number, number] = [t - 6 * HOUR, t - 3 * HOUR];
    const good = Array.from({ length: 232 }, () => ({ firstSeen: ago(2 * DAY), detectableAt: ago(2 * DAY) }));
    const old = Array.from({ length: 11 }, () => ({ firstSeen: ago(2 * DAY), detectableAt: ago(2 * DAY + 5 * HOUR) }));
    const outage = Array.from({ length: 7 }, () => ({ firstSeen: ago(3 * HOUR - 30_000), detectableAt: ago(7 * HOUR) }));
    const base = { ...empty(), findings: [...good, ...old, ...outage] };
    const fault = (input: ReliabilityInput) => burns(input).find((x) => x.id === "fault_found");
    // the gap filled: the 7 count, and burn the budget
    const filled = fault({ ...base, up: upFor(t - 6 * DAY, t) });
    expect(filled).toMatchObject({ used: 18, usedDay: 7, allowed: 25 });
    // the gap in the record: the 7 are left out, 11 bad of 243 are not a fast burn
    const gapped = { ...base, up: upFor(t - 6 * DAY, t, gap) };
    expect(fault(gapped)).toBeUndefined();
    const week = computeReliability(gapped, DEFAULT_SETTINGS).find((x) => x.id === "fault_found")!.windows[0]!;
    expect(week).toMatchObject({ bad: 11, left_out: 7 });
    // without any record, faults are judged as before
    expect(fault(base)).toMatchObject({ used: 18 });
  });

  it("does not judge releases", () => {
    const releases = [{ sha: "a", seenAt: ago(25 * HOUR) }, { sha: "b", seenAt: ago(25 * HOUR) }] as never;
    expect(burns({ ...empty(), releases }).filter((t) => t.id === "release_installed")).toEqual([]);
  });
});

describe("when a target has used its budget", () => {
  const spent = (input: ReliabilityInput) => spentTargets(computeReliability(input, DEFAULT_SETTINGS));

  it("is spent when the last 7 days have more bad minutes than the objective allows", () => {
    // 99%: 100.8 of 10080 minutes allowed. A branch red for 5 hours is bad for 4 (240 minutes).
    const [t] = spent(withRed(red("o/a", 5 * HOUR)));
    expect(t).toMatchObject({ id: "branches_green", used: 240, allowed: 100.8, over: 139.2 });
  });

  it("is not spent while some budget is left, and not when nothing was counted", () => {
    expect(spent(withRed(red("o/a", 2 * HOUR)))).toEqual([]); // 60 bad minutes of 100.8
    expect(spent(empty())).toEqual([]);
  });

  it("looks at 7 days, not 30: bad time of 10 days ago does not spend it", () => {
    expect(spent(withRed(red("o/a", 10 * DAY + 5 * HOUR, 10 * DAY)))).toEqual([]);
  });
});

describe("when a target has used most of its budget", () => {
  const lows = (input: ReliabilityInput, share?: number) => lowTargets(computeReliability(input, DEFAULT_SETTINGS), share);

  it("reports a target at 79% used, in words", () => {
    const found = lows(withRed(red("o/a", 140 * 60_000))); // 80 bad minutes of 100.8
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: "branches_green", used: 80, allowed: 100.8, spent: false });
    expect(usedPercent(found[0]!)).toBe(79);
    expect(lowText(found[0]!)).toBe("develop and main not red: 80 bad minutes in 7 days, 100.8 allowed, 79% used");
  });

  it("reports a target that is over budget as spent", () => {
    expect(lows(withRed(red("o/a", 5 * HOUR)))[0]).toMatchObject({ used: 240, spent: true });
  });

  it("reports nothing at 60% used, with nothing counted, for bad time older than 7 days, or below a custom share", () => {
    expect(lows(withRed(red("o/a", 2 * HOUR)))).toEqual([]);
    expect(lows(empty())).toEqual([]);
    expect(lows(withRed(red("o/a", 10 * DAY + 5 * HOUR, 10 * DAY)))).toEqual([]);
    expect(lows(withRed(red("o/a", 140 * 60_000)), 0.9)).toEqual([]);
  });
});

describe("per repository", () => {
  it("counts the red branches of a repository for that repository only", () => {
    const input = withRed(red("o/a", 5 * HOUR));
    expect(spentFor(input, DEFAULT_SETTINGS, "o/a", SELF).map((t) => t.id)).toEqual(["branches_green"]);
    expect(spentFor(input, DEFAULT_SETTINGS, "O/A", SELF).map((t) => t.id)).toEqual(["branches_green"]); // without case
    expect(spentFor(input, DEFAULT_SETTINGS, "o/b", SELF)).toEqual([]);
  });

  it("gives the Foundry's own records (updates, health, an incident without a repository) to its own repository only", () => {
    const input: ReliabilityInput = { ...withRed(red(undefined, 5 * HOUR)), releases: [{ commit: "a".repeat(40), seenAt: ago(3 * DAY) }], up: { version: 1, first: NOW.getTime() - DAY, days: {} } };
    expect(inputForRepo(input, SELF, SELF).incidents).toHaveLength(1);
    expect(inputForRepo(input, SELF, SELF).releases).toHaveLength(1);
    expect(inputForRepo(input, "o/b", SELF).incidents).toHaveLength(0);
    expect(inputForRepo(input, "o/b", SELF).releases).toHaveLength(0);
    expect(inputForRepo(input, "o/b", SELF).up.days).toEqual({});
    expect(inputForRepo(input, "o/b", undefined).incidents).toHaveLength(0);
    // A release not installed within 24 hours is bad for the own repository: 1 bad of 1 counted spends the 95% target.
    expect(spentFor(input, DEFAULT_SETTINGS, SELF, SELF).map((t) => t.id)).toEqual(expect.arrayContaining(["release_installed", "branches_green"]));
    expect(spentFor(input, DEFAULT_SETTINGS, "o/b", SELF)).toEqual([]);
  });

  it("judges the faults of every repository against the up record, health_up stays with the own one (#1916)", () => {
    const up = upFor(NOW.getTime() - 3 * DAY, NOW.getTime(), [NOW.getTime() - 6 * HOUR, NOW.getTime() - 3 * HOUR]);
    const finding = { repo: "o/b", firstSeen: ago(3 * HOUR - 30_000), detectableAt: ago(7 * HOUR) };
    const input = { ...empty(), up, findings: [finding] } as ReliabilityInput;
    const forB = inputForRepo(input, "o/b", SELF);
    expect(forB.up.days).toEqual({});
    expect(forB.monitorUp).toEqual(up);
    const window = (i: ReliabilityInput) => computeReliability(inputForRepo(i, "o/b", SELF), DEFAULT_SETTINGS).find((t) => t.id === "fault_found")!.windows[0]!;
    expect(window(input)).toMatchObject({ bad: 0, left_out: 1 });
    expect(spentFor(input, DEFAULT_SETTINGS, "o/b", SELF)).toEqual([]);
    const filled = { ...input, up: upFor(NOW.getTime() - 3 * DAY, NOW.getTime()) };
    expect(window(filled)).toMatchObject({ bad: 1, left_out: 0 });
  });

  it("keeps only the runs of the repository", () => {
    const run = (repo: string) => ({ runId: repo, vars: { github_repo: repo } }) as unknown as RunSummary;
    expect(inputForRepo({ ...empty(), runs: [run("o/a"), run("o/b")] }, "o/a", SELF).runs.map((r) => r.runId)).toEqual(["o/a"]);
  });
});

describe("what counts as reliability work", () => {
  const story = (number: number, labels: string[], body = "") => ({ number, labels: labels.map((name) => ({ name })), body });
  const epics = reliabilityEpics([
    { number: 10, title: "Epic: Reliability — a Foundry others can rely on", labels: [], body: "### Stories\n1. #11\n2. #12\n" },
    { number: 20, title: "Epic: New dashboards", labels: [], body: "### Stories\n1. #21\n" },
    { number: 30, title: "Something", labels: [{ name: "epic" }, { name: "reliability" }], body: "" },
    { number: 40, title: "Reliability of one story", labels: [], body: "**Epic:** #10\n" }, // a story, not an epic
  ]);

  it("finds the reliability epics: a title or a label says reliability, and the issue is an epic", () => {
    expect([...epics].sort((a, b) => a - b)).toEqual([10, 30]);
  });

  it("is a bug story, a story with the reliability label, or a story of a reliability epic", () => {
    expect(isReliabilityWork(story(1, ["bug"]), epics, ["bug"])).toBe(true);
    expect(isReliabilityWork(story(1, ["Reliability"]), epics, ["bug"])).toBe(true);
    expect(isReliabilityWork(story(11, [], "As an owner\n\n**Epic:** #10\n"), epics, ["bug"])).toBe(true);
    expect(isReliabilityWork(story(12, [], "Parent: #10"), epics, ["bug"])).toBe(true);
    expect(isReliabilityWork(story(13, [], "Part 2 of 4 of #30"), epics, ["bug"])).toBe(true);
  });

  it("is not a feature story, nor a story of another epic, nor a bug label that is not a priority label", () => {
    expect(isReliabilityWork(story(21, [], "**Epic:** #20"), epics, ["bug"])).toBe(false);
    expect(isReliabilityWork(story(50, ["enhancement"]), epics, ["bug"])).toBe(false);
    expect(isReliabilityWork(story(51, ["bug"]), epics, [])).toBe(false);
  });

  it("reads the epic a story names, outside code fences, and never the story itself", () => {
    expect(epicOf({ number: 5, body: "**Epic:** #10" })).toBe(10);
    expect(epicOf({ number: 5, body: "```\n**Epic:** #10\n```" })).toBeUndefined();
    expect(epicOf({ number: 10, body: "**Epic:** #10" })).toBeUndefined();
  });
});

describe("the rules", () => {
  const target = { id: "stories_unaided" as const, label: "Stories done without help", used: 4, allowed: 1.5, over: 2.5, counts: "stories" as const };

  it("holds feature stories only while the budget is spent, no override holds, and reliability work waits", () => {
    const on = budgetOf("o/a", [target], undefined, NOW);
    expect(on.active).toBe(true);
    expect(holdsFeature(on, true)).toBe(true);
    expect(holdsFeature(on, false)).toBe(false); // nothing waits: features may start
    expect(holdsFeature(budgetOf("o/a", [], undefined, NOW), true)).toBe(false);
    expect(holdsFeature(undefined, true)).toBe(false);
  });

  it("an override gives the normal order back until it ends", () => {
    const override = { until: ago(-2 * HOUR), by: "admin", at: ago(0) };
    const b = budgetOf("o/a", [target], override, NOW);
    expect(b.active).toBe(false);
    expect(b.override).toEqual(override);
    expect(holdsFeature(b, true)).toBe(false);
    const ended = budgetOf("o/a", [target], { ...override, until: ago(HOUR) }, NOW);
    expect(ended.active).toBe(true);
    expect(ended.override).toBeUndefined();
  });

  it("the notice says which target, by how much, and what is built first", () => {
    const text = noticeText("o/a", [target]);
    expect(text).toContain("o/a");
    expect(text).toContain("Stories done without help: 4 bad stories in 7 days, 1.5 allowed, 2.5 over");
    expect(text).toContain("Bug stories and stories of a reliability epic go first");
    expect(text).toContain("no new feature story starts");
    expect(budgetOf("o/a", [target], undefined, NOW).notice).toBe(text);
    expect(budgetOf("o/a", [], undefined, NOW).notice).toBeUndefined();
  });
});

describe("the record", () => {
  const target = { id: "branches_green" as const, label: "develop and main not red", used: 240, allowed: 100.8, over: 139.2, counts: "minutes" as const };

  it("tells once when the budget is spent, and once when it is back", () => {
    const file = join(tmp(), "reliability-budget.json");
    expect(settleBudget(file, "o/a", [target], NOW).change).toBe("on");
    const later = new Date(NOW.getTime() + HOUR);
    expect(settleBudget(file, "o/a", [target], later).change).toBeUndefined();
    expect(readBudgetFile(file).repos["o/a"]!.since).toBe(NOW.toISOString());
    const back = new Date(NOW.getTime() + 2 * HOUR);
    const settled = settleBudget(file, "o/a", [], back);
    expect(settled.change).toBe("off");
    expect(settled.budget.active).toBe(false);
    expect(settleBudget(file, "o/a", [], new Date(back.getTime() + HOUR)).change).toBeUndefined();
    expect(readBudgetFile(file).repos).toEqual({});
  });

  it("puts one line in the digest of the day the budget came back, and no line for a budget that is still spent", () => {
    const file = join(tmp(), "reliability-budget.json");
    settleBudget(file, "o/a", [target], NOW);
    expect(backLines(file, new Date(NOW.getTime() + HOUR))).toEqual([]);
    const back = new Date(NOW.getTime() + 2 * HOUR);
    settleBudget(file, "o/a", [], back);
    expect(backLines(file, back)).toEqual([backText("o/a", ["develop and main not red"])]);
    expect(backLines(file, back)[0]).toContain("normal order is back");
    expect(backLines(file, new Date(back.getTime() + 2 * DAY))).toEqual([]);
  });

  it("keeps an override for the time set, then forgets it", () => {
    const file = join(tmp(), "reliability-budget.json");
    settleBudget(file, "o/a", [target], NOW);
    const o = setOverride(file, "o/a", "admin-1", 6, NOW)!;
    expect(o.until).toBe(new Date(NOW.getTime() + 6 * HOUR).toISOString());
    expect(settleBudget(file, "o/a", [target], new Date(NOW.getTime() + HOUR)).budget).toMatchObject({ active: false, override: { by: "admin-1" } });
    expect(settleBudget(file, "o/a", [target], new Date(NOW.getTime() + 7 * HOUR)).budget.active).toBe(true);
    expect(setOverride(file, "o/a", "admin-1", 0, NOW)).toBeUndefined();
    expect(readBudgetFile(file).repos["o/a"]!.override).toBeUndefined();
  });

  it("refuses an override longer than a week or below 0, and reads a broken file as empty", () => {
    const file = join(tmp(), "reliability-budget.json");
    expect(() => setOverride(file, "o/a", "x", 169, NOW)).toThrow(RangeError);
    expect(() => setOverride(file, "o/a", "x", -1, NOW)).toThrow(RangeError);
    expect(readBudgetFile(join(tmp(), "none.json"))).toEqual({ version: 1, repos: {}, ended: [] });
  });
});

describe("POST /api/reliability/override", () => {
  const admin = { id: "6f1f2f4e-3c1a-4c53-9a53-0a4b8d0a1111", role: "admin" } as never;
  const call = async (body: unknown, user: never = admin) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json" } }) as never;
    const out: { status?: number; body?: string } = {};
    const res = { writeHead: (s: number) => { out.status = s; }, end: (b: string) => { out.body = b; } } as never;
    try {
      await reliabilityRoutes({} as never, req, res, ["reliability", "override"], "POST", user);
    } catch (e) {
      return { status: (e as { status?: number }).status ?? 500, body: (e as Error).message };
    }
    return { status: out.status, body: out.body };
  };

  it("sets the override for an admin and writes one audit line", async () => {
    const r = await call({ repo: "o/a", hours: 12 });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body!).override.by).toBe((admin as { id: string }).id);
    const lines = readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const line = lines.at(-1);
    expect(line).toMatchObject({ action: "budget-override", result: "ok", target: "o/a", by: (admin as { id: string }).id });
    expect(line.detail).toMatch(/^normal order until 20/);
    expect((await call({ repo: "o/a", hours: 0 })).status).toBe(200);
    expect(readFileSync(auditPath(), "utf8")).toContain("override cleared");
  });

  it("refuses a user, a bad repository and bad hours", async () => {
    expect((await call({ repo: "o/a", hours: 1 }, { id: "u", role: "user" } as never)).status).toBe(403);
    expect((await call({ repo: "nope", hours: 1 })).status).toBe(400);
    expect((await call({ repo: "o/a" })).status).toBe(400);
    expect((await call({ repo: "o/a", hours: 1000 })).status).toBe(400);
  });
});
