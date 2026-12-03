import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { RunIndex } from "../src/engine/run-index.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { addRepoWatcher, repoWatchersPath } from "../src/repos/watchers.js";
import type { ServerOptions } from "../src/server/server.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain } from "./helpers/keychain.js";
import { freePort, startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { folderSnapshot } from "./helpers/snapshot.js";

// A warm-up start: nothing is written and no work starts before begin().

let gh: ReturnType<typeof fakeGithub>;
let kc: ReturnType<typeof fakeKeychain>;
let home: string;
let runsDir: string;
let saved: Record<string, string | undefined>;
let logs: string[];
let server: Awaited<ReturnType<typeof startTestServer>> | undefined;

beforeEach(() => {
  gh = fakeGithub();
  kc = fakeKeychain();
  saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_RUN_INDEX_SYNC: process.env.FACTORY_RUN_INDEX_SYNC };
  home = mkdtempSync(join(tmpdir(), "warm-up-"));
  runsDir = join(gh.tmp, "runs");
  mkdirSync(runsDir, { recursive: true });
  process.env.FACTORY_HOME = home;
  logs = [];
});
afterEach(async () => {
  const s = server;
  server = undefined;
  s?.close(); // first: a server that never began holds its queue, so waiting for idle would not end
  vi.restoreAllMocks();
  kc.remove();
  gh.restore();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A scheduler that only edits the queue file, as another server does. */
function otherServer() {
  const repo = join(gh.tmp, "repo"); // not in the data folder
  mkdirSync(repo, { recursive: true });
  const s = new Scheduler({ runsDir, queueFile: join(home, "queue.json"), config: () => ConfigSchema.parse({}) });
  s.drain();
  const flow = parseFlow('name: quick\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
  return { s, submit: () => s.submit({ kind: "run", flow, task: "t", repo, vars: {} }, { source: "ui" }) };
}

const start = async (o: Partial<ServerOptions> = {}) =>
  (server = await startTestServer({ repo: gh.tmp, runsDir, claudeBin, warmUp: true, log: (m) => void logs.push(m), ...o }));

async function repoWatcher() {
  const user = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "admin" });
  const repo = addRepo(user.id, { url: "acme/app" });
  addRepoWatcher(repo.id, { id: "app-w" });
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });

describe("a warm-up server", () => {
  it("answers only /api/ready, starts nothing and writes nothing", async () => {
    await repoWatcher();
    const other = otherServer();
    const id = other.submit();
    other.s.close();
    const probe = vi.fn(async () => ({ code: 1, stdout: "", stderr: "" }));
    const stages: string[] = [];
    const before = folderSnapshot(home, runsDir);
    const { base, ctx } = await start({ onStage: (s) => void stages.push(s), signInProbe: probe as never });
    expect(stages).toEqual(["config", "plugins", "index", "listening"]);

    expect((await fetch(`${base}/api/ready`)).status).toBe(200);
    expect((await fetch(`${base}/api/ready`, { headers: { "x-forwarded-for": "10.0.0.1" } })).ok).toBe(false);
    for (const authorization of ["Bearer broken", `Bearer scfs_${"a".repeat(43)}`]) {
      expect((await fetch(`${base}/api/ready`, { headers: { authorization } })).status).toBe(200);
      expect((await fetch(`${base}/api/runs`, { headers: { authorization } })).status).toBe(503);
      await fetch(`${base}/api/session`, { headers: { authorization, origin: "http://elsewhere.example" } });
    }
    const session = await fetch(`${base}/api/session`);
    expect(session.status).toBe(503);
    expect(session.headers.get("retry-after")).toBe("5");
    expect(await session.json()).toEqual({ error: "the server is starting" });
    expect((await fetch(`${base}/api/session`, { method: "POST", body: "{}" })).status).toBe(503);
    expect((await fetch(`${base}/plugins/x/a.js`)).status).toBe(503);

    expect(ctx.scheduler.isQueued(id)).toBe(true);
    expect(ctx.scheduler.lastPump()).toBeUndefined();
    expect(ctx.watchers.tracked()).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(folderSnapshot(home, runsDir)).toEqual(before);

    server!.close(); // before begin: still nothing written
    server = undefined;
    expect(folderSnapshot(home, runsDir)).toEqual(before);
  });

  it("begins on the new port with fresh state: the probe first, then the queue as it is now", async () => {
    await repoWatcher();
    const other = otherServer();
    const removed = other.submit();
    // a stored watcher whose repository is gone
    const stored = JSON.parse((await import("node:fs")).readFileSync(repoWatchersPath(), "utf8"));
    const text = JSON.stringify(stored).replaceAll(/"repoId":"[^"]+"/g, '"repoId":"00000000-0000-4000-8000-000000000000"');
    writeFileSync(repoWatchersPath(), text);

    const order: string[] = [];
    const probe = async () => {
      order.push(`probe, queued: ${server!.ctx.scheduler.lastPump() === undefined}`);
      return { code: 0, stdout: '{"loggedIn": true}', stderr: "" };
    };
    delete process.env.FACTORY_NO_SIGN_IN_PROBE;
    try {
      const { base, ctx, begin } = await start({ watchers: false, signInProbe: probe as never });
      other.s.cancel(removed);
      const added = other.submit();
      other.s.close();
      const port = await freePort();
      const url = await begin!(port);
      expect(url).toContain(`:${port}`);
      await expect(fetch(`${base}/api/ready`)).rejects.toThrow();
      expect((await fetch(`http://127.0.0.1:${port}/api/session`)).status).not.toBe(503);
      expect(order[0]).toBe("probe, queued: true");
      expect(ctx.scheduler.isQueued(removed)).toBe(false);
      await waitFor(() => expect(ctx.scheduler.get(added)?.status).toBe("succeeded"));
      expect(ctx.scheduler.get(removed)).toBeUndefined();
      expect(logs.some((l) => l.includes('removed leftover watcher "app-w"'))).toBe(true);
      await expect(begin!(port)).rejects.toThrow("already begun");
    } finally {
      process.env.FACTORY_NO_SIGN_IN_PROBE = "1";
    }
  });

  it("builds the live run index and starts its refresh only in begin()", async () => {
    delete process.env.FACTORY_RUN_INDEX_SYNC;
    const started = vi.spyOn(RunIndex.prototype, "start");
    const { ctx, begin } = await start({ watchers: false });
    expect(ctx.scheduler.runIndexReady()).toBe(true);
    expect(started).not.toHaveBeenCalled();
    await begin!(await freePort());
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("schedules no retry for an unreadable watcher store", async () => {
    await repoWatcher();
    writeFileSync(repoWatchersPath(), "{ broken");
    const timers = vi.spyOn(globalThis, "setTimeout");
    await start({ watcherRetryMs: 12_345 });
    expect(logs.some((l) => l.startsWith("repo-watchers: "))).toBe(true);
    expect(timers.mock.calls.filter((c) => c[1] === 12_345)).toEqual([]);
  });

  it("writes nothing and starts nothing when the new port is busy", async () => {
    const other = otherServer();
    const id = other.submit();
    other.s.close();
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", () => r()));
    try {
      const before = folderSnapshot(home, runsDir);
      const { ctx, begin } = await start({ watchers: false });
      await expect(begin!((busy.address() as { port: number }).port)).rejects.toThrow("EADDRINUSE");
      expect(ctx.scheduler.isQueued(id)).toBe(true);
      server!.close();
      server = undefined;
      expect(folderSnapshot(home, runsDir)).toEqual(before);
    } finally {
      busy.close();
    }
  });
});
