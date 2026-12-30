// The chain of a findings stop (#2010, from the reliability review of #1943): the real findings_confirm of issue-gitflow stops a
// run through the real scheduler and engine; the monitor loads the saved run history itself and runs the real same-step-failing
// detector over it. A stop by the story's own findings is not counted; a check stop (a killed test run) is.
// Real modules in one process, with the fake gh; no real GitHub.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { isStoryFindingsStop } from "../src/failure.js";
import { rootFailure } from "../src/monitor/detectors.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { confirmChainFlow, settle } from "./helpers/confirm-chain.js";
import { fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const MIN = 60_000;
const FLOW = confirmChainFlow();
const HISTORY = [
  "run_tests", "findings_list", "fix_findings", "run_tests_1", "review_2", "findings_confirm",
  "fix_findings", "run_tests_1", "review_2", "findings_confirm",
];

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** The last line of the output that is not empty. */
const lastLine = (output: string | undefined): string => (output ?? "").split("\n").filter((l) => l.trim()).at(-1) ?? "";

describe("a findings stop through the real findings_confirm and the monitor's same-step-failing check", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler | undefined;
  const ids: string[] = [];

  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  afterEach(async () => {
    // A run still going when a case ends is cancelled, so no run writes into the next case or after gh.restore().
    const s = scheduler;
    scheduler = undefined;
    for (const id of ids.splice(0)) s?.cancel(id);
    s?.close();
    if (s) await settle(s);
  });

  const world = () => {
    const data = mkdtempSync(join(gh.tmp, "stop-"));
    const config = ConfigSchema.parse({ protected_branches: [], concurrency: 1, monitor: { same_step_failing: { issues: 2 } } });
    const s = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
    scheduler = s;
    const same = WORK_DETECTORS.find((d) => d.name === "same-step-failing");
    if (!same) throw new Error("the same-step-failing detector is missing");
    const seen: string[] = [];
    // The real detector, wrapped to record which runs the monitor handed it.
    const spy = { ...same, run: (i: Parameters<typeof same.run>[0]) => { seen.push(...i.runs.map((r) => r.runId)); return same.run(i); } };
    const file = join(data, "monitor-findings.json");
    let clock = Date.now();
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: s, watchers: () => [], thresholds: () => config.monitor, log: () => undefined,
      file, now: () => new Date(clock), detectors: [spy],
    });
    const runConfirm = async (outcome: "fail" | "killed", issue: string) => {
      const id = s.submit({ kind: "run", flow: FLOW, task: "t", repo: data, vars: { github_repo: REPO, issue, outcome } });
      ids.push(id);
      await settle(s);
      const summary = need(s.get(id), "the run");
      return { id, summary, finishedAt: Date.parse(need(summary.finishedAt, "the finish time of the run")) };
    };
    const tick = async (at: number) => {
      clock = at;
      await monitor.tick(true);
      return monitor.status.lastError;
    };
    const found = () => loadFindings(file).findings.filter((f) => f.detector === "same-step-failing");
    return { runConfirm, tick, found, seen };
  };

  type Ran = Awaited<ReturnType<ReturnType<typeof world>["runConfirm"]>>;
  /** The run stopped at the second visit of findings_confirm; returns the last line of the saved output. */
  const stopLineOf = (r: Ran): string => {
    const h = r.summary.history;
    expect(r.summary.status, `run ${r.id} failed`).toBe("failed");
    expect(h.map((x) => x.id), "the history").toEqual(HISTORY);
    expect(h[5]?.ok, "the first confirm passes").toBe(true);
    expect(h[5]?.output, "the second fix round is offered").toMatch(/^NEXT: fix$/m);
    expect(h[9]?.ok, "the second confirm fails").toBe(false);
    const root = rootFailure(r.summary);
    expect(root, "the root failure is the confirm step").toMatchObject({ step: "findings_confirm", type: "shell" });
    return lastLine(root.output);
  };

  it("stops by the story's own findings at the real findings_confirm reach the monitor and are not counted", async () => {
    const w = world();
    const runs = [await w.runConfirm("fail", "1"), await w.runConfirm("fail", "2")];
    for (const r of runs) {
      expect(stopLineOf(r), "the stop line is the story's").toMatch(/^FINDINGS_STOP: story — /);
      expect(isStoryFindingsStop(r.summary.history[9]?.output), "the stop is read as the story's").toBe(true);
    }
    const last = Math.max(...runs.map((r) => r.finishedAt));
    expect(await w.tick(last + MIN), "the monitor check ran").toBeUndefined();
    for (const r of runs) expect(w.seen, `the monitor loaded run ${r.id}`).toContain(r.id);
    expect(w.found(), "no same-step-failing finding").toEqual([]);
  });

  it("check stops (a killed test run) at the real findings_confirm make one finding; a story stop beside them is not counted", async () => {
    const w = world();
    const story = await w.runConfirm("fail", "1");
    const killed = [await w.runConfirm("killed", "2"), await w.runConfirm("killed", "3")];
    expect(stopLineOf(story), "the first run stops by its story").toMatch(/^FINDINGS_STOP: story — /);
    for (const r of killed) {
      expect(stopLineOf(r), "the stop line is a check stop").toMatch(/^FINDINGS_STOP: check — /);
      expect(isStoryFindingsStop(r.summary.history[9]?.output), "the stop is not the story's").toBe(false);
    }
    const last = Math.max(story.finishedAt, ...killed.map((r) => r.finishedAt));
    expect(await w.tick(last + MIN), "the monitor check ran").toBeUndefined();
    for (const r of [story, ...killed]) expect(w.seen, `the monitor loaded run ${r.id}`).toContain(r.id);
    const f = w.found();
    expect(f, "one finding").toHaveLength(1);
    expect(f[0]?.fingerprint).toBe(`same-step-failing|${REPO}|chain-confirm|findings_confirm`);
    expect(f[0]?.evidence.counts, "the story run is not counted").toMatchObject({ issues: 2, runs: 2 });
    expect(f[0]?.evidence.steps).toEqual(["findings_confirm"]);
    expect(f[0]?.evidence.lines?.some((l) => l.startsWith("FINDINGS_STOP: check")), "the check line is the evidence").toBe(true);
  });
});
