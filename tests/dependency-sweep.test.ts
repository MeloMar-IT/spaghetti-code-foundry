import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeDependencyFailed, startDependencySweep, type DependencySweepDeps } from "../src/server/dependency-sweep.js";

const REASON = 'step "plan" failed: Cannot reach the container service: connect ENOENT /tmp/fake.sock';
const ID = "20261007-100000-aaaa";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-dependency-sweep-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function failed(id: string, over: Record<string, unknown> = {}) {
  mkdirSync(join(tmp, id), { recursive: true });
  const at = "2026-10-07T10:00:00Z";
  writeFileSync(join(tmp, id, "run.json"), JSON.stringify({
    runId: id, flow: "github-issue", status: "failed", reason: REASON, startedAt: at, finishedAt: at,
    source: "ui", owner: "u1", vars: {}, history: [], state: { next: "plan", steps: {}, visits: {} }, totalCostUsd: 0, ...over,
  }));
}

function deps(over: Partial<DependencySweepDeps> = {}) {
  const submitted: unknown[] = [];
  const logged: string[] = [];
  const asked = { n: 0 };
  const d: DependencySweepDeps = {
    runsDir: tmp, watchers: () => [], log: (m) => logged.push(m),
    containersUp: async () => (asked.n++, true),
    scheduler: { isActive: () => false, isQueued: () => false, submit: (job, meta) => (submitted.push([job, meta]), "x") },
    ...over,
  };
  return { d, submitted, logged, asked };
}

describe("the dependency sweep", () => {
  it("resumes a run started by hand with its own source and owner, and marks the job", async () => {
    failed(ID);
    const { d, submitted } = deps();
    expect(await resumeDependencyFailed(d)).toEqual([ID]);
    expect(submitted).toEqual([[{ kind: "resume", runId: ID, dependencyRetry: true, healer: "rule" }, { source: "ui", owner: "u1" }]]);
  });

  it("queues nothing while the service is down, also when the check fails", async () => {
    failed(ID);
    for (const containersUp of [async () => false, async () => Promise.reject(new Error("boom"))]) {
      const { d, submitted } = deps({ containersUp });
      expect(await resumeDependencyFailed(d)).toEqual([]);
      expect(submitted).toEqual([]);
    }
  });

  it("does not ask the service when no run waits for it", async () => {
    failed(ID, { reason: 'step "plan" failed: exit 1' });
    const { d, asked } = deps();
    expect(await resumeDependencyFailed(d)).toEqual([]);
    expect(asked.n).toBe(0);
  });

  it("skips archived, parked, cancelled, eval, refinement, retried, queued and active runs", async () => {
    const at = "2026-10-07T10:00:00Z";
    failed("20261007-100000-b001", { archivedAt: at });
    failed("20261007-100000-b002", { parkedAt: at });
    failed("20261007-100000-b003", { status: "cancelled" });
    failed("20261007-100000-b004", { source: "eval smoke" });
    failed("20261007-100000-b005", { source: "refinement 7d2b0c1e" });
    failed("20261007-100000-b006", { dependencyRetriedAt: at });
    expect(await resumeDependencyFailed(deps().d)).toEqual([]);
    failed(ID);
    const base = deps().d.scheduler;
    expect(await resumeDependencyFailed(deps({ scheduler: { ...base, isQueued: () => true } }).d)).toEqual([]);
    expect(await resumeDependencyFailed(deps({ scheduler: { ...base, isActive: () => true } }).d)).toEqual([]);
  });

  it("resumes runs of other watchers, and leaves the runs of an issues watcher to it", async () => {
    const watchers = ConfigSchema.parse({ watchers: [{ id: "w", github_repo: "acme/app", flow: "github-issue" }] }).watchers;
    failed("20261007-100000-cccc", { source: "watcher w", vars: { github_repo: "acme/app", issue: "8" } });
    failed("20261007-100000-dddd", { source: "watcher ci", flow: "fix-ci", vars: { github_repo: "acme/app" } });
    expect(await resumeDependencyFailed(deps({ watchers: () => watchers }).d)).toEqual(["20261007-100000-dddd"]);
  });

  it("reads the run again after the service answered", async () => {
    failed(ID);
    const { d, submitted } = deps({ containersUp: async () => (failed(ID, { archivedAt: "2026-10-07T11:00:00Z" }), true) });
    expect(await resumeDependencyFailed(d)).toEqual([]);
    expect(submitted).toEqual([]);
  });

  it("queues a run once, keeps the retry when it cannot be queued, and reports that", async () => {
    failed(ID);
    let refuse = true;
    const { d, logged } = deps();
    d.scheduler.submit = () => {
      if (refuse) throw new Error("disk full");
      return "x";
    };
    const sweep = startDependencySweep(d, 3_600_000);
    await sweep.kick();
    expect(logged.join("\n")).toContain("could not be queued (disk full)");
    refuse = false;
    await sweep.kick();
    await sweep.kick();
    sweep.stop();
    expect(logged.filter((l) => l.includes("go on once"))).toEqual(["run container service: 1 failed run(s) go on once"]);
  });

  it("queues the retry again when the first did not start, after a growing wait, at most 4 times", async () => {
    failed(ID);
    let t = 0;
    const { d, submitted, logged } = deps({ now: () => t });
    const at = async (minutes: number) => {
      t = minutes * 60_000;
      return resumeDependencyFailed(d);
    };
    // the run file does not change and no job is left: the retry did not start
    expect(await at(0)).toEqual([ID]);
    expect(await at(4)).toEqual([]);
    expect(await at(5)).toEqual([ID]);
    expect(logged.join("\n")).toContain("try 2 of 4");
    expect(await at(6)).toEqual([]);
    expect(await at(20)).toEqual([ID]);
    expect(await at(65)).toEqual([ID]);
    expect(await at(1000)).toEqual([]);
    expect(submitted).toHaveLength(4);
  });

  it("does not queue it again while the job waits or runs, or once the retry is recorded", async () => {
    failed(ID);
    let t = 0;
    const busy = { queued: false, active: false };
    const { d, submitted } = deps({ now: () => t });
    d.scheduler = { ...d.scheduler, isQueued: () => busy.queued, isActive: () => busy.active };
    expect(await resumeDependencyFailed(d)).toEqual([ID]);
    t = 3_600_000;
    busy.queued = true;
    expect(await resumeDependencyFailed(d)).toEqual([]);
    Object.assign(busy, { queued: false, active: true });
    expect(await resumeDependencyFailed(d)).toEqual([]);
    busy.active = false;
    failed(ID, { dependencyRetriedAt: "2026-10-07T11:00:00Z" });
    expect(await resumeDependencyFailed(d)).toEqual([]);
    expect(submitted).toHaveLength(1);
  });

  it("starts the count again after the run left the failed state, also when no try was left", async () => {
    failed(ID);
    let t = 0;
    const { d, submitted } = deps({ now: () => t });
    for (let i = 0; i < 6; i++, t += 7_200_000) await resumeDependencyFailed(d);
    expect(submitted).toHaveLength(4);
    failed(ID, { status: "succeeded", reason: undefined });
    await resumeDependencyFailed(d);
    failed(ID);
    expect(await resumeDependencyFailed(d)).toEqual([ID]);
  });

  it("queues nothing when it is off, or stopped while the service is asked", async () => {
    failed(ID);
    const off = deps({ off: () => true });
    const a = startDependencySweep(off.d, 3_600_000);
    await a.kick();
    a.stop();
    let answer: (up: boolean) => void = () => {};
    const late = deps({ containersUp: () => new Promise<boolean>((r) => (answer = r)) });
    const b = startDependencySweep(late.d, 3_600_000);
    const looking = b.kick();
    b.stop();
    answer(true);
    await looking;
    expect([...off.submitted, ...late.submitted]).toEqual([]);
  });
});
