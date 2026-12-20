import { describe, it, expect } from "vitest";
import { nextFor, replacedRepeats } from "../src/server/next.js";
import { ago, cfg, run as scenarioRun, scenarioCtx } from "./helpers/scenarios.js";

const run = (runId: string, startedAt: string, over: object = {}) => ({
  runId, startedAt, flow: "epic-questions", status: "failed" as const, repo: "/w", vars: { github_repo: "acme/app" },
  source: "watcher w1 precheck #1", task: "", ...over,
});
const ids = (...runs: ReturnType<typeof run>[]) => [...replacedRepeats(runs)];

describe("replacedRepeats", () => {
  it("replaces a failed background check by a newer one of the same watcher, about any issue", () => {
    expect(ids(run("a", "1"), run("b", "2", { status: "succeeded", source: "watcher w1 precheck #2 #3" }))).toEqual(["a"]);
  });

  it("keeps the newest run, and runs of another watcher, flow or repository", () => {
    expect(ids(run("a", "1", { status: "succeeded" }), run("b", "2"))).toEqual([]);
    for (const other of [{ source: "watcher w2 precheck #1" }, { flow: "release-notes" }, { vars: { github_repo: "acme/other" } }]) {
      expect(ids(run("a", "1"), run("b", "2", other))).toEqual([]);
    }
  });

  it("replaces a one-off run only by the same task", () => {
    const task = (id: string, at: string, t: string) => run(id, at, { source: "", task: t, vars: {} });
    expect(ids(task("a", "1", "check it"), task("b", "2", "check it"))).toEqual(["a"]);
    expect(ids(task("a", "1", "check it"), task("b", "2", "check that"))).toEqual([]);
    expect(ids(task("a", "1", ""), task("b", "2", ""))).toEqual([]);
  });

  it("never hides a run that waits, and leaves runs about an issue alone", () => {
    for (const status of ["waiting", "stopped"]) expect(ids(run("a", "1", { status }), run("b", "2"))).toEqual([]);
    const issue = { vars: { github_repo: "acme/app", issue: "1" } };
    expect(ids(run("a", "1", issue), run("b", "2", issue))).toEqual([]);
  });

  it("replaces a failed run however many runs came after it", () => {
    const fillers = Array.from({ length: 250 }, (_, i) => run(`f${i}`, `2-${i}`, { status: "succeeded", source: "watcher w9 precheck #1" }));
    expect(ids(run("a", "1"), ...fillers, run("b", "3", { status: "succeeded" }))).toEqual(["a"]);
  });
});

describe("nextFor: repeated work", () => {
  const repeat = (runId: string, days: number, over: object = {}) =>
    scenarioRun(runId, { task: "check it", status: "succeeded", startedAt: ago(days), ...over });
  const old = repeat("old", 3, { status: "failed" });
  const newer = repeat("new", 0.1);
  const fillers = Array.from({ length: 250 }, (_, i) => scenarioRun(`f${i}`, { status: "succeeded", startedAt: ago(1 + i / 1000) }));
  // Newest first, like the run index: `old` is far outside the newest 200.
  const ctx = (...runs: ReturnType<typeof repeat>[]) => scenarioCtx({ config: cfg(), runs, tracked: [] });

  it("marks a failed run superseded when a newer run of the task is more than 200 runs later", () => {
    expect(nextFor(ctx(newer, ...fillers, old))(old).kind).toBe("superseded");
  });

  it("finds the newer run in the index when the list passed in holds only the failed run", () => {
    expect(nextFor(ctx(newer, ...fillers, old), [old])(old).kind).toBe("superseded");
  });

  it("counts a failed run that is only in the list passed in", () => {
    expect(nextFor(ctx(newer, ...fillers), [old])(old).kind).toBe("superseded");
  });

  it("takes the copy passed in over the index copy of the same run", () => {
    const stale = repeat("new", 4);
    expect(nextFor(ctx(stale, ...fillers, old), [newer, old])(old).kind).toBe("superseded");
    expect(nextFor(ctx(newer, ...fillers, old), [stale, old])(old).kind).toBe("failed");
  });

  it("keeps a failed run with no newer run of the same work", () => {
    expect(nextFor(ctx(...fillers, old))(old).kind).toBe("failed");
  });

  it("keeps a stopped run with a newer one", () => {
    const stopped = repeat("old", 3, { status: "stopped", reason: "daily budget reached" });
    expect(nextFor(ctx(newer, ...fillers, stopped))(stopped).kind).not.toBe("superseded");
  });
});
