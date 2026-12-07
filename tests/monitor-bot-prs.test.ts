import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { botPrAsks, botPrsResolved, type BotPrsState } from "../src/bot-prs.js";
import { ciWatchFile, writeCi } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { DETECTORS } from "../src/monitor/detectors.js";
import { findingsFile, loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";

let tmp: string;
let saved: string | undefined;
let runsDir: string;
const config = ConfigSchema.parse({});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "monitor-bot-prs-"));
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = tmp;
  runsDir = join(tmp, "runs");
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const put = (over: Partial<BotPrsState> = {}) => {
  const at = "2026-01-01T00:00:00Z";
  writeCi(ciWatchFile(runsDir), "acme/app", { repo: "acme/app", main: "main", checkedAt: at, workflows: {}, botPrs: { setting: "ask", checkedAt: at, readAt: at, since: at, open: 2, titles: ["Bump a"], closed: [], ...over } });
};

/** What Your turn shows of the monitor's findings. */
const items = () => {
  const ctx = {
    config: () => config,
    scheduler: { list: () => [], slimRuns: () => [], briefs: () => [], queue: () => ({ pending: [], active: [] }), runIndexReady: () => true, whenIndexReady: async () => {}, ownerOf: () => undefined, get: () => undefined, slimOf: () => undefined, statusOf: () => undefined, isActive: () => false },
    watchers: { tracked: () => [], statuses: () => [{ id: "mon", source: "monitor", enabled: true }], startedAt: new Date() },
  } as unknown as ApiContext;
  return turnFor(ctx).all.filter((i) => i.key.startsWith("monitor|ask|"));
};

describe("the bot-prs finding", () => {
  const monitor = () => new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
    scheduler: new Scheduler({ runsDir, config: () => config }), watchers: () => [], thresholds: () => config.monitor, log: () => {},
    file: findingsFile(), detectors: DETECTORS.filter((d) => d.name === "bot-prs"),
    botPrs: () => botPrAsks(ciWatchFile(runsDir)), botPrsResolved: () => botPrsResolved(ciWatchFile(runsDir)),
  });

  it.each([["keep", { setting: "keep" }], ["close", { setting: "close" }], ["a read with none", { open: 0, since: undefined }]] as const)(
    "is one item, kept on a failed read and gone after %s", async (_name, over) => {
      const m = monitor();
      put();
      await m.tick(true);
      await m.tick(true);
      expect(loadFindings(findingsFile()).findings).toMatchObject([{ fingerprint: "bot-prs|acme/app", gone: false, count: 2 }]);
      expect(items()).toHaveLength(1);
      put({ error: "The pull requests could not be read: boom" });
      await m.tick(true);
      expect(loadFindings(findingsFile()).findings).toMatchObject([{ gone: false }]);
      put(over);
      await m.tick(true);
      expect(loadFindings(findingsFile()).findings).toMatchObject([{ gone: true }]);
      expect(items()).toEqual([]);
    });

  it("is wired for watched repositories only", async () => {
    put();
    const watched = ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "5m" }] });
    const manager = new WatcherManager({ scheduler: new Scheduler({ runsDir, config: () => watched }), config: () => watched, runsDir, repo: tmp, log: () => {} } as unknown as ConstructorParameters<typeof WatcherManager>[0]);
    (manager as unknown as { syncMonitor(cfg: unknown): void }).syncMonitor(watched.watchers[0]);
    const d = (manager as unknown as { monitor: { monitor: Monitor } }).monitor.monitor;
    try {
      const deps = (d as unknown as { d: { botPrs: () => unknown[]; botPrsResolved: () => string[] } }).d;
      expect(deps.botPrs()).toEqual([]);
      put({ setting: "keep" });
      expect(deps.botPrsResolved()).toEqual(["bot-prs|acme/app"]);
    } finally {
      d.stop();
      await d.busy();
    }
  });
});
