import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { HEALTH_RUN_ID } from "../src/health/dependencies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import type { ServerOptions } from "../src/server/server.js";
import { freePort, startTestServer } from "./helpers/port.js";

// The real server, health cache and queue against a stand-in for the container service on this computer (#1598).

let tmp: string;
let runsDir: string;
let saved: Record<string, string | undefined>;
let service: Server;
let sockets: Set<Socket>;
let mode: "up" | "down" | "hang";
let ops: string[];
let server: Awaited<ReturnType<typeof startTestServer>> | undefined;

beforeEach(async () => {
  saved = { FACTORY_HOME: process.env.FACTORY_HOME, SCF_CONTAINERS_URL: process.env.SCF_CONTAINERS_URL, SCF_CONTAINERS_TOKEN_FILE: process.env.SCF_CONTAINERS_TOKEN_FILE };
  tmp = mkdtempSync(join(tmpdir(), "health-server-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
  mkdirSync(join(tmp, "repo"));
  const home = join(tmp, "home");
  mkdirSync(home);
  writeFileSync(join(home, "config.yaml"), 'containers:\n  runs: "on"\n');
  mode = "down";
  ops = [];
  sockets = new Set();
  service = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString();
      const line = buf.split("\n")[1]; // the first line is the token
      if (line === undefined || !buf.endsWith("\n")) return;
      const { op, runId } = JSON.parse(line) as { op: string; runId?: string };
      ops.push(runId === HEALTH_RUN_ID ? "health" : op);
      if (mode === "hang") return;
      if (mode === "down") return void socket.destroy();
      socket.end(`${JSON.stringify(op === "status" ? { ok: true, state: "absent" } : { ok: false, error: "refused by the stand-in" })}\n`);
    });
  });
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  mkdirSync(join(home, "containers"));
  writeFileSync(join(home, "containers", "token"), "0".repeat(32)); // a clearly fake token
  process.env.FACTORY_HOME = home;
  process.env.SCF_CONTAINERS_URL = `tcp://127.0.0.1:${(service.address() as AddressInfo).port}`;
  process.env.SCF_CONTAINERS_TOKEN_FILE = join(home, "containers", "token");
});
afterEach(async () => {
  server?.close();
  server = undefined;
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => service.close(() => r()));
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A run queued by an earlier server, saved in the queue file. */
function queuedBefore(): string {
  const s = new Scheduler({ runsDir, queueFile: join(process.env.FACTORY_HOME!, "queue.json"), config: () => ConfigSchema.parse({}) });
  s.drain();
  const flow = parseFlow('name: quick\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
  const id = s.submit({ kind: "run", flow, task: "t", repo: join(tmp, "repo"), vars: {} }, { source: "ui" });
  s.close();
  return id;
}

const start = async (o: Partial<ServerOptions> = {}) => (server = await startTestServer({ repo: join(tmp, "repo"), runsDir, containersRecheckMs: 20, ...o }));
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const healthAsks = () => ops.filter((o) => o === "health").length;
const limitOf = (id: string) => server!.ctx.scheduler.queue().pending.find((p) => p.runId === id)?.limit;

describe("the server while the run container service is down", () => {
  it("holds a restored run, starts it once the service answers, and checks again after it failed", async () => {
    const id = queuedBefore();
    const { ctx } = await start();
    await waitFor(() => expect(limitOf(id)).toBe("containers"));
    expect(ctx.scheduler.isQueued(id)).toBe(true);
    mode = "up";
    // the recheck timer releases it; the stand-in refuses the container, so the run fails
    await waitFor(() => expect(ctx.scheduler.get(id)?.status).toBe("failed"));
    const failedAt = ops.lastIndexOf("start");
    expect(failedAt).toBeGreaterThan(-1);
    await waitFor(() => expect(ops.slice(failedAt)).toContain("health"));
  });

  it("closes while a check is out, and starts nothing after that", async () => {
    const id = queuedBefore();
    const { ctx } = await start();
    await waitFor(() => expect(limitOf(id)).toBe("containers"));
    mode = "hang";
    const before = healthAsks();
    await waitFor(() => expect(healthAsks()).toBeGreaterThan(before));
    server!.close();
    server = undefined;
    for (const s of sockets) s.destroy(); // the pending check ends now
    await new Promise<void>((r) => setImmediate(r));
    expect(ctx.scheduler.isQueued(id)).toBe(true);
    expect(ops).not.toContain("start");
  });

  it("asks nothing while warming up, and holds the queue from begin()", async () => {
    const id = queuedBefore();
    const started = await start({ warmUp: true });
    expect(ops).toEqual([]);
    await started.begin!(await freePort());
    expect(healthAsks()).toBeGreaterThan(0);
    await waitFor(() => expect(limitOf(id)).toBe("containers"));
    expect(ops).not.toContain("start");
  });
});
