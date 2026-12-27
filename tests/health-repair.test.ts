// The self-repair and the notices of dependencies (#1599): a fake clock, fake service hosts and a fake container client.
// Temporary folders only; no server, no launchctl, no systemctl.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import { hasRunContainerFolder, removeRunContainerFolder } from "../src/containers/run-steps.js";
import { RunHeldError, takeRunDriver } from "../src/engine/run-driver.js";
import { RunIndex } from "../src/engine/run-index.js";
import { loadRun, saveRun, type RunStatus, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { DependencyHealth, type DependencyEntry, type DependencyId, type DependencyState } from "../src/health/dependencies.js";
import {
  CLEANUP_RETRY_MS, LIST_WAIT_MS, containerServiceControl, DependencyRepair, indexedStaleRuns, PERIODS_FILE, staleRunContainers, type RepairOptions, type ServiceControl, type StaleRun,
} from "../src/health/repair.js";
import type { SystemdHost } from "../src/platform/linux-services.js";
import { alertsFile, dependencyAlert, type Alert } from "../src/reliability/alerts.js";
import type { ServiceHost } from "../src/service.js";
import { claimAlerts } from "./helpers/alerts.js";

let dir: string;
let runsDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "repair-"));
  runsDir = join(dir, "runs");
  mkdirSync(runsDir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tick = () => new Promise<void>((r) => setImmediate(r));

/** A clock that moves only to the next timer, when everything else has had its turn. */
function fakeClock() {
  let at = Date.parse("2026-12-19T08:00:00.000Z");
  const start = at;
  const timers: { due: number; done: () => void }[] = [];
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((done) => {
      const timer = { due: at + ms, done };
      timers.push(timer);
      signal?.addEventListener("abort", () => {
        const i = timers.indexOf(timer);
        if (i >= 0) timers.splice(i, 1);
        done();
      }, { once: true });
    });
  const run = async (work: Promise<unknown>) => {
    let over = false;
    void work.finally(() => {
      over = true;
    });
    for (let i = 0; i < 1000; i++) {
      await tick();
      if (over) return;
      timers.sort((a, b) => a.due - b.due);
      const next = timers.shift();
      if (next) {
        at = next.due;
        next.done();
      }
    }
    throw new Error("the work did not end");
  };
  return { sleep, run, now: () => new Date(at), elapsed: () => at - start };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const entry = (id: DependencyId, state: DependencyState, fix?: string): DependencyEntry => ({ id, name: `The ${id}`, state, reason: `${id} is ${state}`, ...(fix ? { fix } : {}) });
const serviceDown = () => [entry("container-service", "down", "scf containers install")];
const serviceUp = () => [entry("container-service", "ok")];

interface Rig {
  repair: DependencyRepair;
  clock: ReturnType<typeof fakeClock>;
  sent: Alert[];
  logs: string[];
  starts: () => number;
  requests: ContainerRequest[];
}

function rig(over: Partial<RepairOptions> = {}): Rig {
  const clock = fakeClock();
  const sent: Alert[] = [];
  const logs: string[] = [];
  const requests: ContainerRequest[] = [];
  let starts = 0;
  const service: ServiceControl = { remote: false, installed: () => true, start: async () => (starts++, "start it") };
  const repair = new DependencyRepair({
    periodsFile: join(dir, PERIODS_FILE),
    runsDir,
    service,
    containersOn: () => true,
    recheck: async () => "down",
    staleRuns: async () => [],
    busy: () => false,
    client: () => ({ request: async (r) => (requests.push(r), { ok: true, state: "absent" }) }),
    notify: async (alerts) => void sent.push(...claimAlerts(alertsFile(dir), alerts, clock.now())),
    log: (l) => void logs.push(l),
    now: clock.now,
    sleep: clock.sleep,
    ...over,
  });
  return { repair, clock, sent, logs, starts: () => starts, requests };
}

/** observe, then everything the repair does with the fake clock. */
async function look(r: Rig, entries: DependencyEntry[]): Promise<void> {
  r.repair.observe(entries);
  await r.clock.run(r.repair.idle());
  await tick();
}

const macFake = (calls: string[][], installed = true): ServiceHost => {
  const agentsDir = join(dir, "agents");
  mkdirSync(agentsDir, { recursive: true });
  if (installed) writeFileSync(join(agentsDir, "com.spaghetti-code-foundry.containers.plist"), "");
  return { platform: "darwin", agentsDir, domain: "gui/1", launchctl: (args) => (calls.push(args), ""), writeFile: () => {}, removeFile: () => {} };
};

const linuxFake = (calls: string[][]): ServiceHost => {
  const unitDir = join(dir, "units");
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, "scf-containers.service"), "");
  const systemd: SystemdHost = { systemctl: (args) => (calls.push(args), ""), loginctl: () => "", unitDir, uid: 1000, user: "scf", pause: () => {} };
  return { ...macFake([], false), platform: "linux", systemd };
};

describe("the repair of the container service", () => {
  it.each([
    ["macOS", macFake, ["kickstart", "gui/1/com.spaghetti-code-foundry.containers"]],
    ["Linux", linuxFake, ["start", "scf-containers.service"]],
  ])("starts the installed service on %s and tells nothing when it comes back", async (_name, host, command) => {
    const calls: string[][] = [];
    let checks = 0;
    const r = rig({ service: containerServiceControl({ env: {}, host: host(calls) }), recheck: async () => (++checks < 3 ? "down" : "ok") });
    await look(r, serviceDown());
    expect(calls).toEqual([command]);
    expect(r.clock.elapsed()).toBe(6_000);
    expect(r.sent).toEqual([]);
    expect(r.logs.join("\n")).toContain("answers again");
  });

  it.each([
    ["each check says down", () => async () => "down" as const],
    ["each check answers slowly", (c: () => ReturnType<typeof fakeClock>) => async () => (await c().sleep(35_000), "down" as const)],
    ["a check never answers", () => () => new Promise<DependencyState>(() => {})],
  ])("tells once after at most 40 s when %s", async (_name, recheck) => {
    let clock: ReturnType<typeof fakeClock>;
    const r = rig({ recheck: recheck(() => clock) });
    clock = r.clock;
    await look(r, serviceDown());
    expect(r.clock.elapsed()).toBeLessThanOrEqual(40_000);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain("still does not answer");
    expect(r.sent[0]!.text).toContain("Fix: scf containers install");
  });

  it.each([
    ["is not installed", () => containerServiceControl({ env: {}, host: macFake(startCalls, false) }), "not installed"],
    ["runs outside this server", () => containerServiceControl({ env: { SCF_CONTAINERS_URL: "tcp://example.invalid:1" }, host: macFake(startCalls) }), "on the host computer"],
  ])("only tells when the service %s", async (_name, service, words) => {
    startCalls.length = 0;
    const r = rig({ service: service() });
    await look(r, serviceDown());
    expect(startCalls).toEqual([]);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain(words);
  });

  it("tells when the start fails, and logs why", async () => {
    const r = rig({ service: { remote: false, installed: () => true, start: async () => Promise.reject(new Error("no such job")) } });
    await look(r, serviceDown());
    expect(r.sent.map((a) => a.text).join()).toContain("that failed");
    expect(r.logs.join("\n")).toContain("no such job");
  });

  it("starts once and tells once while the service stays down", async () => {
    const r = rig();
    await look(r, serviceDown());
    await look(r, serviceDown());
    await look(r, serviceDown());
    expect(r.starts()).toBe(1);
    expect(r.sent).toHaveLength(1);
  });

  it("returns at once while the start is slow", async () => {
    const start = deferred<string>();
    const r = rig({ service: { remote: false, installed: () => true, start: () => start.promise }, recheck: async () => "ok" });
    r.repair.observe(serviceDown());
    expect(r.sent).toEqual([]);
    start.resolve("started");
    await r.clock.run(r.repair.idle());
    expect(r.sent).toEqual([]);
  });
});

const startCalls: string[][] = [];

describe("one notice for each down period", () => {
  it.each([
    ["docker", "open -a Docker", "open -a Docker"],
    ["claude-sign-in", 'run "claude setup-token", then "scf auth set-token"', "claude setup-token"],
    ["codex-sign-in", undefined, "codex login"],
    ["gh-sign-in", undefined, "gh auth login"],
    ["disk", undefined, "free space"],
  ] as const)("tells %s with its fix and starts nothing", async (id, fix, words) => {
    const r = rig();
    await look(r, [entry(id, "down", fix)]);
    await look(r, [entry(id, "unknown")]);
    await look(r, [entry(id, "down", fix)]);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain(words);
    expect(r.starts()).toBe(0);
  });

  it("tells nothing for what is unknown", async () => {
    const r = rig();
    await look(r, [entry("docker", "unknown"), entry("disk", "unknown")]);
    expect(r.sent).toEqual([]);
    expect(r.repair.hasOpen()).toBe(false);
  });

  it("keeps the period across a restart, and tells a new one after a recovery", async () => {
    const first = rig();
    await look(first, [entry("gh-sign-in", "down")]);
    const second = rig();
    await look(second, [entry("gh-sign-in", "down")]);
    expect(second.sent).toEqual([]);
    await look(second, [entry("gh-sign-in", "ok")]);
    expect(second.repair.hasOpen()).toBe(false);
    const later = fakeClock();
    const third = rig({ now: () => new Date(later.now().getTime() + 60_000) });
    await look(third, [entry("gh-sign-in", "down")]);
    expect(third.sent).toHaveLength(1);
    expect(third.sent[0]!.key).not.toBe(first.sent[0]!.key);
  });

  it("sends nothing while the periods cannot be saved, and then once", async () => {
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "a file where the folder should be");
    const r = rig({ periodsFile: join(blocked, PERIODS_FILE) });
    await look(r, serviceDown());
    await look(r, [...serviceDown(), entry("disk", "down")]);
    expect(r.sent).toEqual([]);
    expect(r.starts()).toBe(0); // no start before the clean-up is saved
    rmSync(blocked);
    await look(r, [...serviceDown(), entry("disk", "down")]);
    expect(r.sent).toHaveLength(2);
    expect(r.starts()).toBe(1);
  });

  it("reads a damaged file as no open period, and drops unknown ids and dates", async () => {
    writeFileSync(join(dir, PERIODS_FILE), "{ not json");
    const damaged = rig();
    await look(damaged, [entry("disk", "down")]);
    expect(damaged.sent).toHaveLength(1);
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify({ version: 1, open: { nope: "2026-01-01T00:00:00Z", disk: "never" } }));
    const other = rig();
    await look(other, [entry("disk", "unknown")]);
    expect(other.repair.hasOpen()).toBe(false);
  });

  it("forgets the container periods while run containers are off", async () => {
    let on = true;
    const r = rig({ containersOn: () => on });
    await look(r, serviceDown());
    on = false;
    await look(r, []);
    expect(r.repair.hasOpen()).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, PERIODS_FILE), "utf8"))).toEqual({ version: 1, open: {} });
  });

  it("never throws, also when the log, the notice and the clean-up do", async () => {
    let told = 0;
    const r = rig({
      log: () => {
        throw new Error("log");
      },
      notify: async () => {
        told++;
        throw new Error("notify");
      },
      recheck: async () => "ok",
      staleRuns: async () => Promise.reject(new Error("list")),
    });
    await look(r, [...serviceDown(), entry("disk", "down")]);
    expect(told).toBe(1);
  });
});

function seedRun(id: string, status: RunStatus = "succeeded", over: Partial<RunSummary> = {}): StaleRun {
  const runDir = join(runsDir, id);
  mkdirSync(join(runDir, "container"), { recursive: true });
  const flow = parseFlow('name: quick\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
  saveRun({ runId: id, runDir, flow: flow.name, flowDef: flow, task: "t", repo: dir, vars: {}, status, startedAt: "2026-12-01T00:00:00.000Z", totalCostUsd: 0, history: [], ...over } as unknown as RunSummary);
  return { runId: id, dirName: id, runDir };
}

describe("the clean-up of stale run containers", () => {
  const cleanUp = async (runs: StaleRun[], over: Partial<RepairOptions> = {}) => {
    const r = rig({ recheck: async () => "ok", staleRuns: async () => runs, ...over });
    await look(r, serviceDown());
    return r;
  };
  const folder = (run: StaleRun) => existsSync(join(run.runDir, "container"));

  it("stops the container of an ended run while holding its driver lock, then removes the folder", async () => {
    const run = seedRun("run-ok");
    let held = false;
    const sentOps: ContainerRequest[] = [];
    const r = await cleanUp([run], {
      client: () => ({
        request: async (req) => {
          sentOps.push(req);
          try {
            takeRunDriver(run.runDir, 0).release();
          } catch (e) {
            held = e instanceof RunHeldError;
          }
          return { ok: true, state: "absent" };
        },
      }),
    });
    expect(sentOps).toEqual([{ op: "stop", runId: "run-ok" }]);
    expect(held).toBe(true);
    expect(folder(run)).toBe(false);
    expect(r.logs.join("\n")).toContain("removed the stale run container of run run-ok");
    takeRunDriver(run.runDir, 0).release();
  });

  it.each([
    ["refuses", async (): Promise<ContainerResponse> => ({ ok: false, error: "no" })],
    ["fails", async (): Promise<ContainerResponse> => Promise.reject(new Error("gone"))],
  ])("keeps the folder and logs when the service %s the stop", async (_name, request) => {
    const run = seedRun("run-no");
    const r = await cleanUp([run], { client: () => ({ request }) });
    expect(folder(run)).toBe(true);
    expect(r.logs.join("\n")).toContain("✘");
    expect(r.logs.join("\n")).not.toContain("removed the stale");
    takeRunDriver(run.runDir, 0).release();
  });

  it("skips a run that is busy, held by a driver, resumed or holding a kept step", async () => {
    const busy = seedRun("busy");
    const held = seedRun("held");
    const resumed = seedRun("resumed", "running");
    const kept = seedRun("kept", "failed", { containerStep: { requestId: "0".repeat(32), stepId: "a", stdoutBytes: 0, stderrBytes: 0 } });
    expect(loadRun(runsDir, "kept")?.containerStep).toBeDefined();
    const other = takeRunDriver(held.runDir);
    const r = await cleanUp([busy, held, resumed, kept], { busy: (id) => id === "busy" });
    other.release();
    expect(r.requests).toEqual([]);
    expect([busy, held, resumed, kept].every(folder)).toBe(true);
  });

  it("stops at most 20 containers", async () => {
    const runs = Array.from({ length: 22 }, (_, i) => seedRun(`many-${i}`));
    const r = await cleanUp(runs);
    expect(r.requests).toHaveLength(20);
  });

  it("finds and cleans a run that only has its GitHub exchange folder left", async () => {
    const run = seedRun("gh-left");
    rmSync(join(run.runDir, "container"), { recursive: true });
    mkdirSync(join(run.runDir, "container-github"));
    const brief = { runId: run.runId, dirName: run.dirName, runDir: run.runDir, status: "succeeded" as const, flow: "f", startedAt: "", updatedAt: "" };
    expect(staleRunContainers([brief], {}).map((x) => x.runId)).toEqual(["gh-left"]);
    const r = await cleanUp([run]);
    expect(r.requests).toEqual([{ op: "stop", runId: "gh-left" }]);
    expect(hasRunContainerFolder(run.runDir)).toBe(false);
  });

  it.each([[[]], [["container"]], [["container-github"]], [["container", "container-github"]]])(
    "sees either exchange folder and removes both: %j",
    (names) => {
      const runDir = join(dir, "boxes");
      mkdirSync(runDir);
      for (const n of names) mkdirSync(join(runDir, n));
      expect(hasRunContainerFolder(runDir)).toBe(names.length > 0);
      removeRunContainerFolder(runDir);
      expect(hasRunContainerFolder(runDir)).toBe(false);
    },
  );

  it("lists only ended runs that still have a folder and are not skipped", () => {
    const brief = (runId: string, status: RunStatus) => ({ runId, dirName: runId, runDir: join(dir, runId), status, flow: "f", startedAt: "", updatedAt: "" });
    const briefs = [brief("a", "succeeded"), brief("b", "stopped"), brief("c", "waiting"), brief("d", "failed"), brief("e", "cancelled"), brief("f", "failed")];
    const hasFolder = (p: string) => !p.endsWith("f");
    expect(staleRunContainers(briefs, { hasFolder }).map((x) => x.runId)).toEqual(["a", "d", "e"]);
    expect(staleRunContainers(briefs, { hasFolder, skip: new Set(["a"]) }).map((x) => x.runId)).toEqual(["d", "e"]);
  });
});

describe("a clean-up that is not done", () => {
  const folder = (run: StaleRun) => existsSync(join(run.runDir, "container"));
  const saved = (): unknown => JSON.parse(readFileSync(join(dir, PERIODS_FILE), "utf8"));
  /** The file as an earlier server left it: a clean-up to do. */
  const marked = { version: 1, open: {}, cleanup: true };
  const done = { version: 1, open: {} };
  const seed = (n: number) => Array.from({ length: n }, (_, i) => seedRun(`run-${String(i).padStart(2, "0")}`));
  /** The real run index and listing over the runs folder. */
  const indexed = () => {
    const index = new RunIndex(runsDir, { live: false });
    return (skip: ReadonlySet<string>) => indexedStaleRuns(index, skip);
  };
  /** A container client that refuses the stop of the runs `refused` says. */
  const refusing = (ids: string[], refused: (id: string) => boolean): RepairOptions["client"] => () => ({
    request: async (r) => {
      const id = "runId" in r ? r.runId : "";
      ids.push(id);
      return refused(id) ? { ok: false, error: "no" } : { ok: true, state: "absent" };
    },
  });
  /** A rig whose service is back after the repair, with a clock the test can move. */
  const cleaning = (over: Partial<RepairOptions> = {}) => {
    const moved = { ms: 0 };
    const clock = fakeClock();
    const r = rig({ recheck: async () => "ok", staleRuns: indexed(), sleep: clock.sleep, now: () => new Date(clock.now().getTime() + moved.ms), ...over });
    return { ...r, clock, moved };
  };

  it("goes on in batches of 20 at later checks, and then stops asking", async () => {
    const runs = seed(22);
    const r = cleaning();
    await look(r, serviceDown());
    expect(r.requests).toHaveLength(20);
    expect(saved()).toMatchObject({ cleanup: true });
    expect(r.repair.hasOpen()).toBe(true);
    await look(r, serviceUp());
    expect(r.requests).toHaveLength(22);
    expect(saved()).toEqual(done);
    expect(runs.some(folder)).toBe(false);
    expect(r.repair.hasOpen()).toBe(false);
    await look(r, serviceUp());
    expect(r.requests).toHaveLength(22);
    expect(r.logs.join("\n")).toContain("the clean-up of stale run containers is done");
  });

  it("does not let 20 refused stops block the others, and tries them again after the wait", async () => {
    const runs = seed(22);
    const ids: string[] = [];
    let first: Set<string> | undefined;
    let works = false;
    const r = cleaning({ client: refusing(ids, (id) => !works && (!first || first.has(id))) });
    await look(r, serviceDown());
    first = new Set(ids);
    expect(first.size).toBe(20);
    await look(r, serviceUp());
    expect(ids).toHaveLength(22);
    expect(runs.filter(folder)).toHaveLength(20);
    expect(saved()).toMatchObject({ cleanup: true });
    works = true;
    await look(r, serviceUp());
    expect(ids).toHaveLength(22);
    r.moved.ms = CLEANUP_RETRY_MS;
    await look(r, serviceUp());
    await look(r, serviceUp());
    expect(ids).toHaveLength(42);
    expect(runs.some(folder)).toBe(false);
    expect(saved()).toEqual(done);
  });

  it("keeps the mark while the run is refused or busy, and stops it once it is free", async () => {
    const run = seedRun("run-real");
    const ids: string[] = [];
    let busy = false;
    let works = false;
    const r = cleaning({ busy: () => busy, client: refusing(ids, () => !works) });
    await look(r, serviceDown());
    expect(saved()).toMatchObject({ cleanup: true });
    works = true;
    busy = true;
    r.moved.ms = CLEANUP_RETRY_MS;
    await look(r, serviceUp());
    expect([ids.length, folder(run)]).toEqual([1, true]);
    expect(saved()).toMatchObject({ cleanup: true });
    busy = false;
    r.moved.ms = 2 * CLEANUP_RETRY_MS;
    await look(r, serviceUp());
    expect([ids.length, folder(run)]).toEqual([2, false]);
    expect(saved()).toEqual(done);
    takeRunDriver(run.runDir, 0).release();
  });

  it("does not wait out a clock that was set back", async () => {
    seedRun("run-back");
    const ids: string[] = [];
    const r = cleaning({ client: refusing(ids, () => true) });
    await look(r, serviceDown());
    r.moved.ms = -3_600_000;
    await look(r, serviceUp());
    expect(ids).toHaveLength(2);
  });

  it("is finished by the next server after a close during a stop request", async () => {
    const runs = [seedRun("one"), seedRun("two")];
    let requests = 0;
    const first = cleaning({
      client: () => ({
        request: (_req, o) => {
          requests++;
          return new Promise((_done, fail) => o?.signal?.addEventListener("abort", () => fail(new Error("cancelled"))));
        },
      }),
    });
    first.repair.observe(serviceDown());
    await first.clock.run((async () => {
      while (!requests) await tick();
    })());
    first.repair.close();
    await first.repair.idle();
    expect(saved()).toMatchObject({ cleanup: true });
    const second = cleaning();
    await look(second, serviceUp());
    expect(second.requests).toHaveLength(2);
    expect(runs.some(folder)).toBe(false);
    expect(saved()).toEqual(done);
    expect(second.starts()).toBe(0);
  });

  it("waits while the service is down or run containers are off", async () => {
    seedRun("waiting-run");
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    let on = false;
    const r = cleaning({ containersOn: () => on, service: { remote: true, installed: () => false, start: async () => "" } });
    await look(r, serviceUp());
    on = true;
    await look(r, serviceDown());
    await look(r, [entry("disk", "ok")]);
    expect(r.requests).toEqual([]);
    await look(r, serviceUp());
    expect(r.requests).toHaveLength(1);
  });

  it("stops nothing while the mark cannot be saved", async () => {
    seedRun("unsaved-run");
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "a file where the folder should be");
    const r = cleaning({ periodsFile: join(blocked, PERIODS_FILE) });
    await look(r, serviceDown());
    await look(r, serviceUp());
    expect([r.starts(), r.requests]).toEqual([0, []]);
    rmSync(blocked);
    await look(r, serviceDown());
    expect([r.starts(), r.requests.length]).toEqual([1, 1]);
  });

  it("counts an index that is not complete as a failed listing", async () => {
    const index = { ready: false, readAll: true, unreadRuns: [], whenReady: async () => {}, briefs: () => [] };
    await expect(indexedStaleRuns(index, new Set())).rejects.toThrow("not complete");
    const r = cleaning({ staleRuns: (skip) => indexedStaleRuns(index, skip) });
    await look(r, serviceDown());
    expect(saved()).toMatchObject({ cleanup: true });
    expect(r.logs.join("\n")).toContain("could not be listed");
  });

  it("does not list a run again that is no longer stale", async () => {
    const kept = seedRun("kept", "failed", { containerStep: { requestId: "0".repeat(32), stepId: "a", stdoutBytes: 0, stderrBytes: 0 } });
    const many = seed(19);
    const skips: ReadonlySet<string>[] = [];
    const r = cleaning({ staleRuns: async (skip) => (skips.push(skip), [kept, ...many].filter((x) => !skip.has(x.runId) && folder(x))) });
    await look(r, serviceDown());
    await look(r, serviceUp());
    expect(skips[1]?.has("kept")).toBe(true);
    expect(saved()).toEqual(done);
  });

  it("keeps the mark while a run file cannot be read, on the live index, and finishes once it can", async () => {
    const run = seedRun("readable");
    const broken = join(runsDir, "broken");
    mkdirSync(join(broken, "run.json"), { recursive: true }); // a folder where the file goes: it cannot be read
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    const index = new RunIndex(runsDir);
    const ids: string[] = [];
    let nowMs = Date.parse("2026-12-19T08:00:00.000Z");
    const r = rig({ staleRuns: (skip) => indexedStaleRuns(index, skip), client: refusing(ids, () => false), now: () => new Date(nowMs) });
    // a live index reads with real files: the repair is driven by its own events, not by the fake clock
    r.repair.observe(serviceUp());
    await r.repair.idle();
    expect([ids, folder(run)]).toEqual([[], true]);
    expect(saved()).toMatchObject({ cleanup: true });
    expect(r.logs.join("\n")).toContain("could not be listed");
    rmSync(broken, { recursive: true });
    await index.refresh();
    nowMs += CLEANUP_RETRY_MS;
    r.repair.observe(serviceUp());
    await r.repair.idle();
    expect([ids, folder(run)]).toEqual([["readable"], false]);
    expect(saved()).toEqual(done);
  });

  it.each([
    [
      "is interrupted after the first folder",
      (runDir: string) => {
        rmSync(join(runDir, "container-github"), { recursive: true });
        throw new Error("interrupted");
      },
      "interrupted",
    ],
    ["leaves a folder behind", (runDir: string) => rmSync(join(runDir, "container-github"), { recursive: true }), "are still there"],
  ])("keeps the mark when the removal %s, and the next server finishes", async (_name, removeFolders, words) => {
    const run = seedRun("half");
    mkdirSync(join(run.runDir, "container-github"));
    const first = cleaning({ removeFolders });
    await look(first, serviceDown());
    expect([existsSync(join(run.runDir, "container-github")), folder(run)]).toEqual([false, true]);
    expect(saved()).toMatchObject({ cleanup: true });
    expect(first.logs.join("\n")).toContain(words);
    expect(first.logs.join("\n")).not.toContain("removed the stale");
    first.repair.close();
    const second = cleaning();
    await look(second, serviceUp());
    expect(second.requests).toEqual([{ op: "stop", runId: "half" }]);
    expect(folder(run)).toBe(false);
    expect(saved()).toEqual(done);
  });

  it("keeps the mark while a run file has damaged JSON, names the run, and stops its container once it is mended", async () => {
    const run = seedRun("mended");
    const file = join(run.runDir, "run.json");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, "{ not json");
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    const index = new RunIndex(runsDir);
    const ids: string[] = [];
    let nowMs = Date.parse("2026-12-19T08:00:00.000Z");
    const r = rig({ staleRuns: (skip) => indexedStaleRuns(index, skip), client: refusing(ids, () => false), now: () => new Date(nowMs) });
    r.repair.observe(serviceUp());
    await r.repair.idle();
    expect([ids, folder(run)]).toEqual([[], true]);
    expect(saved()).toMatchObject({ cleanup: true });
    expect(r.logs.join("\n")).toContain("could not be listed: the run file of run mended");
    writeFileSync(file, text);
    await index.refresh();
    nowMs += CLEANUP_RETRY_MS;
    r.repair.observe(serviceUp());
    await r.repair.idle();
    expect([ids, folder(run)]).toEqual([["mended"], false]);
    expect(saved()).toEqual(done);
  });

  it("gives up waiting for a list that does not come, keeps the mark, and lists again after the wait", async () => {
    seedRun("late-run");
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    const list = indexed();
    let calls = 0;
    const r = cleaning({ staleRuns: (skip) => (++calls === 1 ? new Promise<StaleRun[]>(() => {}) : list(skip)) });
    await look(r, serviceUp());
    expect([calls, r.requests]).toEqual([1, []]);
    expect(saved()).toMatchObject({ cleanup: true });
    expect(r.logs.join("\n")).toContain("were not listed in 30 s");
    r.moved.ms = LIST_WAIT_MS + CLEANUP_RETRY_MS;
    await look(r, serviceUp());
    expect(r.requests).toHaveLength(1);
    expect(saved()).toEqual(done);
  });

  it("stops waiting for a list when the repair closes, and leaves the mark", async () => {
    seedRun("closed-run");
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    let calls = 0;
    const r = rig({ recheck: async () => "ok", staleRuns: () => (calls++, new Promise<StaleRun[]>(() => {})) });
    r.repair.observe(serviceUp());
    await tick();
    r.repair.close();
    await r.clock.run(r.repair.idle());
    r.repair.observe(serviceUp());
    expect([calls, r.requests]).toEqual([1, []]);
    expect(saved()).toMatchObject({ cleanup: true });
  });
});

describe("the clean-up mark while the service is started", () => {
  const saved = (): { cleanup?: boolean } => JSON.parse(readFileSync(join(dir, PERIODS_FILE), "utf8")) as { cleanup?: boolean };
  const marked = { version: 1, open: {}, cleanup: true };
  const control = (start: () => Promise<string>): ServiceControl => ({ remote: false, installed: () => true, start });

  it("is saved before the service is started", async () => {
    let atStart: boolean | undefined;
    const r = rig({ service: control(async () => ((atStart = saved().cleanup), "started")), recheck: async () => "ok" });
    await look(r, serviceDown());
    expect(atStart).toBe(true);
    expect(saved().cleanup).toBeUndefined();
  });

  it("survives a restart before the answer, and the next server cleans up", async () => {
    const run = seedRun("left");
    const first = rig({ recheck: () => new Promise<DependencyState>(() => {}) });
    first.repair.observe(serviceDown());
    await first.clock.run((async () => {
      while (!first.starts()) await tick();
    })());
    first.repair.close();
    await first.clock.run(first.repair.idle());
    expect(saved().cleanup).toBe(true);
    const second = rig({ staleRuns: async () => (existsSync(join(run.runDir, "container")) ? [run] : []) });
    await look(second, serviceUp());
    expect(second.requests).toEqual([{ op: "stop", runId: "left" }]);
    expect(existsSync(join(run.runDir, "container"))).toBe(false);
    expect(saved().cleanup).toBeUndefined();
    expect(second.starts()).toBe(0);
  });

  it("is dropped when the service stays down, and one that was there stays", async () => {
    await look(rig(), serviceDown());
    expect(saved()).not.toHaveProperty("cleanup");
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    const r = rig();
    await look(r, serviceDown());
    expect(r.starts()).toBe(1);
    expect(saved().cleanup).toBe(true);
  });

  it("stays while a second start is still running", async () => {
    const starts = [deferred<string>(), deferred<string>()];
    let n = 0;
    let ms = Date.parse("2026-12-19T08:00:00.000Z");
    const r = rig({ service: control(() => starts[n++]!.promise), now: () => new Date(ms) });
    r.repair.observe(serviceDown());
    await tick();
    r.repair.observe(serviceUp());
    ms += 60_000;
    r.repair.observe(serviceDown());
    await tick();
    expect(n).toBe(2);
    starts[0]!.reject(new Error("first"));
    await tick();
    expect(saved().cleanup).toBe(true);
    starts[1]!.reject(new Error("second"));
    await r.clock.run(r.repair.idle());
    expect(saved().cleanup).toBeUndefined();
  });

  it("stays when an earlier clean-up ends during the start", async () => {
    writeFileSync(join(dir, PERIODS_FILE), JSON.stringify(marked));
    const list = deferred<StaleRun[]>();
    const start = deferred<string>();
    const r = rig({ service: control(() => start.promise), staleRuns: () => list.promise });
    r.repair.observe(serviceUp());
    await tick();
    r.repair.observe(serviceDown());
    await tick();
    list.resolve([]);
    await tick();
    expect(r.logs.join("\n")).toContain("the clean-up of stale run containers is done");
    expect(saved().cleanup).toBe(true);
    start.reject(new Error("no"));
    await r.clock.run(r.repair.idle());
    expect(saved().cleanup).toBeUndefined();
  });
});

describe("an outage that lasts", () => {
  it("is told once, also after more than 300 newer alerts and a restart", async () => {
    const first = rig();
    await look(first, [entry("disk", "down")]);
    expect(first.sent).toHaveLength(1);
    const many = Array.from({ length: 305 }, (_, i) => ({ key: `k${i}`, kind: "rollback" as const, title: "t", text: "x" }));
    claimAlerts(alertsFile(dir), many, new Date(first.clock.now().getTime() + 60_000));
    const second = rig();
    await look(second, [entry("disk", "down")]);
    expect(second.sent).toEqual([]);
  });
});

describe("results that arrive during the repair", () => {
  it("still tells a failed start when a check of the other dependencies comes in meanwhile", async () => {
    const start = deferred<string>();
    const r = rig({ service: { remote: false, installed: () => true, start: () => start.promise } });
    r.repair.observe(serviceDown());
    await tick();
    r.repair.observe([entry("disk", "ok")]);
    start.reject(new Error("no such job"));
    await r.clock.run(r.repair.idle());
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain("that failed");
  });

  it("sends the notice once the alert record can be written again", async () => {
    mkdirSync(alertsFile(dir)); // a folder where the record goes: it cannot be written
    const r = rig();
    await look(r, [entry("disk", "down")]);
    expect(r.sent).toEqual([]);
    rmSync(alertsFile(dir), { recursive: true });
    await look(r, [entry("disk", "down")]);
    expect(r.sent).toHaveLength(1);
    await look(r, [entry("disk", "down")]);
    expect(r.sent).toHaveLength(1);
  });
});

describe("close", () => {
  it("during the start: no check and no notice", async () => {
    const start = deferred<string>();
    let checks = 0;
    const r = rig({ service: { remote: false, installed: () => true, start: () => start.promise }, recheck: async () => (checks++, "down") });
    r.repair.observe(serviceDown());
    await tick();
    r.repair.close();
    start.resolve("late");
    await r.clock.run(r.repair.idle());
    expect([checks, r.sent.length]).toEqual([0, 0]);
  });

  it("during the wait: no check, no notice, and no later start", async () => {
    let checks = 0;
    const r = rig({ recheck: async () => (checks++, "down") });
    r.repair.observe(serviceDown());
    await tick();
    r.repair.close();
    await r.clock.run(r.repair.idle());
    r.repair.observe([entry("disk", "down")]);
    expect([r.starts(), checks, r.sent.length]).toEqual([1, 0, 0]);
  });

  it("during a stop request: no further request, the folder stays and the lock is free", async () => {
    const runs = [seedRun("one"), seedRun("two")];
    let requests = 0;
    const r = rig({
      recheck: async () => "ok",
      staleRuns: async () => runs,
      client: () => ({
        request: (_req, o) => {
          requests++;
          return new Promise((_done, fail) => o?.signal?.addEventListener("abort", () => fail(new Error("cancelled"))));
        },
      }),
    });
    r.repair.observe(serviceDown());
    await r.clock.run((async () => {
      while (!requests) await tick();
    })());
    r.repair.close();
    await r.repair.idle();
    expect(requests).toBe(1);
    expect(existsSync(join(runs[0]!.runDir, "container"))).toBe(true);
    takeRunDriver(runs[0]!.runDir, 0).release();
  });
});

describe("the alert", () => {
  it("has a key for the dependency and its down period, and keeps the fix when the reason is long", () => {
    const a = dependencyAlert({ id: "docker", name: "Docker", reason: "x".repeat(900), since: "2026-12-19T08:00:00.000Z" });
    expect(a).toMatchObject({ kind: "dependency", key: "dependency|docker|2026-12-19T08:00:00.000Z", title: "Foundry · Docker is down" });
    expect(a.text.length).toBe(500);
    expect(a.text.endsWith(" Fix: start Docker")).toBe(true);
  });

  it("says new runs wait only for the container service and Docker", () => {
    const of = (id: string) => dependencyAlert({ id, name: id, reason: "down", since: "s" }).text;
    expect(of("container-service")).toContain("New runs wait");
    expect(of("disk")).not.toContain("New runs wait");
    expect(of("disk")).toContain("cannot fix this itself");
  });
});

describe("the health cache", () => {
  it("tells a listener after every check, also when the listener throws", async () => {
    const seen: string[][] = [];
    const health = new DependencyHealth({
      checks: { containersOn: () => true, askContainers: async () => ({ ok: true, state: "absent" }), disk: () => ({ state: "down", reason: "full" }) },
      onChecked: (e) => {
        seen.push(e.map((x) => x.id));
        throw new Error("listener");
      },
    });
    await health.refresh();
    await health.refreshContainers();
    expect(seen).toHaveLength(3);
    expect(health.entries().map((e) => e.id)).toEqual(["container-service", "docker", "claude-sign-in", "codex-sign-in", "gh-sign-in", "disk"]);
  });
});
