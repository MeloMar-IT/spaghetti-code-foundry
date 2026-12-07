import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import type { RunIndex } from "../src/engine/run-index.js";
import { Scheduler, type Job } from "../src/queue/scheduler.js";

const PLAIN = parseFlow(`name: plain\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: "true"}\n`);

// #913: a check of one job that throws must not stop the queue.
describe("scheduler: a check that throws", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it("holds only that job, starts the others, and logs the problem once", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "check-throws-"));
    dirs.push(tmp);
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const problems: string[] = [];
    // The per-day count of an account reads the run briefs; here they cannot be read.
    const runIndex = { ready: true, live: false, briefs: () => { throw new Error("index broke"); }, entryOf: () => undefined } as unknown as RunIndex;
    const s = new Scheduler({
      runsDir: join(tmp, "runs"),
      config: () => ({ ...ConfigSchema.parse({}), concurrency: 3 }),
      userLimits: () => ({ maxRunsPerDay: 5 }),
      runIndex,
      onProblem: (line) => problems.push(line),
    });
    const job = (): Job => ({ kind: "run", flow: PLAIN, task: "t", repo, vars: {} });
    const held = s.submit(job(), { source: "ui", owner: "acc-1" }); // its check throws
    s.submit(job(), { source: "ui" }); // no account: no limit to check
    s.recheck();
    s.recheck();
    expect(s.queue().pending.map((p) => p.runId)).toEqual([held]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("index broke");
    for (let i = 0; i < 100 && s.queue().active.length; i++) await new Promise((r) => setTimeout(r, 50));
    s.close();
  });
});
