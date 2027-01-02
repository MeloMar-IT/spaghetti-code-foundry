// test-budget: the file runs about 20 s alone, mostly the cases that write run folders and evidence files (SloInputCache); the detector cases are unit tests.
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { saveRun, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { runDetectors, type DetectorInput, type ErrorBudgetReading } from "../src/monitor/detectors.js";
import type { BurningTarget, EdgeTarget, LowTarget, PendingTarget, ShrinkTarget } from "../src/reliability/budget.js";
import { budgetTargetOf } from "../src/monitor/budget-story.js";
import { buildStory } from "../src/monitor/story.js";
import { loadFindings, mergeFindings, type FindingInput } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { BUDGET_READING_MS, errorBudgetResolved, median, p95, SLO_DETECTORS, TIME_LIMIT_MARGIN_MS } from "../src/monitor/slo-detectors.js";
import { deniedTool, interruptedBeforeEnd, MAX_EVIDENCE_BYTES, SETTLE_MS, shellFreeStep, stepLimitMs, SloInputCache, stoppedTestRun, sloLookbackHours, type EvidenceState, type MeasuredRun, type StepVisit, type ToolDenial } from "../src/monitor/slo-input.js";
import { ALL_DETECTORS, detectorInfo } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { emitRunMeasured } from "../src/monitor/measures.js";
import { closeTelemetry, configureTelemetry, resetTelemetry } from "../src/telemetry/telemetry.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const at = (ms: number) => NOW.getTime() - ms;
const iso = (ms: number) => new Date(ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const withConfig = (patch: Record<string, unknown>) => ConfigSchema.parse({ monitor: patch }).monitor;

const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const find = (name: string, over: Partial<DetectorInput> = {}): FindingInput[] => SLO_DETECTORS.find((d) => d.name === name)!.run(input(over));

let n = 0;
const measured = (over: Partial<MeasuredRun> = {}): MeasuredRun => ({ runId: `r${++n}`, flow: "issue-gitflow", repo: "acme/app", visits: [], toolDenials: [], policyFailures: [], ...over });
const evid = (over: Partial<EvidenceState> = {}): EvidenceState => ({ runId: `r${++n}`, flow: "issue-gitflow", repo: "acme/app", finishedAt: iso(at(10 * MIN)), stream: true, manifest: false, incomplete: false, ...over });
const visit = (over: Partial<StepVisit> = {}): StepVisit => ({ flow: "issue-gitflow", step: "build", type: "shell", repo: "acme/app", at: at(MIN), durationMs: MIN, ...over });
const denial = (over: Partial<ToolDenial> = {}): ToolDenial => ({ tool: "Bash", repo: "acme/app", count: 1, at: at(MIN), ...over });

describe("policy-service-failure", () => {
  const run = (times: number[]) => measured({ policyFailures: times });
  it("finds decisions at the threshold, not below", () => {
    expect(find("policy-service-failure", { measures: [measured()] })).toEqual([]);
    const f = find("policy-service-failure", { measures: [run([at(MIN)])] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "policy-service-failure", severity: "major", about: "foundry", evidence: { counts: { decisions: 1, runs: 1 } } });
    const three = withConfig({ policy_service_failure: { decisions: 3 } });
    expect(find("policy-service-failure", { config: three, measures: [run([at(MIN), at(2 * MIN)])] })).toEqual([]);
    expect(find("policy-service-failure", { config: three, measures: [run([at(MIN), at(2 * MIN)]), run([at(3 * MIN)])] })).toHaveLength(1);
  });
  it("judges the time of each decision: an old one in a run that just ended does not count, a recent one in a running run does", () => {
    expect(find("policy-service-failure", { measures: [run([at(61 * MIN)])] })).toEqual([]);
    expect(find("policy-service-failure", { measures: [run([at(59 * MIN)])] })).toHaveLength(1);
    expect(find("policy-service-failure", { measures: [run([at(10 * HOUR), at(5 * MIN)])] })[0]!.evidence.counts).toMatchObject({ decisions: 1 });
  });
  it("makes nothing from missing data", () => {
    expect(find("policy-service-failure")).toEqual([]);
    expect(find("policy-service-failure", { measures: [] })).toEqual([]);
  });
});

describe("evidence-finalization", () => {
  it("waits 2 minutes after the end of a run", () => {
    expect(find("evidence-finalization", { evidence: [evid({ finishedAt: iso(at(SETTLE_MS - 1000)) })] })).toEqual([]);
    expect(find("evidence-finalization", { evidence: [evid({ finishedAt: iso(at(SETTLE_MS)) })] })).toEqual([]);
    const f = find("evidence-finalization", { evidence: [evid({ finishedAt: iso(at(SETTLE_MS + 1000)) })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "evidence-finalization", severity: "major", about: "foundry", evidence: { counts: { runs: 1, no_manifest: 1, incomplete: 0 } } });
  });
  it("finds an incomplete stream without a file, and leaves whole or older runs alone", () => {
    const f = find("evidence-finalization", { evidence: [evid({ stream: false, incomplete: true })] });
    expect(f[0]!.evidence.counts).toMatchObject({ incomplete: 1 });
    expect(find("evidence-finalization", { evidence: [evid({ manifest: true })] })).toEqual([]);
    expect(find("evidence-finalization", { evidence: [evid({ stream: false })] })).toEqual([]);
    expect(find("evidence-finalization", { evidence: [evid({ finishedAt: iso(at(25 * HOUR)) })] })).toEqual([]);
  });
  it("leaves runs that were interrupted before their end alone", () => {
    const cut = () => evid({ interrupted: true });
    expect(find("evidence-finalization", { evidence: [cut()] })).toEqual([]);
    // three runs cut at the same moment, as in #1068
    expect(find("evidence-finalization", { evidence: [cut(), cut(), cut()] })).toEqual([]);
    expect(find("evidence-finalization", { evidence: [cut(), evid()] })[0]!.evidence.counts).toEqual({ runs: 1, no_manifest: 1, incomplete: 0 });
    // a stream that stopped after a failed write is a fault, interrupted or not
    expect(find("evidence-finalization", { evidence: [evid({ interrupted: true, incomplete: true })] })[0]!.evidence.counts).toMatchObject({ incomplete: 1 });
  });
  it("counts runs against the threshold", () => {
    const two = withConfig({ evidence_finalization: { runs: 2 } });
    expect(find("evidence-finalization", { config: two, evidence: [evid()] })).toEqual([]);
    expect(find("evidence-finalization", { config: two, evidence: [evid(), evid()] })).toHaveLength(1);
  });
  it("makes nothing from missing data", () => {
    expect(find("evidence-finalization")).toEqual([]);
    expect(find("evidence-finalization", { evidence: [evid({ finishedAt: "nonsense" })] })).toEqual([]);
  });
});

describe("step-latency-p95: own time limit (#1939)", () => {
  const base = { step: "implement", type: "claude" as const };
  const ok = (mins: number, n: number) => Array.from({ length: n }, () => visit({ ...base, durationMs: mins * MIN }));
  const stop = (over: Partial<StepVisit> = {}) => visit({ ...base, failed: true, timedOut: true, limitMs: 60 * MIN, durationMs: 60.2 * MIN, ...over });
  const run = (visits: StepVisit[], cfg = config) => find("step-latency-p95", { measures: [measured({ visits })], config: cfg });
  const stops = (over: Partial<StepVisit> = {}) => [stop(over), stop(over)];

  it("leaves two stops at the step's own limit out", () => {
    expect(run([...ok(20, 17), ...stops()])).toEqual([]);
  });
  it("counts stops whose limit is above the monitor's", () => {
    const f = run([...ok(20, 17), ...stops({ limitMs: 90 * MIN, durationMs: 90.2 * MIN })]);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ visits: 19, slow_visits: 2, p95_minutes: 90, slowest_minutes: 90, failed_slow_visits: 2 });
  });
  it("still counts a stop with an unknown limit", () => {
    expect(run([...ok(20, 17), ...stops({ limitMs: undefined })])).toHaveLength(1);
  });
  it("still counts a failed visit that did not time out", () => {
    expect(run([...ok(20, 17), ...stops({ timedOut: undefined })])).toHaveLength(1);
  });
  it("still counts a stop that ran more than 5 minutes past its limit", () => {
    expect(run([...ok(20, 17), ...stops({ durationMs: 85 * MIN })])).toHaveLength(1);
    expect(run([...ok(20, 17), ...stops({ durationMs: 60 * MIN + TIME_LIMIT_MARGIN_MS })])).toEqual([]);
    expect(run([...ok(20, 17), ...stops({ durationMs: 60 * MIN + TIME_LIMIT_MARGIN_MS + 1 })])).toHaveLength(1);
  });
  it("still counts stops when the monitor's limit is below the step's", () => {
    expect(run([...ok(20, 17), ...stops()], withConfig({ step_latency_p95: { minutes: 30 } }))).toHaveLength(1);
  });
  it("reports left-out stops next to real slow visits", () => {
    const f = run([...ok(20, 15), ...stops(), ...ok(61, 2)]);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toEqual({ visits: 17, slow_visits: 2, p95_minutes: 61, slowest_minutes: 61, time_limit_visits: 2 });
  });
  it("does not count left-out stops as visits", () => {
    expect(run([...ok(20, 3), ...stops()])).toEqual([]);
  });
  it("says what does not count in the threshold", () => {
    const info = detectorInfo(config).find((d) => d.name === "step-latency-p95")!;
    expect(info.slo?.threshold).toContain("own time limit");
    expect(info.slo?.threshold).toContain("with at least 2 above it");
  });
});

describe("step-latency-p95", () => {
  const five = (last: number, over: Partial<StepVisit> = {}) => measured({ visits: [50, 50, 50, last, last].map((m) => visit({ durationMs: m * MIN, ...over })) });
  const many = (mins: number[]) => measured({ visits: mins.map((m) => visit({ durationMs: m * MIN })) });
  it("finds a p95 above the limit, not at it", () => {
    const f = find("step-latency-p95", { measures: [five(61)] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "step-latency-p95|acme/app|issue-gitflow|build", severity: "minor", about: "foundry", repo: "acme/app", evidence: { counts: { visits: 5, slow_visits: 2, p95_minutes: 61 } } });
    expect(find("step-latency-p95", { measures: [five(60)] })).toEqual([]);
  });
  it("does not report one slow visit among 19 (#1443)", () => {
    expect(find("step-latency-p95", { measures: [many([...Array<number>(18).fill(20), 60.5])] })).toEqual([]);
  });
  it("reports two slow visits, with the count in the evidence", () => {
    const f = find("step-latency-p95", { measures: [many([...Array<number>(17).fill(20), 61, 61])] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "step-latency-p95|acme/app|issue-gitflow|build", evidence: { counts: { visits: 19, slow_visits: 2, p95_minutes: 61, slowest_minutes: 61 } } });
  });
  it("reports one slow visit when min_visits is 1", () => {
    const config = withConfig({ step_latency_p95: { min_visits: 1 } });
    const f = find("step-latency-p95", { measures: [many([90])], config });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.counts).toMatchObject({ visits: 1, slow_visits: 1 });
  });
  it("does not report a p95 at the limit, even with two slow visits", () => {
    expect(find("step-latency-p95", { measures: [many([...Array<number>(38).fill(20), 90, 90])] })).toEqual([]);
  });
  it("does not count a visit exactly at the limit as slow", () => {
    expect(find("step-latency-p95", { measures: [many([...Array<number>(17).fill(20), 60, 61])] })).toEqual([]);
  });
  it("says in its threshold that two visits must be above the limit", () => {
    expect(detectorInfo(config).find((d) => d.name === "step-latency-p95")!.slo!.threshold).toContain("with at least 2 above it");
  });
  it("needs the least visits, and only counts visits in the window", () => {
    expect(find("step-latency-p95", { measures: [five(90)] })).toHaveLength(1);
    expect(find("step-latency-p95", { measures: [measured({ visits: five(90).visits.slice(1) })] })).toEqual([]);
    const old = five(90);
    old.visits[0]!.at = at(25 * HOUR);
    expect(find("step-latency-p95", { measures: [old] })).toEqual([]);
  });
  it("ignores approval and flow steps and visits without a duration, and groups per repository", () => {
    expect(find("step-latency-p95", { measures: [five(90, { type: "approval" })] })).toEqual([]);
    expect(find("step-latency-p95", { measures: [five(90, { type: "flow" })] })).toEqual([]);
    const some = five(90);
    some.visits[4] = visit({ durationMs: undefined });
    expect(find("step-latency-p95", { measures: [some] })).toEqual([]);
    const a = measured({ visits: [90, 90, 90].map((m) => visit({ durationMs: m * MIN })) });
    const b = measured({ repo: "acme/other", visits: [90, 90, 90].map((m) => visit({ durationMs: m * MIN, repo: "acme/other" })) });
    expect(find("step-latency-p95", { measures: [a, b] })).toEqual([]);
    expect(find("step-latency-p95", { measures: [a, b], config: withConfig({ step_latency_p95: { min_visits: 3 } }) })).toHaveLength(2);
  });
  it("makes nothing from missing data", () => {
    expect(find("step-latency-p95")).toEqual([]);
  });
  it("computes the nearest-rank p95 and the median", () => {
    expect(p95(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(19);
    expect(p95([5])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
});

describe("repeated-tool-denial", () => {
  it("finds the same tool at the threshold, not below", () => {
    expect(find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 2 })] })] })).toEqual([]);
    const f = find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 2 })] }), measured({ toolDenials: [denial()] })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "repeated-tool-denial|acme/app|Bash", severity: "minor", about: "project", repo: "acme/app", evidence: { counts: { denials: 3, runs: 2 }, lines: ["tool Bash"] } });
    expect(f[0]!.summary).toContain("3 times in 2 runs of acme/app");
    expect(find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial()] }), measured({ toolDenials: [denial()] })] })).toEqual([]);
  });
  it("names the most refused shell commands, most first, without changing fingerprint or counts", () => {
    const withCommands = find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 3, commands: ["rm", "git mv", "rm"] })] }), measured({ toolDenials: [denial({ count: 2, commands: ["git mv", "rm"] })] })] });
    const without = find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 3 })] }), measured({ toolDenials: [denial({ count: 2 })] })] });
    expect(withCommands[0]!.evidence.lines).toEqual(["tool Bash", "command rm: 3 refusals", "command git mv: 2 refusals"]);
    expect(withCommands[0]!.summary).toContain("Most refused: rm (3), git mv (2)");
    expect(withCommands[0]!.fingerprint).toBe(without[0]!.fingerprint);
    expect(withCommands[0]!.evidence.counts).toEqual(without[0]!.evidence.counts);
    expect(without[0]!.evidence.lines).toEqual(["tool Bash"]);
    expect(without[0]!.summary).not.toContain("Most refused");
  });
  it("lists at most 4 commands, ties by name, and not those of expected denials", () => {
    const names = (list: [string, number][]) => list.flatMap(([n, c]) => Array.from({ length: c }, () => n));
    const f = find("repeated-tool-denial", { measures: [
      measured({ toolDenials: [denial({ count: 5, commands: names([["e", 1], ["d", 2], ["c", 2]]) })] }),
      measured({ toolDenials: [denial({ count: 5, commands: names([["b", 3], ["a", 1]]) }), denial({ count: 2, expected: 2, commands: ["x"] })] }),
    ] });
    expect(f[0]!.evidence.lines).toEqual(["tool Bash", "command b: 3 refusals", "command c: 2 refusals", "command d: 2 refusals", "command a: 1 refusal"]);
  });
  it("does not add different tools or repositories, and leaves out old denials", () => {
    const second = (over: Partial<ToolDenial>) => find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 2 })] }), measured({ toolDenials: [denial(over)] })] });
    expect(second({ tool: "Read" })).toEqual([]);
    expect(second({ repo: "acme/other" })).toEqual([]);
    expect(second({ at: at(25 * HOUR) })).toEqual([]);
    expect(second({})).toHaveLength(1);
  });
  it("needs refusals from at least 2 runs, unless times is 1", () => {
    expect(find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 6 })] })] })).toEqual([]);
    const one = find("repeated-tool-denial", { config: withConfig({ repeated_tool_denial: { times: 1 } }), measures: [measured({ toolDenials: [denial()] })] });
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ evidence: { counts: { denials: 1, runs: 1 } } });
    const two = withConfig({ repeated_tool_denial: { times: 2 } });
    expect(find("repeated-tool-denial", { config: two, measures: [measured({ toolDenials: [denial({ count: 5 })] })] })).toEqual([]);
    const f = find("repeated-tool-denial", { config: two, measures: [measured({ toolDenials: [denial()] }), measured({ toolDenials: [denial()] })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ evidence: { counts: { denials: 2, runs: 2 } } });
  });
  it("keeps its settings, so a saved config stays readable for the previous version", () => {
    expect(ConfigSchema.parse({}).monitor.repeated_tool_denial).toEqual({ times: 3, within_hours: 24 });
    expect(ConfigSchema.safeParse({ monitor: { repeated_tool_denial: { runs: 2 } } }).success).toBe(false);
  });
  it("leaves out shell commands the Foundry expects", () => {
    const runs = [1, 2, 3].map(() => measured({ toolDenials: [denial({ count: 4, expected: 4 })] }));
    expect(find("repeated-tool-denial", { measures: runs })).toEqual([]);
    const f = find("repeated-tool-denial", { measures: [1, 2].map(() => measured({ toolDenials: [denial({ tool: "Bash", count: 3, expected: 3 }), denial({ tool: "WebFetch", count: 2 })] })) });
    expect(f.map((x) => x.fingerprint)).toEqual(["repeated-tool-denial|acme/app|WebFetch"]);
  });
  it("keeps shell commands refused in steps that failed or are unknown", () => {
    const f = find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 2 })] }), measured({ toolDenials: [denial({ count: 1 })] })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "repeated-tool-denial|acme/app|Bash", evidence: { counts: { denials: 3, runs: 2 }, lines: ["tool Bash"] } });
    expect(f[0]!.summary).toContain("failed or whose outcome is unknown");
  });
  it("counts only the part that was not expected", () => {
    const f = find("repeated-tool-denial", { measures: [measured({ toolDenials: [denial({ count: 3, expected: 1 })] }), measured({ toolDenials: [denial({ count: 1 })] }), measured({ toolDenials: [denial({ count: 2, expected: 2 })] })] });
    expect(f[0]).toMatchObject({ evidence: { counts: { denials: 3, runs: 2 } } });
  });
  it("keeps the description at two sentences of at most 240 characters", () => {
    const d = SLO_DETECTORS.find((x) => x.name === "repeated-tool-denial")!.description;
    expect(d.length).toBeLessThanOrEqual(240);
    expect(d.split(/\. /)).toHaveLength(2);
  });
  it("makes nothing from missing data", () => {
    expect(find("repeated-tool-denial")).toEqual([]);
  });
  it("names the steps and flows, unique, sorted and at most 5", () => {
    const run = (flow: string, ids: string[]) => measured({ flow, toolDenials: ids.map((step) => denial({ step })) });
    const [f] = find("repeated-tool-denial", { measures: [run("z", ["f", "e", "d", "c"]), run("a", ["b", "a", "a"])] });
    expect(f!.fingerprint).toBe("repeated-tool-denial|acme/app|Bash");
    expect(f!.evidence.steps).toEqual(["a", "b", "c", "d", "e"]);
    expect(f!.evidence.flows).toEqual(["a", "z"]);
  });
  it("has no steps key when no denial names a step", () => {
    const [f] = find("repeated-tool-denial", { measures: [1, 2, 3].map(() => measured({ toolDenials: [denial()] })) });
    expect(f!.evidence).not.toHaveProperty("steps");
  });
  it("names the tool before the colon", () => {
    expect(deniedTool("Bash: mkdir out")).toBe("Bash");
    expect(deniedTool("Read")).toBe("Read");
    expect(deniedTool(" : x")).toBeUndefined();
  });
});

describe("abnormal-output", () => {
  const samples = (tokens: number[], over: Partial<StepVisit> = {}) => measured({ visits: tokens.map((t) => visit({ tokensOut: t, ...over })) });
  const base = [4000, 4000, 4000, 4000, 4000];
  it("finds a step with 2 visits above factor × median and above the least tokens", () => {
    const f = find("abnormal-output", { measures: [samples([...base, 25000, 25000])] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "abnormal-output|acme/app|issue-gitflow|build", severity: "minor", about: "project", repo: "acme/app", evidence: { counts: { visits: 2, largest_tokens: 25000, median_tokens: 4000 } } });
    expect(find("abnormal-output", { measures: [samples([...base, 20000, 20000])] })).toEqual([]);
    expect(find("abnormal-output", { measures: [samples([...base, 25000, 20000])] })).toEqual([]);
  });
  it("does not report one large visit, as for address_review_1 in #1477", () => {
    const one = [10107, 10107, 10107, 10107, 10107, 50827];
    expect(find("abnormal-output", { measures: [samples(one, { step: "address_review_1" })] })).toEqual([]);
    const f = find("abnormal-output", { measures: [samples([...one, 50827], { step: "address_review_1" })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ fingerprint: "abnormal-output|acme/app|issue-gitflow|address_review_1", severity: "minor", about: "project", evidence: { counts: { visits: 2, largest_tokens: 50827, median_tokens: 10107 } } });
  });
  it("needs more than the least tokens, enough samples and the window", () => {
    expect(find("abnormal-output", { measures: [samples([1000, 1000, 1000, 1000, 1000, 15000, 15000])] })).toEqual([]);
    const few = withConfig({ abnormal_output: { min_samples: 8 } });
    expect(find("abnormal-output", { config: few, measures: [samples([...base, 25000, 25000])] })).toEqual([]);
    expect(find("abnormal-output", { config: few, measures: [samples([...base, 4000, 25000, 25000])] })).toHaveLength(1);
    const old = samples([...base, 25000, 25000]);
    old.visits[5]!.at = at(25 * HOUR);
    expect(find("abnormal-output", { measures: [old] })).toEqual([]);
  });
  it("ignores visits without tokens, takes the median across repositories and reports per repository", () => {
    const m = samples([...base, 25000, 25000]);
    m.visits.push(visit({ tokensOut: undefined }));
    expect(find("abnormal-output", { measures: [m] })).toHaveLength(1);
    const other = (tokens: number[]) => measured({ repo: "acme/other", visits: tokens.map((t) => visit({ tokensOut: t, repo: "acme/other" })) });
    expect(find("abnormal-output", { measures: [samples([4000, 4000, 4000, 25000]), other([4000, 4000, 25000])] })).toEqual([]);
    const f = find("abnormal-output", { measures: [samples([4000, 4000, 4000]), other([4000, 25000, 25000])] });
    expect(f.map((x) => x.fingerprint)).toEqual(["abnormal-output|acme/other|issue-gitflow|build"]);
  });
  const A = { agent: "claude:anthropic:model-a" };
  const B = { agent: "claude:anthropic:model-b" };
  const high = { ...A, effort: "xhigh" };
  const tokens = (...values: number[][]) => ({ measures: values.length ? [measured({ visits: values.flat().map((t) => visit({ tokensOut: t })) })] : [] });
  const joined = (...parts: MeasuredRun[]) => ({ measures: parts });

  it("compares a visit only with visits on the same model (#1680)", () => {
    expect(find("abnormal-output", joined(samples(base, A), samples([25000, 25000], B)))).toEqual([]);
    const same = find("abnormal-output", joined(samples(base, A), samples([25000, 25000], A)));
    expect(same.map((f) => f.evidence.counts)).toEqual([{ visits: 2, largest_tokens: 25000, median_tokens: 4000 }]);
    // both setups have enough visits: one shared median would report the large model
    expect(find("abnormal-output", joined(samples([...base, 4000], A), samples([25000, 25000, 25000, 25000, 25000], B)))).toEqual([]);
  });
  it("compares a visit only with visits on the same effort (#1680)", () => {
    expect(find("abnormal-output", joined(samples(base, A), samples([25000, 25000], high)))).toEqual([]);
    const f = find("abnormal-output", joined(samples(base, A), samples([25000, 25000, 25000, 25000, 25000], high), samples([130000, 130000], high)));
    expect(f.map((x) => x.evidence.counts)).toEqual([{ visits: 2, largest_tokens: 130000, median_tokens: 25000 }]);
  });
  it("groups visits without a model or effort among themselves", () => {
    expect(find("abnormal-output", tokens(base, [25000, 25000]))).toHaveLength(1);
    expect(find("abnormal-output", joined(samples(base), samples([25000, 25000], A)))).toEqual([]);
  });
  it("adds up abnormal visits of several setups in one repository, with the median of the largest", () => {
    const parts = [samples([...base, 25000], A), samples([10000, 10000, 10000, 10000, 10000, 60000], B)];
    for (const measures of [parts, [...parts].reverse()]) {
      const f = find("abnormal-output", { measures });
      expect(f.map((x) => x.fingerprint)).toEqual(["abnormal-output|acme/app|issue-gitflow|build"]);
      expect(f[0]!.evidence.counts).toEqual({ visits: 2, largest_tokens: 60000, median_tokens: 10000 });
    }
  });
  describe("model turns (#1693)", () => {
    const small = [7383, 7383, 7383, 7383, 7383];
    const run = (large: Partial<StepVisit>[], extra: MeasuredRun[] = [], smallOver: Partial<StepVisit> = { turns: 20 }) =>
      find("abnormal-output", joined(samples(small, smallOver), samples([40286, 40286], large[0]), ...extra));
    it("still reports large visits that only had more turns, and shows the turns", () => {
      const f = run([{ turns: 110 }]);
      expect(f.map((x) => x.fingerprint)).toEqual(["abnormal-output|acme/app|issue-gitflow|build"]);
      expect(f[0]!.evidence.counts).toEqual({ visits: 2, largest_tokens: 40286, median_tokens: 7383, largest_turns: 110, largest_tokens_per_turn: 366, median_tokens_per_turn: 369 });
      expect(f[0]!.summary).toContain("366 tokens per model turn over 110 turns");
      expect(f[0]!.summary).toContain("usual 369 per turn");
    });
    it("shows a runaway visit: the same turns, far more output per turn", () => {
      const f = run([{ turns: 20 }]);
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ largest_turns: 20, largest_tokens_per_turn: 2014, median_tokens_per_turn: 369 });
    });
    it("gives no per-turn median with fewer than min_samples visits that have turns", () => {
      const f = run([{ turns: 110 }], [], {});
      expect(f).toHaveLength(1);
      const counts = f[0]!.evidence.counts;
      expect(counts).toMatchObject({ largest_turns: 110, largest_tokens_per_turn: 366 });
      expect(counts).not.toHaveProperty("median_tokens_per_turn");
    });
    it("shows no per-turn numbers when the largest visit has no turns", () => {
      const f = find("abnormal-output", joined(samples(small, { turns: 20 }), samples([40286], {}), samples([38000], { turns: 110 })));
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toEqual({ visits: 2, largest_tokens: 40286, median_tokens: 7383 });
      expect(f[0]!.summary).not.toContain("per model turn");
    });
    it("keeps the per-turn median within the setup of the largest visit", () => {
      const f = find("abnormal-output", joined(samples(base, { ...A, turns: 20 }), samples([25000, 25000, 25000, 25000, 25000], { ...high, turns: 10 }), samples([130000, 130000], { ...high, turns: 50 })));
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toMatchObject({ largest_tokens: 130000, median_tokens_per_turn: 2500, largest_tokens_per_turn: 2600 });
    });
  });
  it("says in its threshold and description that it needs 2 visits in one repository", () => {
    const info = detectorInfo(config).find((d) => d.name === "abnormal-output");
    expect(info?.slo?.threshold).toContain("in at least 2 visits in one repository");
    expect(info?.slo?.threshold).toContain("same model and effort");
    const d = SLO_DETECTORS.find((x) => x.name === "abnormal-output")?.description ?? "";
    expect(d).toContain("At least 2 visits");
    expect(d).toContain("same model and effort");
    expect(d.length).toBeLessThanOrEqual(240);
    expect(d.split(/\. /)).toHaveLength(2);
  });
  it("makes nothing from missing data", () => {
    expect(find("abnormal-output")).toEqual([]);
  });
});

describe("error-budget-low", () => {
  const low = (over: Partial<LowTarget> = {}): LowTarget => ({ id: "branches_green", label: "develop and main not red", counts: "minutes", used: 80, allowed: 100.8, left: 20.8, spent: false, ...over });
  const reading = (over: Partial<ErrorBudgetReading> = {}): ErrorBudgetReading => ({ repo: "Acme/App", at: iso(at(MIN)), low: [low()], ...over });

  it("gives one minor finding for a target that used 79% of its budget", () => {
    const r = reading();
    const found = find("error-budget-low", { errorBudgets: [r] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "error-budget-low", fingerprint: "error-budget-low|acme/app|branches_green", severity: "minor", about: "foundry", repo: "Acme/App" });
    expect(found[0]!.summary).toContain("79%");
    expect(found[0]!.evidence).toMatchObject({ counts: { bad: 80, allowed: 100.8, used_percent: 79 }, repos: ["Acme/App"], times: [r.at] });
    expect(found[0]!.evidence.lines).toHaveLength(1);
  });

  it("gives a major finding with the same fingerprint when the budget is used up", () => {
    const found = find("error-budget-low", { errorBudgets: [reading({ low: [low({ used: 240, left: -139.2, spent: true })] })] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "major", fingerprint: "error-budget-low|acme/app|branches_green" });
    expect(found[0]!.summary).toContain("used up");
  });

  it("gives one finding for each target", () => {
    const found = find("error-budget-low", { errorBudgets: [reading({ low: [low(), low({ id: "stories_unaided", label: "Stories done without help", counts: "stories" })] })] });
    expect(new Set(found.map((f) => f.fingerprint)).size).toBe(2);
  });

  describe("ending the finding", () => {
    const open = () => mergeFindings([], find("error-budget-low", { errorBudgets: [reading()] }), NOW).fresh;
    const later = new Date(NOW.getTime() + 48 * HOUR);
    const watched = new Set(["acme/app"]);
    const resolvedAt = (readings: ErrorBudgetReading[] | undefined, w = watched) => errorBudgetResolved(open(), readings, w, later);

    it("stays open while no reading comes, however long, unless a fresh reading says it is over", () => {
      const stored = open();
      expect(stored).toHaveLength(1);
      const held = mergeFindings(stored, [], later, new Set(errorBudgetResolved(stored, undefined, watched, later)));
      expect(held.findings[0]).toMatchObject({ gone: false, streak: 0 });
      const ended = mergeFindings(stored, [], later, new Set(errorBudgetResolved(stored, [reading({ at: iso(later.getTime() - MIN), low: [] })], watched, later)));
      expect(ended.findings[0]).toMatchObject({ gone: true });
    });

    it("is over for a fresh reading without the target, or when the repository is not watched any more", () => {
      const fp = "error-budget-low|acme/app|branches_green";
      expect(resolvedAt([reading({ at: iso(later.getTime() - MIN), low: [] })])).toEqual([fp]);
      expect(resolvedAt([reading({ at: iso(later.getTime() - MIN) })])).toEqual([]); // still low
      expect(resolvedAt([reading({ low: [] })])).toEqual([]); // a reading of 48 hours ago says nothing about now
      expect(resolvedAt(undefined)).toEqual([]);
      expect(resolvedAt([], new Set())).toEqual([fp]);
    });
  });

  it("says nothing without readings, without a low target, or for a reading that is stale or has no readable time", () => {
    expect(find("error-budget-low")).toEqual([]);
    expect(find("error-budget-low", { errorBudgets: [] })).toEqual([]);
    expect(find("error-budget-low", { errorBudgets: [reading({ low: [] })] })).toEqual([]);
    expect(find("error-budget-low", { errorBudgets: [reading({ at: iso(at(BUDGET_READING_MS + MIN)) })] })).toEqual([]);
    expect(find("error-budget-low", { errorBudgets: [reading({ at: "not a time" })] })).toEqual([]);
  });
});

describe("error-budget-burn", () => {
  const burn = (over: Partial<BurningTarget> = {}): BurningTarget => ({ id: "branches_green", label: "develop and main not red", counts: "minutes", usedDay: 60, used: 60, allowed: 100.8, left: 40.8, ...over });
  const reading = (over: Partial<ErrorBudgetReading> = {}): ErrorBudgetReading => ({ repo: "Acme/App", at: iso(at(MIN)), low: [], burning: [burn()], ...over });

  it("gives one minor finding for a target that used 60% of its budget in a day", () => {
    const r = reading();
    const found = find("error-budget-burn", { errorBudgets: [r] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "error-budget-burn", fingerprint: "error-budget-burn|acme/app|branches_green", severity: "minor", about: "foundry", repo: "Acme/App" });
    expect(found[0]!.summary).toContain("60%");
    expect(found[0]!.summary).toContain("last 24 hours");
    expect(found[0]!.evidence).toMatchObject({ counts: { bad_last_day: 60, bad_7_days: 60, allowed: 100.8, day_percent: 60, days_left: 0.7 }, repos: ["Acme/App"], times: [r.at] });
    expect(found[0]!.evidence.lines).toHaveLength(1);
  });

  it("gives one finding for each burning target", () => {
    const found = find("error-budget-burn", { errorBudgets: [reading({ burning: [burn(), burn({ id: "stories_unaided", label: "Stories done without help", counts: "stories" })] })] });
    expect(found.map((f) => f.fingerprint)).toEqual(["error-budget-burn|acme/app|branches_green", "error-budget-burn|acme/app|stories_unaided"]);
  });

  it("reports nothing for a healthy case", () => {
    expect(find("error-budget-burn")).toEqual([]);
    expect(find("error-budget-burn", { errorBudgets: [] })).toEqual([]);
    expect(find("error-budget-burn", { errorBudgets: [reading({ burning: [] })] })).toEqual([]);
    const { burning: _none, ...noBurning } = reading();
    expect(find("error-budget-burn", { errorBudgets: [noBurning] })).toEqual([]);
    expect(find("error-budget-burn", { errorBudgets: [reading({ at: iso(at(BUDGET_READING_MS + MIN)) })] })).toEqual([]);
    expect(find("error-budget-burn", { errorBudgets: [reading({ at: "not a time" })] })).toEqual([]);
  });

  it("leaves a target that is also low to error-budget-low", () => {
    const lowOne: LowTarget = { id: "branches_green", label: "develop and main not red", counts: "minutes", used: 80, allowed: 100.8, left: 20.8, spent: false };
    expect(find("error-budget-burn", { errorBudgets: [reading({ low: [lowOne] })] })).toEqual([]);
  });
});

describe("error-budget-edge", () => {
  const edge = (over: Partial<EdgeTarget> = {}): EdgeTarget => ({ id: "fault_found", label: "Fault found in time", counts: "faults", used: 1, allowed: 1.5, left: 0.5, ...over });
  const reading = (over: Partial<ErrorBudgetReading> = {}): ErrorBudgetReading => ({ repo: "Acme/App", at: iso(at(MIN)), low: [], edge: [edge()], ...over });
  const stronger = { id: "fault_found" as const, label: "Fault found in time", counts: "faults" as const, used: 1, allowed: 1.2, left: 0.2 };
  const lowOne: LowTarget = { ...stronger, spent: false };
  const burnOne: BurningTarget = { ...stronger, usedDay: 1 };
  const fp = "error-budget-edge|acme/app|fault_found";

  it("gives one minor finding with the counts and the line", () => {
    const r = reading();
    const found = find("error-budget-edge", { errorBudgets: [r] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "error-budget-edge", fingerprint: fp, severity: "minor", about: "foundry", repo: "Acme/App" });
    expect(found[0]!.summary).toBe("Fault found in time of Acme/App has 0.5 of 1.5 allowed bad events left for the last 7 days; one more bad one uses up its error budget.");
    expect(found[0]!.evidence).toMatchObject({ counts: { bad: 1, allowed: 1.5, left: 0.5, used_percent: 67 }, repos: ["Acme/App"], times: [r.at] });
    expect(found[0]!.evidence.lines).toEqual(["Fault found in time: 1 bad faults in 7 days, 1.5 allowed, 0.5 left; one more bad one uses up the budget"]);
  });

  it("gives one finding for each target", () => {
    const found = find("error-budget-edge", { errorBudgets: [reading({ edge: [edge(), edge({ id: "stories_unaided", counts: "stories" })] })] });
    expect(found.map((f) => f.fingerprint)).toEqual([fp, "error-budget-edge|acme/app|stories_unaided"]);
  });

  it("reports nothing for a healthy or stale case, or a target that is also low or burning", () => {
    const { edge: _none, ...noEdge } = reading();
    const cases = [undefined, [], [reading({ edge: [] })], [noEdge], [reading({ at: iso(at(BUDGET_READING_MS + MIN)) })], [reading({ at: "not a time" })],
      [reading({ low: [lowOne] })], [reading({ burning: [burnOne] })], [reading({ unknown: ["fault_found"] })]];
    for (const errorBudgets of cases) expect(find("error-budget-edge", errorBudgets ? { errorBudgets } : {})).toEqual([]);
  });

  it("ends only on a fresh reading without the target, or for a repository that is not watched", () => {
    const stored = mergeFindings([], find("error-budget-edge", { errorBudgets: [reading()] }), NOW).fresh;
    const later = new Date(NOW.getTime() + 48 * HOUR);
    const watched = new Set(["acme/app"]);
    const fresh = (over: Partial<ErrorBudgetReading> = {}) => reading({ at: iso(later.getTime() - MIN), edge: [], ...over });
    const resolved = (readings: ErrorBudgetReading[] | undefined, w = watched) => errorBudgetResolved(stored, readings, w, later);
    expect(resolved(undefined)).toEqual([]);
    expect(resolved([reading({ edge: [] })])).toEqual([]); // 48 hours old
    expect(resolved([fresh({ unknown: ["fault_found"] })])).toEqual([]);
    expect(resolved([fresh({ edge: [edge()] })])).toEqual([]);
    expect(resolved([fresh({ burning: [burnOne] })])).toEqual([]);
    expect(resolved([fresh({ low: [lowOne] })])).toEqual([]);
    expect(resolved([fresh()])).toEqual([fp]);
    expect(resolved([], new Set())).toEqual([fp]);
    expect(mergeFindings(stored, [], later, new Set(resolved(undefined))).findings[0]).toMatchObject({ gone: false, streak: 0 });
  });

  it("has a story with its own title and the Target line", () => {
    const [f] = mergeFindings([], find("error-budget-edge", { errorBudgets: [reading()] }), NOW).fresh;
    expect(budgetTargetOf(f!)?.id).toBe("fault_found");
    expect(budgetTargetOf({ detector: "error-budget-edge", fingerprint: "error-budget-edge|r|made_up" })).toBeUndefined();
    const story = buildStory(f!, { lines: undefined, builtinSteps: new Set<string>() });
    expect(story.title).toContain("A reliability target is one bad event from using up its error budget");
    expect(story.body).toContain("Target: Fault found in time (`fault_found`)");
  });
});

describe("error-budget-pending", () => {
  const pend = (over: Partial<PendingTarget> = {}): PendingTarget => ({ id: "stories_unaided", label: "Stories done without help", counts: "stories", used: 0, allowed: 0.9, left: 0.9, pending: 1, issues: [10], ...over });
  const reading = (over: Partial<ErrorBudgetReading> = {}): ErrorBudgetReading => ({ repo: "Acme/App", at: iso(at(MIN)), low: [], pending: [pend()], ...over });
  const edgeOne: EdgeTarget = { id: "stories_unaided", label: "Stories done without help", counts: "stories", used: 1, allowed: 1.5, left: 0.5 };
  const lowOne = (spent: boolean): LowTarget => ({ id: "stories_unaided", label: "Stories done without help", counts: "stories", used: 1, allowed: 1, left: spent ? 0 : 0.5, spent });
  const fp = "error-budget-pending|acme/app|stories_unaided";

  it("gives one minor finding with the counts and the line", () => {
    const r = reading();
    const found = find("error-budget-pending", { errorBudgets: [r] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "error-budget-pending", fingerprint: fp, severity: "minor", about: "foundry", repo: "Acme/App" });
    expect(found[0]!.summary).toBe("Stories done without help of Acme/App has 0 bad stories in the last 7 days and 1 more story that already needed help and are still running; if they end as bad, its error budget is used up.");
    expect(found[0]!.evidence).toMatchObject({ counts: { bad: 0, allowed: 0.9, left: 0.9, pending: 1 }, repos: ["Acme/App"], times: [r.at] });
    expect(found[0]!.evidence.lines).toEqual(["Stories done without help: 0 bad stories in 7 days, 0.9 allowed, 1 more already needed help and are still running (#10); if they end as bad, the budget is used up"]);
  });

  it("says stories for more than one", () => {
    expect(find("error-budget-pending", { errorBudgets: [reading({ pending: [pend({ pending: 2, issues: [10, 11] })] })] })[0]!.summary).toContain("2 more stories that");
  });

  it("reports nothing for a healthy, stale, unreadable or uncertain reading", () => {
    const { pending: _none, ...noPending } = reading();
    const cases = [undefined, [], [reading({ pending: [] })], [noPending], [reading({ at: iso(at(BUDGET_READING_MS + MIN)) })], [reading({ at: "not a time" })],
      [reading({ unknown: ["stories_unaided"] })], [reading({ low: [lowOne(true)] })]];
    for (const errorBudgets of cases) expect(find("error-budget-pending", errorBudgets ? { errorBudgets } : {})).toEqual([]);
  });

  it("reports even when the target is also at the edge or low but not spent", () => {
    expect(find("error-budget-pending", { errorBudgets: [reading({ edge: [edgeOne] })] })).toHaveLength(1);
    expect(find("error-budget-pending", { errorBudgets: [reading({ low: [lowOne(false)] })] })).toHaveLength(1);
  });

  it("ends only on a fresh reading without the target, or for a repository that is not watched", () => {
    const stored = mergeFindings([], find("error-budget-pending", { errorBudgets: [reading()] }), NOW).fresh;
    const later = new Date(NOW.getTime() + 48 * HOUR);
    const watched = new Set(["acme/app"]);
    const fresh = (over: Partial<ErrorBudgetReading> = {}) => reading({ at: iso(later.getTime() - MIN), pending: [], ...over });
    const resolved = (readings: ErrorBudgetReading[] | undefined, w = watched) => errorBudgetResolved(stored, readings, w, later);
    expect(resolved(undefined)).toEqual([]);
    expect(resolved([reading({ pending: [] })])).toEqual([]); // 48 hours old
    expect(resolved([fresh({ unknown: ["stories_unaided"] })])).toEqual([]);
    expect(resolved([fresh({ pending: [pend()] })])).toEqual([]);
    expect(resolved([fresh({ low: [lowOne(true)] })])).toEqual([]);
    expect(resolved([fresh()])).toEqual([fp]);
    expect(resolved([], new Set())).toEqual([fp]);
    expect(mergeFindings(stored, [], later, new Set(resolved(undefined))).findings[0]).toMatchObject({ gone: false, streak: 0 });
  });

  it("has a story with its own title and the Target line", () => {
    const [f] = mergeFindings([], find("error-budget-pending", { errorBudgets: [reading()] }), NOW).fresh;
    expect(budgetTargetOf(f!)?.id).toBe("stories_unaided");
    expect(budgetTargetOf({ detector: "error-budget-pending", fingerprint: "error-budget-pending|r|made_up" })).toBeUndefined();
    const story = buildStory(f!, { lines: undefined, builtinSteps: new Set<string>() });
    expect(story.title).toContain("Stories that needed help may use up a reliability target's error budget");
    expect(story.body).toContain("Target: Stories done without help (`stories_unaided`)");
  });
});

describe("error-budget-shrink", () => {
  const shrink = (over: Partial<ShrinkTarget> = {}): ShrinkTarget => ({ id: "fault_found", label: "Fault found in time", counts: "faults", used: 1, allowed: 2, left: 1, usedNext: 1, allowedNext: 1, leaving: 10, ...over });
  const reading = (over: Partial<ErrorBudgetReading> = {}): ErrorBudgetReading => ({ repo: "Acme/App", at: iso(at(MIN)), low: [], shrink: [shrink()], ...over });
  const lowOne = (spent: boolean): LowTarget => ({ id: "fault_found", label: "Fault found in time", counts: "faults", used: 1, allowed: 1, left: spent ? 0 : 0.5, spent });
  const fp = "error-budget-shrink|acme/app|fault_found";

  it("gives one minor finding with the counts and the line", () => {
    const r = reading();
    const found = find("error-budget-shrink", { errorBudgets: [r] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "error-budget-shrink", fingerprint: fp, severity: "minor", about: "foundry", repo: "Acme/App" });
    expect(found[0]!.summary).toBe("Fault found in time of Acme/App has used 50% of its error budget for the last 7 days; when 10 events older than 6 days leave the window, it is used up within 24 hours unless new ones are counted.");
    expect(found[0]!.evidence).toMatchObject({ counts: { bad: 1, allowed: 2, used_percent: 50, bad_next: 1, allowed_next: 1, leaving: 10 }, repos: ["Acme/App"], times: [r.at] });
    expect(found[0]!.evidence.lines).toEqual(["Fault found in time: 1 bad faults in 7 days, 2 allowed; 10 older than 6 days leave the window within 24 hours, then 1 bad, 1 allowed: the budget is used up"]);
  });

  it("gives one finding for each target", () => {
    const found = find("error-budget-shrink", { errorBudgets: [reading({ shrink: [shrink(), shrink({ id: "stories_unaided", counts: "stories" })] })] });
    expect(found.map((f) => f.fingerprint)).toEqual([fp, "error-budget-shrink|acme/app|stories_unaided"]);
  });

  it("reports nothing for a healthy, stale or uncertain reading, or a target that is low", () => {
    const { shrink: _none, ...noShrink } = reading();
    const cases = [undefined, [], [reading({ shrink: [] })], [noShrink], [reading({ at: iso(at(BUDGET_READING_MS + MIN)) })], [reading({ at: "not a time" })],
      [reading({ low: [lowOne(false)] })], [reading({ unknown: ["fault_found"] })]];
    for (const errorBudgets of cases) expect(find("error-budget-shrink", errorBudgets ? { errorBudgets } : {})).toEqual([]);
  });

  it("still reports when the target is also at the edge or burning", () => {
    const more = { id: "fault_found" as const, label: "Fault found in time", counts: "faults" as const, used: 1, allowed: 1.5, left: 0.5 };
    expect(find("error-budget-shrink", { errorBudgets: [reading({ edge: [more], burning: [{ ...more, usedDay: 1 }] })] })).toHaveLength(1);
  });

  it("ends only on a fresh reading without the target, or for a repository that is not watched", () => {
    const stored = mergeFindings([], find("error-budget-shrink", { errorBudgets: [reading()] }), NOW).fresh;
    const later = new Date(NOW.getTime() + 48 * HOUR);
    const watched = new Set(["acme/app"]);
    const fresh = (over: Partial<ErrorBudgetReading> = {}) => reading({ at: iso(later.getTime() - MIN), shrink: [], ...over });
    const resolved = (readings: ErrorBudgetReading[] | undefined, w = watched) => errorBudgetResolved(stored, readings, w, later);
    expect(resolved(undefined)).toEqual([]);
    expect(resolved([reading({ shrink: [] })])).toEqual([]); // 48 hours old
    expect(resolved([fresh({ unknown: ["fault_found"] })])).toEqual([]);
    expect(resolved([fresh({ shrink: [shrink()] })])).toEqual([]);
    expect(resolved([fresh({ low: [lowOne(false)] })])).toEqual([]);
    expect(resolved([fresh({ low: [lowOne(true)] })])).toEqual([]);
    expect(resolved([fresh()])).toEqual([fp]);
    expect(resolved([], new Set())).toEqual([fp]);
    expect(mergeFindings(stored, [], later, new Set(resolved(undefined))).findings[0]).toMatchObject({ gone: false, streak: 0 });
  });

  it("has a story with its own title and the Target line", () => {
    const [f] = mergeFindings([], find("error-budget-shrink", { errorBudgets: [reading()] }), NOW).fresh;
    expect(budgetTargetOf(f!)?.id).toBe("fault_found");
    expect(budgetTargetOf({ detector: "error-budget-shrink", fingerprint: "error-budget-shrink|r|made_up" })).toBeUndefined();
    const story = buildStory(f!, { lines: undefined, builtinSteps: {} });
    expect(story.title).toContain("A reliability target's error budget runs out as old events leave the window");
    expect(story.body).toContain("Target: Fault found in time (`fault_found`)");
  });
});

describe("detector info", () => {
  it("names the seven detectors with owner, threshold, window and next action", () => {
    const info = detectorInfo(config);
    const owners: Record<string, string> = { "policy-service-failure": "admin", "evidence-finalization": "admin", "step-latency-p95": "admin", "repeated-tool-denial": "repository owner", "abnormal-output": "repository owner", "waiting-unlisted": "admin", "error-budget-low": "admin", "error-budget-burn": "admin", "error-budget-edge": "admin", "error-budget-pending": "admin", "error-budget-shrink": "admin" };
    for (const [name, owner] of Object.entries(owners)) {
      const d = info.find((x) => x.name === name)!;
      expect(d.slo, name).toMatchObject({ owner });
      expect(d.slo!.threshold.length, name).toBeGreaterThan(0);
      expect(d.slo!.window.length, name).toBeGreaterThan(0);
      expect(d.slo!.action.length, name).toBeGreaterThan(0);
      expect(ALL_DETECTORS.map((x) => x.name)).toContain(name);
    }
    expect(info.filter((d) => d.slo)).toHaveLength(11);
    expect(info.find((d) => d.name === "error-budget-shrink")!.slo!.threshold).toContain("75%");
    expect(info.find((d) => d.name === "error-budget-shrink")!.slo!.window).toBe("last 7 days");
    expect(info.find((d) => d.name === "error-budget-pending")!.slo!.window).toBe("last 7 days");
    expect(info.find((d) => d.name === "error-budget-edge")!.slo!.threshold).toContain("75%");
    expect(info.find((d) => d.name === "error-budget-edge")!.slo!.window).toBe("last 7 days");
    expect(info.find((d) => d.name === "error-budget-burn")!.slo!.threshold).toContain("25%");
    expect(info.find((d) => d.name === "error-budget-burn")!.slo!.window).toBe("last 24 hours");
    expect(info.find((d) => d.name === "error-budget-low")!.slo!.threshold).toContain("75%");
    expect(info.find((d) => d.name === "error-budget-low")!.slo!.window).toBe("last 7 days");
    expect(info.find((d) => d.name === "waiting-unlisted")!.slo!.window).toContain("2 checks");
  });
  it("follows the settings, and is absent without a config", () => {
    const info = detectorInfo(withConfig({ step_latency_p95: { minutes: 90 }, abnormal_output: { within_hours: 48 } }));
    expect(info.find((d) => d.name === "step-latency-p95")!.slo!.threshold).toContain("90");
    expect(info.find((d) => d.name === "abnormal-output")!.slo!.window).toContain("48");
    expect(detectorInfo(withConfig({ repeated_tool_denial: { times: 1 } })).find((d) => d.name === "repeated-tool-denial")!.slo!.threshold).not.toContain("run");
    expect(detectorInfo(config).find((d) => d.name === "repeated-tool-denial")!.slo!.threshold).toContain("at least 2 runs");
    expect(detectorInfo().some((d) => d.slo)).toBe(false);
    expect(sloLookbackHours(withConfig({ abnormal_output: { within_hours: 48 } }))).toBe(48);
  });
  it("the policy action tells to repair the packs, not to resume runs", () => {
    const a = detectorInfo(config).find((d) => d.name === "policy-service-failure")!.slo!.action;
    expect(a).toMatch(/repair/i);
    expect(a).toContain("policy.packs");
    expect(a).not.toMatch(/resume/i);
  });
  it("has descriptions of two sentences, at most 240 characters", () => {
    for (const d of SLO_DETECTORS) {
      expect(d.description.length, d.name).toBeLessThanOrEqual(240);
      expect(d.description.match(/[.!?](?:\s|$)/g)?.length, d.name).toBe(2);
    }
  });
});

describe("files", () => {
  let tmp: string;
  let seq = 0;
  beforeEach(() => {
    tmp = join(tmpdir(), `scf-slo-${process.pid}-${Date.now()}-${++seq}`);
    mkdirSync(tmp, { recursive: true });
  });
  afterEach(() => {
    resetTelemetry();
    rmSync(tmp, { recursive: true, force: true });
  });

  const stepId = (id = "build", visitNo = 1, type = "shell") => ({ id, visit: visitNo, type });
  const line = (i: number, type: string, minutesAgo: number, runId: string, rest: object = {}) => JSON.stringify({ version: 1, id: `ev-${i}`, seq: i, runId, time: iso(NOW.getTime() - minutesAgo * MIN), type, ...rest });
  const sha = "a".repeat(64);
  /** A valid decision: `policy.unavailable` and `policy.invalid` have no pack and no rule and deny; any other code here is "no rule matched". */
  const policy = (i: number, minutesAgo: number, runId: string, code: string) => {
    const failed = code === "policy.unavailable" || code === "policy.invalid";
    const decision = { version: 1, policy: { id: "p", version: "1" }, ...(failed ? {} : { packSha256: sha }), mode: "observe", boundary: "step.before", inputSha256: sha, outcome: failed ? "deny" : "allow", reasonCode: failed ? code : "policy.no-rule-matched", evaluatedAt: iso(NOW.getTime() - minutesAgo * MIN) };
    return line(i, "policy.decided", minutesAgo, runId, { decision, step: stepId() });
  };
  const toolDenied = (i: number, minutesAgo: number, runId: string, tool: string, id = "build") => line(i, "step.denied", minutesAgo, runId, { step: stepId(id), denial: { kind: "tool", tool: { name: tool } } });
  const started = (i: number, minutesAgo: number, runId: string, id = "build") => line(i, "step.started", minutesAgo, runId, { step: stepId(id) });

  let k = 0;
  const makeRun = (over: Partial<RunSummary> = {}, events?: string[]): RunSummary => {
    const runId = `20261001-11${String(++k).padStart(4, "0")}-abcd`;
    const runDir = join(tmp, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    const r = {
      runId, flow: "issue-gitflow", task: "t", status: "succeeded", startedAt: iso(at(30 * MIN)), finishedAt: iso(at(10 * MIN)), vars: { github_repo: "acme/app" }, totalCostUsd: 0,
      history: [], state: { next: null, steps: {}, visits: {} }, runDir, ...over,
    } as unknown as RunSummary;
    saveRun(r);
    if (events) writeFileSync(join(runDir, "evidence.jsonl"), `${events.join("\n")}\n`);
    return r;
  };
  const rec = (over: object = {}) => ({ id: "build", type: "shell", visit: 1, ok: true, output: "", startedAt: iso(at(20 * MIN)), durationMs: MIN, logFile: "x", ...over });
  const stamps = (runs: RunSummary[]) => new Map(runs.map((r) => [r.runDir, "2026-10-01T11:50:00.000Z"]));

  describe("SloInputCache", () => {
    it("marks failed runs that were interrupted, and only those", async () => {
      const cases: [RunSummary["status"], string | undefined, true | undefined][] = [
        ["failed", RESTART_INTERRUPTED, true],
        ["failed", "interrupted — resume it to continue", true],
        ["cancelled", RESTART_INTERRUPTED, undefined], // ended through the engine, so it must have a manifest
        ["failed", 'step "build" failed: boom', undefined],
        ["failed", undefined, undefined],
      ];
      const runs = cases.map(([status, reason], i) => {
        const id = `20261001-11010${i}-abcd`;
        return makeRun({ runId: id, status, reason }, [started(0, 20, id)]);
      });
      const out = await new SloInputCache().build(runs, stamps(runs), NOW, config);
      expect(out.evidence.map((e) => e.interrupted)).toEqual(cases.map((c) => c[2]));
      expect(find("evidence-finalization", { evidence: out.evidence })[0]!.evidence.counts).toMatchObject({ runs: 3, no_manifest: 3 });
    });

    const measure = async (over: object) => {
      const r = makeRun({ history: [rec(over)] as never }, []);
      return (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures[0]!.visits[0]!;
    };

    it("keeps a visit's model and effort, and drops values that are empty, too long or not text (#1680)", async () => {
      const kept = await measure({ agent: "a".repeat(200), effort: "e".repeat(40) });
      expect(kept).toMatchObject({ agent: "a".repeat(200), effort: "e".repeat(40) });
      for (const agent of ["", "a".repeat(201), 42]) expect(await measure({ agent }), `agent ${agent}`).not.toHaveProperty("agent");
      for (const effort of ["", "e".repeat(41), 42]) expect(await measure({ effort }), `effort ${effort}`).not.toHaveProperty("effort");
    });

    it("keeps a visit's model turns and drops unusable ones (#1693)", async () => {
      const tokens = { input: 1, output: 9000 };
      const time = (turns: unknown) => ({ turns, modelMs: 1, toolMs: 1, calls: 1 });
      expect(await measure({ type: "claude", tokens, agentTime: time(12) })).toMatchObject({ turns: 12 });
      for (const turns of [0, -1, 1.5, "12", Number.NaN, Number.POSITIVE_INFINITY]) expect(await measure({ type: "claude", tokens, agentTime: time(turns) }), `turns ${String(turns)}`).not.toHaveProperty("turns");
      for (const agentTime of [undefined, "x", []]) expect(await measure({ type: "claude", tokens, agentTime }), `agentTime ${JSON.stringify(agentTime)}`).not.toHaveProperty("turns");
      expect(await measure({ type: "claude", agentTime: { turns: 12 } })).not.toHaveProperty("turns");
    });

    describe("time limit of a visit (#1939)", () => {
      const flowDef = (step: object = {}, defaults?: unknown) => ({ name: "f", ...(defaults !== undefined ? { defaults } : {}), steps: [{ id: "implement", type: "claude", ...step }] });
      const lim = async (over: object, def: unknown) => {
        const r = makeRun({ history: [rec({ id: "implement", type: "claude", ...over })] as never, flowDef: def as never }, []);
        return (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures[0]!.visits[0]!;
      };
      it("marks a failed time-out and takes the limit from the step", async () => {
        expect(await lim({ ok: false, error: "timed out" }, flowDef({ timeout_sec: 3600 }))).toMatchObject({ failed: true, timedOut: true, limitMs: 3_600_000 });
        expect(await lim({ ok: false, error: "timed out (waited 3 min for a test slot, which did not count)" }, flowDef({ timeout_sec: 3600 }))).toMatchObject({ timedOut: true });
      });
      it("takes the limit from the flow defaults when the step has none", async () => {
        expect(await lim({}, flowDef({}, { timeout_sec: 1200 }))).toMatchObject({ limitMs: 1_200_000 });
      });
      it("sets each field on its own", async () => {
        const ended = await lim({ ok: true, error: "timed out" }, flowDef({ timeout_sec: 60 }));
        expect(ended).not.toHaveProperty("timedOut");
        expect(ended).toMatchObject({ limitMs: 60_000 });
        const boom = await lim({ ok: false, error: "boom" }, flowDef({ timeout_sec: 60 }));
        expect(boom).not.toHaveProperty("timedOut");
        expect(boom).toMatchObject({ limitMs: 60_000 });
        const none = await lim({ ok: false, error: "timed out" }, undefined);
        expect(none).toMatchObject({ timedOut: true });
        expect(none).not.toHaveProperty("limitMs");
        expect(await lim({ parent: "build" }, flowDef({ timeout_sec: 60 }))).not.toHaveProperty("limitMs");
        expect(await lim({ id: "other" }, flowDef({ timeout_sec: 60 }))).not.toHaveProperty("limitMs");
      });
      it("gives no limit for bad data", () => {
        for (const bad of [0, -5, "3600", Number.NaN, null, {}]) expect(stepLimitMs(flowDef({ timeout_sec: bad }), { id: "implement" }), `timeout_sec ${JSON.stringify(bad)}`).toBeUndefined();
        for (const def of [undefined, null, "x", { steps: "x" }, { steps: [null, 3] }]) expect(stepLimitMs(def, { id: "implement" })).toBeUndefined();
        expect(stepLimitMs(flowDef({}, "x"), { id: "implement" })).toBeUndefined();
        expect(stepLimitMs(flowDef({ timeout_sec: 60 }), { id: "implement/x" })).toBeUndefined();
        expect(stepLimitMs(flowDef({ timeout_sec: 1.5 }), { id: "implement" })).toBe(1500);
      });
      it("end to end: two stops among 19 visits give no finding", async () => {
        const history = Array.from({ length: 19 }, (_, i) => rec({ id: "implement", type: "claude", visit: i + 1, startedAt: iso(at((200 + i) * MIN)), ...(i < 2 ? { ok: false, error: "timed out", durationMs: 60.2 * MIN } : { durationMs: 20 * MIN }) }));
        const withFlow = makeRun({ history: history as never, flowDef: flowDef({ timeout_sec: 3600 }) as never }, []);
        const without = makeRun({ history: history as never }, []);
        const out = await new SloInputCache().build([withFlow, without], stamps([withFlow, without]), NOW, config);
        expect(find("step-latency-p95", { measures: [out.measures[0]!] })).toEqual([]);
        expect(find("step-latency-p95", { measures: [out.measures[1]!] })).toHaveLength(1);
      });
    });

    it("measures a visit without its slot wait and pauses, and keeps its real end", async () => {
      const v = await measure({ startedAt: iso(at(130 * MIN)), durationMs: 120 * MIN, slotWaitMs: 50 * MIN, pausedMs: 10 * MIN });
      expect(v.durationMs).toBe(60 * MIN);
      expect(v.at).toBe(at(10 * MIN));
    });

    it("measures a visit without its wait for a lock (#1499)", async () => {
      expect((await measure({ durationMs: 120 * MIN, lockWaitMs: 100 * MIN })).durationMs).toBe(20 * MIN);
      expect((await measure({ durationMs: 5 * MIN, lockWaitMs: -5 })).durationMs).toBe(5 * MIN);
      const history = [1, 2, 3, 4, 5].map((n) => rec({ id: "run_tests", visit: n, startedAt: iso(at(150 * MIN)), durationMs: 120 * MIN, lockWaitMs: 70 * MIN }));
      const r = makeRun({ history: history as never }, []);
      const measures = (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures;
      expect(find("step-latency-p95", { measures })).toEqual([]);
    });

    it("measures a visit without its wait for the tests on GitHub (#2177)", async () => {
      expect((await measure({ durationMs: 110 * MIN, githubWaitMs: 50 * MIN })).durationMs).toBe(60 * MIN);
      expect((await measure({ durationMs: 5 * MIN, githubWaitMs: -5 })).durationMs).toBe(5 * MIN);
      expect((await measure({ durationMs: 5 * MIN, githubWaitMs: "x" })).durationMs).toBe(5 * MIN);
      const mk = (extra: object) => [1, 2, 3, 4, 5].map((n) => rec({ id: "baseline_tests", visit: n, startedAt: iso(at(150 * MIN)), durationMs: 110 * MIN, ...extra }));
      const withWait = makeRun({ history: mk({ githubWaitMs: 50 * MIN }) as never }, []);
      const m1 = (await new SloInputCache().build([withWait], stamps([withWait]), NOW, config)).measures;
      expect(find("step-latency-p95", { measures: m1 })).toEqual([]);
      const without = makeRun({ history: mk({}) as never }, []);
      const m2 = (await new SloInputCache().build([without], stamps([without]), NOW, config)).measures;
      expect(find("step-latency-p95", { measures: m2 }).length).toBe(1);
    });

    it("ignores unusable waits and never goes below 0", async () => {
      expect((await measure({ durationMs: 5 * MIN, slotWaitMs: -5 })).durationMs).toBe(5 * MIN);
      expect((await measure({ durationMs: 5 * MIN, slotWaitMs: "x" })).durationMs).toBe(5 * MIN);
      expect((await measure({ durationMs: 5 * MIN, slotWaitMs: 9 * MIN })).durationMs).toBe(0);
      expect((await measure({ durationMs: 5 * MIN })).durationMs).toBe(5 * MIN);
    });

    it("does not report run_tests visits that are long only because they waited (#1440)", async () => {
      const build = async (waits: object) => {
        const history = [1, 2, 3, 4, 5].map((n) => rec({ id: "run_tests", visit: n, startedAt: iso(at(150 * MIN)), durationMs: 120 * MIN, ...waits }));
        const r = makeRun({ history: history as never }, []);
        return (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures;
      };
      expect(find("step-latency-p95", { measures: await build({ slotWaitMs: 70 * MIN }) })).toEqual([]);
      expect(find("step-latency-p95", { measures: await build({ pausedMs: 70 * MIN }) })).toEqual([]);
      const f = find("step-latency-p95", { measures: await build({}) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toEqual({ visits: 5, slow_visits: 5, p95_minutes: 120, slowest_minutes: 120 });
    });

    const buildVisits = async (specs: object[]) => {
      const history = specs.map((s, i) => rec({ id: "run_tests_1", visit: i + 1, startedAt: iso(at(150 * MIN)), durationMs: 120 * MIN, ...s }));
      const r = makeRun({ history: history as never }, []);
      return (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures;
    };
    const minutesOf = (measures: Awaited<ReturnType<typeof buildVisits>>) => measures.flatMap((m) => m.visits.map((v) => Math.round((v.durationMs ?? -1) / MIN)));

    it("judges run_tests_1 visits per full test run (#1474)", async () => {
      const specs = (runs: object | undefined) => [50, 50, 50, 120, 120].map((m, i) => ({ durationMs: m * MIN, ...(i >= 3 && runs ? { testRuns: runs } : {}) }));
      expect(find("step-latency-p95", { measures: await buildVisits(specs({ full: 3 })) })).toEqual([]);
      for (const none of [{ full: 1 }, undefined]) {
        const f = find("step-latency-p95", { measures: await buildVisits(specs(none)) });
        expect(f).toHaveLength(1);
        expect(f[0]!.fingerprint).toBe("step-latency-p95|acme/app|issue-gitflow|run_tests_1");
        expect(f[0]!.evidence.counts).toEqual({ visits: 5, slow_visits: 2, p95_minutes: 120, slowest_minutes: 120 });
      }
      const missing = specs({ full: 3 }).map((s) => ({ ...s, testRunsMissing: true }));
      expect(find("step-latency-p95", { measures: await buildVisits(missing) })).toEqual([]);
    });

    it("measures a visit with an unknown or bad test count on its whole working time (#1474)", async () => {
      const bad = [{}, { testRuns: {} }, { testRuns: { below: 3 } }, { testRuns: { full: "3" } }, { testRuns: { full: 2.5 } }, { testRuns: { full: -1 } }];
      expect(minutesOf(await buildVisits(bad))).toEqual(bad.map(() => 120));
      expect(minutesOf(await buildVisits([{ testRuns: { full: 2 } }]))).toEqual([60]);
      // an unrecorded count gives no time sample at all; a failed visit keeps its whole time
      const unrecorded = await buildVisits([{ testRuns: { full: 3 }, testRunsMissing: true }]);
      expect(unrecorded[0]!.visits.map((v) => v.durationMs)).toEqual([undefined]);
      const failedMissing = await buildVisits([{ ok: false, testRunsMissing: true }]);
      expect(failedMissing[0]!.visits.map((v) => v.durationMs)).toEqual([undefined]);
      expect(minutesOf(await buildVisits([{ ok: false, testRunsMissing: true, exitCode: 124 }]))).toEqual([120]);
    });

    it("knows when a test run was stopped (#1858)", () => {
      for (const r of [{ exitCode: 124 }, { error: "timed out" }, { exitCode: 1, testRuns: { full: 2, stopped: 1 } }, { output: "x\ntest-silence: stopped — no output for 20 min, twice\n" }, { output: "test-slot: stopped after 900 s — the time limit is 900 s\n" }, { output: "x\ntest-silence: no output for 20 min — the tests were stopped and run once more\n" }]) {
        expect(stoppedTestRun(r)).toBe(true);
      }
      for (const r of [{ testRuns: { stopped: 0 } }, { testRuns: { stopped: "1" } }, { testRuns: 3 }, { exitCode: 1, output: "result: FAILED (exit 1)" }, { output: "see test-silence: stopped" }, { output: 42 }, { exitCode: "124" }, { envFailed: true, error: "the machine was too busy for the tests" }, {}]) {
        expect(stoppedTestRun(r)).toBe(false);
      }
    });

    it("measures 39 test_develop visits per full run, and counts failed slow ones (#1858)", async () => {
      const build = async (output: string) => {
        const specs = Array.from({ length: 39 }, (_, i) => (i < 37 ? { ok: true, durationMs: 20 * MIN, testRuns: { full: 1 } } : { ok: false, exitCode: 1, durationMs: (i === 37 ? 156 : 165) * MIN, testRuns: { full: 3 }, output }));
        const history = specs.map((s, i) => rec({ id: "test_develop", visit: i + 1, startedAt: iso(at(10 * 60 * MIN - i * MIN)), ...s }));
        const r = makeRun({ history: history as never }, []);
        return (await new SloInputCache().build([r], stamps([r]), NOW, config)).measures;
      };
      const plain = await build("result: FAILED (exit 1)");
      expect(minutesOf(plain).slice(37)).toEqual([52, 55]);
      expect(find("step-latency-p95", { measures: plain })).toEqual([]);
      const stopped = await build("test-silence: stopped — no output for 20 min, twice\n");
      expect(minutesOf(stopped).slice(37)).toEqual([156, 165]);
      const f = find("step-latency-p95", { measures: stopped });
      expect(f).toHaveLength(1);
      expect(f[0]!.fingerprint).toBe("step-latency-p95|acme/app|issue-gitflow|test_develop");
      expect(f[0]!.evidence.counts).toEqual({ visits: 39, slow_visits: 2, p95_minutes: 156, slowest_minutes: 165, failed_slow_visits: 2 });
    });

    it("keeps the whole time after a watchdog rerun, and divides a load-check stop (#1858)", async () => {
      const rerun = "test-silence: no output for 20 min — the tests were stopped and run once more\nresult: FAILED (exit 1)";
      expect(minutesOf(await buildVisits([{ ok: false, testRuns: { full: 2 }, output: rerun }]))).toEqual([120]);
      // the stop is in the test-runs record, the output lines are cut
      expect(minutesOf(await buildVisits([{ ok: false, testRuns: { full: 2, stopped: 1 }, output: "line 199\nresult: FAILED (exit 1)" }]))).toEqual([120]);
      expect(minutesOf(await buildVisits([{ ok: false, envFailed: true, error: "the machine was too busy for the tests", testRuns: { full: 2 } }]))).toEqual([60]);
    });

    it("leaves out slot waits before it divides, and keeps the real end (#1474)", async () => {
      const m = await buildVisits([{ slotWaitMs: 30 * MIN, testRuns: { full: 2 } }]);
      expect(minutesOf(m)).toEqual([45]);
    });

    it("divides a failed visit per full run, keeps the whole time of a stopped one (#1858)", async () => {
      expect(minutesOf(await buildVisits([{ ok: false, testRuns: { full: 2 } }]))).toEqual([60]);
      for (const stop of [{ exitCode: 124 }, { error: "timed out" }, { output: "test-silence: stopped — no output\n" }]) {
        expect(minutesOf(await buildVisits([{ ok: false, testRuns: { full: 2 }, ...stop }]))).toEqual([120]);
      }
      expect(minutesOf(await buildVisits([{ ok: true, testRuns: { full: 2 } }]))).toEqual([60]);
      const hung = [1, 2, 3, 4, 5].map(() => ({ ok: false, exitCode: 124, testRuns: { full: 2 } }));
      const f = find("step-latency-p95", { measures: await buildVisits(hung) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence.counts).toEqual({ visits: 5, slow_visits: 5, p95_minutes: 120, slowest_minutes: 120, failed_slow_visits: 5 });
      const plain = [1, 2, 3, 4, 5].map(() => ({ ok: false, testRuns: { full: 2 } }));
      expect(find("step-latency-p95", { measures: await buildVisits(plain) })).toEqual([]);
    });

    it("takes only a failed run with a reason that starts with the word as interrupted", () => {
      expect(interruptedBeforeEnd({ status: "failed", reason: 123 as never })).toBe(false);
      expect(interruptedBeforeEnd({ status: "failed", reason: "interruptedX" })).toBe(false);
      expect(interruptedBeforeEnd({ status: "failed", reason: "the step was interrupted" })).toBe(false);
    });

    it("reads policy failures and judges them at the time of the decision", async () => {
      const id = "20261001-110000-abcd";
      const r = makeRun({ runId: id, status: "running", finishedAt: undefined }, []);
      writeFileSync(join(r.runDir, "evidence.jsonl"), [policy(0, 5, id, "policy.unavailable"), policy(1, 90, id, "policy.invalid"), policy(2, 4, id, "ok.fine")].join("\n"));
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      expect(out.measures[0]!.policyFailures.sort()).toEqual([at(90 * MIN), at(5 * MIN)].sort());
      expect(out.evidence).toEqual([]); // a running run is not judged for its evidence
      // a recent failure in an unfinished run is found; an old one in a run that just ended is not
      expect(find("policy-service-failure", { measures: out.measures })).toHaveLength(1);
      expect(find("policy-service-failure", { measures: [{ ...out.measures[0]!, policyFailures: [at(90 * MIN)] }] })).toEqual([]);
    });

    const denialsOf = async (records: object[], events?: string[]) => {
      const runs = records.map((h, i) => {
        const id = `20261001-12${String(i).padStart(2, "0")}${String(++k).padStart(2, "0")}-abcd`;
        return makeRun({ runId: id, history: [h] as never }, events?.length ? [started(0, 20, id), toolDenied(1, 19, id, "Bash", "build")] : undefined);
      });
      return new SloInputCache().build(runs, stamps(runs), NOW, config);
    };
    const KEYCHAIN = "security find-generic-password -s x";

    it("marks Bash refusals in a step that ended ok as expected, other tools not", async () => {
      const out = await denialsOf([rec({ ok: true, denied: ["Bash: rm -rf x", "Bash: sed -n 1p f", "Read: q"] })]);
      const byTool = new Map(out.measures[0]!.toolDenials.map((d) => [d.tool, d]));
      expect(byTool.get("Bash")).toMatchObject({ count: 2, expected: 2 });
      expect(byTool.get("Read")!.expected).toBeUndefined();
    });

    it("marks only the always-refused commands in a failed step", async () => {
      const out = await denialsOf([rec({ ok: false, denied: ["Bash: git push origin x", "Bash: npm test"] })]);
      expect(out.measures[0]!.toolDenials[0]).toMatchObject({ tool: "Bash", count: 2, expected: 1 });
    });

    it("names the refused commands that count, only for a visit that is not ok", async () => {
      const failed = await denialsOf([rec({ ok: false, denied: ["Bash: rm -rf x", "Bash: git push origin x", "Bash: rm y"] })]);
      expect(failed.measures[0]!.toolDenials[0]).toMatchObject({ count: 3, expected: 1, commands: ["rm", "rm"] });
      const good = await denialsOf([rec({ ok: true, denied: ["Bash: rm -rf x"] })]);
      expect(good.measures[0]!.toolDenials[0]).not.toHaveProperty("commands");
      const pushed = await denialsOf([rec({ ok: false, denied: ["Bash: git push origin x", "Read: q"] })]);
      for (const d of pushed.measures[0]!.toolDenials) expect(d).not.toHaveProperty("commands");
    });

    it("does not trust a command with a comment word", async () => {
      const out = await denialsOf([rec({ ok: false, denied: [`Bash: npm test # ; ${KEYCHAIN}`] })]);
      expect(out.measures[0]!.toolDenials[0]!.expected).toBeUndefined();
      const runs = await denialsOf([1, 2, 3].map(() => rec({ ok: false, denied: [`Bash: npm test # ; ${KEYCHAIN}`] })));
      expect(find("repeated-tool-denial", { measures: runs.measures })).toHaveLength(1);
    });

    it("keeps a refusal counted when a comment follows an operator directly", async () => {
      const cmd = `Bash: npm test;# comment;${KEYCHAIN}`;
      const out = await denialsOf([1, 2, 3].map(() => rec({ ok: false, denied: [cmd] })));
      expect(out.measures[0]!.toolDenials[0]!.expected).toBeUndefined();
      expect(find("repeated-tool-denial", { measures: out.measures })).toHaveLength(1);
    });

    it("keeps a refusal whose command has a here-document counted", async () => {
      const out = await denialsOf([rec({ ok: false, denied: ["Bash: cat <<'EOF'\ngit push\nEOF"] })]);
      expect(out.measures[0]!.toolDenials[0]!.expected).toBeUndefined();
    });

    it("keeps refusals only the evidence knows", async () => {
      const ids = [1, 2, 3].map(() => `20261001-13${String(++k).padStart(4, "0")}-abcd`);
      const runs = ids.map((id) => makeRun({ runId: id }, [started(0, 20, id), toolDenied(1, 19, id, "Bash", "build")]));
      const out = await new SloInputCache().build(runs, stamps(runs), NOW, config);
      expect(out.measures.every((m) => m.toolDenials.every((d) => d.expected === undefined))).toBe(true);
      expect(find("repeated-tool-denial", { measures: out.measures })).toHaveLength(1);
    });

    const readers = { permission_mode: "dontAsk", allowed_tools: ["Read", "Glob", "Grep"] };
    const flowOf = (step: object, defaults: object = {}) => ({ name: "f", defaults, steps: [{ id: "review_1", type: "claude", ...step }] });
    /** Three runs, each with a failed visit of `review_1` and its refusals. */
    const reviews = async (flowDef: unknown, denied: string[]) => {
      const runs = [1, 2, 3].map(() => makeRun({ flowDef: flowDef as never, history: [rec({ id: "review_1", type: "claude", ok: false, denied })] as never }, []));
      return (await new SloInputCache().build(runs, stamps(runs), NOW, config)).measures;
    };
    const three = ["Bash: ls", "Bash: grep -rn x src | head", "Bash: cat a"];

    it("does not count lookups refused in a read-only step, also when it failed", async () => {
      const measures = await reviews(flowOf(readers), three);
      expect(measures[0]!.toolDenials).toMatchObject([{ tool: "Bash", count: 3, expected: 3, step: "review_1" }]);
      expect(find("repeated-tool-denial", { measures })).toEqual([]);
    });

    it("counts a refused command of a failed read-only step that the read tools cannot replace", async () => {
      const f = find("repeated-tool-denial", { measures: await reviews(flowOf(readers), ["Bash: npm test", "Bash: ls"]) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence).toMatchObject({ counts: { denials: 3, runs: 3 }, steps: ["review_1"] });
    });

    it("counts a failed review's command that only looks like a lookup", async () => {
      for (const command of ["find . \"-exec\" npm test \";\"", "rg \"--pre=./generate\" x", "./scripts/ls"]) {
        const f = find("repeated-tool-denial", { measures: await reviews(flowOf(readers), [`Bash: ${command}`]) });
        expect(f.map((x) => x.evidence.counts), command).toEqual([{ denials: 3, runs: 3 }]);
      }
    });

    it("counts a lookup whose recorded command may be cut", async () => {
      const cut = `Bash: grep ${"x".repeat(75)}`;
      expect((await reviews(flowOf(readers), [cut]))[0]!.toolDenials[0]!.expected).toBeUndefined();
    });

    it("counts them when the step has a shell rule, and names the step and flow", async () => {
      const f = find("repeated-tool-denial", { measures: await reviews(flowOf({ ...readers, allowed_tools: [...readers.allowed_tools, "Bash(git log*)"] }), three) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence).toMatchObject({ steps: ["review_1"], flows: ["issue-gitflow"] });
    });

    it("counts shell refusals of a plan-mode step that is granted a Bash rule", async () => {
      const f = find("repeated-tool-denial", { measures: await reviews(flowOf({ permission_mode: "plan", allowed_tools: ["Bash(git diff*)"] }), three) });
      expect(f).toHaveLength(1);
      expect(f[0]!.evidence).toMatchObject({ steps: ["review_1"] });
    });

    it("still counts other tools in a read-only step", async () => {
      const f = find("repeated-tool-denial", { measures: await reviews(flowOf(readers), ["Edit: a.ts"]) });
      expect(f.map((x) => x.fingerprint)).toEqual(["repeated-tool-denial|acme/app|Edit"]);
    });

    it("counts as before for a run without a usable saved flow", async () => {
      for (const flowDef of [undefined, { steps: "x" }, flowOf({ ...readers, allowed_tools: "Read" })]) {
        expect(find("repeated-tool-denial", { measures: await reviews(flowDef, three) })).toHaveLength(1);
      }
    });

    it("counts a visit of a read-only step that only the evidence knows: its outcome and command are unknown", async () => {
      const id = "20261001-140000-abcd";
      const r = makeRun({ runId: id, flowDef: flowOf(readers) as never }, [started(0, 20, id, "review_1"), toolDenied(1, 19, id, "Bash", "review_1")]);
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      expect(out.measures[0]!.toolDenials).toMatchObject([{ tool: "Bash", count: 1, step: "review_1" }]);
      expect(out.measures[0]!.toolDenials[0]!.expected).toBeUndefined();
    });

    it("takes a step as shell free only when its saved flow says it is read-only", () => {
      const step = { id: "review_1" };
      expect(shellFreeStep(flowOf(readers), step)).toBe(true);
      expect(shellFreeStep(flowOf({ permission_mode: "plan" }), step)).toBe(true);
      expect(shellFreeStep(flowOf({}, readers), step)).toBe(true);
      expect(shellFreeStep(flowOf({ ...readers, allowed_tools: ["Bash"] }), step)).toBe(false);
      expect(shellFreeStep(flowOf({ permission_mode: "plan", allowed_tools: ["Bash(git diff*)"] }), step)).toBe(false);
      expect(shellFreeStep(flowOf({ permission_mode: "plan" }, { allowed_tools: ["Bash(git log*)"] }), step)).toBe(false);
      expect(shellFreeStep(flowOf({ ...readers, allowed_tools: ["Edit"] }), step)).toBe(false);
      expect(shellFreeStep(flowOf({ ...readers, type: "shell" }), step)).toBe(false);
      expect(shellFreeStep(flowOf(readers), { id: "other" })).toBe(false);
      expect(shellFreeStep(flowOf(readers), { id: "review_1", parent: "build" })).toBe(false);
      expect(shellFreeStep(flowOf(readers), { id: "build/review_1" })).toBe(false);
    });

    it("takes odd saved flow data as not shell free", () => {
      const odd = [undefined, null, "x", { steps: "x" }, { steps: [null] }, flowOf({ ...readers, allowed_tools: "Read" }), flowOf({ ...readers, allowed_tools: [1] }), flowOf({ permission_mode: 1 }), { ...flowOf(readers), defaults: "x" }];
      expect(odd.map((f) => shellFreeStep(f, { id: "review_1" }))).toEqual(odd.map(() => false));
    });

    it("knows the read-only steps of the built-in issue flow", () => {
      const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
      const free = ["plan", "review_1", "implement", "force_split"].map((id) => shellFreeStep(flow, { id }));
      expect(free).toEqual([true, true, false, false]);
    });

    it("reports refused commands of failed steps and not of steps that ended ok", async () => {
      const failed = () => rec({ ok: false, error: 'step "build" is blocked by a refused command: npm test.', denied: ["Bash: npm test"] });
      const bad = await denialsOf([failed(), failed(), failed()]);
      expect(find("repeated-tool-denial", { measures: bad.measures })).toHaveLength(1);
      const good = await denialsOf([1, 2, 3].map(() => rec({ ok: true, denied: ["Bash: npm test"] })));
      expect(find("repeated-tool-denial", { measures: good.measures })).toEqual([]);
    });

    it("reconciles tool denials per visit and tool:complementary data across visits adds up, the same refusal is not counted twice", async () => {
      const id = "20261001-110001-abcd";
      const r = makeRun({
        runId: id,
        history: [rec({ id: "a", denied: ["Bash: x", "Bash: y"] }), rec({ id: "b", startedAt: iso(at(15 * MIN)), denied: ["Bash: z"] }), rec({ id: "c", startedAt: iso(at(12 * MIN)), denied: ["Read: q"] })] as never,
      }, [
        started(0, 20, id, "a"), started(1, 15, id, "b"), toolDenied(2, 15, id, "Bash", "b"), toolDenied(3, 15, id, "Bash", "b"),
        toolDenied(4, 11, id, "Write", "d"), // no record for this step: evidence only
      ]);
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      const total = (tool: string) => out.measures[0]!.toolDenials.filter((d) => d.tool === tool).reduce((s, d) => s + d.count, 0);
      expect(total("Bash")).toBe(4); // a: 2 (record only), b: max(1, 2)
      expect(total("Read")).toBe(1);
      expect(total("Write")).toBe(1);
    });

    it("ignores a policy denial about the whole run, which has no step", async () => {
      const id = "20261001-110006-abcd";
      const wide = line(1, "step.denied", 19, id, { denial: { kind: "policy", policy: { id: "p", version: "1" }, packSha256: sha, reasonCode: "x.y", tool: { name: "Bash" } } });
      const r = makeRun({ runId: id, history: [] as never }, [started(0, 20, id, "a"), wide, toolDenied(2, 19, id, "Bash", "a")]);
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      expect(out.measures[0]!.toolDenials.filter((d) => d.tool === "Bash").reduce((s, d) => s + d.count, 0)).toBe(1);
    });

    it("matches the denials of a nested step in the record and in the evidence, and counts them once", async () => {
      const id = "20261001-110005-abcd";
      const nested = (type: string, minutesAgo: number) => line(0, type, minutesAgo, id, { step: { id: "test", visit: 1, type: "shell", parent: "build" }, ...(type === "step.denied" ? { denial: { kind: "tool", tool: { name: "Bash" } } } : {}) });
      const r = makeRun({ runId: id, history: [rec({ id: "build/test", parent: "build", denied: ["Bash: a", "Bash: b"] })] as never }, [nested("step.started", 20), nested("step.denied", 19), nested("step.denied", 19)]);
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      expect(out.measures[0]!.toolDenials.reduce((s, d) => s + d.count, 0)).toBe(2);
      expect(find("repeated-tool-denial", { measures: out.measures })).toEqual([]);
    });

    it("measures a visit once per updatedAt, sees a manifest written later, and does not cache a run that just ended", async () => {
      const id = "20261001-110002-abcd";
      const r = makeRun({ runId: id, history: [rec({ denied: ["Bash: a"] })] as never }, [started(0, 20, id), toolDenied(1, 19, id, "Bash")]);
      const cache = new SloInputCache();
      const first = await cache.build([r], stamps([r]), NOW, config);
      expect(first.evidence[0]).toMatchObject({ stream: true, manifest: false, incomplete: false });
      rmSync(join(r.runDir, "evidence.jsonl"));
      writeFileSync(join(r.runDir, "evidence.json"), "{}");
      const again = await cache.build([r], stamps([r]), NOW, config);
      expect(again.measures[0]).toBe(first.measures[0]); // the same updatedAt: not read again
      expect(again.evidence[0]).toMatchObject({ stream: false, manifest: true });
      const changed = await cache.build([r], new Map([[r.runDir, "2026-10-01T11:59:00.000Z"]]), NOW, config);
      expect(changed.measures[0]).not.toBe(first.measures[0]);
      const fresh = makeRun({ finishedAt: iso(at(MIN)) }, []);
      const c2 = new SloInputCache();
      const a = await c2.build([fresh], stamps([fresh]), NOW, config);
      const b = await c2.build([fresh], stamps([fresh]), NOW, config);
      expect(b.measures[0]).not.toBe(a.measures[0]);
    });

    it("leaves out runs that ended before the longest window, notes an incomplete mark, and drops cache entries of runs that are gone", async () => {
      const old = makeRun({ finishedAt: iso(at(30 * HOUR)) }, []);
      const marked = makeRun({}, []);
      writeFileSync(join(marked.runDir, "evidence.incomplete"), "");
      const cache = new SloInputCache();
      const out = await cache.build([old, marked], stamps([old, marked]), NOW, config);
      expect(out.evidence.map((e) => e.runId)).toEqual([marked.runId]);
      expect(out.evidence[0]).toMatchObject({ incomplete: true });
      await cache.build([], new Map(), NOW, config);
      expect(((cache as unknown) as { cache: Map<string, unknown> }).cache.size).toBe(0);
    });

    it("survives broken lines, other runs' events, a link, an oversized file and a missing folder", async () => {
      const id = "20261001-110003-abcd";
      const r = makeRun({ runId: id, history: [rec()] as never }, ["{not json", policy(0, 5, id, "policy.unavailable"), policy(1, 5, "other-run", "policy.unavailable"), `{"a":${"1".repeat(10)}`]);
      const out = await new SloInputCache().build([r], stamps([r]), NOW, config);
      expect(out.measures[0]!.policyFailures).toHaveLength(1);
      expect(out.measures[0]!.visits).toHaveLength(1);
      const linked = makeRun({}, []);
      rmSync(join(linked.runDir, "evidence.jsonl"));
      writeFileSync(join(tmp, "elsewhere"), policy(0, 5, linked.runId, "policy.unavailable"));
      symlinkSync(join(tmp, "elsewhere"), join(linked.runDir, "evidence.jsonl"));
      expect((await new SloInputCache().build([linked], stamps([linked]), NOW, config)).measures[0]!.policyFailures).toEqual([]);
      const big = makeRun({}, []);
      writeFileSync(join(big.runDir, "evidence.jsonl"), Buffer.alloc(MAX_EVIDENCE_BYTES + 1, 0x20));
      const bigOut = await new SloInputCache().build([big], stamps([big]), NOW, config);
      expect(bigOut.measures[0]!.policyFailures).toEqual([]);
      const gone = makeRun({}, []);
      rmSync(gone.runDir, { recursive: true });
      await expect(new SloInputCache().build([gone], stamps([gone]), NOW, config)).resolves.toBeDefined();
    });

    it("keeps the event loop free while it reads a large stream", async () => {
      const id = "20261001-110004-abcd";
      const many = Array.from({ length: 5000 }, (_, i) => policy(i, 5, id, "ok.fine"));
      const r = makeRun({ runId: id }, many);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 0);
      await new SloInputCache().build([r], stamps([r]), NOW, config);
      clearInterval(timer);
      expect(ticks).toBeGreaterThan(0);
    });
  });

  describe("the monitor", () => {
    const source = (f: string) => readFileSync(new URL(`../src/monitor/${f}`, import.meta.url), "utf8");
    it("no SLO file imports telemetry", () => {
      for (const f of ["slo-detectors.ts", "slo-input.ts"]) expect(source(f)).not.toMatch(/telemetry\//);
    });

    /** A run with three refusals of Bash and an evidence stream with no manifest, as found by a monitor with its own files. */
    function writeDeniedRun(runsDir: string, id: string, denied: string[]): void {
      const runDir = join(runsDir, id);
      mkdirSync(runDir, { recursive: true });
      const fin = Date.now() - 10 * MIN;
      saveRun({
        runId: id, flow: "issue-gitflow", task: "t", status: "succeeded", startedAt: new Date(fin - 20 * MIN).toISOString(), finishedAt: new Date(fin).toISOString(), vars: { github_repo: "acme/app" }, totalCostUsd: 0,
        // a failed step, so its refusals count
        history: [{ id: "build", type: "shell", visit: 1, ok: false, output: "", startedAt: new Date(fin - 5 * MIN).toISOString(), durationMs: MIN, logFile: "x", denied }],
        state: { next: null, steps: {}, visits: {} }, runDir,
      } as unknown as RunSummary);
      writeFileSync(join(runDir, "evidence.jsonl"), `${line(0, "run.started", 25, id)}\n`);
    }

    const emptySetup = {};

    /** A finished run of acme/app with one claude visit of `step` per entry of `tokens` (output tokens). */
    function writeTokenRun(runsDir: string, id: string, step: string, tokens: number[], setup: { agent?: string; effort?: string } = emptySetup): void {
      const runDir = join(runsDir, id);
      mkdirSync(runDir, { recursive: true });
      const fin = Date.now() - 10 * MIN;
      const history: StepRecord[] = tokens.map((output, i) => ({ id: step, type: "claude", visit: i + 1, ok: true, output: "", startedAt: new Date(fin - 20 * MIN).toISOString(), durationMs: MIN, logFile: "x", tokens: { input: 1000, output }, ...setup }));
      const run: RunSummary = {
        runId: id, flow: "issue-gitflow", flowDef: parseFlow(`name: issue-gitflow\nsteps:\n  - id: ${step}\n    type: claude\n    prompt: t\n`), task: "t", repo: "https://example.invalid/acme/app.git", status: "succeeded",
        startedAt: new Date(fin - 30 * MIN).toISOString(), finishedAt: new Date(fin).toISOString(), vars: { github_repo: "acme/app" }, totalCostUsd: 0,
        history, state: { next: null, steps: {}, visits: {} }, runDir,
      };
      saveRun(run);
    }

    async function check(name: string): Promise<string[]> {
      const dir = join(tmp, name);
      mkdirSync(dir, { recursive: true });
      const runsDir = join(dir, "runs");
      writeDeniedRun(runsDir, "20261001-115000-abcd", ["Bash: a", "Bash: b", "Bash: c"]);
      const file = join(dir, "monitor-findings.json");
      const cfg = ConfigSchema.parse({ protected_branches: [], monitor: { repeated_tool_denial: { times: 1 } } });
      const scheduler = new Scheduler({ runsDir, config: () => cfg });
      const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), { scheduler, watchers: () => [], thresholds: () => cfg.monitor, log: () => {}, file });
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      return loadFindings(file).findings.map((f) => f.fingerprint).sort();
    }

    it("needs refusals from two runs with the default settings, from the run files to the stored finding", async () => {
      const dir = join(tmp, "two-runs");
      const runsDir = join(dir, "runs");
      mkdirSync(runsDir, { recursive: true });
      const file = join(dir, "monitor-findings.json");
      const cfg = ConfigSchema.parse({ protected_branches: [] });
      expect(cfg.monitor.repeated_tool_denial.times).toBe(3);
      const scheduler = new Scheduler({ runsDir, config: () => cfg });
      const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), { scheduler, watchers: () => [], thresholds: () => cfg.monitor, log: () => {}, file });
      const fp = "repeated-tool-denial|acme/app|Bash";

      writeDeniedRun(runsDir, "20261001-115000-abcd", [1, 2, 3, 4, 5, 6].map((i) => `Bash: cmd${i}`));
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      expect(loadFindings(file).findings.map((f) => f.fingerprint)).not.toContain(fp);

      writeDeniedRun(runsDir, "20261001-115100-abcd", ["Bash: other"]);
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      const found = loadFindings(file).findings.filter((f) => f.detector === "repeated-tool-denial");
      expect(found).toHaveLength(1);
      expect(found[0]?.fingerprint).toBe(fp);
      expect(found[0]?.evidence.counts).toEqual({ denials: 7, runs: 2 });
    });

    it("needs a second abnormal visit, from the run files through repeated ticks to the stored finding (#1477)", async () => {
      const dir = join(tmp, "abnormal");
      const runsDir = join(dir, "runs");
      mkdirSync(runsDir, { recursive: true });
      const file = join(dir, "monitor-findings.json");
      const cfg = ConfigSchema.parse({ protected_branches: [] });
      expect(cfg.monitor.abnormal_output).toMatchObject({ factor: 5, min_tokens: 20000, min_samples: 5 });
      const scheduler = new Scheduler({ runsDir, config: () => cfg });
      const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), { scheduler, watchers: () => [], thresholds: () => cfg.monitor, log: () => {}, file });
      const stored = () => loadFindings(file).findings.filter((f) => f.detector === "abnormal-output");

      writeTokenRun(runsDir, "20261001-115200-abcd", "address_review_1", [10107, 10107, 10107, 10107, 10107, 50827]);
      // the second tick reads the unchanged run again: its one abnormal visit must not count twice
      for (const round of [1, 2]) {
        await m.tick();
        expect(m.status.lastError, `tick ${round}`).toBeUndefined();
        expect(stored(), `tick ${round}`).toEqual([]);
      }

      writeTokenRun(runsDir, "20261001-115300-abcd", "address_review_1", [50827]);
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      const found = stored();
      expect(found).toHaveLength(1);
      expect(found[0]?.fingerprint).toBe("abnormal-output|acme/app|issue-gitflow|address_review_1");
      expect(found[0]?.evidence.counts).toEqual({ visits: 2, largest_tokens: 50827, median_tokens: 10107 });
    });

    it("does not report large visits on another model than the base visits (#1680)", async () => {
      const dir = join(tmp, "abnormal-setup");
      const runsDir = join(dir, "runs");
      mkdirSync(runsDir, { recursive: true });
      const file = join(dir, "monitor-findings.json");
      const cfg = ConfigSchema.parse({ protected_branches: [] });
      const scheduler = new Scheduler({ runsDir, config: () => cfg });
      const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), { scheduler, watchers: () => [], thresholds: () => cfg.monitor, log: () => {}, file });
      const stored = () => loadFindings(file).findings.filter((f) => f.detector === "abnormal-output");
      const small = { agent: "claude:anthropic:model-a", effort: "high" };
      const big = { agent: "claude:anthropic:model-b", effort: "high" };

      writeTokenRun(runsDir, "20261001-115200-abcd", "address_review_1", [10107, 10107, 10107, 10107, 10107], small);
      writeTokenRun(runsDir, "20261001-115300-abcd", "address_review_1", [50827, 50827], big);
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      expect(stored()).toEqual([]);

      writeTokenRun(runsDir, "20261001-115400-abcd", "address_review_1", [50827, 50827], small);
      await m.tick();
      expect(m.status.lastError).toBeUndefined();
      expect(stored().map((f) => f.fingerprint)).toEqual(["abnormal-output|acme/app|issue-gitflow|address_review_1"]);
      expect(stored()[0]?.evidence.counts).toEqual({ visits: 2, largest_tokens: 50827, median_tokens: 10107 });
    });

    it("gives the same findings with telemetry off and with a collector that cannot be reached", async () => {
      resetTelemetry();
      configureTelemetry(ConfigSchema.parse({ protected_branches: [], telemetry: { local: false } }));
      const off = await check("off");
      expect(off).toContain("evidence-finalization");
      expect(off).toContain("repeated-tool-denial|acme/app|Bash");

      resetTelemetry();
      const calls: string[] = [];
      configureTelemetry(ConfigSchema.parse({ protected_branches: [], telemetry: { local: false, otlp: { enabled: true, endpoint: "http://127.0.0.1:9/v1/logs", timeout_ms: 200 } } }), {
        fetch: async (url) => {
          calls.push(String(url));
          throw new Error("connect ECONNREFUSED");
        },
      });
      // an event is exported, so the failing collector is really in use during the check
      emitRunMeasured({ runId: "20261001-115000-abcd", flow: "issue-gitflow", status: "succeeded", startedAt: iso(at(20 * MIN)), finishedAt: iso(at(10 * MIN)), vars: { github_repo: "acme/app" }, history: [], runDir: join(tmp, "nowhere") } as unknown as RunSummary);
      const broken = await check("broken");
      await closeTelemetry(1000);
      expect(calls.length).toBeGreaterThan(0);
      expect(broken).toEqual(off);
    });
  });
});

describe("runDetectors with the SLO detectors", () => {
  it("never throws on a bad input and the five are in ALL_DETECTORS", () => {
    const out = runDetectors(SLO_DETECTORS, input({ measures: [{ runId: "x" } as never], evidence: [{ finishedAt: 1 } as never] }));
    expect(Array.isArray(out)).toBe(true);
    expect(SLO_DETECTORS.every((d) => ALL_DETECTORS.includes(d))).toBe(true);
  });
});
