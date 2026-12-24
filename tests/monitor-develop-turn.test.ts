import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import type { ActiveRun, DetectorInput } from "../src/monitor/detectors.js";
import { withoutStoryRuns, storyKey } from "../src/monitor/breaker.js";
import { developTurnHeld, developTurnTimeout } from "../src/monitor/develop-turn.js";
import { ALL_DETECTORS, WORK_DETECTORS } from "../src/monitor/work-detectors.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;

const HOLDER = "20261001-110000-aaaa";
const timeoutOutput = (areas = "@develop", id = HOLDER) => `waiting for run ${id} (${areas})\nTIMEOUT: waiting for run ${id} (${areas})\ndevelop stayed locked for 8 hours`;

let n = 0;
const rec = (over: Partial<StepRecord> = {}): StepRecord =>
  ({ id: "wait_develop", type: "shell", visit: 1, ok: false, error: "exit 1", output: timeoutOutput(), startedAt: ago(MIN), durationMs: 1, logFile: "x", ...over }) as StepRecord;
const flowDef = { name: "issue-gitflow", defaults: {}, steps: [{ id: "wait_develop", type: "shell", run: "x", on_failure: "fail" }, { id: "fail", type: "shell", run: "x" }] } as never;
const failed = (over: Partial<RunSummary> = {}, first: Partial<StepRecord> = {}): RunSummary =>
  ({
    runId: `20261001-1000${String(++n).padStart(2, "0")}-bbbb`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: ago(10 * HOUR), finishedAt: ago(5 * MIN),
    vars: { github_repo: "acme/app", issue: String(n) }, history: [rec(first), rec({ id: "fail", output: "", error: "failed" })], totalCostUsd: 0,
    state: { next: null, steps: {}, visits: {} }, runDir: "/tmp/none", flowDef, ...over,
  }) as unknown as RunSummary;
const holder = (over: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: HOLDER, flow: "issue-gitflow", task: "t", status: "running", startedAt: ago(9 * HOUR), vars: { github_repo: "acme/app", issue: "7" }, history: [], state: { next: "test_develop", steps: {}, visits: {} }, flowDef, ...over }) as unknown as RunSummary;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const find = (over: Partial<DetectorInput> = {}) => developTurnHeld.run(input(over));

describe("developTurnTimeout", () => {
  it("returns the holder of a TIMEOUT line of wait_develop, also with CRLF line ends", () => {
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput() })).toBe(HOLDER);
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput().replace(/\n/g, "\r\n") })).toBe(HOLDER);
  });

  it("returns nothing for other steps, types, areas and outputs", () => {
    expect(developTurnTimeout({ step: "build", type: "shell", output: timeoutOutput() })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "claude", output: timeoutOutput() })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput("src/a, src/b") })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: timeoutOutput("@release-build") })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "" })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell" })).toBeUndefined();
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "could not take the merge turn of develop" })).toBeUndefined();
  });

  it("is fast on a very long line", () => {
    expect(developTurnTimeout({ step: "wait_develop", type: "shell", output: "TIMEOUT: waiting for run " + "a".repeat(200_000) })).toBeUndefined();
  });
});

describe("develop-turn-held", () => {
  const live = (r: RunSummary = holder()): ActiveRun => ({ run: r });

  it("names a running holder by issue, flow and step, with no run id", () => {
    const f = find({ runs: [failed()], active: [live()] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "develop-turn-held", fingerprint: "develop-turn-held|acme/app", severity: "major", about: "foundry", repo: "acme/app" });
    const line = (f[0]!.evidence as { lines: string[] }).lines[0]!;
    expect(line).toContain("#7");
    expect(line).toContain("issue-gitflow");
    expect(line).toContain("test_develop");
    expect(line).toContain("still running");
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("names a holder that is a monitor repair run, which the filtered lists leave out", () => {
    // The repair story is issue 7 of acme/app: withoutStoryRuns removes it from runs and active, as Monitor.check does.
    const runsAll: RunSummary[] = [failed({ vars: { github_repo: "acme/app", issue: "3" } })];
    const activeAll: ActiveRun[] = [{ run: holder() }];
    const seen = withoutStoryRuns({ runs: runsAll, active: activeAll, watchers: [], locks: [] } as never, new Set([storyKey("acme/app", 7)]));
    expect(seen.active).toEqual([]);
    const withHolders = find({ runs: seen.runs, active: seen.active, holders: { runs: runsAll, active: activeAll } });
    expect((withHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("#7");
    expect((withHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("still running");
    const withoutHolders = find({ runs: seen.runs, active: seen.active });
    expect((withoutHolders[0]!.evidence as { lines: string[] }).lines[0]).toContain("not known");
  });

  it("keeps a five-digit issue number", () => {
    const f = find({ runs: [failed()], active: [live(holder({ vars: { github_repo: "acme/app", issue: "12345" } }))] });
    expect((f[0]!.evidence as { lines: string[] }).lines[0]).toContain("#12345");
  });

  it("says when the holder's run ended, and when it is not known", () => {
    const ended = find({ runs: [failed(), holder({ status: "failed", finishedAt: ago(HOUR) })] });
    expect((ended[0]!.evidence as { lines: string[] }).lines[0]).toContain("its run ended (failed)");
    const unknown = find({ runs: [failed()] });
    expect((unknown[0]!.evidence as { lines: string[] }).lines[0]).toContain("not known");
    expect(JSON.stringify(unknown)).not.toMatch(/20261001-/);
  });

  it("gives one finding per repository, counts issues and joins equal holder lines", () => {
    const f = find({ runs: [failed(), failed(), failed({ vars: { github_repo: "acme/other", issue: "99" } })], active: [live()] });
    expect(f.map((x) => x.fingerprint).sort()).toEqual(["develop-turn-held|acme/app", "develop-turn-held|acme/other"]);
    const app = f.find((x) => x.repo === "acme/app")!.evidence as { counts: { issues: number }; lines: string[] };
    expect(app.counts.issues).toBe(2);
    expect(app.lines).toHaveLength(1);
  });

  it("finds nothing outside the window, for a run that did not fail, without a TIMEOUT line, without an issue, or at another step", () => {
    expect(find({ runs: [failed({ finishedAt: ago(30 * HOUR) })] })).toEqual([]);
    expect(find({ runs: [failed({ status: "succeeded" })] })).toEqual([]);
    expect(find({ runs: [failed({}, { output: "could not take the merge turn of develop" })] })).toEqual([]);
    expect(find({ runs: [failed({ vars: { github_repo: "acme/app" } })] })).toEqual([]);
    expect(find({ runs: [failed({}, { id: "other" })] })).toEqual([]);
  });

  it("asks a person and is registered", () => {
    expect(developTurnHeld.repair).toBe("ask");
    expect(developTurnHeld.ask?.length).toBeGreaterThan(10);
    expect(ALL_DETECTORS).toContain(developTurnHeld);
    expect(WORK_DETECTORS).toContain(developTurnHeld);
  });
});
