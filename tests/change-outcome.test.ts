import { describe, expect, it } from "vitest";
import type { SettingBackup } from "../src/repos/setting-backups.js";
import {
  OUTCOME_MIN_STEPS,
  changeOutcome,
  changeOutcomeLine,
  periodOf,
  queuedAtOf,
  repoStatKey,
  settingChangeOf,
  settingChangeOutcomes,
  type OutcomeSources,
  type SettingChange,
} from "../src/monitor/change-outcome.js";
import type { StepFailure, StepStat } from "../src/monitor/step-stats.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const iso = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();

/** A run id as the scheduler makes it: the time it was queued (UTC) and a tag. */
const stamp = (ms: number, tag: string): string => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${tag}`;
const stat = (daysAgo: number, o: Partial<StepStat> = {}): StepStat => {
  const base: StepStat = { v: 1, at: iso(daysAgo), runId: "", flow: "story", repo: "owner/repo", step: "build", visit: 1, type: "shell", ok: true, ms: 10_000, ...o };
  // by default a run is queued when its step starts
  return { ...base, runId: o.runId ?? stamp(Date.parse(base.at) - base.ms, "r") };
};
const many = (n: number, daysAgo: number, o: Partial<StepStat> = {}): StepStat[] =>
  Array.from({ length: n }, (_, i) => stat(daysAgo - i * 0.001, { runId: stamp(NOW.getTime() - (daysAgo - i * 0.001) * DAY - 10_000, String(i)), ...o }));
const failing = (n: number, daysAgo: number, failure: StepFailure = "error"): StepStat[] => many(n, daysAgo, { ok: false, failure });
const change = (daysAgo: number, o: Partial<SettingChange> = {}): SettingChange => ({
  id: `c${daysAgo}`, at: iso(daysAgo), repo: "owner/repo", watcherId: "w1", paths: ["max_per_tick"], ...o,
});
const backup = (o: Partial<SettingBackup> = {}): SettingBackup => ({
  id: "b1", at: iso(1), by: "u", actor: "person", kind: "watcher", action: "change", repoId: "rid", watcherId: "w1",
  before: { vars: { test_slots: "2" } }, after: { vars: { test_slots: "changed-fake-value" } }, ...o,
});
const key = (id: string) => (id === "rid" ? "owner/repo" : undefined);

describe("periodOf", () => {
  it("gives the window and the measures of the setting kind", () => {
    expect(periodOf(["max_per_tick"])).toEqual({ days: 3, measures: ["failedPct", "slotWaitMs", "medianMs"] });
    expect(periodOf(["vars.release_pr_waits"])).toEqual({ days: 14, measures: ["failedPct", "medianMs"] });
    expect(periodOf(["vars.verify_timeout_min"]).days).toBe(7);
    expect(periodOf(["label"])).toEqual({ days: 7, measures: ["failedPct", "medianMs"] });
    expect(periodOf(["max_per_tick", "vars.release_pr_waits"])).toEqual({ days: 14, measures: ["failedPct", "slotWaitMs", "medianMs"] });
    expect(periodOf(["toString"]).days).toBe(7);
  });
});

describe("repoStatKey", () => {
  it("is the lower case GitHub name, or the local name", () => {
    expect(repoStatKey({ id: "a", url: "https://github.com/Acme/App" })).toBe("acme/app");
    expect(repoStatKey({ id: "0123456789", url: "/home/me/My Repo", method: "local" })).toBe("local:my-repo-01234567");
    expect(repoStatKey({ id: "a", url: "not a url" })).toBeUndefined();
  });

  it("a name longer than the step line keeps (120 characters) matches the lines that were written", () => {
    const owner = "o".repeat(39);
    const name = "r".repeat(100);
    const key = repoStatKey({ id: "a", url: `https://github.com/${owner}/${name}` });
    expect(key).toBe(`${owner}/${name}`.slice(0, 120));
    const after = many(20, 8, { repo: key });
    const outcome = changeOutcome(change(10, { repo: key }), [...many(20, 12, { repo: key }), ...after], [], NOW);
    expect(outcome.after.steps).toBe(20);
  });
});

describe("settingChangeOf", () => {
  it("shortens and sorts the changed settings", () => {
    const c = settingChangeOf(backup({ before: { label: "a", vars: { test_slots: "2" }, priority_labels: ["x"] }, after: { label: "b", vars: { test_slots: "3" }, priority_labels: ["y"] } }), key);
    expect(c?.paths).toEqual(["label", "priority_labels", "vars.test_slots"]);
    expect(c).toMatchObject({ repo: "owner/repo", watcherId: "w1", id: "b1" });
  });

  it("uses the paths of a withheld backup", () => {
    const c = settingChangeOf(backup({ withheld: true, before: null, after: null, paths: ["vars.test_slots.x", "max_per_tick"] }), key);
    expect(c?.paths).toEqual(["max_per_tick", "vars.test_slots"]);
  });

  it("skips adds, removes, undo of an add or remove, unknown repositories, bad times and no change", () => {
    expect(settingChangeOf(backup({ action: "add", before: null }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ action: "remove", after: null }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ action: "undo", after: null }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ action: "undo", before: null }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ action: "undo", withheld: true, before: null, after: null, paths: ["label"] }), key)?.paths).toEqual(["label"]);
    expect(settingChangeOf(backup({ repoId: "gone" }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ at: "yesterday" }), key)).toBeUndefined();
    expect(settingChangeOf(backup({ before: { a: 1 }, after: { a: 1 } }), key)).toBeUndefined();
  });

  it("lets an unreadable repository store through: it is not a deleted repository", () => {
    expect(() => settingChangeOf(backup(), () => { throw new Error("store broken"); })).toThrow(/store broken/);
  });
});

describe("changeOutcome", () => {
  const c = change(5, { paths: ["vars.verify_timeout_min"] }); // 7 days: after window is open
  const done = change(10, { paths: ["max_per_tick"] }); // 3 days: complete

  it("better: the failed share drops by 5 points and by a quarter", () => {
    const stats = [...failing(4, 12), ...many(16, 12.1), ...many(20, 8)];
    const o = changeOutcome(done, stats, [], NOW);
    expect(o).toMatchObject({ verdict: "better", final: true, days: 3 });
    expect(o.before).toMatchObject({ steps: 20, failed: 4, failedPct: 20 });
    expect(o.after).toMatchObject({ steps: 20, failed: 0, failedPct: 0 });
  });

  it("worse: a rising failed share wins over a faster median", () => {
    const stats = [...many(20, 12), ...failing(5, 8), ...many(15, 8.1, { ms: 1000 })];
    const o = changeOutcome(done, stats, [], NOW);
    expect(o.verdict).toBe("worse");
    expect(o.why).toContain("failed share");
  });

  it("failed share boundaries use unrounded numbers", () => {
    // before 20% -> after 15% is 5 points but only a quarter: exactly at the edge, better
    const edge = [...failing(4, 12), ...many(16, 12.1), ...failing(3, 8), ...many(17, 8.1)];
    expect(changeOutcome(done, edge, [], NOW).verdict).toBe("better");
    // 20% -> 15.5% (31 of 200 steps vs 40 of 200) is under 5 points: no clear difference
    const near = [...failing(40, 12), ...many(160, 12.1), ...failing(31, 8), ...many(169, 8.1)];
    expect(changeOutcome(done, near, [], NOW).why).toBe("no clear difference");
    // from zero: 5 points is enough to be worse
    const zero = [...many(20, 12), ...failing(1, 8), ...many(19, 8.1)];
    expect(changeOutcome(done, zero, [], NOW).verdict).toBe("worse");
  });

  it("unclear with too few steps, naming the side", () => {
    const o = changeOutcome(done, [...many(20, 12), ...many(9, 8)], [], NOW);
    expect(o.verdict).toBe("unclear");
    expect(o.why).toBe(`too few steps: after 9 of ${OUTCOME_MIN_STEPS}`);
  });

  it("held and limit failures are not counted as steps: they cannot make a change look better", () => {
    const stats = [...failing(4, 12), ...many(16, 12.1), ...many(10, 8), ...failing(10, 8.1, "held"), ...failing(10, 8.2, "limit"), ...failing(10, 8.3, "network")];
    const o = changeOutcome(done, stats, [], NOW);
    expect(o.after.steps).toBe(10);
    expect(o.after.failed).toBe(0);
    // too few eligible steps on the after side: the excluded ones do not help
    const few = changeOutcome(done, [...many(20, 12), ...many(5, 8), ...failing(30, 8.1, "held")], [], NOW);
    expect(few.why).toBe("too few steps: after 5 of 10");
  });

  it("network failures count for release waits", () => {
    const rel = change(20, { paths: ["vars.release_pr_waits"] });
    const stats = [...many(20, 25), ...many(10, 15), ...failing(10, 15.1, "network")];
    const o = changeOutcome(rel, stats, [], NOW);
    expect(o.after.failed).toBe(10);
    expect(o.verdict).toBe("worse");
  });

  it("mixed: one time better, another worse", () => {
    const o = changeOutcome(done, [...many(20, 12, { ms: 10_000, slotWaitMs: 10_000 }), ...many(20, 8, { ms: 15_000, slotWaitMs: 2000 })], [], NOW);
    expect(o.verdict).toBe("unclear");
    expect(o.why).toBe("mixed: slot wait better, median worse");
  });

  it("no clear difference: small moves, or a big share that is under one second", () => {
    expect(changeOutcome(done, [...many(20, 12), ...many(20, 8, { ms: 11_000 })], [], NOW).why).toBe("no clear difference");
    const quick = changeOutcome(done, [...many(20, 12, { ms: 1000 }), ...many(20, 8, { ms: 1300 })], [], NOW);
    expect(quick).toMatchObject({ verdict: "unclear", why: "no clear difference" });
  });

  it("a step that started before the change and ended after it is in neither window", () => {
    // started 11.5 days ago (before the change at 10 days ago), ended 9.5 days ago (after it): its settings are not known
    const straddler = stat(9.5, { ms: 2 * DAY, runId: stamp(NOW.getTime() - 11.5 * DAY, "long") });
    const o = changeOutcome(done, [...many(20, 12), ...many(20, 8), straddler], [], NOW);
    expect(o.before.steps).toBe(20);
    expect(o.after.steps).toBe(20);
    expect(o.after.runs).toBe(20);
  });

  it("a run that started before the change is not after it; a run that started before the earlier change is not in the baseline", () => {
    // run-x: a step 10.5 days ago (before the change at 10 days ago), a later step 8 days ago: the run started with the old settings
    const queuedX = stamp(NOW.getTime() - 10.5 * DAY - 10_000, "x");
    const early = stat(10.5, { runId: queuedX });
    const late = stat(8, { runId: queuedX });
    const o = changeOutcome(done, [...many(20, 12), ...many(20, 8.5), early, late], [], NOW);
    expect(o.before.steps).toBe(21);
    expect(o.after.steps).toBe(20);
    // an earlier change at 11 days ago: a step that started at 11.5 and ended at 10.5 is not in the baseline
    const earlier = change(11, { paths: ["label"] });
    const spanning = stat(10.5, { ms: DAY, runId: stamp(NOW.getTime() - 11.5 * DAY, "span") });
    const cut = changeOutcome(done, [...many(20, 10.8), ...many(20, 8.5), spanning], [earlier], NOW);
    expect(cut.before.steps).toBe(20);
    expect(cut.before.from).toBe(earlier.at);
  });

  it("does not take a shift between slow and quick steps for an improvement", () => {
    const slowFail = (n: number, d: number) => many(n, d, { step: "build", ok: false, failure: "error", ms: 30_000 });
    const quick = (n: number, d: number) => many(n, d, { step: "cleanup", ms: 1000 });
    // the steps are the same, only 15 build + 5 cleanup became 5 build + 15 cleanup: pooled, the failed share falls 75% -> 25% and the median 30 s -> 1 s
    const o = changeOutcome(done, [...slowFail(15, 12), ...quick(5, 12.5), ...slowFail(5, 8), ...quick(15, 8.5)], [], NOW);
    expect(o.verdict).toBe("unclear");
    expect(o.why).toBe("no clear difference");
    expect(o.before.failedPct).toBeCloseTo(o.after.failedPct, 9);
    expect(o.before.medianMs).toBe(o.after.medianMs);
  });

  it("is unclear when the steps of the two periods are not the same steps", () => {
    const o = changeOutcome(done, [...many(20, 12, { step: "build", ms: 30_000 }), ...many(20, 8, { step: "housekeeping", ms: 1000 })], [], NOW);
    expect(o.verdict).toBe("unclear");
    expect(o.why).toMatch(/^different steps: 0% of the steps before and 0% after/);
  });

  it("is unclear when step lines could not be read, and keeps the numbers", () => {
    const stats = [...failing(4, 12), ...many(16, 12.1), ...many(20, 8)];
    const o = changeOutcome(done, stats, [], NOW, { incomplete: true });
    expect(o.verdict).toBe("unclear");
    expect(o.why).toMatch(/^the step measures are incomplete/);
    expect(o.after.steps).toBe(20);
    expect(changeOutcome(done, stats, [], NOW).verdict).toBe("better");
  });

  it("a lost line makes only the windows that hold its time unclear", () => {
    const stats = [...failing(4, 12), ...many(16, 12.1), ...many(20, 8)];
    const at = (daysAgo: number) => Date.parse(iso(daysAgo));
    // done is at 10 days ago, 3 days: the windows are 13 to 10 days ago (before) and 10 to 7 days ago (after)
    expect(changeOutcome(done, stats, [], NOW, { lostAt: [at(8)] }).verdict).toBe("unclear");
    expect(changeOutcome(done, stats, [], NOW, { lostAt: [at(12)] }).why).toMatch(/^the step measures are incomplete/);
    expect(changeOutcome(done, stats, [], NOW, { lostAt: [at(20), at(1)] }).verdict).toBe("better");
  });

  it("a run is placed by the time it was queued (the time in its id), not by its first step", () => {
    // done is at 2026-11-30T12:00Z. Queued an hour before the change, first step 2.4 hours after it: it has the old settings.
    const old = stat(9.9, { runId: "20261130-110000-abcd" });
    // queued an hour after the change: the new settings
    const fresh = stat(9.8, { runId: "20261130-130000-abcd" });
    const o = changeOutcome(done, [...many(20, 12), ...many(20, 8.5), old, fresh], [], NOW);
    expect(o.after.steps).toBe(21);
    expect(o.after.runs).toBe(21);
    // queued before the earlier change at 11 days ago: not in the baseline
    const earlier = change(11, { paths: ["label"] });
    const queuedEarly = stat(10.5, { runId: "20261129-100000-abcd" });
    const cut = changeOutcome(done, [...many(20, 10.8), ...many(20, 8.5), queuedEarly], [earlier], NOW);
    expect(cut.before.steps).toBe(20);
  });

  it("is unclear when a run has no queue time in its id and has a step in the windows: it may have run with the old settings", () => {
    const odd = stat(8.5, { runId: "run-without-time" });
    const o = changeOutcome(done, [...many(20, 12), ...many(20, 8), odd], [], NOW);
    expect(o.verdict).toBe("unclear");
    expect(o.why).toMatch(/queue time is not known/);
    // outside both windows it does not matter
    expect(changeOutcome(done, [...many(20, 12), ...many(20, 8), stat(40, { runId: "run-without-time" })], [], NOW).why).toBe("no clear difference");
  });

  it("queuedAtOf reads the time of an id, and nothing from another shape", () => {
    expect(queuedAtOf("20261130-110000-abcd")).toBe(Date.parse("2026-11-30T11:00:00.000Z"));
    expect(queuedAtOf("r1")).toBeUndefined();
    expect(queuedAtOf("20261330-110000-abcd")).toBeUndefined();
  });

  it("ignores lines of another repository", () => {
    const o = changeOutcome(done, [...many(20, 12), ...many(20, 8), ...many(50, 8, { repo: "other/repo" })], [], NOW);
    expect(o.after.steps).toBe(20);
  });

  it("cuts the windows at the other changes of the same repository, and at now", () => {
    const earlier = change(11, { paths: ["label"] });
    const next = change(8, { paths: ["label"] });
    const otherRepo = change(9, { repo: "x/y" });
    const o = changeOutcome(done, [], [earlier, next, otherRepo, done], NOW);
    expect(o.before.from).toBe(earlier.at);
    expect(o.after.to).toBe(next.at);
    expect(o.final).toBe(true);
    const open = changeOutcome(c, [], [], NOW);
    expect(open.final).toBe(false);
    expect(open.after.to).toBe(NOW.toISOString());
    expect(open.before.from).toBe(iso(12));
  });

  it("an open window is not final for a 3 day kind one day old", () => {
    expect(changeOutcome(change(1), [], [], NOW).final).toBe(false);
  });

  it("empty stats, a bad time and a future change give unclear without throwing", () => {
    expect(changeOutcome(done, [], [], NOW)).toMatchObject({ verdict: "unclear", before: { steps: 0 }, after: { steps: 0 } });
    const bad = changeOutcome(change(1, { at: "nope" }), many(20, 1), [change(2, { at: "also nope" })], NOW);
    expect(bad.verdict).toBe("unclear");
    const future = changeOutcome(change(-2), many(20, 1), [], NOW);
    expect(future.verdict).toBe("unclear");
    expect(Date.parse(future.after.to)).toBeGreaterThanOrEqual(Date.parse(future.after.from));
  });
});

describe("changeOutcomeLine", () => {
  it("shows names and numbers, marks an open window, and holds no value", () => {
    const c = settingChangeOf(backup({ at: iso(10) }), key)!;
    const stats = [...failing(4, 12), ...many(16, 12.1), ...many(20, 8, { ms: 7000 })];
    const closed = changeOutcome(c, stats, [], NOW);
    const line = changeOutcomeLine(closed);
    expect(line).toMatch(/^2026-11-30 12:00 w1 vars\.test_slots: better — /);
    expect(line).toContain("failed 20.0% -> 0.0%");
    expect(line).toContain("median 10.0s -> 7.0s");
    expect(line).toContain("(20 -> 20 steps, 3 days)");
    expect(line).not.toContain("changed-fake-value");
    expect(line).not.toContain("so far");
    const open = changeOutcomeLine(changeOutcome(change(1), [], [], NOW));
    expect(open).toContain("unclear so far");
  });
});

describe("settingChangeOutcomes", () => {
  it("lists the recent changes newest first and asks for the step lines of the windows", () => {
    const asked: number[] = [];
    const sources: OutcomeSources = {
      backups: () => [
        backup({ id: "old", at: iso(40) }),
        backup({ id: "a", at: iso(5) }),
        backup({ id: "b", at: iso(2) }),
        backup({ id: "gone", at: iso(1), repoId: "gone" }),
        backup({ id: "add", at: iso(1), action: "add", before: null }),
        backup({ id: "bad", at: "garbage" }),
        backup({ id: "future", at: iso(-3) }),
      ],
      repoKey: key,
      stats: (since) => {
        asked.push(since);
        return { stats: [], incomplete: false };
      },
    };
    const list = settingChangeOutcomes({ now: NOW, days: 30, sources });
    expect(list.map((o) => o.change.id)).toEqual(["b", "a"]);
    expect(asked).toEqual([NOW.getTime() - 44 * DAY]);
    // the change before cuts the window of a
    expect(list[1]?.final).toBe(true);
  });

  it("gives nothing for no changes, and lets an unreadable source through", () => {
    const stats = () => ({ stats: [], incomplete: false });
    expect(settingChangeOutcomes({ now: NOW, sources: { backups: () => [], repoKey: key, stats } })).toEqual([]);
    expect(() => settingChangeOutcomes({ now: NOW, sources: { backups: () => { throw new Error("unreadable"); }, repoKey: key, stats } })).toThrow(/unreadable/);
    expect(() => settingChangeOutcomes({ now: NOW, sources: { backups: () => [backup()], repoKey: () => { throw new Error("repos unreadable"); }, stats } })).toThrow(/repos unreadable/);
  });
});
