import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler, type Job } from "../src/queue/scheduler.js";
import { waitForFile } from "./helpers/gate-wait.js";

const GiB = 1024 ** 3;

// The one real-chain case of the host cap: real shell runs through the real engine, with fixed host numbers.
describe("the host cap of run containers (#1453), real runs", () => {
  it("starts the third shell run when one of two gated runs ends", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "factory-hostcap-chain-"));
    const gates = join(tmp, "gates");
    mkdirSync(join(tmp, "runs"));
    mkdirSync(gates);
    const flow = parseFlow(`name: slow
workspace: empty
steps:
  - {id: a, type: shell, run: '${waitForFile(gates, "$FACTORY_RUN_ID")}'}
`);
    const base = ConfigSchema.parse({});
    const config = (): Config => ({ ...base, concurrency: 3, containers: { ...base.containers, runs: "on", cpus: 2 } });
    const settled = new Map<string, () => void>();
    const s = new Scheduler({
      runsDir: join(tmp, "runs"),
      config,
      hostSize: () => ({ totalMemBytes: 64 * GiB, cpuCount: 4 }),
      onSettled: (_summary, q) => settled.get(q.runId)?.(),
    });
    const job = (): Job => ({ kind: "run", flow, task: "t", repo: tmp, vars: {} });
    try {
      const ids = [0, 1, 2].map((i) => s.submit(job(), { source: `s${i}` }));
      expect(s.queue().active).toHaveLength(2);
      expect(s.queue().pending[0]).toMatchObject({ runId: ids[2], capped: true });

      const done = new Promise<void>((resolve) => settled.set(ids[0]!, resolve));
      writeFileSync(join(gates, ids[0]!), "");
      await done;
      expect(s.isActive(ids[2]!)).toBe(true);
    } finally {
      // open every gate and wait for each run to end, so no shell process outlives the test
      const left = s.queue().active.map((a) => {
        const ended = new Promise<void>((resolve) => settled.set(a.runId, resolve));
        writeFileSync(join(gates, a.runId), "");
        return ended;
      });
      for (const p of s.queue().pending) s.cancel(p.runId);
      await Promise.all(left);
      s.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
