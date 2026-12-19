// The real chain of #1600: the engine fails on a container service that is not there, the health check sees it, then
// sees it answer again, and the sweep or the issues watcher resumes the run through the real scheduler and engine.
// Only the service's answer and GitHub are fakes. One fake GitHub repository serves the whole file; each test has its own
// run folder.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadRun } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { DependencyHealth, serverDependencyChecks } from "../src/health/dependencies.js";
import { dependencyTriesFor } from "../src/queue/dependency-tries.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { resumeDependencyFailed } from "../src/server/dependency-sweep.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The next write of this run's run.json fails like on a full disk; every other write is real.
const disk = vi.hoisted(() => ({ fullFor: "" }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: ((path: string, data: string, opts?: unknown) => {
      if (disk.fullFor && String(path).startsWith(disk.fullFor)) {
        disk.fullFor = "";
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real.writeFileSync(path, data, opts as never);
    }) as typeof real.writeFileSync,
  };
});

// test-budget: about 20 s — real runs of the engine and scheduler; one fake repository is made for the whole file.
const FLOW = "name: quick\nworkspace: empty\nsteps:\n  - {id: work, type: shell, run: 'true'}\n";
const plain = ConfigSchema.parse({ protected_branches: [] });
const contained = ConfigSchema.parse({ protected_branches: [], containers: { runs: "on" } });

let gh: ReturnType<typeof fakeGithub>;
let runsDir: string;
let runNo = 0;
let service: Server | undefined;
let answer: string;
let env: NodeJS.ProcessEnv;
let schedulers: Scheduler[] = [];
const saved = { url: process.env.SCF_CONTAINERS_URL, token: process.env.SCF_CONTAINERS_TOKEN_FILE, issues: process.env.FAKE_GH_ISSUES };

/** A container service on a port of its own, which answers the requests of this test. */
const listen = (on: number) =>
  new Promise<void>((done) => {
    service = createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString();
        if (buf.split("\n").length > 2) socket.end(`${answer}\n`); // the token line, then the request
      });
    });
    service.listen(on, "127.0.0.1", done);
  });
const close = () =>
  new Promise<void>((done) => {
    if (!service?.listening) return done();
    service.close(() => done());
  });

beforeAll(() => {
  gh = fakeGithub();
  const flows = join(gh.tmp, ".claude-factory", "flows");
  mkdirSync(flows, { recursive: true });
  writeFileSync(join(flows, "quick.yaml"), FLOW);
  writeFileSync(join(gh.tmp, "token"), "0".repeat(32)); // a clearly fake token
});
afterAll(() => gh.restore());

beforeEach(async () => {
  runsDir = join(gh.tmp, "runs", String(++runNo));
  mkdirSync(runsDir, { recursive: true });
  answer = JSON.stringify({ ok: true, state: "absent" });
  // the service is down until a test starts it on this port
  await listen(0);
  const port = (service!.address() as AddressInfo).port;
  await close();
  env = { SCF_CONTAINERS_URL: `tcp://127.0.0.1:${port}`, SCF_CONTAINERS_TOKEN_FILE: join(gh.tmp, "token"), FACTORY_NO_DEPENDENCY_PROBE: "1" };
  Object.assign(process.env, env);
});
afterEach(async () => {
  for (const s of schedulers) s.close();
  schedulers = [];
  await close();
  for (const [key, name] of [["url", "SCF_CONTAINERS_URL"], ["token", "SCF_CONTAINERS_TOKEN_FILE"], ["issues", "FAKE_GH_ISSUES"]] as const) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
});

function parts() {
  const health = new DependencyHealth({ checks: serverDependencyChecks({ home: gh.tmp, env, containersOn: () => true }) });
  const containersUp = async () => {
    await health.refreshContainers();
    return health.containersUp();
  };
  const scheduler = new Scheduler({ runsDir, config: () => plain, claudeBin });
  schedulers.push(scheduler);
  return { containersUp, scheduler };
}

describe("the one retry after a container service outage", () => {
  it("resumes a hand-started run that failed before its first step, once and only when Docker answers too", async () => {
    const { containersUp, scheduler } = parts();
    const run = await runFlow(parseFlow(FLOW), { runsDir, repo: gh.tmp, task: "t", config: contained, source: "ui" });
    expect(run).toMatchObject({ status: "failed", history: [], state: { next: null } });
    expect(run.reason).toContain("the run container service did not answer");
    const deps = { scheduler, runsDir, watchers: () => [], containersUp, log: () => {} };
    expect(await resumeDependencyFailed(deps)).toEqual([]);
    await listen(Number(new URL(env.SCF_CONTAINERS_URL!).port));
    answer = JSON.stringify({ ok: false, error: "something unexpected" }); // the state of Docker is unknown
    expect(await resumeDependencyFailed(deps)).toEqual([]);
    answer = JSON.stringify({ ok: true, state: "absent" });
    expect(await resumeDependencyFailed(deps)).toEqual([run.runId]);
    await scheduler.idle();
    const done = loadRun(runsDir, run.runId)!;
    expect(done.status).toBe("succeeded");
    expect(done.dependencyRetriedAt).toBeDefined();
    expect(await resumeDependencyFailed(deps)).toEqual([]);
  });

  it("keeps a queued retry waiting through another outage, without using it up", async () => {
    let slots = 0; // no free slot: the retry stays queued
    // cacheMs 0: every start asks the service again
    const health = new DependencyHealth({ checks: serverDependencyChecks({ home: gh.tmp, env, containersOn: () => true }), cacheMs: 0 });
    const scheduler = new Scheduler({
      runsDir,
      config: () => ({ ...plain, concurrency: slots }),
      claudeBin,
      onProblem: () => {},
      containersRecheckMs: 3_600_000,
      containerService: { down: () => health.containersDown(), stale: () => health.containersStale(), recheck: () => health.refreshContainers() },
    });
    schedulers.push(scheduler);
    const run = await runFlow(parseFlow(FLOW), { runsDir, repo: gh.tmp, task: "t", config: contained, source: "ui" });
    const port = Number(new URL(env.SCF_CONTAINERS_URL!).port);
    await listen(port);
    const containersUp = async () => (await health.refreshContainers(), health.containersUp());
    expect(await resumeDependencyFailed({ scheduler, runsDir, watchers: () => [], containersUp, log: () => {} })).toEqual([run.runId]);
    await close(); // down again while the retry waits, and nobody has asked since
    slots = 1;
    scheduler.kick();
    await vi.waitFor(() => expect(scheduler.queue().pending[0]?.limit).toBe("containers"));
    expect(loadRun(runsDir, run.runId)!.dependencyRetriedAt).toBeUndefined();
    await listen(port);
    await health.refreshContainers();
    scheduler.kick();
    await scheduler.idle();
    expect(loadRun(runsDir, run.runId)!).toMatchObject({ status: "succeeded", dependencyRetriedAt: expect.any(String) });
  });

  it("is not used up by a second failure, and the engine refuses another automatic one", async () => {
    const run = await runFlow(parseFlow(FLOW), { runsDir, repo: gh.tmp, task: "t", config: contained, source: "ui" });
    const again = await resumeRun({ runsDir, runId: run.runId, config: contained, dependencyRetry: true });
    expect(again.status).toBe("failed");
    expect(again.dependencyRetriedAt).toBeDefined();
    await expect(resumeRun({ runsDir, runId: run.runId, config: plain, dependencyRetry: true })).rejects.toThrow("not retried by itself");
  });

  it("lets the issues watcher resume its own run, without using a restart", async () => {
    const { containersUp, scheduler } = parts();
    const issues = (status: string) => {
      process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 8, title: "issue 8", labels: [{ name: "claude-factory" }, { name: status }] }]);
    };
    const run = await runFlow(parseFlow(FLOW), { runsDir, repo: gh.tmp, task: "t", config: contained, source: "watcher w issue #8", vars: { github_repo: "acme/app", issue: "8" } });
    const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "quick" }), { scheduler, runsDir, repo: gh.tmp, log: () => {}, containersUp });
    issues("factory:failed");
    await w.tick();
    await scheduler.idle();
    expect(loadRun(runsDir, run.runId)!.status).toBe("failed");
    await listen(Number(new URL(env.SCF_CONTAINERS_URL!).port));
    await w.tick();
    await scheduler.idle();
    const done = loadRun(runsDir, run.runId)!;
    expect(done.status).toBe("succeeded");
    expect(done.dependencyRetriedAt).toBeDefined();
    expect(done.envRestarts).toBeUndefined();
  });

  it("lets the watcher queue the retry again after a wait when the run could not be saved", async () => {
    const { containersUp, scheduler } = parts();
    const run = await runFlow(parseFlow(FLOW), { runsDir, repo: gh.tmp, task: "t", config: contained, source: "watcher w issue #8", vars: { github_repo: "acme/app", issue: "8" } });
    const file = join(runsDir, run.runId, "run.json");
    const before = readFileSync(file, "utf8");
    let clock = Date.now();
    const logged: string[] = [];
    const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "quick" }), { scheduler, runsDir, repo: gh.tmp, log: (m) => logged.push(m), containersUp, now: () => clock });
    const submit = vi.spyOn(scheduler, "submit");
    const check = async () => {
      process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 8, title: "issue 8", labels: [{ name: "claude-factory" }, { name: "factory:failed" }] }]);
      await w.tick();
      await scheduler.idle();
    };
    await listen(Number(new URL(env.SCF_CONTAINERS_URL!).port));
    disk.fullFor = `${file}.`; // the temporary file the run is saved through
    await check();
    expect(disk.fullFor).toBe(""); // the write was tried and failed
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(scheduler.isQueued(run.runId) || scheduler.isActive(run.runId)).toBe(false);
    await check();
    expect(submit).toHaveBeenCalledTimes(1);
    clock += 5 * 60_000;
    await check();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(logged.join("\n")).toContain("try 2 of 4");
    const done = loadRun(runsDir, run.runId)!;
    expect(done.status).toBe("succeeded");
    expect(done.dependencyRetriedAt).toBeDefined();
    expect(done.envRestarts).toBeUndefined();
    await check(); // the next check forgets the count of a run that no longer waits
    expect(dependencyTriesFor(scheduler).mayTry(run.runId, clock)).toBe(true);
  });
});
