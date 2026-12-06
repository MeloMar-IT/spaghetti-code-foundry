import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub } from "./helpers/fake-github.js";

// Replays of run-file faults through the monitor's own collection: the runs are written to a temporary data folder, and the
// Monitor loads them with its real scheduler and runs the real detectors (no fake detector, no hand-made detector input).

const MIN = 60_000;
const config = ConfigSchema.parse({});
const iso = (ms: number) => new Date(ms).toISOString();

describe("run-file faults, read by the monitor from the data folder", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let runsDir: string;
  let file: string;
  beforeEach(() => {
    gh = fakeGithub();
    runsDir = join(gh.tmp, "runs");
    file = join(gh.tmp, "monitor-findings.json");
  });
  afterEach(() => gh.restore());

  let n = 0;
  const save = (over: Partial<RunSummary>) => {
    const at = Date.now();
    const runId = `20261122-1000${String(++n).padStart(2, "0")}-abcd`;
    const s = {
      runId, flow: "issue-gitflow", task: "t", status: "failed", startedAt: iso(at - 10 * MIN), finishedAt: iso(at - 5 * MIN),
      vars: { github_repo: "acme/app", issue: String(n) }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} },
      runDir: join(runsDir, runId), flowDef: { name: "issue-gitflow", defaults: {}, steps: [{ id: "build", type: "shell", run: "x" }] }, ...over,
    } as unknown as RunSummary;
    mkdirSync(s.runDir, { recursive: true });
    saveRun(s);
  };
  const failedBuild = (issue: string): Partial<RunSummary> => ({
    reason: 'step "build" failed: boom',
    vars: { github_repo: "acme/app", issue },
    history: [{ id: "build", type: "shell", visit: 1, ok: false, output: "", error: "boom", startedAt: iso(Date.now() - 6 * MIN), durationMs: 1, logFile: "x" } as StepRecord],
  });
  const monitor = () =>
    new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir, config: () => config }), watchers: () => [], thresholds: () => config.monitor, log: () => {}, file,
    });
  const fingerprints = () => loadFindings(file).findings.filter((f) => !f.gone).map((f) => f.fingerprint);

  it("finds the same step failing for three issues, and not for two", async () => {
    const m = monitor();
    await m.tick(true);
    expect(fingerprints()).toEqual([]);
    save(failedBuild("1"));
    save(failedBuild("2"));
    await m.tick(true);
    expect(fingerprints().filter((x) => x.startsWith("same-step-failing|"))).toEqual([]);
    save(failedBuild("3"));
    await m.tick(true);
    expect(fingerprints()).toContain("same-step-failing|acme/app|issue-gitflow|build");
  });

  it("finds a run that is resumed again and again, and not after three resumes", async () => {
    const m = monitor();
    const resumes = (count: number) => Array.from({ length: count }, (_, i) => ({ at: iso(Date.now() - (count - 1 - i) * 25_000), from: "claim_areas" }));
    save({ status: "stopped", reason: 'stopped at step "claim_areas"', resumeLog: resumes(3) });
    await m.tick(true);
    expect(fingerprints().filter((x) => x.startsWith("restart-loop|"))).toEqual([]);
    save({ status: "stopped", reason: 'stopped at step "claim_areas"', resumeLog: resumes(8) });
    await m.tick(true);
    expect(fingerprints()).toContain("restart-loop|issue-gitflow|claim_areas");
  });
});
