import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { collectNext, nextFor } from "../src/server/next.js";
import { REPO, ago, cfg, issuesWatcher, run, scenarioCtx, track, hold, type World } from "./helpers/scenarios.js";
import { nextStep } from "../src/next-step.js";
import type { ApiContext } from "../src/server/server.js";

// A queued new run has no run folder yet (#2181): it still supersedes the failed run of the same work.

const issueVars = (n: string) => ({ github_repo: REPO, issue: n });
const failed = (over: Record<string, unknown> = {}) => run("r1", { vars: issueVars("7"), ...over });
const kindOf = (w: Partial<World> & Pick<World, "runs">, r = w.runs[w.runs.length - 1]!) =>
  nextFor(scenarioCtx({ config: cfg([issuesWatcher]), tracked: [], ...w }))(r).kind;

describe("a queued new run supersedes the failed run of its work", () => {
  const job = { runId: "q1", githubRepo: REPO, issue: "7" };

  it("failed run: superseded with the job, failed again without it", () => {
    const f = failed();
    expect(kindOf({ runs: [f], pendingJobs: [job] })).toBe("superseded");
    expect(kindOf({ runs: [f] })).toBe("failed");
  });

  it("stopped run: superseded", () => {
    const s = failed({ status: "stopped", reason: "stopped by the user" });
    expect(kindOf({ runs: [s], pendingJobs: [job] })).toBe("superseded");
  });

  it("a stopped run with a watcher hold is still superseded", () => {
    const c = cfg([issuesWatcher]);
    const s = failed({ status: "stopped", reason: "stopped by the user" });
    const h = hold(nextStep("held_unknown", { repo: REPO, issue: 7, runId: "r1" }, {}));
    const w: World = { config: c, runs: [s], tracked: [track(c, [h], [{ issue: 7, title: "S", runId: "r1" }])], pendingJobs: [job] };
    expect(nextFor(scenarioCtx(w))(s).kind).toBe("superseded");
  });

  it("a job that waits behind another job is enough", () => {
    expect(kindOf({ runs: [failed()], pendingJobs: [{ ...job, waitingFor: "q0" }] })).toBe("superseded");
  });

  it("a job of another issue, another repository or a resume job does not supersede", () => {
    const f = failed();
    expect(kindOf({ runs: [f], pendingJobs: [{ ...job, issue: "8" }] })).toBe("failed");
    expect(kindOf({ runs: [f], pendingJobs: [{ ...job, githubRepo: "acme/other" }] })).toBe("failed");
    expect(kindOf({ runs: [f], pendingJobs: [{ runId: "q1", kind: "resume" }] })).toBe("failed");
  });

  it("a job older than the stopped run does not supersede it", () => {
    // (a failed run is superseded by any waiting job of its story since #2143; the time check holds for the other statuses)
    const s = failed({ status: "stopped", reason: "stopped by the user" });
    expect(kindOf({ runs: [s], pendingJobs: [{ ...job, enqueuedAt: ago(3) }] })).toBe("stopped");
  });

  it("pull request and CI work match by their own identifiers", () => {
    const pr = run("r1", { vars: { github_repo: REPO, pr: "9" } });
    expect(kindOf({ runs: [pr], pendingJobs: [{ runId: "q1", githubRepo: REPO, pr: "9" }] })).toBe("superseded");
    expect(kindOf({ runs: [pr], pendingJobs: [{ runId: "q1", githubRepo: REPO, pr: "10" }] })).toBe("failed");
    const ci = run("r1", { vars: { github_repo: REPO, ci_run: "55" } });
    expect(kindOf({ runs: [ci], pendingJobs: [{ runId: "q1", githubRepo: REPO, ciRun: "55" }] })).toBe("superseded");
  });

  it("a newer run folder still supersedes (existing rule)", () => {
    const newer = run("r2", { vars: issueVars("7"), status: "interrupted", startedAt: ago(0.01), finishedAt: undefined });
    const f = failed();
    expect(kindOf({ runs: [newer, f] }, f)).toBe("superseded");
  });

  it("the failed run's own queued resume does not supersede it", () => {
    expect(kindOf({ runs: [failed()], pending: ["r1"] })).not.toBe("superseded");
  });
});

describe("watcher holds of a superseded run through collectNext (#2181)", () => {
  const c = cfg([issuesWatcher]);
  const stopped = () => failed({ status: "stopped", reason: "stopped by the user" });
  const world = (pendingJobs: World["pendingJobs"]): World => {
    const h = hold(nextStep("held_unknown", { repo: REPO, issue: 7, runId: "r1" }, {}));
    return { config: c, runs: [stopped()], tracked: [track(c, [h], [{ issue: 7, title: "S", runId: "r1" }])], pendingJobs };
  };
  const issueKind = (w: World) => collectNext(scenarioCtx(w), w.runs).issues.find((i) => i.key === `${REPO}#7`)?.next.kind;

  it("the hold of a stopped run is dropped while its queued replacement waits", () => {
    expect(issueKind(world([{ runId: "q1", githubRepo: REPO, issue: "7" }]))).toBe("superseded");
  });

  it("the hold comes back when the queued replacement is gone (cancelled)", () => {
    expect(issueKind(world([]))).toBe("held_unknown");
  });
});

describe("with the real scheduler", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "queued-supersedes-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const FLOW = "name: lock\nworkspace: empty\none_per_repo: true\nsteps:\n  - {id: a, type: shell, run: \"true\"}\n";

  it("survives a restart and comes back when the job is cancelled", () => {
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const runsDir = join(tmp, "runs");
    const queueFile = join(tmp, "queue.json");
    const config = () => ({ ...ConfigSchema.parse({}), concurrency: 0 });
    const flow = parseFlow(FLOW);
    const a = new Scheduler({ runsDir, queueFile, config });
    a.submit({ kind: "run", flow, task: "t", repo, vars: issueVars("6") });
    const id = a.submit({ kind: "run", flow, task: "t", repo, vars: issueVars("7") });
    expect(a.isQueued(id)).toBe(true);

    const b = new Scheduler({ runsDir, queueFile, config });
    const mine = b.queue().pending.find((p) => p.runId === id);
    expect(mine?.githubRepo).toBe(REPO);
    expect(mine?.issue).toBe("7");

    const f = failed();
    const ctx = (): ApiContext => {
      const c = scenarioCtx({ config: cfg([issuesWatcher]), runs: [f], tracked: [] });
      return { ...c, scheduler: { ...c.scheduler, queue: () => b.queue() } } as unknown as ApiContext;
    };
    expect(nextFor(ctx())(f).kind).toBe("superseded");
    b.cancel(id);
    expect(nextFor(ctx())(f).kind).toBe("failed");
  });
});
