import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { handleRequest } from "../src/containers/service.js";
import { parseFlow } from "../src/flow/load.js";
import { DependencyHealth, serverDependencyChecks } from "../src/health/dependencies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { harness, hold, makeRoot, type Harness } from "./containers-helpers.js";

// The real client, socket and container service handler answer the health check; only Docker is faked at its command
// boundary (#1598). No timer of this file waits in real time.

let root: string;
let h: Harness;
let service: Server;
let sockets: Set<Socket>;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  root = makeRoot();
  writeFileSync(join(root, "token"), "0".repeat(32)); // a clearly fake token
  sockets = new Set();
  service = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString();
      const line = buf.split("\n")[1]; // the first line is the token
      if (line === undefined || !buf.endsWith("\n")) return;
      void handleRequest(line, h.o, h.st).then((r) => socket.end(`${JSON.stringify(r)}\n`));
    });
  });
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  env = {
    SCF_CONTAINERS_URL: `tcp://127.0.0.1:${(service.address() as AddressInfo).port}`,
    SCF_CONTAINERS_TOKEN_FILE: join(root, "token"),
    FACTORY_NO_DEPENDENCY_PROBE: "1",
  };
});
beforeEach(() => {
  h = harness(root);
});
afterEach(() => vi.useRealTimers());
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => service.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

const makeHealth = (log?: (line: string) => void) =>
  new DependencyHealth({ checks: serverDependencyChecks({ home: root, env, containersOn: () => true }), ...(log ? { log } : {}) });

describe("the health check against the real container service", () => {
  it("holds a new run while Docker does not answer and starts it once Docker answers, also when the log fails", async () => {
    const health = makeHealth(() => {
      throw new Error("the log is broken");
    });
    const repo = join(root, "repo");
    mkdirSync(join(root, "queue", "runs"), { recursive: true });
    mkdirSync(repo);
    const started: string[] = [];
    const s = new Scheduler({
      runsDir: join(root, "queue", "runs"),
      config: () => ConfigSchema.parse({}),
      onProblem: () => {},
      containerService: { down: () => health.containersDown(), dockerDown: () => health.dockerDown(), stale: () => health.containersStale(), recheck: () => health.refreshContainers() },
    });
    (s as unknown as { start: (q: { source?: string }) => void }).start = (q) => void started.push(q.source!);
    try {
      h.mem.fail.add("ps");
      await health.refreshContainers();
      expect(health.dockerDown()).toBe(true);
      const flow = parseFlow('name: plain\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
      const id = s.submit({ kind: "run", flow, task: "t", repo, vars: {} }, { source: "ui" });
      expect(started).toEqual([]);
      expect(s.queue().pending.find((p) => p.runId === id)?.limit).toBe("docker");
      h.mem.fail.delete("ps");
      await health.refreshContainers();
      expect(health.containersDown()).toBeUndefined();
      s.recheck();
      expect(started).toEqual(["ui"]);
    } finally {
      s.close();
    }
  });

  it("does not read a Docker that needs four seconds as down", async () => {
    const docker = hold(h.mem, "ps");
    const health = makeHealth();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const waited = health.waitForContainers(); // as a server start does
    await docker.arrived;
    await vi.advanceTimersByTimeAsync(4000);
    await waited; // the start goes on; the request is still out
    expect(health.containersDown()).toBeUndefined();
    expect(health.containersStale()).toBe(true);
    docker.release();
    await health.refreshContainers(); // joins that request
    expect(health.containersDown()).toBeUndefined();
    expect(health.containersStale()).toBe(false);
  });

  it("reads a service that never answers as down after its own deadline", async () => {
    const docker = hold(h.mem, "ps");
    const health = makeHealth();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = health.refreshContainers();
    await docker.arrived;
    await vi.advanceTimersByTimeAsync(36_000);
    await asked;
    expect(health.containersDown()).toContain("did not answer in time");
    docker.release();
  });

  it("ends a request that is out when it is closed", async () => {
    const docker = hold(h.mem, "ps");
    const health = makeHealth();
    const asked = health.refreshContainers();
    await docker.arrived;
    health.close();
    await asked;
    expect(health.containersDown()).toBeUndefined();
    docker.release();
  });
});
