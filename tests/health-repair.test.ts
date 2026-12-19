// The self-repair and the notices of dependencies (#1599): a fake clock, fake service hosts and a fake container client.
// Temporary folders only; no server, no launchctl, no systemctl.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import { RunHeldError, takeRunDriver } from "../src/engine/run-driver.js";
import { loadRun, saveRun, type RunStatus, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { DependencyHealth, type DependencyEntry, type DependencyId, type DependencyState } from "../src/health/dependencies.js";
import {
  containerServiceControl, DependencyRepair, PERIODS_FILE, staleRunContainers, type RepairOptions, type ServiceControl, type StaleRun,
} from "../src/health/repair.js";
import type { SystemdHost } from "../src/platform/linux-services.js";
import { alertsFile, claimAlerts, dependencyAlert, type Alert } from "../src/reliability/alerts.js";
import type { ServiceHost } from "../src/service.js";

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

  it("lists only ended runs that are not busy and still have a folder", () => {
    const brief = (runId: string, status: RunStatus) => ({ runId, dirName: runId, runDir: join(dir, runId), status, flow: "f", startedAt: "", updatedAt: "" });
    const briefs = [brief("a", "succeeded"), brief("b", "stopped"), brief("c", "waiting"), brief("d", "failed"), brief("e", "cancelled"), brief("f", "failed")];
    const found = staleRunContainers(briefs, { busy: (id) => id === "d", hasFolder: (p) => !p.endsWith("f") });
    expect(found.map((x) => x.runId)).toEqual(["a", "e"]);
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
