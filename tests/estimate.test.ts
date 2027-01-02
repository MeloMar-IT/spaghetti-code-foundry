import { describe, expect, it } from "vitest";
import { buildHistory, runProgress, runTiming, skippedAsReused, slowVisits, stepVisits, withWaitLeft, workMs } from "../src/estimate.js";
import type { RunSummary } from "../src/engine/state.js";
import { nextStep } from "../src/next-step.js";

const MIN = 60_000;
const NOW = new Date("2026-10-01T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString();

const sh = (id: string, extra: object = {}) => ({ id, type: "shell", run: "true", ...extra });
const flowDef = (ids: string[] = ["a", "b", "c"]) => ({ name: "f", steps: ids.map((id) => sh(id)) });
const rec = (id: string, min: number, extra: object = {}) => ({ id, type: "shell", ok: true, visit: 1, output: "", startedAt: ago(0), durationMs: min * MIN, logFile: "", ...extra });

const run = (over: Record<string, unknown> = {}) =>
  ({
    runId: "r1", flow: "f", task: "t", status: "succeeded", startedAt: ago(100), finishedAt: ago(50),
    vars: { github_repo: "acme/app" }, repo: "/tmp/x", history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} },
    runDir: "/tmp/none", flowDef: flowDef(), ...over,
  }) as unknown as RunSummary;

const done = (b: number, over: Record<string, unknown> = {}) => run({ history: [rec("a", 5), rec("b", b), rec("c", 10)], ...over });
const five = () => [10, 10, 15, 25, 25].map((b, i) => done(b, { runId: `h${i}` }));
const running = (next: string, startedMin: number | undefined, over: Record<string, unknown> = {}) =>
  run({
    status: "running", state: { next, steps: {}, visits: {} }, stepStartedAt: startedMin === undefined ? undefined : ago(startedMin),
    history: next === "b" ? [rec("a", 5)] : [], ...over,
  });

describe("runTiming", () => {
  const h = buildHistory(five());

  it("estimates from history", () => {
    const t = runTiming(running("b", 5), h, NOW)!;
    expect(t.usualTotalMs).toEqual([25 * MIN, 40 * MIN]);
    expect(t.leftMs).toBe(20 * MIN);
    expect(t.estimate).toBe("Estimate: about 20 min left (usually 25–40 min in total)");
    expect(t.progress).toBe("Step 2 of 3");
    expect(t.slow).toBeUndefined();
  });

  it("flags a slow step gently", () => {
    const t = runTiming(running("b", 50), h, NOW)!;
    expect(t.slow).toBe(true);
    expect(t.note).toBe("Taking longer than usual");
    expect(t.leftMs).toBe(10 * MIN);
    expect(runTiming(running("b", 44), h, NOW)!.slow).toBeUndefined();
  });

  it("has a 2 minute floor", () => {
    const fast = buildHistory([1, 2, 3].map((i) => run({ runId: `q${i}`, history: [rec("a", 0.1), rec("b", 1 / 6), rec("c", 0.1)] })));
    expect(runTiming(running("b", 1), fast, NOW)!.slow).toBeUndefined();
  });

  it("without a step time: not slow, left from the start", () => {
    const t = runTiming(running("b", undefined), h, NOW)!;
    expect(t.slow).toBeUndefined();
    expect(t.leftMs).toBe(25 * MIN);
  });

  it("survives bad step times", () => {
    for (const at of ["nonsense", new Date(NOW.getTime() + 60 * MIN).toISOString()]) {
      const t = runTiming(running("b", 0, { stepStartedAt: at }), h, NOW)!;
      expect(t.slow).toBeUndefined();
      expect(Number.isFinite(t.leftMs)).toBe(true);
      expect(JSON.stringify(t)).not.toContain("null");
    }
  });

  it("gives progress only for waiting or stopped runs", () => {
    for (const status of ["waiting", "stopped"]) {
      const t = runTiming(running("b", 5, { status }), h, NOW)!;
      expect(Object.keys(t).sort()).toEqual(["of", "progress", "step", "stepId"]);
    }
  });
});

describe("loops", () => {
  const loopDef = flowDef(["build", "review", "fix"]);
  const loopRun = (i: number) => run({ runId: `l${i}`, flowDef: loopDef, history: [rec("build", 5), rec("review", 2), rec("fix", 4), rec("review", 2)] });
  const h = buildHistory([1, 2, 3].map(loopRun));
  const live = (next: string, hist: string[]) =>
    run({ status: "running", flowDef: loopDef, state: { next, steps: {}, visits: {} }, history: hist.map((id) => rec(id, 1)) });

  it("uses the visit the run is on", () => {
    expect(runTiming(live("review", ["build", "review", "fix"]), h, NOW)!.leftMs).toBe(2 * MIN);
    expect(runTiming(live("fix", ["build", "review"]), h, NOW)!.leftMs).toBe(6 * MIN);
  });

  it("has no time left on a visit without samples", () => {
    const t = runTiming(live("review", ["build", "review", "fix", "review"]), h, NOW)!;
    expect(t.leftMs).toBeUndefined();
    expect(t.estimate).toMatch(/^Estimate: usually .* in total$/);
  });

  it("has one sample per run and visit", () => {
    const [x] = [...h.values()];
    expect(x!.ms["review#1"]).toEqual([2 * MIN, 2 * MIN, 2 * MIN]);
    expect(x!.ms["review#2"]).toHaveLength(3);
  });

  it("flags a slow first visit against that visit's median", () => {
    const t = runTiming(run({ status: "running", flowDef: loopDef, state: { next: "review", steps: {}, visits: {} }, history: [rec("build", 1)], stepStartedAt: ago(7) }), h, NOW)!;
    expect(t.slow).toBe(true); // 7 min > 3 × 2 min
  });
});

describe("which runs count", () => {
  const current = running("b", 5);
  it("needs three runs", () => {
    const t = runTiming(current, buildHistory(five().slice(0, 2)), NOW)!;
    expect(t.progress).toBe("Step 2 of 3");
    expect(t.estimate).toBeUndefined();
    const one = buildHistory([run({ history: [rec("a", 5), rec("b", 5), rec("b", 5), rec("b", 5), rec("c", 5)] })]);
    const t1 = runTiming(current, one, NOW)!;
    expect(t1.slow).toBeUndefined();
    expect(t1.estimate).toBeUndefined();
  });

  it("ignores runs that did not succeed", () => {
    const runs = ["failed", "stopped", "running"].flatMap((status) => five().map((r) => ({ ...r, status }) as RunSummary));
    expect(buildHistory(runs).size).toBe(0);
  });

  it("keeps repository, flow and steps apart", () => {
    const other = (over: Record<string, unknown>) => buildHistory(five().map((r) => ({ ...r, ...over }) as RunSummary));
    for (const o of [{ vars: { github_repo: "acme/other" } }, { flow: "g" }, { flowDef: flowDef(["a", "b", "c", "d"]) }]) {
      expect(runTiming(current, other(o), NOW)!.estimate).toBeUndefined();
    }
  });

  it("keys a local run by its repo", () => {
    const local = (r: RunSummary) => ({ ...r, vars: {}, repo: "/work/app" }) as RunSummary;
    const t = runTiming(local(current), buildHistory(five().map(local)), NOW)!;
    expect(t.estimate).toBeDefined();
  });

  it("treats owner/repo as no repository", () => {
    const at = (repo: string) => (r: RunSummary) => ({ ...r, vars: { github_repo: "owner/repo" }, repo }) as RunSummary;
    const cur = at("/work/one")(current);
    expect(runTiming(cur, buildHistory(five().map(at("/work/two"))), NOW)!.estimate).toBeUndefined();
    expect(runTiming(cur, buildHistory(five().map(at("/work/one"))), NOW)!.estimate).toBeDefined();
  });

  it("counts a parallel target that also runs as a normal step", () => {
    const def = { name: "f", steps: [sh("x"), { id: "p", type: "parallel", steps: ["x", "y"] }, sh("y")] };
    const hist = [rec("x", 1), rec("x", 5), rec("y", 5), rec("p", 5), rec("y", 1)];
    const [h] = [...buildHistory([1, 2, 3].map((i) => run({ runId: `n${i}`, flowDef: def, history: hist }))).values()];
    expect(h!.totals).toEqual([7 * MIN, 7 * MIN, 7 * MIN]); // x (1), p (5), y (1): the two children are left out
    expect(h!.ms["x#1"]).toHaveLength(3);
  });

  it("ignores children, parent records and limited records", () => {
    const def = { name: "f", steps: [sh("a"), { id: "p", type: "parallel", steps: ["x", "y"] }, sh("x"), sh("y")] };
    const hist = [rec("a", 1), rec("x", 1), rec("y", 1), rec("p", 1), rec("c", 99, { parent: "sub" }), rec("a", 99, { limited: true })];
    const [x] = [...buildHistory([1, 2, 3].map((i) => run({ runId: `p${i}`, flowDef: def, history: hist }))).values()];
    expect(x!.totals).toEqual([2 * MIN, 2 * MIN, 2 * MIN]);
  });
});

describe("broken data", () => {
  it("leaves out runs with bad durations", () => {
    for (const bad of [null, -5, "x"]) {
      const runs = [...five(), done(10, { runId: "bad", history: [rec("a", 5), rec("b", 1, { durationMs: bad }), rec("c", 5)] })];
      const [x] = [...buildHistory(runs).values()];
      expect(x!.totals).toHaveLength(5);
    }
  });

  it("does not throw on bare runs", () => {
    const bare = { runId: "x", flow: "f", status: "succeeded" } as unknown as RunSummary;
    expect(buildHistory([bare]).size).toBe(0);
    expect(runTiming({ ...bare, status: "running" } as RunSummary, buildHistory([]), NOW)).toBeUndefined();
  });
});

describe("slowVisits", () => {
  const h = buildHistory(five()); // step b: 10, 10, 15, 25, 25 minutes (median 15)
  const slow = (b: number, over: Record<string, unknown> = {}) => done(b, { runId: "judged", ...over });

  it("finds a visit of more than 3 times the median and says when it ended", () => {
    const r = slow(50, { history: [rec("a", 5), rec("b", 50, { startedAt: ago(60) }), rec("c", 10)] });
    expect(slowVisits(r, h)).toEqual([{ id: "b", visit: 1, endedAt: Date.parse(ago(60)) + 50 * MIN, durationMs: 50 * MIN, usualMs: 15 * MIN }]);
    expect(slowVisits(slow(45), h)).toEqual([]); // exactly 3 times is not more
    expect(slowVisits(slow(50), h, 4)).toEqual([]);
  });

  it("needs 3 samples and keeps the 2-minute floor", () => {
    expect(slowVisits(slow(50), buildHistory(five().slice(0, 2)))).toEqual([]);
    const quick = buildHistory([1, 2, 3].map((i) => run({ runId: `q${i}`, history: [rec("a", 0.5), rec("b", 0.5), rec("c", 0.5)] })));
    expect(slowVisits(run({ history: [rec("a", 0.5), rec("b", 1.9), rec("c", 0.5)] }), quick)).toEqual([]);
    expect(slowVisits(run({ history: [rec("a", 0.5), rec("b", 2.5), rec("c", 0.5)] }), quick).map((v) => v.id)).toEqual(["b"]);
  });

  it("judges every visit of a looping step on its own, and ignores limited and child records", () => {
    const loop = flowDef(["a", "b"]);
    const base = (i: number) => run({ runId: `l${i}`, flowDef: loop, history: [rec("a", 5), rec("b", 5), rec("a", 5), rec("b", 5)] });
    const hist = buildHistory([1, 2, 3].map(base));
    const judged = run({ flowDef: loop, history: [rec("a", 5), rec("b", 5), rec("a", 30), rec("b", 5), rec("a", 99, { limited: true }), rec("x", 99, { parent: "sub" })] });
    expect(slowVisits(judged, hist).map((v) => `${v.id}#${v.visit}`)).toEqual(["a#2"]);
  });

  it("gives nothing for a run without a key, an empty history or broken data", () => {
    expect(slowVisits(run({ flowDef: undefined }), h)).toEqual([]);
    expect(slowVisits(slow(50), new Map())).toEqual([]);
    expect(slowVisits({ runId: "x" } as unknown as RunSummary, h)).toEqual([]);
  });
});

describe("slow visits leave out the wait for a test slot", () => {
  const h = buildHistory(five()); // step b: median 15 minutes
  const judged = (b: number, extra: object = {}, history = h) =>
    slowVisits(done(b, { runId: "judged", history: [rec("a", 5), rec("b", b, extra), rec("c", 10)] }), history);
  /** Earlier runs where b takes 40 minutes, `wait` of them waiting. */
  const forty = (wait: number) =>
    buildHistory([1, 2, 3].map((i) => run({ runId: `w${i}`, history: [rec("a", 5), rec("b", 40, { slotWaitMs: wait * MIN }), rec("c", 10)] })));

  it("takes the wait off the judged visit", () => {
    expect(judged(60, { slotWaitMs: 50 * MIN })).toEqual([]);
    expect(judged(60).map((v) => v.id)).toEqual(["b"]);
    for (const bad of [-MIN, NaN, null, "x"]) expect(judged(60, { slotWaitMs: bad })[0]!.durationMs).toBe(60 * MIN);
  });

  it("takes the wait for the tests on GitHub off the working time (#2177)", () => {
    expect(workMs({ durationMs: 100 * MIN, slotWaitMs: 10 * MIN, lockWaitMs: 10 * MIN, githubWaitMs: 30 * MIN })).toBe(50 * MIN);
    expect(workMs({ durationMs: 10 * MIN, githubWaitMs: 30 * MIN })).toBe(0);
    for (const bad of [-MIN, NaN, null, "x"]) expect(workMs({ durationMs: 60 * MIN, githubWaitMs: bad as never })).toBe(60 * MIN);
    expect(judged(60, { githubWaitMs: 50 * MIN })).toEqual([]);
  });

  it("takes the wait for a lock of another run off the judged visit (#1499)", () => {
    expect(workMs({ durationMs: 60 * MIN, lockWaitMs: 50 * MIN })).toBe(10 * MIN);
    expect(workMs({ durationMs: 60 * MIN, slotWaitMs: 30 * MIN, pausedMs: 20 * MIN, lockWaitMs: 30 * MIN })).toBe(0);
    expect(judged(60, { lockWaitMs: 50 * MIN })).toEqual([]);
    for (const bad of [-MIN, NaN, null, "x"]) expect(judged(60, { lockWaitMs: bad })[0]!.durationMs).toBe(60 * MIN);
  });

  it("applies the 2-minute floor to the working time", () => {
    const quick = buildHistory([1, 2, 3].map((i) => run({ runId: `q${i}`, history: [rec("a", 0.5), rec("b", 0.5), rec("c", 0.5)] })));
    const waited = (wait: number) =>
      slowVisits(run({ history: [rec("a", 0.5), rec("b", 10, { slotWaitMs: wait * MIN }), rec("c", 0.5)] }), quick).map((v) => v.id);
    expect(waited(8.2)).toEqual([]); // 1.8 min of work: more than 3 times, but under the floor
    expect(waited(7.5)).toEqual(["b"]);
  });

  it("keeps the real end of the visit", () => {
    expect(judged(80, { slotWaitMs: 20 * MIN, startedAt: ago(90) })).toEqual([
      { id: "b", visit: 1, endedAt: Date.parse(ago(90)) + 80 * MIN, durationMs: 60 * MIN, usualMs: 15 * MIN },
    ]);
  });

  it("takes the usual time from working time", () => {
    expect(judged(35, {}, forty(30)).map((v) => v.usualMs)).toEqual([10 * MIN]);
    expect(judged(35, {}, forty(0))).toEqual([]);
  });

  it("counts a wait longer than the visit as 0", () => {
    const [x] = [...forty(50).values()];
    expect(x!.work["b#1"]).toEqual([0, 0, 0]);
    expect(judged(60, { slotWaitMs: 70 * MIN })).toEqual([]);
  });

  it("still judges retried visits", () => {
    for (const retried of [{ blips: 0, models: 1 }, { blips: 2, models: 0 }]) {
      expect(judged(60, { retried }).map((v) => v.id)).toEqual(["b"]);
    }
  });

  it("leaves run estimates on clock time", () => {
    const waited = buildHistory(five().map((r) => ({ ...r, history: r.history.map((s) => ({ ...s, slotWaitMs: 4 * MIN })) })));
    for (const min of [5, 44, 50]) expect(runTiming(running("b", min), waited, NOW)).toEqual(runTiming(running("b", min), h, NOW));
    expect(runTiming(running("b", 50), waited, NOW)).toMatchObject({ usualTotalMs: [25 * MIN, 40 * MIN], leftMs: 10 * MIN, slow: true });
  });
});

describe("slow visits count per full test run", () => {
  const h = buildHistory(five());
  const judged = (b: number, extra?: object, history = h) =>
    slowVisits(done(b, { runId: "judged", history: [rec("a", 5), rec("b", b, extra), rec("c", 10)] }), history);
  const usual1 = buildHistory([1, 2, 3].map((i) => run({ runId: `u${i}`, history: [rec("a", 5), rec("b", 1), rec("c", 10)] })));
  const samples = (extra: object) => {
    const first = [...buildHistory([1, 2, 3].map((i) => run({ runId: `w${i}`, history: [rec("a", 5), rec("b", 40, extra), rec("c", 10)] }))).values()][0];
    if (!first) throw new Error("no history built");
    return first;
  };

  it("judges a visit that ran several suites per run", () => {
    expect(judged(50, { testRuns: { full: 5 } })).toEqual([]);
    expect(judged(50).map((v) => v.id)).toEqual(["b"]);
    expect(judged(50, { testRuns: { full: 1 } }).map((v) => v.id)).toEqual(["b"]);
    expect(judged(100, { testRuns: { full: 2 } })).toMatchObject([{ id: "b", durationMs: 100 * MIN, usualMs: 15 * MIN }]);
  });

  it("counts an invalid count as 1 run", () => {
    for (const bad of [0, -1, 2.5, NaN, "x", null]) expect(judged(50, { testRuns: { full: bad } }).map((v) => v.id)).toEqual(["b"]);
  });

  it("leaves a visit with unknown test counts out of the per-run comparison", () => {
    // Not judged itself: its time has no per-run scale.
    expect(judged(50, { testRuns: { full: 5 }, testRunsMissing: true })).toEqual([]);
    expect(judged(50, { testRunsMissing: true })).toEqual([]);
    // Not a sample: it would put a whole-visit time next to per-run times.
    expect(samples({ testRuns: { full: 5 }, testRunsMissing: true }).work["b#1"]).toBeUndefined();
    expect(samples({ testRuns: { full: 5 }, testRunsMissing: true }).ms["b#1"]).toEqual([40 * MIN, 40 * MIN, 40 * MIN]);
  });

  it("does not judge a legacy run against a per-run baseline, but still judges a recorded one", () => {
    const baseline = buildHistory(Array.from({ length: 10 }, (_, i) => run({ runId: `l${i}`, testRecording: 1, history: [rec("a", 5), rec("b", 50, { testRuns: { full: 5 } }), rec("c", 10)] })));
    const visit = (over: Record<string, unknown>) => slowVisits(done(50, { runId: "v", history: [rec("a", 5), rec("b", 50), rec("c", 10)], ...over }), baseline).map((v) => v.id);
    expect(visit({})).toEqual([]); // no testRecording: counts were never recorded
    expect(visit({ testRecording: 1, testCountsUnknown: true })).toEqual([]);
    expect(visit({ testRecording: 1 })).toEqual(["b"]); // recorded: one suite in 50 minutes is really slow
  });

  it("does not let unrecorded visits trigger a slow verdict against a per-run baseline", () => {
    // Ten 50-minute visits with 5 suites give a 10-minute baseline; 50-minute visits with unknown counts must not look 5 times slower.
    const baseline = buildHistory(Array.from({ length: 10 }, (_, i) => run({ runId: `r${i}`, history: [rec("a", 5), rec("b", 50, { testRuns: { full: 5 } }), rec("c", 10)] })));
    const unknown = slowVisits(done(50, { runId: "u", history: [rec("a", 5), rec("b", 50, { testRunsMissing: true }), rec("c", 10)] }), baseline);
    expect(unknown).toEqual([]);
  });

  it("takes the slot wait off before dividing", () => {
    expect(judged(70, { slotWaitMs: 20 * MIN, testRuns: { full: 5 } })).toEqual([]);
  });

  it("builds work samples per run and keeps the clock time", () => {
    const x = samples({ testRuns: { full: 4 } });
    expect(x.work["b#1"]).toEqual([10 * MIN, 10 * MIN, 10 * MIN]);
    expect(x.ms["b#1"]).toEqual([40 * MIN, 40 * MIN, 40 * MIN]);
  });

  it("does not scale with below or reused runs", () => {
    expect(judged(50, { testRuns: { full: 1, below: 3, reused: 1 } }).map((v) => v.id)).toEqual(["b"]);
  });

  it("applies the 2 minute floor per run", () => {
    const at = (full: number) =>
      slowVisits(done(20, { runId: "f", history: [rec("a", 5), rec("b", 20, { testRuns: { full } }), rec("c", 10)] }), usual1).map((v) => v.id);
    expect(at(10)).toEqual([]);
    expect(at(5)).toEqual(["b"]);
  });

  it("leaves run estimates on clock time", () => {
    const counted = buildHistory(five().map((r) => ({ ...r, history: r.history.map((s) => ({ ...s, testRuns: { full: 3 } })) })));
    for (const min of [5, 44, 50]) expect(runTiming(running("b", min), counted, NOW)).toEqual(runTiming(running("b", min), h, NOW));
  });
});

describe("visits that ran test files alone are compared per file (#1659)", () => {
  const visit = (min: number, testRuns: object, extra: object = {}) =>
    done(min, { testRecording: 1, history: [rec("a", 5), rec("b", min, { testRuns, ...extra }), rec("c", 10)] });
  const history = buildHistory([1, 2, 3].map(() => visit(40, { alone: 4 })));
  const judged = (r: RunSummary, h = history) => stepVisits(r, h).find((v) => v.id === "b");
  const samples = (r: RunSummary) => [...buildHistory([r]).values()][0]!;

  it("keeps the time per file apart from the other times", () => {
    const h = [...history.values()][0]!;
    expect(h.alone["b#1"]).toEqual(Array.from({ length: 3 }, () => ({ each: 10 * MIN, total: 40 * MIN })));
    expect(h.work["b#1"]).toBeUndefined();
  });

  it("judges the time per file", () => {
    expect(judged(visit(50, { alone: 5 }))).toMatchObject({ slow: false, perRunMs: 10 * MIN, durationMs: 50 * MIN });
    expect(judged(visit(200, { alone: 5 }))).toMatchObject({ slow: true, perRunMs: 40 * MIN, usualMs: 10 * MIN });
    expect(judged(visit(50, { alone: 1 }))!.slow).toBe(true);
  });

  it("does not judge a per-file visit without per-file usual times", () => {
    expect(judged(visit(50, { alone: 1 }), buildHistory(five()))).toBeUndefined();
  });

  it("does not divide a visit with a full run or an agent visit by its files", () => {
    for (const r of [visit(40, { full: 1, alone: 4 }), visit(40, { alone: 4 }, { type: "claude" })]) {
      expect(samples(r).work["b#1"]).toEqual([40 * MIN]);
      expect(samples(r).alone["b#1"]).toBeUndefined();
    }
  });

  it("takes an invalid file count as an ordinary visit", () => {
    for (const alone of [0, -1, 2.5, Number.NaN, "x", null]) {
      expect(samples(visit(40, { alone })).work["b#1"]).toEqual([40 * MIN]);
      expect(samples(visit(40, { alone })).alone["b#1"]).toBeUndefined();
    }
  });

  it("leaves out a visit with incomplete counts", () => {
    const missing = visit(50, { alone: 1 }, { testRunsMissing: true });
    expect(samples(missing).alone["b#1"]).toBeUndefined();
    expect(judged(missing)).toBeUndefined();
  });

  describe("a visit with a file over its budget is the story's own time (#2015)", () => {
    it("is not judged, while the same visit without `over` is slow", () => {
      expect(judged(visit(200, { alone: 5, over: 1 }))).toBeUndefined();
      expect(judged(visit(200, { alone: 5 }))!.slow).toBe(true);
    });

    it("is no sample for a file or a work time, but stays in the run estimate", () => {
      const h = samples(visit(40, { alone: 4, over: 1 }));
      expect(h.alone["b#1"]).toBeUndefined();
      expect(h.work["b#1"]).toBeUndefined();
      expect(h.ms["b#1"]).toEqual([40 * MIN]);
    });

    it("takes an invalid `over` count as none", () => {
      for (const over of [0, -1, 2.5, Number.NaN, "x", null]) {
        expect(samples(visit(40, { alone: 4, over })).alone["b#1"]).toHaveLength(1);
        expect(judged(visit(200, { alone: 5, over }))!.slow).toBe(true);
      }
    });

    it("is ignored for an agent visit", () => {
      expect(samples(visit(40, { over: 1 }, { type: "claude" })).work["b#1"]).toEqual([40 * MIN]);
    });
  });
});

describe("agent steps are judged on their whole visit (#1592)", () => {
  const def = (type: string) => ({ name: "f", steps: [sh("a"), sh("b", { type }), sh("c")] });
  const agentRun = (min: number, extra: object = {}, over: Record<string, unknown> = {}, type = "claude") =>
    run({ flowDef: def(type), testRecording: 1, history: [rec("a", 5), rec("b", min, { type, ...extra }), rec("c", 10)], ...over });
  const history = (extra: object, type = "claude", min = 40, n = 3) =>
    buildHistory(Array.from({ length: n }, (_, i) => agentRun(min, extra, { runId: `g${i}` }, type)));
  const only = (h: ReturnType<typeof history>) => [...h.values()][0]!;

  it("keeps whole-visit samples for an agent step, and per-run samples for a shell step", () => {
    const agent = only(history({ testRuns: { full: 4 } }));
    expect(agent.work["b#1"]).toEqual([40 * MIN, 40 * MIN, 40 * MIN]);
    expect(agent.scaled["b#1"]).toBeUndefined();
    const shell = only(history({ testRuns: { full: 4 } }, "shell"));
    expect(shell.work["b#1"]).toEqual([10 * MIN, 10 * MIN, 10 * MIN]);
    expect(shell.scaled["b#1"]).toBe(3);
  });

  it("keeps and judges an agent visit with unknown test counts", () => {
    const h = history({ testRunsMissing: true });
    expect(only(h).work["b#1"]).toHaveLength(3);
    expect(stepVisits(agentRun(40, { testRunsMissing: true }), h).map((v) => v.id)).toContain("b");
  });

  it("judges visits with any number of full runs, and legacy runs, against whole visits", () => {
    const h = history({ testRuns: { full: 5 } }, "claude", 30, 10);
    const slow = (min: number, extra: object = {}, over: Record<string, unknown> = {}) => slowVisits(agentRun(min, extra, over), h);
    expect(slow(30, { testRuns: { full: 1 } })).toEqual([]);
    expect(slow(30)).toEqual([]);
    expect(slow(100)).toMatchObject([{ id: "b", durationMs: 100 * MIN, usualMs: 30 * MIN }]);
    expect(slow(30, {}, { testRecording: undefined })).toEqual([]);
    expect(slow(100, {}, { testRecording: undefined })).toMatchObject([{ id: "b", usualMs: 30 * MIN }]);
    expect(slow(100, { slotWaitMs: 75 * MIN })).toEqual([]);
  });
});

describe("slow visits leave out overload pauses", () => {
  const h = buildHistory(five());
  const judged = (b: number, extra: object = {}, history = h) =>
    slowVisits(done(b, { runId: "judged", history: [rec("a", 5), rec("b", b, extra), rec("c", 10)] }), history);
  const forty = (paused: number) =>
    buildHistory([1, 2, 3].map((i) => run({ runId: `p${i}`, history: [rec("a", 5), rec("b", 40, { pausedMs: paused * MIN }), rec("c", 10)] })));

  it("takes the pause off the judged visit", () => {
    expect(judged(60, { pausedMs: 50 * MIN })).toEqual([]);
    expect(judged(60, { pausedMs: 10 * MIN })[0]!.durationMs).toBe(50 * MIN);
  });

  it("takes wait and pause off together", () => {
    expect(judged(60, { slotWaitMs: 25 * MIN, pausedMs: 25 * MIN })).toEqual([]);
    expect(judged(80, { slotWaitMs: 10 * MIN, pausedMs: 10 * MIN, startedAt: ago(90) })).toEqual([
      { id: "b", visit: 1, endedAt: Date.parse(ago(90)) + 80 * MIN, durationMs: 60 * MIN, usualMs: 15 * MIN },
    ]);
  });

  it("counts invalid values as 0", () => {
    for (const bad of [-MIN, NaN, null, "x"]) expect(judged(60, { pausedMs: bad })[0]!.durationMs).toBe(60 * MIN);
  });

  it("takes the usual time from working time", () => {
    expect(judged(35, {}, forty(30)).map((v) => v.usualMs)).toEqual([10 * MIN]);
  });

  it("counts a pause and wait longer than the visit as 0", () => {
    const g = buildHistory([1, 2, 3].map((i) => run({ runId: `z${i}`, history: [rec("a", 5), rec("b", 40, { slotWaitMs: 20 * MIN, pausedMs: 30 * MIN }), rec("c", 10)] })));
    expect([...g.values()][0]!.work["b#1"]).toEqual([0, 0, 0]);
  });
});

describe("stepVisits", () => {
  const h = buildHistory(five()); // step b: 10, 10, 15, 25, 25 minutes (median 15)

  it("gives every visit, slow or not", () => {
    const v = stepVisits(done(50, { runId: "judged" }), h);
    expect(v.map((x) => [x.id, x.slow])).toEqual([["a", false], ["b", true], ["c", false]]);
    expect(v[1]!.usualSlowShare).toBe(0);
  });

  it("says which share of the usual times was slow", () => {
    const spread = buildHistory([2, 2, 2, 2, 2, 2, 2, 15, 15, 15].map((b, i) => done(b, { runId: `s${i}` })));
    expect(stepVisits(done(15, { runId: "judged" }), spread)[1]).toMatchObject({ id: "b", slow: true, usualSlowShare: 0.3 });
  });

  it("needs the number of samples asked for", () => {
    expect(stepVisits(done(50, { runId: "judged" }), h, 3, 10)).toEqual([]);
  });

  it("leaves out a visit without a readable start", () => {
    const r = run({ history: [rec("a", 5), rec("b", 50, { startedAt: "nonsense" }), rec("c", 10)] });
    expect(stepVisits(r, h).map((v) => v.id)).toEqual(["a", "c"]);
  });
});

describe("reused test passes", () => {
  const visit = (b: number, testRuns: object) => run({ history: [rec("a", 5), rec("b", b, { testRuns }), rec("c", 10)] });
  const many = (n: number, b: number, testRuns: object) => Array.from({ length: n }, () => visit(b, testRuns));

  it("a short reused visit is not a usual time, but still counts for the run estimate", () => {
    const h = [...buildHistory(many(3, 0.1, { reused: 1 })).values()][0]!;
    expect(h.work["b#1"]).toBeUndefined();
    expect(h.ms["b#1"]).toHaveLength(3);
    const mixed = [...buildHistory([...many(10, 15, { full: 1 }), ...many(10, 0.1, { reused: 1 })]).values()][0]!;
    expect(mixed.work["b#1"]).toEqual(Array<number>(10).fill(15 * MIN));
  });

  it("a long visit after a reuse is still a sample and judged", () => {
    const h = buildHistory(many(3, 15, { reused: 1 }));
    expect([...h.values()][0]!.work["b#1"]).toHaveLength(3);
    expect(stepVisits(visit(15, { reused: 1 }), h).map((v) => v.id)).toEqual(["a", "b", "c"]);
  });

  it("a short reused visit is not judged, and later visits keep their number", () => {
    const h = buildHistory(many(3, 10, { full: 1 }));
    expect(stepVisits(visit(0.1, { reused: 1 }), h).map((v) => v.id)).toEqual(["a", "c"]);
    const loop = (first: object) => run({ flowDef: flowDef(["b"]), history: [rec("b", 0.1, { testRuns: first }), rec("b", 10, { testRuns: { full: 1 } })] });
    const looped = buildHistory([1, 2, 3].map(() => loop({ full: 1 })));
    expect(stepVisits(loop({ reused: 1 }), looped).map((v) => v.visit)).toEqual([2]);
  });

  it.each([{ reused: 1, full: 1 }, { reused: 1, below: 2 }, { reused: 0 }, { reused: "x" }, {}])("keeps a visit with %j", (testRuns) => {
    const h = buildHistory(many(3, 0.1, testRuns));
    expect([...h.values()][0]!.work["b#1"]).toHaveLength(3);
    expect(stepVisits(visit(0.1, testRuns), h).map((v) => v.id)).toContain("b");
  });

  it("looks at the working time, up to 2 minutes", () => {
    const testRuns = { reused: 2 };
    expect(skippedAsReused({ durationMs: 2 * MIN, testRuns })).toBe(true);
    expect(skippedAsReused({ durationMs: 2 * MIN + 1, testRuns })).toBe(false);
    expect(skippedAsReused({ durationMs: 30 * MIN, slotWaitMs: 29 * MIN, testRuns })).toBe(true);
    expect(skippedAsReused({ durationMs: 30 * MIN, pausedMs: 29 * MIN, testRuns })).toBe(true);
    expect(skippedAsReused({ durationMs: MIN })).toBe(false);
    expect(skippedAsReused({ durationMs: MIN, testRuns: { reused: -1 } })).toBe(false);
    expect(skippedAsReused({ durationMs: MIN, testRuns: { reused: 1.5 } })).toBe(false);
  });
});

describe("runProgress", () => {
  const withJump = flowDef(["a", "b", "c"]);
  (withJump.steps[0] as Record<string, unknown>).jump_only = true;

  it("counts every step of the flow", () => {
    expect(runProgress(running("c", 1))!.progress).toBe("Step 3 of 3");
  });

  it("starts at the first step that is not jump_only", () => {
    expect(runProgress(running("a", 1, { state: { next: null, steps: {}, visits: {} }, history: [] }))!.progress).toBe("Step 1 of 3");
    expect(runProgress(run({ status: "running", flowDef: withJump, state: { next: null, steps: {}, visits: {} } }))!.progress).toBe("Step 2 of 3");
  });

  it("has none when it makes no sense", () => {
    expect(runProgress(run())).toBeUndefined();
    expect(runProgress(running("zzz", 1))).toBeUndefined();
    expect(runProgress(run({ status: "failed", history: [rec("a", 1)] }))).toBeUndefined();
    expect(runProgress({ runId: "x", status: "running", state: { next: "a" } } as unknown as RunSummary)).toBeUndefined();
  });
});

describe("texts", () => {
  const est = (lo: number, hi: number) => {
    const mk = (m: number) => run({ history: [rec("a", m)], flowDef: flowDef(["a"]) });
    const h = buildHistory([mk(lo), mk(lo), mk(hi), mk(hi), mk(hi)]);
    return runTiming(run({ status: "running", flowDef: flowDef(["a"]), state: { next: "a", steps: {}, visits: {} } }), h, NOW)!.estimate;
  };

  it("words the usual time", () => {
    expect(est(30, 30)).toContain("usually about 30 min");
    expect(est(50, 95)).toContain("usually 50 min – 1.5 h");
    expect(est(0.2, 0.2)).toContain("about 1 min");
  });

  it("adds the time left to a wait", () => {
    const dep = nextStep("dependency", { repo: "acme/app" }, { blockers: [{ issue: 88 }] });
    expect(withWaitLeft(dep, 20 * MIN).until).toBe("after #88 (about 20 min left)");
    expect(dep.until).toBe("after #88");
    const one = nextStep("one_at_a_time", { repo: "acme/app" }, { blockingRun: "r1" });
    expect(withWaitLeft(one, 20 * MIN).until).toBe("after that run (about 20 min left)");
    expect(withWaitLeft(dep, undefined)).toBe(dep);
    const plain = nextStep("queued", { repo: "acme/app" });
    expect(withWaitLeft(plain, MIN)).toBe(plain);
  });

  it("marks the run a record waits for", () => {
    const base = { repo: "acme/app" };
    expect(nextStep("one_at_a_time", base, { blockingRun: "r1" }).afterRun).toBe("r1");
    expect(nextStep("area_lock", base, { areaWait: { runId: "r2", areas: "src" } }).afterRun).toBe("r2");
    for (const k of ["queued", "dependency"] as const) expect("afterRun" in nextStep(k, base)).toBe(false);
  });
});

describe("an agent visit that ran its own tests (#1880)", () => {
  const agentFlow = { name: "f", steps: [{ id: "b", type: "claude", prompt: "p" }] };
  const speed = { turns: 10, modelMs: 90_000, toolMs: 30_000, calls: 10 };
  const agent = (min: number, extra: object = {}) => run({ flowDef: agentFlow, history: [rec("b", min, { type: "claude", agentTime: speed, ...extra })] });
  const many = (n: number, min: number, extra: object = {}) => Array.from({ length: n }, () => agent(min, extra));
  const judge = (usual: RunSummary[], visit: RunSummary) => stepVisits(visit, buildHistory(usual), 3, 10)[0]!;
  /** 30 turns of 9 s and 30 calls of 27 s: the tool time holds test runs. */
  const longTools = { turns: 30, modelMs: 270_000, toolMs: 810_000, calls: 30 };

  it("is not slow when only its own test runs made the calls long", () => {
    const usual = many(10, 2);
    expect(judge(usual, agent(18, { testRuns: { full: 2 }, agentTime: longTools })).slow).toBe(false);
    expect(judge(usual, agent(18, { testRuns: { below: 1 }, agentTime: longTools })).slow).toBe(false);
    expect(judge(usual, agent(18, { testRunsMissing: true, agentTime: longTools })).slow).toBe(false);
    expect(judge(usual, agent(18, { agentTime: longTools })).slow).toBe(true);
  });

  it("compares the usual visits only on the turns when its own tool time is not compared", () => {
    // 8 usual visits of 14 minutes that were slow only in their tool time, and 12 normal visits
    // 1.5 minutes of model time and 11.5 of tool time: 69 s per call against the usual 3 s
    const toolSlow = { turns: 10, modelMs: 90_000, toolMs: 690_000, calls: 10 };
    const usual = [...many(12, 2), ...Array.from({ length: 8 }, () => agent(14, { agentTime: toolSlow }))];
    const visit = judge(usual, agent(15, { testRuns: { full: 1 }, agentTime: { turns: 10, modelMs: 90_000, toolMs: 750_000, calls: 10 } }));
    expect(visit).toMatchObject({ slow: false, usualSlowShare: 0 });
    // an untested visit with the same tool time is compared with the tool time of the usual visits
    expect(judge(usual, agent(15, { agentTime: { turns: 10, modelMs: 90_000, toolMs: 750_000, calls: 10 } })).usualSlowShare).toBeCloseTo(8 / 20);
  });

  it("counts the usual visits on the turns too when no tool-call baseline is left", () => {
    // 12 usual visits with test runs (no tool-call figures): 4 of them long at the usual speed, so slow on whole time only
    const tested = { testRuns: { full: 1 } };
    const longTested = { ...tested, agentTime: { turns: 10, modelMs: 90_000, toolMs: 750_000, calls: 10 } };
    const usual = [...many(8, 2, tested), ...Array.from({ length: 4 }, () => agent(14, longTested))];
    const visit = judge(usual, agent(15, { agentTime: { turns: 10, modelMs: 90_000, toolMs: 750_000, calls: 10 } }));
    expect(visit).toMatchObject({ slow: false, speed: "compared", usualSlowShare: 0 });
  });

  it("is still slow when its model turns are slower", () => {
    const visit = agent(18, { testRuns: { full: 1 }, agentTime: { turns: 10, modelMs: 810_000, toolMs: 270_000, calls: 10 } });
    expect(judge(many(10, 2), visit).slow).toBe(true);
  });

  it("keeps usual visits with test runs out of the tool-call baseline", () => {
    const tested = { testRuns: { full: 1 }, agentTime: { turns: 4, modelMs: 36_000, toolMs: 84_000, calls: 2 } };
    const usual = [...many(10, 2), ...many(10, 2, tested)];
    expect(judge(usual, agent(14, { agentTime: { turns: 10, modelMs: 90_000, toolMs: 750_000, calls: 50 } })).slow).toBe(true);
    const h = [...buildHistory([agent(2, tested)]).values()][0]!;
    expect(h.rates["b#1"]).toEqual([{ total: 2 * MIN, turn: 9000, call: 0 }]);
  });

  it("judges an untested visit on its turns when the tested usual visits left too few tool-call figures", () => {
    const tested = { testRuns: { full: 1 } };
    const visit = agent(14, { agentTime: { turns: 70, modelMs: 630_000, toolMs: 210_000, calls: 70 } });
    expect(judge(many(10, 2, tested), visit)).toMatchObject({ slow: false, speed: "compared" });
    // too few of the pooled speeds as well
    expect(judge([...many(5, 2, tested), ...many(5, 2, { agentTime: undefined })], visit).slow).toBe(true);
  });

  it("tells whether the speeds were compared", () => {
    const usual = many(10, 2);
    expect(judge(usual, agent(2)).speed).toBe("compared");
    expect(judge(usual, agent(2, { agentTime: undefined })).speed).toBe("whole");
    expect(judge(usual, agent(2, { netLostMs: 1000 })).speed).toBe("whole");
    const shell = run({ flowDef: agentFlow, history: [rec("b", 2)] });
    const shellUsual = Array.from({ length: 10 }, () => run({ flowDef: agentFlow, history: [rec("b", 2)] }));
    expect(judge(shellUsual, shell).speed).toBeUndefined();
  });
});

describe("agent visits with timing figures (#1681)", () => {
  const agentFlow = { name: "f", steps: [{ id: "b", type: "claude", prompt: "p" }] };
  /** 10 turns of 9 s each and 10 calls of 3 s each, whatever the visit took. */
  const speed = { turns: 10, modelMs: 90_000, toolMs: 30_000, calls: 10 };
  const agent = (min: number, extra: object = {}) => run({ flowDef: agentFlow, history: [rec("b", min, { type: "claude", agentTime: speed, ...extra })] });
  const many = (n: number, min: number, extra: object = {}) => Array.from({ length: n }, () => agent(min, extra));
  const only = <T>(o: Record<string, T>) => o["b#1"];
  const judge = (usual: RunSummary[], visit: RunSummary) => stepVisits(visit, buildHistory(usual), 3, 10)[0]!;

  it("keeps the whole time and the speed of each visit", () => {
    const h = [...buildHistory([agent(2)]).values()][0]!;
    expect(only(h.work)).toEqual([2 * MIN]);
    expect(only(h.rates)).toEqual([{ total: 2 * MIN, turn: 9000, call: 3000 }]);
  });

  it.each([
    ["a shell record", { type: "shell" }],
    ["no figures", { agentTime: undefined }],
    ["no turns", { agentTime: { ...speed, turns: 0 } }],
    ["a broken time", { agentTime: { ...speed, modelMs: -1 } }],
    ["a broken count", { agentTime: { ...speed, calls: 1.5 } }],
    ["network loss", { netLostMs: 1000 }],
    ["a wait for a lock", { lockWaitMs: 1000 }],
    ["more than 2 minutes outside the measured session", { durationMs: 4.5 * MIN }],
  ])("has no speed for a visit with %s", (_why, extra) => {
    const h = [...buildHistory([agent(2, extra)]).values()][0]!;
    expect(only(h.work)).toHaveLength(1);
    expect(only(h.rates)).toBeUndefined();
  });

  /** 14 minutes of work at the usual speed. */
  const more = { turns: 70, modelMs: 630_000, toolMs: 210_000, calls: 70 };
  /** 14 minutes with model turns nine times slower. */
  const slowModel = { ...speed, modelMs: 810_000 };
  const noCalls = { turns: 10, modelMs: 90_000, toolMs: 0, calls: 0 };

  it("is not slow when only its work grew, and slow when its turns or its calls did", () => {
    const usual = many(10, 2);
    expect(judge(usual, agent(14, { agentTime: more })).slow).toBe(false);
    expect(judge(usual, agent(14, { agentTime: slowModel })).slow).toBe(true);
    expect(judge(usual, agent(14, { agentTime: { ...speed, toolMs: 750_000 } })).slow).toBe(true);
  });

  it("uses the whole visit with fewer than 10 usual speeds", () => {
    const usual = [...many(9, 2), agent(2, { agentTime: undefined })];
    expect(judge(usual, agent(14, { agentTime: more })).slow).toBe(true);
  });

  it("counts a usual visit as slow only when it was long and slower", () => {
    const usual = [...many(8, 2), agent(14, { agentTime: more }), agent(14, { agentTime: slowModel })];
    expect(judge(usual, agent(2)).usualSlowShare).toBeCloseTo(0.1);
  });

  it("does not compare the tool time when its tool calls have too few usual ones, the turns decide (#1880)", () => {
    const usual = [...many(5, 2, { agentTime: noCalls }), ...many(5, 2)];
    // 10 calls of 60 s, twenty times slower than the 3 s of the few usual visits with calls: too few to say
    const visit = agent(11.5, { agentTime: { turns: 10, modelMs: 90_000, toolMs: 600_000, calls: 10 } });
    expect(judge(usual, visit)).toMatchObject({ slow: false, speed: "compared" });
    // a visit without calls needs no tool baseline
    expect(judge(usual, agent(14, { agentTime: { ...more, toolMs: 0, calls: 0, turns: 93, modelMs: 837_000 } })).slow).toBe(false);
  });

  it("compares the tool time with the usual visits that made calls, not with the zero of the others", () => {
    const usual = [...many(10, 2, { agentTime: noCalls }), ...many(10, 2)];
    expect(judge(usual, agent(14, { agentTime: { turns: 93, modelMs: 837_000, toolMs: 1_000, calls: 1 } })).slow).toBe(false);
    expect(judge(usual, agent(14, { agentTime: { turns: 87, modelMs: 783_000, toolMs: 60_000, calls: 1 } })).slow).toBe(true);
  });

  it("uses the whole visit when much of it was outside the measured session", () => {
    // a normal 2-minute session inside a 14-minute visit
    expect(judge(many(10, 2), agent(14)).slow).toBe(true);
  });

  it("does not let lock waits raise the usual tool time", () => {
    // usual visits that waited for a lock inside a tool call: were they counted, 30 s a call would look usual
    const waited = many(10, 7, { lockWaitMs: 5 * MIN, agentTime: { ...speed, toolMs: 330_000 } });
    const visit = agent(11.5, { agentTime: { ...speed, toolMs: 600_000 } });
    expect(judge([...waited, ...many(10, 2)], visit).slow).toBe(true);
    expect(only([...buildHistory(waited).values()][0]!.rates)).toBeUndefined();
  });

  it("keeps the 2 minute floor", () => {
    expect(judge(many(10, 0.5), agent(1.9, { agentTime: { ...speed, modelMs: 900_000 } })).slow).toBe(false);
  });

  it("judges a visit that lost time to the network by its whole time, without the tools of a failed try", () => {
    const visit = agent(14, { netLostMs: 8 * MIN, tools: { calls: 40, totalMs: 7 * MIN, maxMs: MIN } });
    expect(judge(many(10, 2), visit)).toMatchObject({ slow: true, perRunMs: 14 * MIN });
  });
});

describe("a rare agent step is compared with the flow's other agent visits (#1692)", () => {
  const twoSteps = { name: "f", steps: [{ id: "a", type: "claude", prompt: "p" }, { id: "b", type: "claude", prompt: "p" }] };
  const speed = { turns: 10, modelMs: 90_000, toolMs: 30_000, calls: 10 };
  const more = { turns: 70, modelMs: 630_000, toolMs: 210_000, calls: 70 };
  const slowModel = { ...speed, modelMs: 810_000 };
  const noCalls = { turns: 10, modelMs: 90_000, toolMs: 0, calls: 0 };
  const step = (id: string, min: number, extra?: object) => rec(id, min, { type: "claude", agentTime: speed, ...extra });
  const mk = (history: object[], over?: Record<string, unknown>) => run({ flowDef: twoSteps, history, ...over });
  /** One run with `n` visits of step `id`. */
  const runs = (n: number, id: string, min: number, extra?: object, over?: Record<string, unknown>) =>
    Array.from({ length: n }, () => mk([step(id, min, extra)], over));
  const judge = (usual: RunSummary[], visit: object) => {
    const v = stepVisits(mk([visit]), buildHistory(usual), 3, 10)[0];
    if (!v) throw new Error("the visit was not judged");
    return v;
  };

  it("uses the pooled speeds when the step has too few of its own", () => {
    const usual = [...runs(10, "a", 2), ...runs(7, "b", 2, { agentTime: undefined }), ...runs(3, "b", 2)];
    expect(judge(usual, step("b", 14, { agentTime: more })).slow).toBe(false);
    expect(judge(usual, step("b", 14, { agentTime: slowModel })).slow).toBe(true);
    expect(judge(usual, step("b", 14, { agentTime: { ...speed, toolMs: 270_000 } })).slow).toBe(true);
  });

  it("keeps the whole-time share of the step's own usual visits", () => {
    const usual = [...runs(10, "a", 2), ...runs(6, "b", 2, { agentTime: undefined }), ...runs(4, "b", 15, { agentTime: undefined })];
    expect(judge(usual, step("b", 2)).usualSlowShare).toBeCloseTo(0.4);
  });

  it("does not use the pool when the step has enough speeds of its own", () => {
    const usual = [...runs(10, "b", 2), ...runs(30, "a", 2, { agentTime: { ...speed, modelMs: 900_000 } })];
    expect(judge(usual, step("b", 14, { agentTime: slowModel })).slow).toBe(true);
  });

  it("uses the whole visit when neither the step nor the pool has enough speeds", () => {
    const usual = [...runs(5, "a", 2), ...runs(7, "b", 2, { agentTime: undefined }), ...runs(3, "b", 2)];
    expect(judge(usual, step("b", 14, { agentTime: more })).slow).toBe(true);
  });

  it("uses the pool when its own turn speeds are enough but its call speeds are not", () => {
    const usual = [...runs(10, "b", 2, { agentTime: noCalls }), ...runs(10, "a", 2)];
    expect(judge(usual, step("b", 11.5, { agentTime: { turns: 10, modelMs: 90_000, toolMs: 600_000, calls: 10 } })).slow).toBe(true);
    expect(judge(usual, step("b", 14, { agentTime: more })).slow).toBe(false);
  });

  it("keeps the step's own turn speeds when its own tool-call speeds are too few", () => {
    // The step's visits made no tool calls, so the calls come from the pool; its turns are compared with its own 9 s a turn.
    const usual = [...runs(10, "b", 2, { agentTime: noCalls }), ...runs(30, "a", 2, { agentTime: { turns: 10, modelMs: 900_000, toolMs: 30_000, calls: 10 } })];
    expect(judge(usual, step("b", 14, { agentTime: { turns: 10, modelMs: 810_000, toolMs: 30_000, calls: 10 } })).slow).toBe(true);
    // 14 minutes at the usual turn speed: its figures add up to the whole visit (`more`), so only its turns decide
    expect(judge(usual, step("b", 14, { agentTime: more })).slow).toBe(false);
  });

  it("does not count the visits of another repository", () => {
    const other = { github_repo: "acme/other" };
    const usual = [...runs(10, "a", 2, {}, { vars: other }), ...runs(10, "b", 2, { agentTime: undefined })];
    expect(judge(usual, step("b", 14, { agentTime: more })).slow).toBe(true);
  });

  it("still reports a rare step whose turns are slower than the pooled median, even when the pool is slow", () => {
    const slowPool = { ...speed, modelMs: 450_000 };
    const usual = [...runs(10, "a", 2, { agentTime: slowPool }), ...runs(10, "b", 2, { agentTime: undefined })];
    expect(judge(usual, step("b", 14, { agentTime: { ...speed, modelMs: 3_000_000 } })).slow).toBe(true);
    expect(judge(usual, step("b", 14, { agentTime: { ...more, modelMs: 2_000_000, turns: 70 } })).slow).toBe(false);
  });
});
