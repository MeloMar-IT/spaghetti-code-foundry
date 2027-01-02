// The delivery measures (#1794): src/delivery-measures.ts and the story scan of src/server/api-delivery-measures.ts. Pure unit tests with fixed times.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  changeFailureRate, computeDeliveryMeasures, deployFrequency, leadTimes, leftOutSentence, timeToRestore,
  type CheckEv, type Contains, type DeliveryEvents, type DeployEv, type RollbackEv,
} from "../src/delivery-measures.js";
import type { RunBrief } from "../src/engine/state.js";
import { MAX_SAFE_RUNS } from "../src/server/api-safe-points.js";
import { firstCommitAt, measureRepo, parseDeliveryQuery, storiesOf, type SlimSteps } from "../src/server/api-delivery-measures.js";

const NOW = Date.parse("2030-02-01T00:00:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const ago = (ms: number): number => NOW - ms;
const sha = (c: string): string => c.repeat(40);

const dep = (id: string, at: number, state: DeployEv["state"] = "succeeded", commit = sha("a")): DeployEv => ({ id, at, commit, state });
const chk = (id: string, deployId: string, at: number, state: CheckEv["state"]): CheckEv => ({ id, deployId, at, state });
const ev = (over: Partial<DeliveryEvents> = {}): DeliveryEvents => ({ deploys: [], checks: [], rollbacks: [], ...over });
const never: Contains = async () => null;

describe("deploys per day and the change failure rate", () => {
  it("gives zero for no deploys", async () => {
    const m = await computeDeliveryMeasures({ now: NOW, days: 7, events: ev(), stories: [], contains: never });
    expect(m.deploys).toBe(0);
    expect(m.enough).toBe(false);
    expect(m.deployFrequency).toEqual({ perDay: 0, count: 0 });
    expect(m.changeFailureRate).toEqual({ value: null, failed: 0, count: 0 });
    expect(m.timeToRestore).toEqual({ medianMs: null, count: 0, open: 0 });
    expect(m.leadTime.medianMs).toBeNull();
    expect(leftOutSentence(m)).toBe("Nothing is left out.");
  });

  it("rounds one deploy to two places and is not enough data", async () => {
    const events = ev({ deploys: [dep("d1", ago(DAY))] });
    const w = await computeDeliveryMeasures({ now: NOW, days: 7, events, stories: [], contains: never });
    const m = await computeDeliveryMeasures({ now: NOW, days: 30, events, stories: [], contains: never });
    expect(w.deployFrequency.perDay).toBe(0.14);
    expect(m.deployFrequency.perDay).toBe(0.03);
    expect(w.enough).toBe(false);
  });

  it("does not count a deploy outside the window, and counts only successes for the frequency", () => {
    const events = ev({ deploys: [dep("old", ago(40 * DAY)), dep("ok", ago(DAY)), dep("bad", ago(2 * DAY), "failed")] });
    expect(deployFrequency(events, NOW - 30 * DAY, NOW, 30).count).toBe(1);
    expect(changeFailureRate(events, NOW - 30 * DAY, NOW).count).toBe(2);
  });

  it("gives 2/3 for a failed check and a rollback, with a deploy that has both counted once", () => {
    const events = ev({
      deploys: [dep("a", ago(3 * DAY)), dep("b", ago(2 * DAY), "failed"), dep("c", ago(DAY))],
      checks: [chk("k1", "a", ago(3 * DAY - HOUR), "failed"), chk("k2", "c", ago(DAY - HOUR), "failed")],
      rollbacks: [{ id: "r1", deployId: "c", rollbackDeployId: "x", at: ago(DAY - 2 * HOUR) }, { id: "r2", deployId: "b", rollbackDeployId: "y", at: ago(DAY) }],
    });
    const r = changeFailureRate(events, NOW - 7 * DAY, NOW);
    expect(r.count).toBe(3);
    expect(r.failed).toBe(3);
    const two = changeFailureRate({ ...events, rollbacks: [events.rollbacks[0]!] }, NOW - 7 * DAY, NOW);
    expect(two.failed).toBe(2);
    expect(two.value).toBeCloseTo(2 / 3, 10);
  });
});

describe("time to restore", () => {
  const span = { from: NOW - 30 * DAY, to: NOW };
  it("is the time from a failed check to the next passing check", () => {
    const events = ev({ checks: [chk("1", "a", ago(10 * HOUR), "failed"), chk("2", "a", ago(8 * HOUR), "passed")] });
    expect(timeToRestore(events, span.from, span.to)).toEqual({ medianMs: 2 * HOUR, count: 1, open: 0 });
  });

  it("ignores a pass before the failure", () => {
    const events = ev({ checks: [chk("0", "a", ago(12 * HOUR), "passed"), chk("1", "a", ago(10 * HOUR), "failed"), chk("2", "a", ago(9 * HOUR), "passed")] });
    expect(timeToRestore(events, span.from, span.to).medianMs).toBe(HOUR);
  });

  it("makes one episode of two failures that a successful rollback deploy ends", () => {
    const events = ev({
      deploys: [dep("rb", ago(10 * HOUR - 30 * MIN))],
      checks: [chk("1", "a", ago(10 * HOUR), "failed"), chk("2", "a", ago(10 * HOUR - 5 * MIN), "failed")],
      rollbacks: [{ id: "p", deployId: "a", rollbackDeployId: "rb", at: ago(10 * HOUR - MIN) }],
    });
    expect(timeToRestore(events, span.from, span.to)).toEqual({ medianMs: 30 * MIN, count: 1, open: 0 });
  });

  it("leaves the episode open when the rollback deploy failed, and counts an open failure apart", () => {
    const rollbacks: RollbackEv[] = [{ id: "p", deployId: "a", rollbackDeployId: "rb", at: ago(9 * HOUR) }];
    const events = ev({ deploys: [dep("rb", ago(9 * HOUR), "failed")], checks: [chk("1", "a", ago(10 * HOUR), "failed")], rollbacks });
    expect(timeToRestore(events, span.from, span.to)).toEqual({ medianMs: null, count: 0, open: 1 });
  });
});

describe("lead time", () => {
  const deploys = [dep("d1", ago(5 * DAY), "succeeded", sha("1")), dep("d2", ago(3 * DAY), "succeeded", sha("2")), dep("d3", ago(DAY), "succeeded", sha("3"))];
  const events = ev({ deploys });
  const span = { from: NOW - 30 * DAY, to: NOW };
  // a change is in every deploy at or after the one that carries its own commit
  const order = ["1", "2", "3"];
  const contains: Contains = async (story, deploy) => order.indexOf(deploy[0]!) >= order.indexOf(story[0]!);

  it("takes the first deploy that contains the story, and gives the exact median and 90th percentile", async () => {
    const stories = [
      { commit: sha("1"), startMs: ago(5 * DAY + 2 * HOUR) },
      { commit: sha("2"), startMs: ago(3 * DAY + 4 * HOUR) },
      { commit: sha("3"), startMs: ago(DAY + 10 * HOUR) },
    ];
    const r = await leadTimes(stories, events, { ...span, contains });
    expect(r.times).toEqual([2 * HOUR, 4 * HOUR, 10 * HOUR]);
    const m = await computeDeliveryMeasures({ now: NOW, days: 30, events, stories, contains });
    expect(m.leadTime).toMatchObject({ medianMs: 4 * HOUR, p90Ms: 10 * HOUR, count: 3, notMatched: 0, noStart: 0 });
  });

  it("asks no question when the commit is the deployed one, and counts a story delivered before the window out", async () => {
    let calls = 0;
    const counted: Contains = async (a, b) => { calls++; return contains(a, b); };
    const r = await leadTimes([{ commit: sha("1"), startMs: ago(5 * DAY + HOUR) }], events, { ...span, contains: counted });
    expect(calls).toBe(0);
    expect(r.times).toEqual([HOUR]);
    const before = await leadTimes([{ commit: sha("1"), startMs: ago(5 * DAY + HOUR) }], events, { from: NOW - 2 * DAY, to: NOW, contains: counted });
    expect(before).toEqual({ times: [], notMatched: 0, noStart: 0 });
  });

  it("counts a story without a start, a null answer, a passed budget and the check cap apart", async () => {
    const started = { commit: sha("3"), startMs: ago(6 * DAY) };
    expect((await leadTimes([{ commit: sha("3") }], events, { ...span, contains })).noStart).toBe(1);
    expect((await leadTimes([started], events, { ...span, contains: never })).notMatched).toBe(1);
    expect((await leadTimes([started], events, { ...span, contains, maxChecks: 0 })).notMatched).toBe(1);
    const over = { late: Promise.resolve(), passed: () => true };
    expect((await leadTimes([started], events, { ...span, contains, budget: over })).notMatched).toBe(1);
  });

  it("counts a check that outlives the budget as not matched", async () => {
    const slow: Contains = () => new Promise<boolean>(() => undefined);
    const budget = { late: Promise.resolve(), passed: () => false };
    const r = await leadTimes([{ commit: sha("3"), startMs: ago(6 * DAY) }], events, { ...span, contains: slow, budget });
    expect(r.notMatched).toBe(1);
  });

  it("does not let a rollback deploy of an older commit take a story that was delivered earlier", async () => {
    const withRollback = ev({ deploys: [...deploys, dep("d4", ago(HOUR), "succeeded", sha("1"))] });
    const r = await leadTimes([{ commit: sha("2"), startMs: ago(3 * DAY + HOUR) }], withRollback, { ...span, contains });
    expect(r.times).toEqual([HOUR]);
  });
});

describe("what is left out", () => {
  it("names the start of the history, the cap, and stories that could not be matched", async () => {
    const since = ago(10 * DAY);
    const m = await computeDeliveryMeasures({ now: NOW, days: 30, events: ev({ since }), stories: [{ commit: sha("1") }], contains: never });
    expect(m.since).toBe(new Date(since).toISOString());
    expect(leftOutSentence(m)).toContain("Deploys before 2030-01-22 are not counted");
    expect(leftOutSentence(m)).toContain("1 story has no known first-commit time");
    const cut = await computeDeliveryMeasures({ now: NOW, days: 30, events: ev({ since: ago(60 * DAY), cutAt: ago(5 * DAY) }), stories: [], contains: never });
    expect(cut.partial).toBe(true);
    expect(cut.since).toBe(new Date(ago(5 * DAY)).toISOString());
    expect(leftOutSentence(cut)).toContain("too many events");
  });
});

describe("parseDeliveryQuery", () => {
  const q = (s: string) => parseDeliveryQuery(new URLSearchParams(s));
  it("takes 7 and 30, and 30 by default", () => {
    expect(q("days=7").days).toBe(7);
    expect(q("days=30&repo=acme/app")).toEqual({ days: 30, repo: "acme/app" });
    expect(q("").days).toBe(30);
  });
  it("refuses other days and an empty repo", () => {
    for (const bad of ["days=14", "days=abc", "days=", "repo="]) expect(() => q(bad)).toThrow(/days must be 7 or 30|invalid repo/);
  });
});

describe("the stories of a repository", () => {
  const step = (id: string, output: string, startedAt: string, durationMs = 1000, ok = true) => ({ id, ok, output, startedAt, durationMs });
  const brief = (runId: string, issue: string, finishedAt: string, over: Partial<RunBrief> = {}): RunBrief => ({
    runId, dirName: runId, flow: "issue-gitflow", status: "succeeded", startedAt: finishedAt, finishedAt, runDir: `/x/${runId}`, updatedAt: finishedAt, githubRepo: "Acme/App", issue, ...over,
  });
  const runs: Record<string, SlimSteps> = {
    r1: { history: [step("build/commit", "committed", "2030-01-20T10:00:00.000Z"), step("push_develop", `COMMIT: ${sha("a")}\n`, "2030-01-20T11:00:00.000Z")] },
    r2: { history: [step("commit", "already committed by this run:", "2030-01-21T10:00:00.000Z"), step("push_develop", `COMMIT: ${sha("b")}\n`, "2030-01-21T11:00:00.000Z")] },
    r3: { history: [step("commit", "RISKY_RECHECK: x", "2030-01-22T10:00:00.000Z")] },
  };
  const slimOf = (d: string): SlimSteps | undefined => runs[d];

  it("reads the first commit that made one", () => {
    expect(firstCommitAt(runs.r1!)).toBe(Date.parse("2030-01-20T10:00:01.000Z"));
    expect(firstCommitAt(runs.r2!)).toBeUndefined();
    expect(firstCommitAt(runs.r3!)).toBeUndefined();
  });

  it("orders stories by push, takes the earliest first commit over all runs, and ignores other repositories and local tests", async () => {
    const briefs = [
      brief("r1", "1", "2030-01-20T12:00:00.000Z"),
      brief("r2", "2", "2030-01-21T12:00:00.000Z"),
      brief("r3", "1", "2030-01-22T12:00:00.000Z", { githubRepo: "other/repo" }),
      brief("r1", "9", "2030-01-22T12:00:00.000Z", { localTest: true }),
    ];
    const r = await storiesOf(briefs, "acme/app", slimOf, { now: NOW });
    expect(r.cut).toBe(false);
    expect(r.stories).toEqual([{ commit: sha("a"), startMs: Date.parse("2030-01-20T10:00:01.000Z") }, { commit: sha("b") }]);
  });

  it("stops at a passed budget and says so", async () => {
    const r = await storiesOf([brief("r1", "1", "2030-01-20T12:00:00.000Z")], "acme/app", slimOf, { now: NOW, budget: { passed: () => true } });
    expect(r).toEqual({ stories: [], cut: true });
  });

  it("reports a scan that hit the run cap as cut", async () => {
    const many = Array.from({ length: MAX_SAFE_RUNS + 1 }, (_, i) => brief(`x${i}`, "1", "2030-01-20T12:00:00.000Z"));
    const r = await storiesOf(many, "acme/app", () => undefined, { now: NOW });
    expect(r.cut).toBe(true);
  });

  it("says in the answer of a repository that the scan stopped early, and does not say that nothing is left out", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "delivery-measures-")));
    const saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
    try {
      const expired = { late: Promise.resolve(), passed: () => true, stop: () => undefined };
      const r = await measureRepo({
        owner: undefined, name: "acme/app", environment: "production", days: 30,
        briefs: [brief("r1", "1", "2030-01-20T12:00:00.000Z")], slimOf, now: NOW, budget: expired,
      });
      expect(r.leftOut).toContain("The scan of runs stopped early, so stories may be missing.");
      expect(r.leftOut).not.toContain("Nothing is left out.");
    } finally {
      if (saved === undefined) delete process.env.FACTORY_HOME;
      else process.env.FACTORY_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
