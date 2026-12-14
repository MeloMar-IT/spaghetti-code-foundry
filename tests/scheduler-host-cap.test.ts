import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { setCap } from "../src/ops/caps.js";
import { Scheduler, type Job } from "../src/queue/scheduler.js";

// Admission decisions only: the engine is a fake. Each started run waits until the test ends it, so no process runs.
const fake = vi.hoisted(() => {
  const ends = new Map<string, (s: { status: string }) => void>();
  const run = (_flow: unknown, o: { runId: string }) => new Promise<{ status: string }>((resolve) => ends.set(o.runId, resolve));
  return { ends, run };
});
vi.mock("../src/engine/runner.js", async (orig) => ({ ...(await orig()), runFlow: fake.run, resumeRun: fake.run }));

const GiB = 1024 ** 3;
const FLOW = parseFlow(`name: plain
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const REFINE = "refinement 7d2b0c1e-0000-4000-8000-000000000001";
const CHORE = "watcher nightly schedule";

describe("the host cap of run containers (#1453), admission", () => {
  let s: Scheduler;
  let containers: Partial<Config["containers"]> = {};
  let size = { totalMemBytes: 64 * GiB, cpuCount: 4 };
  let settleHooks = new Map<string, () => void>();
  const cfg = (): Config => {
    const base = ConfigSchema.parse({});
    return { ...base, concurrency: 3, containers: { ...base.containers, cpus: 2, ...containers } };
  };
  const mk = () =>
    (s = new Scheduler({
      runsDir: "/nonexistent-runs-dir-for-fake-engine",
      config: cfg,
      hostSize: () => size,
      onSettled: (_summary, q) => settleHooks.get(q.runId)?.(),
    }));
  const job = (): Job => ({ kind: "run", flow: FLOW, task: "t", repo: "/nonexistent-repo", vars: {} });
  const active = () => s.queue().active.map((a) => a.source);
  /** Ends one run as the engine would and resolves when the scheduler has cleaned up and looked for the next job. */
  const end = async (runId: string, status = "succeeded") => {
    const settled = new Promise<void>((resolve) => settleHooks.set(runId, resolve));
    fake.ends.get(runId)!({ status });
    fake.ends.delete(runId);
    await settled;
  };
  const endSource = (source: string, status?: string) => end(s.queue().active.find((a) => a.source === source)!.runId, status);

  beforeEach(() => {
    containers = {};
    size = { totalMemBytes: 64 * GiB, cpuCount: 4 };
    settleHooks = new Map();
  });
  afterEach(async () => {
    try {
      for (const p of s.queue().pending) s.cancel(p.runId);
      while (s.queue().active.length) await Promise.all(s.queue().active.map((a) => end(a.runId)));
    } finally {
      s.close();
    }
  });

  it("is off by default: three runs start and there is no host field", () => {
    mk();
    for (let i = 0; i < 3; i++) s.submit(job(), { source: `s${i}` });
    expect(active()).toHaveLength(3);
    expect(s.queue()).not.toHaveProperty("host");
  });

  it("holds the third run back when processors ÷ limit is 2, and starts it when one ends", async () => {
    containers = { runs: "on" };
    mk();
    const ids = [0, 1, 2].map((i) => s.submit(job(), { source: `s${i}` }));
    const q = s.queue();
    expect(q.active).toHaveLength(2);
    expect(q.pending[0]).toMatchObject({ runId: ids[2], capped: true });
    expect(q.cap).toBe(2);
    expect(q.host?.runs).toBe(2);
    expect(q.host?.why).toContain("4 processors");
    expect(s.holdReasons().get(ids[2]!)).toBe("cap");
    await endSource("s0");
    expect(active()).toEqual(["s1", "s2"]);
    expect(s.queue().pending).toHaveLength(0);
  });

  it("starts no new run when the computer cannot fit one container", () => {
    containers = { runs: "on", memory_mb: 2048 };
    size = { totalMemBytes: 1 * GiB, cpuCount: 8 };
    mk();
    const id = s.submit(job(), { source: "s0" });
    const q = s.queue();
    expect(q.active).toHaveLength(0);
    expect(q.cap).toBe(0);
    expect(q.host?.runs).toBe(0);
    expect(q.host?.why).toContain("1024 MB of memory");
    expect(q.pending[0]).toMatchObject({ runId: id, capped: true });
  });

  it("does not count a run that waits for a person", async () => {
    containers = { runs: "on" };
    mk();
    s.submit(job(), { source: "ask" });
    await endSource("ask", "waiting");
    for (let i = 0; i < 3; i++) s.submit(job(), { source: `s${i}` });
    expect(active()).toEqual(["s0", "s1"]);
    expect(s.queue().pending[0]).toMatchObject({ source: "s2", capped: true });
  });

  it("lets a lower helper cap win, with no host field", () => {
    containers = { runs: "on" };
    setCap("load", { runs: 1, until: new Date(Date.now() + 60_000).toISOString(), why: "test" });
    try {
      mk();
      for (let i = 0; i < 3; i++) s.submit(job(), { source: `s${i}` });
      expect(active()).toHaveLength(1);
      expect(s.queue().cap).toBe(1);
      expect(s.queue()).not.toHaveProperty("host");
    } finally {
      setCap("load", undefined);
    }
  });

  it("holds architect runs, schedule chores and resumes too, once the computer's budget is full", async () => {
    containers = { runs: "on" };
    mk();
    s.submit(job(), { source: "s0" });
    s.submit(job(), { source: "s1" });
    const architect = s.submit(job(), { source: `${REFINE}`, lockKey: "architect x" });
    const chore = s.submit(job(), { source: CHORE });
    const resume = s.submit({ kind: "resume", runId: "run-resumed-by-test" }, { source: "resume" });
    expect(active()).toEqual(["s0", "s1"]);
    expect(s.queue().pending.map((p) => [p.runId, p.capped])).toEqual([
      [architect, true],
      [chore, true],
      [resume, true],
    ]);
    // a finished run frees its place; the first job that was waiting gets it
    await endSource("s0");
    expect(active()).toEqual(["s1", REFINE]);
  });

  it("holds the extra lanes at the boundary where concurrency equals what the computer holds", async () => {
    containers = { runs: "on" };
    size = { totalMemBytes: 64 * GiB, cpuCount: 6 }; // 6 ÷ 2 = 3 = concurrency: the computer holds nothing back by itself
    mk();
    for (let i = 0; i < 3; i++) s.submit(job(), { source: `s${i}` });
    const architect = s.submit(job(), { source: REFINE, lockKey: "architect x" });
    const chore = s.submit(job(), { source: CHORE });
    expect(active()).toEqual(["s0", "s1", "s2"]);
    expect(s.queue()).not.toHaveProperty("host");
    expect(s.queue().pending.map((p) => [p.runId, p.capped])).toEqual([[architect, true], [chore, true]]);
    await endSource("s0");
    expect(active()).toEqual(["s1", "s2", REFINE]);
  });

  it("a budget of 0 holds an architect run too", () => {
    containers = { runs: "on", memory_mb: 2048 };
    size = { totalMemBytes: 1 * GiB, cpuCount: 8 };
    mk();
    const architect = s.submit(job(), { source: REFINE, lockKey: "architect x" });
    expect(active()).toHaveLength(0);
    expect(s.queue().pending[0]).toMatchObject({ runId: architect, capped: true });
  });
});
