// The watch after a deploy (#1793): src/environments/watch.ts, watch-round.ts, watch-store.ts, watch-monitor.ts.
// Unit tests with a temporary data folder, a fake clock (the `now` of each tick), a fake GitHub, a fake probe and the real stores.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { withAuthLock } from "../src/auth/store.js";
import type { DeployGitHub } from "../src/environments/deploy-github.js";
import { readRepos, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import { WORKFLOW_INTERRUPTED } from "../src/environments/smoke.js";
import { environmentChecksPath, saveCheckLocked, type CheckRecord } from "../src/environments/smoke-store.js";
import { dismissRollback } from "../src/environments/rollback.js";
import { pathVerdict, roundVerdict, WATCH_RUN_TOO_LONG } from "../src/environments/watch-round.js";
import { rollbackProposed, rollbackTurns } from "../src/environments/watch-monitor.js";
import { entryOf, readWatches, rollbackViews, updateEntry, watchPath, type Entry } from "../src/environments/watch-store.js";
import { ROUND_MS, watchDeploys, watchMinutes, withBad, type WatchOptions, type WatchSettings } from "../src/environments/watch.js";
import type { DetectorInput } from "../src/monitor/detectors.js";

// the watch asks the repository registry only for the turn link and the default settings; the tests name both
vi.mock("../src/auth/repos.js", async (orig) => ({ ...(await orig<typeof import("../src/auth/repos.js")>()), repoIdsOf: () => ["repo-id-1"] }));

const REPO = "acme/app";
const ENV = "staging";
const USER = randomUUID();
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const START = Date.parse("2030-01-01T00:00:00Z");
const ADDRESS = "https://app.example.invalid/";
const MIN = 60_000;

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "deploy-watch-")));
  process.env.FACTORY_HOME = home;
  state.dispatches.length = 0;
  state.status.clear();
  state.outcome.clear();
  state.seq = 100;
  state.probed.length = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const state = {
  dispatches: [] as { repo: string; workflow: string; ref: string; input: string }[],
  /** The result of each run id: a GitHub `conclusion`, or "running". */
  outcome: new Map<number, string>(),
  status: new Map<string, number>(),
  probed: [] as string[],
  seq: 100,
};

const github = (): DeployGitHub => ({
  branchCommit: () => Promise.reject(new Error("not used")),
  contains: () => Promise.reject(new Error("not used")),
  listRuns: () => Promise.reject(new Error("not used")),
  dispatch: (repo, workflow, body) => {
    state.dispatches.push({ repo, workflow, ref: body.ref, input: body.inputs.ref });
    return Promise.resolve({ runId: ++state.seq });
  },
  run: (_repo, id) => {
    const o = state.outcome.get(id) ?? "success";
    return Promise.resolve(o === "running" ? { id, status: "in_progress" } : { id, status: "completed", conclusion: o });
  },
});
const probe: NonNullable<WatchOptions["probe"]> = (url) => {
  state.probed.push(url.pathname);
  return Promise.resolve({ result: { kind: "status", status: state.status.get(url.pathname) ?? 200 } });
};
const WORKFLOW: WatchSettings = { state: "set", paths: ["/health"], workflow: "smoke.yml", minutes: 30 };
const PATHS_ONLY: WatchSettings = { state: "set", paths: ["/health"], minutes: 30 };

const logs: string[] = [];
function tick(min: number, o: WatchOptions = {}, settings: WatchSettings = WORKFLOW) {
  return watchDeploys(new Date(START + min * MIN), {
    settings: () => settings, github, token: () => Promise.resolve({ state: "stored", value: "placeholder-not-a-token" }), probe, paused: () => false,
    log: (m) => logs.push(m), ...o,
  });
}

const iso = (min: number): string => new Date(START + min * MIN).toISOString();
/** A succeeded deploy that is the environment's latest, and its check (settled, with an address). */
function deploy(commit: string, min: number, over: { state?: CheckRecord["state"]; address?: string } = {}): { id: string } {
  const id = randomUUID();
  const d: DeployRecord = { id, environment: ENV, githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit, by: USER, startedAt: iso(min), state: "succeeded" };
  const check: CheckRecord = {
    id: randomUUID(), source: "deploy", sourceId: id, environment: ENV, githubEnvironment: "Staging", commit, by: USER, createdAt: iso(min), checkedAt: iso(min),
    state: over.state ?? "passed", address: over.address ?? ADDRESS, paths: [], skipped: 0,
  };
  withAuthLock(() => {
    saveRecord(readRepos(), REPO, d);
    saveCheckLocked(REPO, ENV, check);
  });
  return { id };
}
const entry = (): Entry => {
  const e = entryOf(readWatches(), REPO, ENV);
  if (!e || e === "unreadable") throw new Error("no entry");
  return e;
};
const smokeLines = (): { detail: string; result: string }[] =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"smoke-start"')).map((l) => JSON.parse(l) as { detail: string; result: string }) : [];
const opOf = (detail: string): string => /op ([0-9a-f-]{36})/.exec(detail)?.[1] ?? "";

describe("a watch with a smoke workflow", () => {
  it("dispatches a fresh run in every round and proposes a rollback after two failed runs in a row", async () => {
    const a = deploy(A, -60);
    const b = deploy(B, 0);
    state.outcome.set(101, "failure");
    state.outcome.set(102, "failure");
    expect(await tick(5)).toEqual([]);
    expect(state.dispatches).toEqual([{ repo: REPO, workflow: "smoke.yml", ref: "main", input: B }]);
    expect(entry().watch?.current?.workflow?.state).toBe("queued");
    expect(await tick(5.5)).toEqual([]);
    // round 0 is the deploy's own passed check; round 1 is the failed run
    expect(entry().watch).toMatchObject({ fails: 1, rounds: [{ state: "passed" }, { state: "failed", failing: "smoke.yml" }] });
    expect(await tick(6)).toEqual([]); // not closer than 4.5 minutes
    expect(state.dispatches).toHaveLength(1);
    await tick(10);
    const answer = await tick(10.5);
    expect(state.dispatches).toHaveLength(2);
    expect(state.dispatches.every((d) => d.input === B)).toBe(true);
    expect(answer).toMatchObject([{ repo: REPO, environment: ENV, failing: "smoke.yml", from: { deployId: b.id, commit: B }, to: { deployId: a.id, commit: A } }]);
    const lines = smokeLines();
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => opOf(l.detail))).size).toBe(2);
    expect(lines[0]?.detail).toContain("watch round after deploy");
    expect(rollbackViews(REPO)).toMatchObject([{ environment: ENV, deploymentId: a.id, from: B, to: A, failing: "smoke.yml" }]);
  });

  it("ends the proposal when a round passes, and the count starts again", async () => {
    deploy(A, -60);
    deploy(B, 0);
    state.outcome.set(101, "failure");
    state.outcome.set(102, "failure");
    for (const m of [5, 5.5, 10, 10.5]) await tick(m);
    expect(entry().watch?.proposal?.state).toBe("open");
    await tick(15);
    expect(await tick(15.5)).toEqual([]);
    expect(entry().watch).toMatchObject({ fails: 0, proposal: { state: "ended", end: "passed" } });
  });

  it("does not propose after one failed round", async () => {
    deploy(A, -60);
    deploy(B, 0);
    state.outcome.set(101, "failure");
    for (const m of [5, 5.5, 10, 10.5]) await tick(m);
    expect(entry().watch).toMatchObject({ fails: 0 });
    expect(entry().watch?.proposal).toBeUndefined();
  });

  it("never dispatches again a round that a crash cut off after `starting` was saved", async () => {
    deploy(A, -60);
    deploy(B, 0);
    await tick(5);
    // the lease has expired and the workflow was only `starting`: the process died before the answer was saved
    updateEntry(REPO, ENV, (e) => {
      const w = e?.watch;
      const c = w?.current;
      if (!e || !w || !c?.workflow) return "skip";
      const { runId: _id, ...wf } = c.workflow;
      return { ...e, watch: { ...w, current: { ...c, lease: { id: randomUUID(), until: iso(5) }, workflow: { ...wf, state: "starting" } } } };
    });
    const before = smokeLines().length;
    await tick(6);
    expect(state.dispatches).toHaveLength(1);
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "unknown", workflow: { state: "unknown" } });
    expect(entry().watch?.current).toBeUndefined();
    const lines = smokeLines();
    expect(lines).toHaveLength(before); // the line of that round is there already: the replay does not write a second one
  });

  it("writes the audit line of a crashed start once, with the interrupted reason", async () => {
    deploy(A, -60);
    const b = deploy(B, 0);
    const roundId = randomUUID();
    updateEntry(REPO, ENV, () => ({
      goods: [], bad: [],
      watch: {
        deployId: b.id, environment: ENV, githubEnvironment: "Staging", commit: B, ref: "main", by: USER,
        since: iso(0), until: iso(30), address: ADDRESS, rounds: [], fails: 0,
        current: { id: roundId, at: iso(5), servicedAt: iso(5), lease: { id: randomUUID(), until: iso(6) }, workflow: { file: "smoke.yml", state: "starting", startedAt: iso(5) } },
      },
    }));
    await tick(7);
    await tick(7.5);
    const lines = smokeLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "failed" });
    expect(lines[0]?.detail).toContain(WORKFLOW_INTERRUPTED);
    expect(opOf(lines[0]?.detail ?? "")).toBe(roundId);
    expect(state.dispatches).toEqual([]);
  });

  it("leaves a round alone while its lease is live", async () => {
    deploy(A, -60);
    deploy(B, 0);
    await tick(5);
    updateEntry(REPO, ENV, (e) => {
      const w = e?.watch;
      const c = w?.current;
      if (!e || !w || !c) return "skip";
      return { ...e, watch: { ...w, current: { ...c, lease: { id: randomUUID(), until: iso(60) } } } };
    });
    await tick(6);
    expect(entry().watch?.current?.workflow?.state).toBe("queued");
    // only round 0 (the deploy's check) is settled
    expect(entry().watch?.rounds).toHaveLength(1);
  });

  it("dispatches once when two ticks overlap", async () => {
    deploy(A, -60);
    deploy(B, 0);
    await Promise.all([tick(5), tick(5)]);
    expect(state.dispatches).toHaveLength(1);
    expect(smokeLines()).toHaveLength(1);
  });

  it("does not write an owed audit line a second time", async () => {
    deploy(A, -60);
    deploy(B, 0);
    await tick(5);
    updateEntry(REPO, ENV, (e) => {
      const w = e?.watch;
      const c = w?.current;
      if (!e || !w || !c) return "skip";
      return { ...e, watch: { ...w, current: { ...c, auditOwed: { result: "ok" } } } };
    });
    await tick(5.2);
    expect(smokeLines()).toHaveLength(1);
    expect(entry().watch?.current?.auditOwed).toBeUndefined();
  });

  it("sends nothing when the start of the dispatch cannot be saved", async () => {
    deploy(A, -60);
    deploy(B, 0);
    let bytes = "";
    const breaking: WatchOptions["probe"] = (url) => {
      // the entry becomes one this version cannot read, between the checks and the save
      writeFileSync(watchPath(), JSON.stringify({ version: 1, repos: { [REPO]: { [ENV]: { surprise: true } } } }));
      bytes = readFileSync(watchPath(), "utf8");
      return probe(url, 1000);
    };
    await tick(5, { probe: breaking });
    expect(state.dispatches).toEqual([]);
    expect(readFileSync(watchPath(), "utf8")).toBe(bytes);
  });

  it("holds the dispatch while the import is paused", async () => {
    deploy(A, -60);
    deploy(B, 0);
    await tick(5, { paused: () => true });
    expect(state.dispatches).toEqual([]);
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "unknown", workflow: { state: "unknown" } });
  });

  it("sends nothing after the monitor stopped", async () => {
    deploy(A, -60);
    deploy(B, 0);
    const ctl = new AbortController();
    const stopping: WatchOptions["probe"] = (url, ms) => {
      ctl.abort();
      return probe(url, ms);
    };
    await tick(5, { probe: stopping, signal: ctl.signal });
    expect(state.dispatches).toEqual([]);
    expect(smokeLines()).toEqual([]);
  });

  it("stops following a run after 30 minutes", async () => {
    deploy(A, -60);
    deploy(B, 0);
    state.outcome.set(101, "running");
    await tick(5);
    await tick(10);
    expect(entry().watch?.current?.workflow?.state).toBe("running");
    await tick(36);
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "unknown", workflow: { state: "unknown" } });
    expect(WATCH_RUN_TOO_LONG).toContain("30 minutes");
  });

  it("gives every environment its round, least recently serviced first, with more than ten open rounds", async () => {
    const envs = Array.from({ length: 12 }, (_, i) => `env${i}`);
    for (const env of envs) {
      const id = randomUUID();
      const d: DeployRecord = { id, environment: env, githubEnvironment: env, workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: B, by: USER, startedAt: iso(0), state: "succeeded" };
      const c: CheckRecord = { id: randomUUID(), source: "deploy", sourceId: id, environment: env, githubEnvironment: env, commit: B, by: USER, createdAt: iso(0), checkedAt: iso(0), state: "passed", address: ADDRESS, paths: [], skipped: 0 };
      withAuthLock(() => {
        saveRecord(readRepos(), REPO, d);
        saveCheckLocked(REPO, env, c);
      });
    }
    await tick(5);
    expect(state.dispatches).toHaveLength(10);
    await tick(5.5);
    await tick(6);
    expect(state.dispatches).toHaveLength(12);
    // every environment got its round (its run was followed to the end)
    // round 0 and the round of this tick
    const served = envs.filter((env) => {
      const e = entryOf(readWatches(), REPO, env);
      return e !== undefined && e !== "unreadable" && e.watch?.rounds.length === 2;
    });
    expect(served).toHaveLength(12);
  });
});

describe("a watch without a smoke workflow", () => {
  it("proposes a rollback after two failed rounds, and dispatches nothing", async () => {
    const a = deploy(A, -60);
    deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    expect(await tick(10, {}, PATHS_ONLY)).toMatchObject([{ failing: "/health", to: { deployId: a.id } }]);
    expect(state.dispatches).toEqual([]);
    expect(smokeLines()).toEqual([]);
  });

  it("keeps the target when the check record of the earlier deploy is gone", async () => {
    const a = deploy(A, -60);
    deploy(B, 0);
    await tick(1, {}, PATHS_ONLY); // the good deploys are saved now
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: {} }));
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    expect(await tick(10, {}, PATHS_ONLY)).toMatchObject([{ to: { deployId: a.id, commit: A } }]);
  });

  it("proposes nothing, and says so, when there is no earlier good deploy", async () => {
    deploy(B, 0);
    state.status.set("/health", 500);
    logs.length = 0;
    await tick(5, {}, PATHS_ONLY);
    expect(await tick(10, {}, PATHS_ONLY)).toEqual([]);
    expect(logs.join("\n")).toContain("no earlier deploy to roll back to");
  });

  it("counts a failed path that a later request cut off at the limit as failed, and a cut alone as unknown", () => {
    const ok = { path: "/", url: "https://x.invalid/", status: 200, ms: 1 };
    expect(pathVerdict([{ ...ok, status: 500 }], 3, true)).toEqual({ state: "failed", failing: "/" });
    expect(pathVerdict([ok, { path: "/b", url: "https://x.invalid/b", ms: 1, error: "failed" }], 3, true)).toEqual({ state: "failed", failing: "/b" });
    expect(pathVerdict([ok], 3, true)).toEqual({ state: "unknown" });
    expect(pathVerdict([ok], 1, false)).toEqual({ state: "passed" });
    expect(pathVerdict([{ ...ok, path: "/p?token=x#f", status: 404 }], 1, false).failing).toBe("/p");
  });

  it("judges a round by its first rule", () => {
    const file = "smoke.yml";
    expect(roundVerdict({ state: "failed", failing: "/x" }, { file, state: "succeeded" })).toEqual({ state: "failed", failing: "/x" });
    expect(roundVerdict({ state: "passed" }, { file, state: "failed" })).toEqual({ state: "failed", failing: file });
    expect(roundVerdict({ state: "passed" }, { file, state: "running" })).toEqual({ state: "open" });
    expect(roundVerdict({ state: "passed" }, { file, state: "unknown" })).toEqual({ state: "unknown" });
    expect(roundVerdict({ state: "unknown" }, undefined)).toEqual({ state: "unknown" });
    expect(roundVerdict({ state: "passed" }, { file, state: "succeeded" })).toEqual({ state: "passed" });
  });

  it("answers unknown for a path check that the tick limit cut off, and never counts it as failed", async () => {
    deploy(A, -60);
    deploy(B, 0);
    const stalls: WatchOptions["probe"] = (url, _ms, signal) =>
      new Promise((resolve) => {
        state.probed.push(url.pathname);
        signal?.addEventListener("abort", () => resolve({ result: { kind: "timeout" } }), { once: true });
      });
    await tick(5, { probe: stalls, limitMs: 20 }, PATHS_ONLY);
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "unknown" });
    expect(entry().watch?.fails).toBe(0);
  });

  it("does not request a stored address that the address policy refuses", async () => {
    deploy(A, -60);
    deploy(B, 0, { address: "http://10.0.0.1/" });
    await tick(5, {}, PATHS_ONLY);
    expect(state.probed).toEqual([]);
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "unknown" });
  });
});

describe("the window and the end of a proposal", () => {
  it("clamps the minutes", () => {
    expect(watchMinutes(1)).toBe(5);
    expect(watchMinutes(1000)).toBe(240);
    expect(watchMinutes(undefined)).toBe(30);
    expect(watchMinutes(45)).toBe(45);
  });

  it("makes one round about every 5 minutes, and one round after the window", async () => {
    deploy(B, 0);
    const short: WatchSettings = { state: "set", paths: ["/health"], minutes: 5 };
    // round 0 (the check) and round 1 at minute 5
    await tick(5, {}, short);
    await tick(6, {}, short);
    expect(entry().watch?.rounds).toHaveLength(2);
    await tick(12, {}, short);
    expect(entry().watch?.rounds).toHaveLength(2);
    expect(ROUND_MS).toBe(300_000);
  });

  it("goes on every 5 minutes for the whole window, and one grace round after it", async () => {
    deploy(B, 0);
    const long: WatchSettings = { state: "set", paths: ["/health"], minutes: 30 };
    for (const m of [5, 10, 15, 20, 25, 30, 35, 40]) await tick(m, {}, long);
    // round 0, then rounds at 5, 10, ..., 35 (35 is the grace round after minute 30); nothing at 40
    expect(entry().watch?.rounds).toHaveLength(8);
  });

  it("a five-minute watch proposes a rollback at the normal cadence with the monitor's jitter", async () => {
    deploy(A, -60);
    const b = deploy(B, 0);
    state.status.set("/health", 500);
    const five: WatchSettings = { state: "set", paths: ["/health"], minutes: 5 };
    // the monitor checks a little late each time: round 1 at 5.2 min, the grace round at 10.4 min
    await tick(5.2, {}, five);
    expect(entry().watch).toMatchObject({ fails: 1 });
    const answer = await tick(10.4, {}, five);
    expect(answer).toMatchObject([{ from: { deployId: b.id }, failing: "/health" }]);
    expect(entry().watch?.rounds.map((r) => r.state)).toEqual(["passed", "failed", "failed"]);
  });

  it("restarts with a newer deploy already there: the interrupted start is written once and never sent", async () => {
    deploy(A, -60);
    const b = deploy(B, 0);
    const roundId = randomUUID();
    updateEntry(REPO, ENV, () => ({
      goods: [], bad: [],
      watch: {
        deployId: b.id, environment: ENV, githubEnvironment: "Staging", commit: B, ref: "main", by: USER, since: iso(0), until: iso(30), address: ADDRESS,
        rounds: [], fails: 0,
        current: { id: roundId, at: iso(5), servicedAt: iso(5), lease: { id: randomUUID(), until: iso(6) }, workflow: { file: "smoke.yml", state: "starting", startedAt: iso(5) } },
      },
    }));
    // a newer deploy succeeded (its check passed) before the recovery ran
    deploy(C, 7);
    await tick(7.5);
    await tick(8);
    const lines = smokeLines().filter((l) => opOf(l.detail) === roundId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "failed" });
    expect(lines[0]?.detail).toContain(WORKFLOW_INTERRUPTED);
    expect(state.dispatches).toEqual([]);
  });

  it("never takes a deploy with a proposal back into the targets, even while its check is on file", async () => {
    const a = deploy(A, -60);
    const b = deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    await tick(10, {}, PATHS_ONLY);
    expect(entry().watch?.proposal?.to.deployId).toBe(a.id);
    // B's check still says passed: further ticks must not make B a target again
    await tick(11, {}, PATHS_ONLY);
    await tick(12, {}, PATHS_ONLY);
    expect(entry().goods.map((g) => g.deployId)).not.toContain(b.id);
    expect(entry().bad).toContain(b.id);
  });

  it("keeps an open proposal after a day: the watch is not dropped while it is open", async () => {
    deploy(A, -60);
    deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    await tick(10, {}, PATHS_ONLY);
    // three days later, nothing ran in between: the proposal is still answered
    expect(await tick(3 * 24 * 60, {}, PATHS_ONLY)).toHaveLength(1);
    expect(entry().watch?.proposal?.state).toBe("open");
  });

  it("a tick has one time limit for all its jobs: jobs that start after it are not run and keep no lease", async () => {
    const envs = ["env0", "env1", "env2", "env3", "env4", "env5"];
    for (const env of envs) {
      const id = randomUUID();
      const d: DeployRecord = { id, environment: env, githubEnvironment: env, workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: B, by: USER, startedAt: iso(0), state: "succeeded" };
      const c: CheckRecord = { id: randomUUID(), source: "deploy", sourceId: id, environment: env, githubEnvironment: env, commit: B, by: USER, createdAt: iso(0), checkedAt: iso(0), state: "passed", address: ADDRESS, paths: [], skipped: 0 };
      withAuthLock(() => {
        saveRecord(readRepos(), REPO, d);
        saveCheckLocked(REPO, env, c);
      });
    }
    // every request stalls until the tick's limit cuts it off
    const stalls: WatchOptions["probe"] = (url, _ms, signal) =>
      new Promise((resolve) => {
        state.probed.push(url.pathname);
        signal?.addEventListener("abort", () => resolve({ result: { kind: "timeout" } }), { once: true });
      });
    await tick(5, { probe: stalls, limitMs: 30 }, PATHS_ONLY);
    // only the first three jobs started (one request each before the cut); the other three were not run
    expect(state.probed).toHaveLength(3);
    const started = envs.filter((env) => (entryOf(readWatches(), REPO, env) as Entry).watch?.rounds.length === 2);
    const waiting = envs.filter((env) => {
      const w = (entryOf(readWatches(), REPO, env) as Entry).watch;
      return w?.current !== undefined && w.current.lease === undefined;
    });
    expect(started).toHaveLength(3);
    expect(waiting).toHaveLength(3);
    // a job the limit skipped keeps its service time, so it is still first in line on the next tick
    const parked = envs.map((env) => (entryOf(readWatches(), REPO, env) as Entry).watch?.current).filter((c) => c?.lease === undefined && c !== undefined);
    expect(parked.map((c) => c?.servicedAt)).toEqual([iso(0), iso(0), iso(0)]);
  });

  it("ends an open proposal when a newer deploy succeeded, and marks its deploy as bad", async () => {
    deploy(A, -60);
    const b = deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    expect(await tick(10, {}, PATHS_ONLY)).toHaveLength(1);
    deploy(C, 12);
    expect(await tick(13, {}, PATHS_ONLY)).toEqual([]);
    expect(entry().watch?.deployId).not.toBe(b.id);
    expect(entry().bad).toContain(b.id);
  });

  it("does not overwrite or use an entry that this version cannot read", async () => {
    deploy(A, -60);
    deploy(B, 0);
    const text = JSON.stringify({ version: 1, repos: { [REPO]: { [ENV]: { surprise: true } } } });
    writeFileSync(watchPath(), text);
    expect(await tick(5)).toBeUndefined();
    expect(readFileSync(watchPath(), "utf8")).toBe(text);
    expect(state.probed).toEqual([]);
    expect(state.dispatches).toEqual([]);
    expect(rollbackViews(REPO)).toBeUndefined();
  });
});

describe("what the proposal shows and the dismissal", () => {
  async function proposal(): Promise<{ id: string }> {
    const a = deploy(A, -60);
    deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    await tick(10, {}, PATHS_ONLY);
    return a;
  }

  it("makes a finding that clears only when the proposals were read", async () => {
    await proposal();
    const list = (await tick(10.5, {}, PATHS_ONLY)) ?? [];
    const found = rollbackProposed.run({ rollbacks: list } as DetectorInput);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "rollback-proposed", severity: "major", about: "project", evidence: { lines: [`${ENV}: /health failed`] } });
    expect(rollbackProposed.repair).toBe("ask");
    expect(rollbackProposed.clears?.({ rollbacks: [] } as unknown as DetectorInput, "x")).toBe(true);
    expect(rollbackProposed.clears?.({} as DetectorInput, "x")).toBe(false);
  });

  it("makes one Your turn item that links to the repository page, and none after a dismissal", async () => {
    const a = await proposal();
    const items = rollbackTurns("monitor");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dismissable: false, watcher: "monitor", next: { where: { url: "#/repos/repo-id-1" }, status: "waiting for you — approve a rollback" } });
    expect(items[0]?.key.startsWith("rollback|")).toBe(true);
    expect(() => dismissRollback(REPO, ENV, {}, USER)).toThrow(/deploymentId/);
    expect(() => dismissRollback(REPO, ENV, { deploymentId: randomUUID() }, USER)).toThrow(/no rollback proposal/);
    expect(dismissRollback(REPO, ENV, { deploymentId: a.id }, USER)).toEqual([]);
    expect(entry().watch?.proposal).toMatchObject({ state: "ended", end: "dismissed", by: USER });
    expect(rollbackTurns()).toEqual([]);
    expect(() => dismissRollback(REPO, ENV, { deploymentId: a.id }, USER)).toThrow(/no rollback proposal/);
  });

  it("does not dismiss a proposal that is being rolled back", async () => {
    const a = await proposal();
    updateEntry(REPO, ENV, (e) => {
      const p = e?.watch?.proposal;
      if (!e?.watch || !p) return "skip";
      return { ...e, watch: { ...e.watch, proposal: { ...p, claim: { by: USER, at: iso(11) } } } };
    });
    expect(() => dismissRollback(REPO, ENV, { deploymentId: a.id }, USER)).toThrow(/being started/);
  });
});

describe("the bad deploys are never evicted", () => {
  it("adds a bad deploy to the list, keeps every earlier one, and takes it out of the targets", () => {
    const earlier = [randomUUID(), randomUUID(), randomUUID()];
    const target = randomUUID();
    const e: Entry = { goods: [{ deployId: target, commit: B, at: iso(0) }], bad: earlier };
    const out = withBad(e, target);
    expect(out.bad).toEqual([...earlier, target]);
    expect(out.goods).toEqual([]);
    // a second call changes nothing
    expect(withBad(out, target)).toBe(out);
  });

  it("keeps a bad deploy out of the targets while the check history cannot be read", async () => {
    deploy(A, -60);
    const b = deploy(B, 0);
    state.status.set("/health", 500);
    await tick(5, {}, PATHS_ONLY);
    expect(await tick(10, {}, PATHS_ONLY)).toHaveLength(1);
    expect(entry().bad).toContain(b.id);
    // the check file gets an unreadable entry: its records are not known to be deleted
    const file = environmentChecksPath();
    const text = readFileSync(file, "utf8");
    const parsed = JSON.parse(text) as { repos: Record<string, Record<string, unknown>> };
    for (const envs of Object.values(parsed.repos)) envs[ENV] = { surprise: true };
    writeFileSync(file, JSON.stringify(parsed));
    await tick(11, {}, PATHS_ONLY);
    expect(entry().bad).toContain(b.id);
    // readable again: the bad deploy's passing check must not make it a target
    writeFileSync(file, text);
    await tick(12, {}, PATHS_ONLY);
    expect(entry().bad).toContain(b.id);
    expect(entry().goods.map((g) => g.deployId)).not.toContain(b.id);
  });

  it("does not wait past the tick's limit for a dispatch that never answers", async () => {
    deploy(A, -60);
    deploy(B, 0);
    const hanging: DeployGitHub = { ...github(), dispatch: () => new Promise<never>(() => undefined) };
    // the workflow round is settled as unknown when the limit ends its dispatch: the tick returns, and the round is not left open
    await tick(5, { github: () => hanging, limitMs: 30 });
    expect(entry().watch?.rounds.at(-1)?.state).toBe("unknown");
    expect(entry().watch?.current).toBeUndefined();
  });

  it("keeps a failed path when the token lookup runs into the limit: the round is settled failed, not left to lease expiry", async () => {
    deploy(A, -60);
    deploy(B, 0);
    state.status.set("/health", 500);
    const hangingToken: NonNullable<WatchOptions["token"]> = () => new Promise<never>(() => undefined);
    await tick(5, { token: hangingToken, limitMs: 30 });
    expect(entry().watch?.rounds.at(-1)).toMatchObject({ state: "failed", failing: "/health" });
    expect(entry().watch?.current).toBeUndefined();
    expect(state.dispatches).toEqual([]);
  });
});
