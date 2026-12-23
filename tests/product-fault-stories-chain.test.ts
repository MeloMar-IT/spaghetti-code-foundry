import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { switchStories } from "../src/monitor/guard.js";
import type { Monitor } from "../src/monitor/monitor.js";
import { mergeAlert } from "../src/product-faults/model.js";
import { FAULT_PROBLEM_CREATE } from "../src/product-faults/stories.js";
import { listProductFaults, readFaultStories } from "../src/product-faults/store.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// The chain of #1804 through a real WatcherManager and a normal monitor check: the real guard file, the real policy of the watcher's flow,
// the real fault and story files and monitor log, and the fake `gh`. Only the cases that need the whole wiring are here; the decisions are in
// product-fault-stories.test.ts.

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const REPO = "acme/shop";
const SHA = "a".repeat(40);

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  kc = fakeKeychain();
  gh = fakeGithub();
  saved = Object.fromEntries(["FACTORY_HOME", "FACTORY_NO_MONITOR_MODEL"].map((k) => [k, process.env[k]]));
  home = mkdtempSync(join(gh.tmp, "data-"));
  process.env.FACTORY_HOME = home;
  delete process.env.FACTORY_NO_MONITOR_MODEL;
  Object.assign(process.env, { FAKE_GH_STORIES: "1" });
});
afterEach(() => {
  gh.restore();
  kc.remove();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const faultFile = () => join(home, "product-faults.json");
const plant = () => {
  const f = mergeAlert([], { repo: REPO, title: "TypeError: x", frame: "at f (app.js:1:2)", text: "boom in the parser" }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault;
  const fault = { ...f, investigation: { at: new Date().toISOString(), base: SHA, verdict: "bug", commit: SHA, cause: "The parser drops the last line.", evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"] } };
  writeFileSync(faultFile(), JSON.stringify({ version: 1, faults: [fault] }));
  return fault;
};

/** One normal check of the monitor of a manager that has an issues watcher for the repository. */
async function check(config: Record<string, unknown> = {}): Promise<void> {
  const cfg = ConfigSchema.parse({
    watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "shop", source: "issues", github_repo: REPO, every: "1h", flow: "github-issue" }],
    product_signals: { repositories: { [REPO]: {} } },
    monitor: { cooldown_minutes: 0 },
    ...config,
  });
  const manager = new WatcherManager({ scheduler: new Scheduler({ runsDir: join(home, "runs"), config: () => cfg }), config: () => cfg, runsDir: join(home, "runs"), repo: gh.tmp, log: () => {}, claudeBin });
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

describe("a monitor check makes the bug story of a fault", () => {
  it("in a private repository: one story, once, with the line in the monitor log", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    const f = plant();
    await check();
    const made = gh.createdBodies().filter((b) => b.title.startsWith("Product fault"));
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain("```text\nboom in the parser\n```");
    expect(readFaultStories(faultFile()).map.get(f.id)?.issue).toBeGreaterThan(0);
    const log = readFileSync(join(home, "monitor-log.jsonl"), "utf8");
    expect(log.split("\n").filter((l) => l.includes('"story-made"') && l.includes('"product-fault"'))).toHaveLength(1);
    await check();
    expect(gh.createdBodies().filter((b) => b.title.startsWith("Product fault"))).toHaveLength(1);
  });

  it("in a public repository: the summary only, and no alert text anywhere in a call to GitHub", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "public";
    plant();
    await check({ server: { public_url: "https://foundry.example.invalid" } });
    const made = gh.createdBodies().filter((b) => b.title.startsWith("Product fault"));
    expect(made).toHaveLength(1);
    expect(made[0]!.body).not.toContain("boom in the parser");
    expect(made[0]!.body).toContain("https://foundry.example.invalid/#/product-faults/");
    expect(gh.ghLog()).not.toContain("boom in the parser");
  });

  it("not while bug stories are switched off: no call about issues, and the reason shows in the list", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    switchStories("off", "cli");
    plant();
    await check();
    expect(gh.createdBodies().filter((b) => b.title.startsWith("Product fault"))).toHaveLength(0);
    expect(gh.ghLog()).not.toContain("repos/acme/shop");
    expect(listProductFaults(REPO, faultFile()).faults[0]!.problem).toContain("switched off");
  });

  it("recovers after a create the answer of which got lost: the next check takes the story up and makes no second one", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    process.env.FAKE_GH_FAIL_API = "create";
    const f = plant();
    await check();
    expect(listProductFaults(REPO, faultFile()).faults[0]!.problem).toBe(FAULT_PROBLEM_CREATE);
    expect(readFaultStories(faultFile()).map.get(f.id)?.pending).toBeDefined();
    expect(existsSync(join(home, "monitor-log.jsonl")) ? readFileSync(join(home, "monitor-log.jsonl"), "utf8") : "").not.toContain("product-fault");
    delete process.env.FAKE_GH_FAIL_API;
    await check();
    expect(gh.createdBodies().filter((b) => b.title.startsWith("Product fault"))).toHaveLength(1);
    expect(readFaultStories(faultFile()).map.get(f.id)?.issue).toBeGreaterThan(0);
  });

  it("makes no second story while the search cannot yet show a create whose answer got lost, in a repository past the listing cap", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    process.env.FAKE_GH_FAIL_API = "create";
    const f = plant();
    await check();
    delete process.env.FAKE_GH_FAIL_API;
    process.env.FAKE_GH_PAGES_FULL = "1";
    try {
      await check();
    } finally {
      delete process.env.FAKE_GH_PAGES_FULL;
    }
    expect(gh.createdBodies().filter((b) => b.title.startsWith("Product fault"))).toHaveLength(0);
    expect(gh.ghLog()).toContain("search/issues?");
    expect(readFaultStories(faultFile()).map.get(f.id)?.pending).toBeDefined();
  });
});
