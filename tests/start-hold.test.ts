import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { addRepoWatcher, repoWatchersPath } from "../src/repos/watchers.js";
import type { ServerOptions } from "../src/server/server.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// A server with `afterListen` (a new version that confirms its start): the heavy start-up work waits for it.

let gh: ReturnType<typeof fakeGithub>;
let kc: ReturnType<typeof fakeKeychain>;
let home: string;
let saved: string | undefined;
let logs: string[];
let server: Awaited<ReturnType<typeof startTestServer>> | undefined;

beforeEach(() => {
  gh = fakeGithub();
  kc = fakeKeychain();
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "start-hold-"));
  process.env.FACTORY_HOME = home;
  logs = [];
});
afterEach(async () => {
  const s = server;
  server = undefined;
  await s?.ctx.scheduler.idle();
  s?.close();
  kc.remove();
  gh.restore();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Saves one queued job, as a server that waited to restart leaves it. */
function saveQueuedJob(): string {
  const repo = join(home, "repo");
  mkdirSync(repo);
  const s = new Scheduler({ runsDir: join(gh.tmp, "runs"), queueFile: join(home, "queue.json"), config: () => ConfigSchema.parse({}) });
  s.drain();
  const id = s.submit({ kind: "run", flow: parseFlow('name: quick\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: "true"}\n'), task: "t", repo, vars: {} }, { source: "ui" });
  s.close();
  return id;
}

const start = async (o: Partial<ServerOptions>) =>
  (server = await startTestServer({ repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, log: (m) => void logs.push(m), ...o }));

const started = (id: string) => !server!.ctx.scheduler.isQueued(id);

describe("a server that confirms its start first", () => {
  it("answers /api/ready during the hook, and starts the queued job only after it", async () => {
    const id = saveQueuedJob();
    let ready = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await start({
      watchers: false,
      afterListen: async (url) => {
        ready = (await fetch(`${url}/api/ready`)).ok;
        await gate;
      },
    });
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 5_000, interval: 10 });
    expect(started(id)).toBe(false);
    release();
    await vi.waitFor(() => expect(started(id)).toBe(true), { timeout: 5_000, interval: 10 });
    expect(JSON.parse(readFileSync(join(home, "queue.json"), "utf8"))).toEqual([]);
  });

  it("says each start-up stage, in order", async () => {
    const stages: string[] = [];
    await start({ watchers: false, onStartStage: (s) => void stages.push(s) });
    expect(stages).toEqual(["plugins", "sweep", "sign-in", "index", "watchers", "listen"]);
  });

  it("goes on when the hook does not settle in time, and when it fails", async () => {
    for (const afterListen of [() => new Promise<void>(() => {}), () => Promise.reject(new Error("no"))]) {
      const id = saveQueuedJob();
      await start({ watchers: false, afterListen, afterListenMaxMs: 100 });
      await vi.waitFor(() => expect(started(id)).toBe(true), { timeout: 5_000, interval: 10 });
      await server!.ctx.scheduler.idle();
      server!.close();
      server = undefined;
      rmSync(join(home, "repo"), { recursive: true, force: true });
    }
  });

  it("starts nothing after close() during the hold", async () => {
    const id = saveQueuedJob();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await start({ afterListen: () => gate });
    s.close();
    release();
    await new Promise((r) => setImmediate(r));
    expect(s.ctx.scheduler.isQueued(id)).toBe(true);
    expect(s.ctx.watchers.tracked()).toEqual([]);
    server = undefined;
  });

  it("starts no watcher before the release, also when the watcher store can be read again meanwhile", async () => {
    const user = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "admin" });
    const repo = addRepo(user.id, { url: "acme/app" });
    addRepoWatcher(repo.id, { id: "app-w" });
    const good = readFileSync(repoWatchersPath(), "utf8");
    writeFileSync(repoWatchersPath(), "{ broken");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { ctx } = await start({ watcherRetryMs: 20, afterListen: () => gate });
    expect(logs.some((l) => l.startsWith("repo-watchers: "))).toBe(true);
    expect(ctx.config().watchers).toEqual([]);

    writeFileSync(repoWatchersPath(), good);
    // the retry timer read the store again: it calls sync(), which must start nothing yet
    await vi.waitFor(() => expect(ctx.config().watchers.map((w) => w.id)).toEqual(["app-w"]), { timeout: 5_000, interval: 10 });
    ctx.watchers.sync(); // as an API route does
    expect(ctx.watchers.tracked()).toEqual([]);
    expect(logs.some((l) => l.includes("watching acme/app"))).toBe(false);

    ctx.scheduler.drain(); // the watcher may look, but no run starts
    release();
    await vi.waitFor(() => expect(logs.some((l) => l.includes("[app-w] watching acme/app"))).toBe(true), { timeout: 5_000, interval: 10 });
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toEqual(["app-w"]);
    await vi.waitFor(() => expect(ctx.watchers.tracked()[0]!.status.lastTick).toBeDefined(), { timeout: 20_000, interval: 50 });
  });
});
