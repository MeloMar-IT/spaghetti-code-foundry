// The monitor's hook for the watch after a deploy (#1793): one call per check, the finding of an open proposal and its end, "not known",
// and the stop signal. The watch itself is tested in deploy-watch.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { rollbackProposed } from "../src/environments/watch-monitor.js";
import type { RollbackInput } from "../src/environments/watch-store.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { ALL_DETECTORS, askText, isAskDetector } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "monitor-deploy-watch-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ID = "11111111-1111-4111-8111-111111111111";
const proposal: RollbackInput = {
  repo: "acme/app", environment: "staging", id: ID, at: "2030-01-01T00:10:00.000Z", failing: "/health",
  from: { deployId: ID, commit: "b".repeat(40) }, to: { deployId: ID, commit: "a".repeat(40) },
};

function make(deployWatch: NonNullable<ConstructorParameters<typeof Monitor>[1]["deployWatch"]>) {
  const file = join(tmp, "monitor-findings.json");
  const scheduler = new Scheduler({ runsDir: join(tmp, "runs"), config: () => ConfigSchema.parse({}) });
  const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "1h" }), {
    scheduler, watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor, log: () => {}, file, detectors: [rollbackProposed], deployWatch,
  });
  return { monitor, file };
}

describe("the deploy watch in the monitor's check", () => {
  it("is a detector that asks first, and is in the list of all detectors", () => {
    expect(ALL_DETECTORS).toContain(rollbackProposed);
    expect(isAskDetector("rollback-proposed")).toBe(true);
    expect(askText("rollback-proposed")).toMatch(/repository page/);
  });

  it("calls the hook once per check, stores the finding, and clears it when the proposal is gone", async () => {
    let calls = 0;
    let answer: RollbackInput[] | undefined = [proposal];
    const { monitor, file } = make(async () => {
      calls++;
      return answer;
    });
    await monitor.tick(true);
    expect(calls).toBe(1);
    const found = loadFindings(file).findings;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "rollback-proposed", gone: false, repo: "acme/app" });
    // not known (a throw or undefined): the finding stays
    answer = undefined;
    await monitor.tick(true);
    expect(loadFindings(file).findings[0]?.gone).toBe(false);
    // known, and the proposal is over: the finding clears
    answer = [];
    await monitor.tick(true);
    expect(loadFindings(file).findings.filter((f) => !f.gone)).toEqual([]);
  });

  it("treats a throw of the hook as not known", async () => {
    let boom = false;
    const { monitor, file } = make(async () => {
      if (boom) throw new Error("broken");
      return [proposal];
    });
    await monitor.tick(true);
    boom = true;
    await monitor.tick(true);
    expect(loadFindings(file).findings.filter((f) => !f.gone)).toHaveLength(1);
  });

  it("aborts the signal of the hook when the monitor stops", async () => {
    let signal: AbortSignal | undefined;
    const { monitor } = make(async (_now, s) => {
      signal = s;
      return [];
    });
    await monitor.tick(true);
    expect(signal?.aborted).toBe(false);
    monitor.stop();
    expect(signal?.aborted).toBe(true);
  });
});
