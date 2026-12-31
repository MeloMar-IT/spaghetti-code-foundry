import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import type { BaseStop, LiveRed } from "../src/red-base.js";
import { baseStopsOf, redStopRuns, type RunStop } from "../src/monitor/red-stops.js";

const C = "a".repeat(40);
const D = "b".repeat(40);
let n = 0;
const stop = (over: Partial<BaseStop> = {}, repo = "acme/app"): RunStop => ({
  repo,
  stop: { runId: `r${++n}`, issue: n, branch: "develop", commit: C, clean: true, at: "2026-10-01T10:00:00Z", failing: ["a.B.c"], assertions: [], ...over },
});
const red = (over: Partial<LiveRed> = {}): LiveRed => ({ repo: "acme/app", branch: "develop", commit: C, since: "2026-10-01T10:00:00Z", failing: ["a.B.c"], ...over });
const ids = (s: RunStop[], reds: LiveRed[] | undefined) => [...redStopRuns(s, reds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe("redStopRuns", () => {
  it("covers a stop that the live red state of its commit lists in full (#2107)", () => {
    const s = stop();
    expect(ids([s], [red()])).toEqual([s.stop.runId]);
  });

  it("covers a stop whose failing tests are a subset of the state's list", () => {
    const s = stop({ failing: ["a.B.c"] });
    expect(ids([s], [red({ failing: ["a.B.c", "x.Y.z"] })])).toEqual([s.stop.runId]);
  });

  it("does not cover a stop with a failing test outside the state's list", () => {
    const s = stop({ clean: false, failing: ["a.B.c", "x.Y.z"] });
    expect(ids([s], [red()])).toEqual([]);
  });

  it("does not cover without a recorded state: none, or an unreadable file (undefined)", () => {
    expect(ids([stop()], [])).toEqual([]);
    expect(ids([stop()], undefined)).toEqual([]);
  });

  it("does not cover when the state names another commit, branch or repository", () => {
    expect(ids([stop()], [red({ commit: D })])).toEqual([]);
    expect(ids([stop()], [red({ branch: "main" })])).toEqual([]);
    expect(ids([stop()], [red({ repo: "acme/other" })])).toEqual([]);
    expect(ids([stop({}, "acme/other")], [red()])).toEqual([]);
  });

  it("does not cover a state that lists no failing tests", () => {
    expect(ids([stop()], [red({ failing: undefined })])).toEqual([]);
  });

  it("never covers a clean gate stop, even with a state", () => {
    expect(ids([stop({ gate: true })], [red()])).toEqual([]);
  });

  it("covers the stops of two issues with the same list at the recorded commit", () => {
    const a = stop({ clean: false });
    const b = stop({ clean: false });
    expect(ids([a, b], [red()])).toHaveLength(2);
  });
});

describe("baseStopsOf", () => {
  const FILE = { version: 1, branch: "develop", commit: C, clean: true, at: "2026-10-01T10:00:00Z", failing: ["a.B.c"], assertions: [] };
  const hist = [{ id: "baseline_failed", type: "shell", visit: 1, ok: false, error: "x", output: "BASELINE: stopped — the issue names no failing tests to fix\n" } as unknown as StepRecord];
  const read = (file: string | undefined, over: Partial<RunSummary> = {}): RunStop[] => {
    const dir = mkdtempSync(join(tmpdir(), "red-stops-"));
    try {
      const runDir = join(dir, "run");
      mkdirSync(runDir);
      if (file !== undefined) writeFileSync(join(runDir, "baseline-stop.json"), file);
      const run = { runId: "r-x", flow: "issue-gitflow", status: "failed", vars: { github_repo: "acme/app", issue: "5" }, history: hist, runDir, ...over } as unknown as RunSummary;
      return baseStopsOf([run]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("reads a valid stop record with its repository", () => {
    const got = read(JSON.stringify(FILE));
    expect(got).toHaveLength(1);
    expect(got[0]!.repo).toBe("acme/app");
    expect(got[0]!.stop.runId).toBe("r-x");
  });

  it("gives nothing for a missing, broken, wrong-version or empty record", () => {
    expect(read(undefined)).toEqual([]);
    expect(read("{ nope")).toEqual([]);
    expect(read(JSON.stringify({ ...FILE, version: 2 }))).toEqual([]);
    expect(read(JSON.stringify({ ...FILE, failing: [] }))).toEqual([]);
  });

  it("gives nothing for a succeeded run or a run without a repository", () => {
    expect(read(JSON.stringify(FILE), { status: "succeeded" })).toEqual([]);
    expect(read(JSON.stringify(FILE), { vars: { issue: "5" } })).toEqual([]);
  });
});
