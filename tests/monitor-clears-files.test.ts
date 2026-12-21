import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import { saveIssueList, type IssueRecord } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";

const HOUR = 3_600_000;
const FP = "dead-chain|acme/app#7";
const config = ConfigSchema.parse({});
const rec = (number: number, over: Partial<IssueRecord> = {}): IssueRecord => ({ number, title: `t${number}`, state: "open", labels: ["claude-factory"], createdAt: "2026-09-01T00:00:00Z", dependsOn: [], ...over });

let tmp: string;
let saved: string | undefined;
let now: Date;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-clears-"));
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = tmp;
  now = new Date("2026-10-01T12:00:00Z");
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

/** A real monitor on a real findings file; the run of issue #7 is parked, and its run.json can be broken. */
function setup() {
  const runsDir = join(tmp, "runs");
  const runDir = join(runsDir, "r7");
  mkdirSync(runDir, { recursive: true });
  const flowDef = parseFlow("name: clears\nworkspace: empty\nsteps:\n  - id: s1\n    type: shell\n    run: echo hi\n", "clears.yaml");
  const run: RunSummary = {
    runId: "r7", runDir, flow: flowDef.name, flowDef, task: "t", vars: { github_repo: "acme/app", issue: "7" }, repo: runDir,
    status: "stopped", startedAt: now.toISOString(), totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, parkedAt: now.toISOString(),
  };
  saveRun(run);
  const scheduler = new Scheduler({ runsDir, config: () => config });
  const status = { id: "w", lastActions: [], lastOk: now.toISOString() };
  const cfg = WatcherSchema.parse({ id: "w", source: "issues", github_repo: "acme/app", every: "5m", dependency_done_labels: ["done"] });
  const monitor = () => new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
    scheduler, watchers: () => [{ cfg, status }], thresholds: () => config.monitor, log: () => {}, file: findingsFile(),
    detectors: ALL_DETECTORS.filter((d) => d.name === "dead-chain"), now: () => now,
  });
  /** Saves the issue list as read now, so it is never stale. */
  const put = (issues: IssueRecord[]) => {
    saveIssueList("acme/app", issues, now, false);
    status.lastOk = now.toISOString();
  };
  const breakRun = () => writeFileSync(join(runDir, "run.json"), "{ broken");
  const finding = () => loadFindings(findingsFile()).findings.find((f) => f.fingerprint === FP);
  return { monitor, put, breakRun, finding };
}

describe("a dead-chain finding on disk", () => {
  it.each([
    ["the blocking issue gets a completion label", [rec(1, { dependsOn: [7] }), rec(7, { labels: ["claude-factory", "done"] })]],
    ["the waiting story drops the dependency", [rec(1), rec(7)]],
  ])("opens, is held while the run cannot be read, and closes when %s", async (_what, proof) => {
    const { monitor, put, breakRun, finding } = setup();
    const waiting = [rec(1, { dependsOn: [7] }), rec(7)];
    const m = monitor();

    put(waiting);
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(finding()).toMatchObject({ gone: false, evidence: { deadEnd: { reason: "parked" } } });

    breakRun();
    now = new Date(now.getTime() + 25 * HOUR);
    put(waiting);
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(finding()?.gone).toBe(false);

    now = new Date(now.getTime() + HOUR);
    put(proof);
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(finding()?.gone).toBe(true);

    const again = monitor();
    now = new Date(now.getTime() + HOUR);
    put(proof);
    await again.tick(true);
    expect(again.status.lastError).toBeUndefined();
    expect(finding()?.gone).toBe(true);
  });
});
