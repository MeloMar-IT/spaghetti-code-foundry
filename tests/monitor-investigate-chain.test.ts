import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { findingsFile, loadFindings, saveFindings, type Finding } from "../src/monitor/findings.js";
import type { Monitor } from "../src/monitor/monitor.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The real chain: the watcher manager's wiring, the monitor, a real detector, the reporter, the investigator, fake `claude` and fake `gh`.
let gh: ReturnType<typeof fakeGithub>;
let data: string;
const saved = { ...process.env };
const LIMIT = "gh: API rate limit exceeded for the user";

beforeEach(() => {
  gh = fakeGithub();
  data = mkdtempSync(join(gh.tmp, "data-"));
  process.env.FACTORY_HOME = data;
  delete process.env.FACTORY_NO_MONITOR_MODEL;
});
afterEach(() => {
  gh.restore();
  delete process.env.FAKE_INVESTIGATE;
  process.env.FACTORY_HOME = saved.FACTORY_HOME;
  process.env.FACTORY_NO_MONITOR_MODEL = saved.FACTORY_NO_MONITOR_MODEL;
  rmSync(data, { recursive: true, force: true });
});

const config = (): Config => ConfigSchema.parse({ watchers: [{ id: "mon", source: "monitor", every: "5m" }], monitor: { report_to: "acme/app", cooldown_minutes: 0 } });

/** One check of the monitor; the server log it reads is given by `logText` at the time of the check. */
async function check(cfg: Config, logText: () => string): Promise<void> {
  const runsDir = join(data, "runs");
  const manager = new WatcherManager({
    scheduler: new Scheduler({ runsDir, config: () => cfg }), config: () => cfg, runsDir, repo: gh.tmp, log: () => {}, claudeBin,
    serverLog: () => [{ at: new Date().toISOString(), text: logText() }],
  });
  manager.sync();
  const monitor = (manager as unknown as { monitor: { monitor: Monitor } }).monitor.monitor;
  try {
    await monitor.busy();
    await monitor.tick(true);
  } finally {
    manager.stopAll();
    await monitor.busy();
  }
}

const stored = () => loadFindings().findings.find((f) => f.detector === "github-limit")!;
const items = (cfg: Config) => {
  const ctx = {
    config: () => cfg,
    scheduler: { list: () => [], slimRuns: () => [], briefs: () => [], queue: () => ({ pending: [], active: [] }), runIndexReady: () => true, whenIndexReady: async () => {}, ownerOf: () => undefined, get: () => undefined, slimOf: () => undefined, statusOf: () => undefined, isActive: () => false },
    watchers: { tracked: () => [], statuses: () => [{ id: "mon", source: "monitor", enabled: true }], startedAt: new Date() },
  } as unknown as ApiContext;
  return turnFor(ctx).all.filter((i) => i.key.startsWith("monitor|needs|"));
};

describe("the monitor investigates before it files", () => {
  it("one-off: no issue is made", async () => {
    process.env.FAKE_INVESTIGATE = '{"verdict":"one-off"}';
    await check(config(), () => LIMIT);
    expect(stored()).toMatchObject({ investigation: { verdict: "one-off" } });
    expect(stored().due).toBeUndefined();
    expect(gh.createdBodies()).toEqual([]);
  });

  it("person: Your turn has the to-do and a button, and no issue is made", async () => {
    process.env.FAKE_INVESTIGATE = '{"verdict":"person","todo":"Wait until the request limit resets."}';
    const cfg = config();
    await check(cfg, () => LIMIT);
    expect(gh.createdBodies()).toEqual([]);
    expect(stored().needsYou).toBeDefined();
    const [item] = items(cfg);
    expect(item!.next).toMatchObject({ who: "You", action: "Wait until the request limit resets.", monitor: { act: "person" } });
  });

  it("person, then the cause changes: the old verdict and its item end, and the new cause is investigated (#1358)", async () => {
    const cfg = config();
    process.env.FAKE_INVESTIGATE = '{"verdict":"person","todo":"Wait until the request limit resets."}';
    await check(cfg, () => LIMIT);
    expect(stored().needsYou).toBeDefined();
    // The same fingerprint (the core limit) with a different log line: a different episode.
    process.env.FAKE_INVESTIGATE = '{"verdict":"bug","cause":"The calls are not spread out.","where":["src/github.ts"]}';
    await check(cfg, () => "gh: API rate limit exceeded for the installation");
    // The story is made from the new verdict; the verdict is dropped with the story it made.
    expect(stored()).toMatchObject({ report: { repo: "acme/app" } });
    expect(stored().investigation).toBeUndefined();
    expect(stored().needsYou).toBeUndefined();
    expect(items(cfg)).toEqual([]);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]!.body).toContain("## Cause\n\nThe calls are not spread out.");
  });

  it("a person verdict stored before the episode existed does not keep its item: the next check asks again and files the story (#1358)", async () => {
    // Written as an install from before #1358 has it: a person's verdict and item, no episode.
    const old = new Date(Date.now() - 60_000).toISOString();
    const legacy: Finding = {
      detector: "github-limit", fingerprint: "github-limit|core", severity: "critical", summary: "GitHub's request limit (core) was hit.", about: "foundry",
      evidence: { counts: { hits: 1 }, lines: [LIMIT], steps: [] }, firstSeen: old, lastSeen: old, count: 3, streak: 3, gone: false,
      needsYou: old, investigation: { at: old, for: "acme/app", verdict: "person", todo: "Wait until the request limit resets." } as Finding["investigation"],
    };
    saveFindings([legacy], findingsFile());
    process.env.FAKE_INVESTIGATE = '{"verdict":"bug","cause":"The calls are not spread out.","where":["src/github.ts"]}';
    const cfg = config();
    await check(cfg, () => LIMIT);
    expect(stored().needsYou).toBeUndefined();
    expect(items(cfg)).toEqual([]);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]!.body).toContain("## Cause\n\nThe calls are not spread out.");
  });

  it("bug story: the issue has the cause, where to look and how to see it again", async () => {
    process.env.FAKE_INVESTIGATE = '{"verdict":"bug","cause":"The calls are not spread out.","where":["src/github.ts"],"reproduce":["Read the limit as someone@example.invalid with ghp_FAKEFAKEFAKE in /Users/somebody/x."]}';
    await check(config(), () => LIMIT);
    const body = gh.createdBodies()[0]!.body;
    expect(body).toContain("## Cause\n\nThe calls are not spread out.");
    expect(body).toContain("- src/github.ts");
    expect(body).toContain("## How to see it again");
    expect(body).not.toMatch(/somebody|example\.invalid|ghp_/);
    expect(stored().report).toMatchObject({ repo: "acme/app" });
  });
});
