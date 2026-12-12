// The wait for the run's own Docker (#1240): polling with a fake clock and a fake probe, plus one probe on a real socket in this process.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { probeEngine, socketOfHost, waitForEngine } from "../tools/containers/engine-wait.mjs";

/** A clock that moves only when the fake sleep is called. */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe("waitForEngine", () => {
  it("answers as soon as a probe answers, without sleeping", async () => {
    const clock = fakeClock();
    const asked: number[] = [];
    const ok = await waitForEngine({ socket: "/s", waitMs: 5000, pollMs: 100, now: clock.now, sleep: clock.sleep, probe: async (_s, limit) => (asked.push(limit), true) });
    expect(ok).toBe(true);
    expect(asked).toHaveLength(1);
    expect(clock.now()).toBe(0);
  });

  it("polls until the answer comes, sleeping one poll between probes", async () => {
    const clock = fakeClock();
    let calls = 0;
    const ok = await waitForEngine({ socket: "/s", waitMs: 5000, pollMs: 100, now: clock.now, sleep: clock.sleep, probe: async () => ++calls === 4 });
    expect(ok).toBe(true);
    expect(calls).toBe(4);
    expect(clock.now()).toBe(300);
  });

  it("gives up at the deadline and returns false, never waiting past it", async () => {
    const clock = fakeClock();
    let calls = 0;
    const ok = await waitForEngine({ socket: "/s", waitMs: 1000, pollMs: 300, now: clock.now, sleep: clock.sleep, probe: async () => (calls++, false) });
    expect(ok).toBe(false);
    expect(clock.now()).toBe(1000); // the last sleep is cut to what is left
    expect(calls).toBe(5); // probes at 0, 300, 600, 900 and the deadline
  });

  it("limits each probe to what is left of the wait, and to at least a second", async () => {
    const clock = fakeClock();
    const limits: number[] = [];
    await waitForEngine({ socket: "/s", waitMs: 2500, pollMs: 1000, now: clock.now, sleep: clock.sleep, probe: async (_s, limit) => (limits.push(limit), false) });
    expect(limits[0]).toBe(2500);
    expect(limits.at(-1)).toBe(1000);
    expect(Math.min(...limits)).toBeGreaterThanOrEqual(1000);
  });
});

describe("socketOfHost", () => {
  it("takes the socket of a unix address and nothing else", () => {
    expect(socketOfHost("unix:///tmp/scf-docker/docker.sock")).toBe("/tmp/scf-docker/docker.sock");
    expect(socketOfHost("tcp://127.0.0.1:2375")).toBeUndefined();
    expect(socketOfHost(undefined)).toBeUndefined();
  });
});

describe("probeEngine on a real socket in this process", () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-wait-"));
  const socket = join(dir, "d.sock");
  let server: Server | undefined;
  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("is true for a 200 answer to GET /version, and false when nothing listens", async () => {
    expect(await probeEngine(socket, 1000)).toBe(false);
    server = createServer((req, res) => {
      res.end(req.url === "/version" ? '{"Version":"27.0.0"}' : "");
    });
    await new Promise<void>((r) => server!.listen(socket, () => r()));
    expect(await probeEngine(socket, 1000)).toBe(true);
  });
});
