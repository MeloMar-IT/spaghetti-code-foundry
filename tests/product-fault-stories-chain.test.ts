import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { openBreaker, switchStories } from "../src/monitor/guard.js";
import type { Monitor } from "../src/monitor/monitor.js";
import { mergeAlert } from "../src/product-faults/model.js";
import { FAULT_PROBLEM_CREATE } from "../src/product-faults/stories.js";
import { listProductFaults, readFaultStories, saveFaultStory } from "../src/product-faults/story-files.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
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

  const posts = () => gh.createdBodies().filter((b) => b.title.startsWith("Product fault")).length;
  const counted = () => (JSON.parse(readFileSync(join(home, "monitor-stories.json"), "utf8")) as { entries: { detector: string }[] }).entries.filter((e) => e.detector === "product-fault");
  const madeLines = () => readFileSync(join(home, "monitor-log.jsonl"), "utf8").split("\n").filter((l) => l.includes('"story-made"') && l.includes('"product-fault"'));

  it("a create that GitHub refused leaves the fault pending, and the next check makes the story", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    process.env.FAKE_GH_FAIL_API = "create";
    const f = plant();
    await check();
    expect(listProductFaults(REPO, faultFile()).faults[0]!.problem).toBe(FAULT_PROBLEM_CREATE);
    expect(readFaultStories(faultFile()).map.get(f.id)?.pending).toBeDefined();
    expect(existsSync(join(home, "monitor-log.jsonl")) ? readFileSync(join(home, "monitor-log.jsonl"), "utf8") : "").not.toContain("product-fault");
    delete process.env.FAKE_GH_FAIL_API;
    await check();
    expect(posts()).toBe(1);
    expect(readFaultStories(faultFile()).map.get(f.id)?.issue).toBeGreaterThan(0);
  });

  it("recovers after a create whose answer got lost although GitHub kept the issue: no second POST, one count entry", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    process.env.FAKE_GH_LOSE_RESPONSE = "create";
    const f = plant();
    try {
      await check();
    } finally {
      delete process.env.FAKE_GH_LOSE_RESPONSE;
    }
    expect(posts()).toBe(1);
    expect(counted()).toHaveLength(1);
    await check();
    expect(posts()).toBe(1);
    const s = readFaultStories(faultFile()).map.get(f.id);
    expect(s?.issue).toBeGreaterThan(0);
    expect(s?.pending).toBeUndefined();
    expect(counted()).toHaveLength(1);
    expect(madeLines()).toHaveLength(1);
  });

  it("recovers after a create whose local save failed: no second POST, the count stays at one", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    const blocked = join(home, "product-faults.stories.json");
    process.env.FAKE_GH_AFTER_CREATE_BLOCK = blocked;
    const f = plant();
    saveFaultStory(f.id, () => ({ at: new Date().toISOString(), problem: "waiting" }), new Date(), faultFile()); // the file exists, so the fake can move it aside
    try {
      await check();
    } finally {
      delete process.env.FAKE_GH_AFTER_CREATE_BLOCK;
    }
    expect(posts()).toBe(1);
    expect(counted()).toHaveLength(1);
    rmSync(blocked, { recursive: true, force: true });
    renameSync(`${blocked}.aside`, blocked);
    await check();
    expect(posts()).toBe(1);
    const s = readFaultStories(faultFile()).map.get(f.id);
    expect(s?.issue).toBeGreaterThan(0);
    expect(s?.pending).toBeUndefined();
    expect(counted()).toHaveLength(1);
    expect(madeLines()).toHaveLength(1);
  });

  it("makes no call about issues while the circuit breaker is really open, and shows the reason", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "private";
    plant();
    expect(openBreaker({ reason: "failed_fixes", count: 3 }, undefined)).toBeDefined();
    await check();
    expect(posts()).toBe(0);
    expect(gh.ghLog()).not.toContain("repos/acme/shop");
    expect(listProductFaults(REPO, faultFile()).faults[0]!.problem).toContain("circuit breaker is open");
  });

  describe("the labels of a decision on an urgent fault (#1805)", () => {
    /** A story made without labels for an urgent fault, with the decision "build it as a normal bug"; returns its number. */
    async function decidedStory(): Promise<{ id: string; issue: number }> {
      process.env.FAKE_GH_REPO_VISIBILITY = "private";
      const f = plant();
      const at = new Date().toISOString();
      saveFaultStory(f.id, () => ({ at, urgent: { at, by: "alert" } }), new Date(), faultFile());
      await check();
      const issue = readFaultStories(faultFile()).map.get(f.id)?.issue ?? 0;
      expect(issue).toBeGreaterThan(0);
      expect(gh.createdBodies().find((b) => b.title.startsWith("Product fault"))?.labels).toEqual([]);
      saveFaultStory(f.id, (cur) => (cur ? { ...cur, hotfix: { decision: "decline", at, by: randomUUID() } } : undefined), new Date(), faultFile());
      return { id: f.id, issue };
    }
    const labelsOf = (issue: number): string[] => (gh.bugIssues().find((i) => i.number === issue)?.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));

    it("adds the build label to a story no run was made for", async () => {
      process.env.FAKE_GH_JQ = "1"; // the fake answers "issue view <n> --json state,labels" from the stored issues
      try {
        const s = await decidedStory();
        await check();
        expect(labelsOf(s.issue)).toHaveLength(1);
        expect(readFaultStories(faultFile()).map.get(s.id)?.labelled).toBeDefined();
      } finally {
        delete process.env.FAKE_GH_JQ;
      }
    });

    it("holds the labels while a run record cannot be read (it may be this story's parked run), and adds them once nothing is unreadable", async () => {
      process.env.FAKE_GH_JQ = "1";
      try {
        const s = await decidedStory();
        const broken = join(home, "runs", "d-damaged-run");
        mkdirSync(broken, { recursive: true });
        writeFileSync(join(broken, "run.json"), "{ not json");
        await check();
        expect(labelsOf(s.issue)).toEqual([]); // nothing is added: the unreadable record may be the parked run of this story
        expect(readFaultStories(faultFile()).map.get(s.id)?.labelled).toBeUndefined();
        rmSync(broken, { recursive: true, force: true });
        await check();
        expect(labelsOf(s.issue)).toHaveLength(1);
        expect(readFaultStories(faultFile()).map.get(s.id)?.labelled).toBeDefined();
      } finally {
        delete process.env.FAKE_GH_JQ;
      }
    });

    it.skipIf(process.getuid?.() === 0)("holds the labels while a run folder cannot be opened (permission): it may hold this story's parked run", async () => {
      process.env.FAKE_GH_JQ = "1";
      const s = await decidedStory();
      const dir = join(home, "runs", "e-locked-run");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run.json"), "{}");
      chmodSync(dir, 0o000);
      try {
        await check();
        expect(labelsOf(s.issue)).toEqual([]);
        expect(readFaultStories(faultFile()).map.get(s.id)?.labelled).toBeUndefined();
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
        delete process.env.FAKE_GH_JQ;
      }
      await check();
      expect(labelsOf(s.issue)).toHaveLength(1);
    });

    it("adds no label to a story a run was made for and a person parked: /park leaves no label, only the run shows it was taken", async () => {
      process.env.FAKE_GH_JQ = "1";
      try {
        const s = await decidedStory();
        const made = (runId: string, vars: Record<string, string>) => {
          const runDir = join(home, "runs", runId);
          mkdirSync(runDir, { recursive: true });
          saveRun({ runId, flow: "github-issue", task: "t", status: "cancelled", startedAt: new Date().toISOString(), totalCostUsd: 0, vars, repo: "/r", runDir, history: [], state: { next: null, steps: {}, visits: {} } } as unknown as RunSummary);
        };
        made("a-parked-run", { github_repo: REPO, issue: String(s.issue) });
        // newer runs of other stories and of another repository: they sort before it in the list of runs and must not hide it
        made("b-other-story", { github_repo: REPO, issue: String(s.issue + 50) });
        made("c-other-repo", { github_repo: "acme/other", issue: String(s.issue) });
        await check();
        expect(labelsOf(s.issue)).toEqual([]); // the build label is not restored
        expect(readFaultStories(faultFile()).map.get(s.id)?.labelled).toBeDefined();
      } finally {
        delete process.env.FAKE_GH_JQ;
      }
    });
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
