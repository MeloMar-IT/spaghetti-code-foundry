import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelCandidates, cancelWaiting, removeTriggerLabels, takeBackStories, type ControlDeps, type ControlStore, type StoryRuns } from "../src/campaigns/control.js";
import type { Campaign } from "../src/campaigns/model.js";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { controlDeps } from "../src/server/api-campaign-control.js";
import type { ApiContext } from "../src/server/server.js";

// #1887: stop and take-back cancel a queued resume of a failed run, and runs that wait or join the queue while the cleanup runs.
// A real Scheduler (concurrency 0, so nothing starts) behind `controlDeps`; the GitHub store is an in-memory fake.

const ADMIN = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };

let dir: string;
let sch: Scheduler;
const runsDir = (): string => join(dir, "runs");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "campaigns-live-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mk = (): Scheduler => new Scheduler({ runsDir: runsDir(), config: () => ({ ...ConfigSchema.parse({ protected_branches: ["main"] }), concurrency: 0 }), claudeBin: "unused" });

function plant(id: string, status: RunSummary["status"], repo: string, issue: number): void {
  const runDir = join(runsDir(), id);
  mkdirSync(runDir, { recursive: true });
  const s: RunSummary = {
    runId: id, flow: "issue-deliver", task: "t", vars: { github_repo: repo, issue: String(issue) }, repo: "/x", status, runDir,
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [],
    flowDef: { name: "issue-deliver", steps: [] }, state: { next: "send_back", steps: {}, visits: {} },
  } as unknown as RunSummary; // only the fields the scheduler reads are set
  saveRun(s);
}

/** The context `controlDeps` reads: the scheduler, the watchers and the call timeout. */
function ctxOf(s: Scheduler): ApiContext {
  const config = ConfigSchema.parse({});
  return { scheduler: s, config: () => config, opts: {} } as unknown as ApiContext; // only these three members are read by controlDeps/startDeps
}

type Hook = (name: string, issue: number) => void;
function fakeStore(hooks: { close?: Hook; setLabels?: Hook }): ControlStore {
  const none = async (): Promise<never> => {
    throw new Error("not used");
  };
  return {
    get: async (n) => ({ number: n, state: "open", title: "t", body: "", html_url: "https://example.invalid/i", created_at: "2026-01-01T00:00:00Z", labels: [] }),
    close: async (n) => {
      await Promise.resolve();
      hooks.close?.("", n);
      return { number: n, state: "closed", title: "t", body: "", html_url: "https://example.invalid/i", created_at: "2026-01-01T00:00:00Z", labels: [] };
    },
    setLabels: async (n) => {
      await Promise.resolve();
      hooks.setLabels?.("", n);
    },
    upsertStatusComment: async () => ({ changed: true, created: true, removed: 0, left: 0 }),
    changeState: async () => "gone",
    closeChange: none,
    listAll: none,
    create: none,
    commitCreated: none,
  };
}

const campaign = (): Campaign =>
  ({
    id: "c1", owner: ADMIN.id, state: "taken_back",
    repos: [
      { repoId: "p1", name: "acme/r1", filing: "filed", issue: 10 },
      { repoId: "p2", name: "acme/r2", filing: "filed", issue: 11 },
    ],
  }) as unknown as Campaign; // only the fields control.ts reads

function depsWith(s: Scheduler, hooks: { close?: Hook; setLabels?: Hook }): ControlDeps {
  const base = controlDeps(ctxOf(s), ADMIN);
  const label = "build-it";
  const watchers = ["acme/r1", "acme/r2"].map((r) => ({ ...ConfigSchema.parse({ watchers: [{ id: "w", github_repo: "acme/app", every: "24h" }] }).watchers[0]!, github_repo: r, label }));
  return { ...base, filing: { ...base.filing, watchers, asOwner: (_o, _n, fn) => fn(), stillOwned: () => true }, store: () => fakeStore(hooks) };
}

describe("a queued resume of a failed or interrupted run", () => {
  it("is queued for the control, and cancelling drops the job and keeps the saved status", () => {
    plant("f1", "failed", "acme/r1", 10);
    sch = mk();
    sch.submit({ kind: "resume", runId: "f1" });
    const deps = controlDeps(ctxOf(sch), ADMIN);
    expect(deps.runStatus("f1")).toEqual({ status: "queued", active: false });
    expect(deps.runs("acme/r1", 10)).toMatchObject({ cancel: ["f1"] });
    expect(cancelWaiting(["f1"], deps)).toEqual(["f1"]);
    expect(sch.isQueued("f1")).toBe(false);
    expect(sch.get("f1")?.status).toBe("failed");
  });

  it("holds for an interrupted run (saved as running, no driver)", () => {
    plant("i1", "running", "acme/r1", 10);
    sch = mk();
    sch.submit({ kind: "resume", runId: "i1" });
    const deps = controlDeps(ctxOf(sch), ADMIN);
    expect(deps.runStatus("i1")).toEqual({ status: "queued", active: false });
    expect(cancelWaiting(["i1"], deps)).toEqual(["i1"]);
    expect(sch.isQueued("i1")).toBe(false);
  });

  it("is not touched when nothing is queued", () => {
    plant("f2", "failed", "acme/r1", 10);
    sch = mk();
    const deps = controlDeps(ctxOf(sch), ADMIN);
    expect(deps.runStatus("f2")).toEqual({ status: "failed", active: false });
    expect(cancelWaiting(["f2"], deps)).toEqual([]);
    expect(sch.get("f2")?.status).toBe("failed");
  });
});

describe("changes while the remote calls run", () => {
  it("take-back cancels resumes queued during a story's close, for that story and a later one", async () => {
    plant("l1", "failed", "acme/r1", 10);
    plant("l2", "failed", "acme/r2", 11);
    sch = mk();
    const deps = depsWith(sch, {
      close: (_n, issue) => {
        if (issue !== 10) return;
        sch.submit({ kind: "resume", runId: "l1" });
        sch.submit({ kind: "resume", runId: "l2" });
      },
    });
    const out = await takeBackStories(campaign(), deps);
    expect(out.stories.map((s) => [s.name, s.story, s.cancelled])).toEqual([
      ["acme/r1", "closed", ["l1"]],
      ["acme/r2", "closed", ["l2"]],
    ]);
    expect(sch.isQueued("l1")).toBe(false);
    expect(sch.isQueued("l2")).toBe(false);
  });

  it("take-back cancels a run that began to wait (no queue entry) during a remote call", async () => {
    plant("w1", "failed", "acme/r2", 11);
    sch = mk();
    const deps = depsWith(sch, { close: (_n, issue) => { if (issue === 10) plant("w1", "waiting", "acme/r2", 11); } });
    const out = await takeBackStories(campaign(), deps);
    expect(out.stories[1]).toMatchObject({ name: "acme/r2", story: "closed", cancelled: ["w1"] });
    expect(sch.get("w1")?.status).toBe("cancelled");
  });

  it("stop cancels a run queued for the second story during the first story's label call, and removes its label", async () => {
    sch = mk();
    const flow = parseFlow("name: t\nsteps:\n  - {id: a, type: shell, run: x}\n");
    let queued: string | undefined;
    const deps = depsWith(sch, {
      setLabels: (_n, issue) => {
        if (issue === 10) queued = sch.submit({ kind: "run", flow, task: "t", repo: dir, vars: { github_repo: "acme/r2", issue: "11" } });
      },
    });
    const out = await removeTriggerLabels(campaign(), deps);
    expect(queued).toBeDefined();
    expect(out[1]).toMatchObject({ name: "acme/r2", label: "removed", cancelled: [queued] });
    expect(sch.isQueued(queued ?? "")).toBe(false);
  });

  it("a failed fresh read leaves the story to the sweep: the earlier list is cancelled, the result is failed", async () => {
    plant("e1", "waiting", "acme/r1", 10);
    sch = mk();
    const base = depsWith(sch, {});
    const deps: ControlDeps = { ...base, liveRuns: () => ({ unavailable: "no" }) };
    const out = await takeBackStories({ ...campaign(), repos: [campaign().repos[0]!] }, deps);
    expect(out.stories[0]).toMatchObject({ story: "failed", cancelled: ["e1"] });
    // the next pass has a working read and goes through
    const again = await takeBackStories({ ...campaign(), repos: [campaign().repos[0]!] }, base);
    expect(again.stories[0]).toMatchObject({ story: "closed" });
  });
});

describe("cancelCandidates", () => {
  const runs = (cancel: string[]): StoryRuns => ({ started: true, cancel, running: [], pullRequests: [] });
  const dep = (over: Partial<ControlDeps>): ControlDeps => ({ filing: { watchers: [], asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1 }, runs: () => runs(["z"]), cancel: () => true, runStatus: () => undefined, ...over });

  it("falls back to the earlier list, and says it is not complete", () => {
    expect(cancelCandidates(dep({ liveRuns: () => ({ unavailable: "no" }) }), "a/b", 1, runs(["b"]))).toEqual({ ids: ["b"], complete: false, started: true });
    expect(cancelCandidates(dep({ liveRuns: () => { throw new Error("boom"); } }), "a/b", 1, runs(["b"]))).toEqual({ ids: ["b"], complete: false, started: true });
  });

  it("merges and sorts new ids; uses runs without liveRuns", () => {
    expect(cancelCandidates(dep({ liveRuns: () => runs(["a", "b"]) }), "a/b", 1, runs(["b"]))).toEqual({ ids: ["a", "b"], complete: true, started: true });
    expect(cancelCandidates(dep({}), "a/b", 1, runs(["b"]))).toEqual({ ids: ["b", "z"], complete: true, started: true });
  });

  it("reports a story that started in the fresh read, even when the first read had none", () => {
    const fresh = { started: true, cancel: [], running: [], pullRequests: [] };
    expect(cancelCandidates(dep({ liveRuns: () => fresh }), "a/b", 1, { started: false, cancel: [], running: [], pullRequests: [] })).toMatchObject({ started: true });
  });

  it("never cancels an active run, even when the fresh list has it", () => {
    const d = dep({ liveRuns: () => runs(["act", "idle"]), runStatus: (id) => ({ status: id === "act" ? "running" : "waiting", active: id === "act" }) });
    expect(cancelWaiting(cancelCandidates(d, "a/b", 1, runs([])).ids, d)).toEqual(["idle"]);
  });

  it("stop leaves a story alone when a waiting run appears during an earlier story's label call (#1887)", async () => {
    sch = mk();
    let planted = false;
    const deps = depsWith(sch, {
      setLabels: (_n, issue) => {
        if (issue !== 10 || planted) return;
        planted = true;
        plant("late", "waiting", "acme/r2", 11);
      },
    });
    const out = await removeTriggerLabels(campaign(), deps);
    expect(out[1]).toMatchObject({ name: "acme/r2", label: "started", cancelled: [] });
    expect(sch.get("late")?.status).toBe("waiting");
  });
});
