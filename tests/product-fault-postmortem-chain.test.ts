// The chain of #1807 through a real WatcherManager and a normal monitor check: the real fault, story and check files, the real detector,
// the real incident and postmortem files, the real strict sign-in of the watcher, and the fake `gh`. The decisions are in
// product-fault-postmortem.test.ts.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Monitor } from "../src/monitor/monitor.js";
import { mergeAlert } from "../src/product-faults/model.js";
import { saveFaultCheck } from "../src/product-faults/store.js";
import { saveFaultStory } from "../src/product-faults/story-files.js";
import { readIncidents } from "../src/monitor/incidents.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const REPO = "acme/shop";
const REPORT_TO = "acme/alpha";
const SHA = "a".repeat(40);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  kc = fakeKeychain();
  gh = fakeGithub();
  saved = Object.fromEntries(["FACTORY_HOME", "FACTORY_NO_MONITOR_MODEL", "FAKE_GH_REPO_VISIBILITY"].map((k) => [k, process.env[k]]));
  home = mkdtempSync(join(gh.tmp, "data-"));
  process.env.FACTORY_HOME = home;
  process.env.FACTORY_NO_MONITOR_MODEL = "1";
  process.env.FAKE_GH_REPO_VISIBILITY = "private";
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
/** An urgent fault with a bug story, whose check after the release said `gone` half an hour ago. */
function plant(): void {
  const f = mergeAlert([], { repo: REPO, title: "TypeError: x", frame: "at render (view.js:1:2)", text: "boom in the parser" }, new Date(ago(600)), (t) => t).fault;
  writeFileSync(faultFile(), JSON.stringify({ version: 1, faults: [{ ...f, investigation: { at: ago(500), verdict: "bug", cause: "The parser drops the last line." } }] }));
  saveFaultStory(f.id, () => ({ at: ago(480), issue: 7, urgent: { at: ago(590), by: "alert" } }), new Date(), faultFile());
  saveFaultCheck(f.id, () => ({ issue: 7, tag: "release-2026-06-10", sha: SHA, madeAt: ago(200), until: ago(30), hours: 24, state: "gone", decidedAt: ago(30), baseline: { count: 1, healthCount: 0 } }), new Date(), faultFile());
}

/** One normal check of the monitor. `signedIn`: the issues watcher has an eligible sign-in of its own (a stored repository). */
async function check(signedIn: boolean): Promise<void> {
  const base = ConfigSchema.parse({
    watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "shop", source: "issues", github_repo: REPO, every: "1h", flow: "github-issue" }],
    product_signals: { repositories: { [REPO]: {} } },
    monitor: { cooldown_minutes: 0, report_to: REPORT_TO },
  });
  const cfg: Config = { ...base, watchers: base.watchers.map((w) => (signedIn && w.source === "issues" ? { ...w, repoId: "r1" } : w)) };
  const identity = { prepare: async () => ({ stamp: "test" }), usesHostLogin: () => true, dispose: () => undefined };
  const manager = new WatcherManager({
    scheduler: new Scheduler({ runsDir: join(home, "runs"), config: () => cfg }), config: () => cfg, runsDir: join(home, "runs"), repo: gh.tmp, log: () => {}, claudeBin,
    ghIdentity: () => identity,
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

const incidents = () => readIncidents(join(home, "monitor-incidents.json")).file.incidents;
const pmIssues = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem"));
const gapStories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));
const files = () => (existsSync(join(home, "docs", "postmortems")) ? readdirSync(join(home, "docs", "postmortems")) : []);

describe("a monitor check writes the postmortem of a serious product fault", () => {
  it("with the sign-in of the repository: the file, one issue and two stories, once, nothing for report_to; a second check adds nothing", async () => {
    mkdirSync(join(home, "runs"), { recursive: true });
    plant();
    await check(true);
    expect(incidents()).toHaveLength(1);
    expect(incidents()[0]).toMatchObject({ kind: "product-fault", repo: REPO, evidence: { story: 7, serious: "urgent" } });
    expect(files()).toHaveLength(1);
    expect(files()[0]).toMatch(/^\d{4}-\d{2}-\d{2}-product-fault-[0-9a-f]{12}\.md$/);
    expect(pmIssues()).toHaveLength(1);
    expect(pmIssues()[0]!.body).toContain("- Title: `TypeError: x`");
    expect(pmIssues()[0]!.body).toContain("- First frame: `at render (view.js:1:2)`");
    expect(pmIssues()[0]!.body).not.toContain("boom in the parser");
    expect(gapStories().map((s) => s.title)).toEqual(["Add a test for the cause after: A serious product fault", "Report this fault sooner after: A serious product fault"]);
    expect(incidents()[0]!.postmortem).toMatchObject({ repo: REPO, gapsListed: true });
    expect(gh.ghLog()).not.toContain(`repos/${REPORT_TO}/issues`);
    // A rerun of the whole check, and a restart (a new manager), make nothing new.
    await check(true);
    expect(pmIssues()).toHaveLength(1);
    expect(gapStories()).toHaveLength(2);
    expect(readFileSync(join(home, "docs", "postmortems", files()[0]!), "utf8")).toContain("## Gaps");
  });

  it("a fault that comes back after its recovery is a new episode, and the records are kept apart from the file an older version writes", async () => {
    mkdirSync(join(home, "runs"), { recursive: true });
    plant();
    await check(true);
    const first = incidents()[0]!;
    expect(first.end).toBeDefined();
    const id = (JSON.parse(readFileSync(faultFile(), "utf8")) as { faults: { id: string }[] }).faults[0]!.id;
    // A newer release is checked and found gone again, with no new alert: not a recurrence, so no new episode.
    saveFaultCheck(id, () => ({ issue: 7, tag: "release-2026-06-11", sha: SHA, madeAt: ago(5), until: ago(-60), hours: 24, state: "verifying" }), new Date(), faultFile());
    await check(true);
    saveFaultCheck(id, () => ({ issue: 7, tag: "release-2026-06-11", sha: SHA, madeAt: ago(5), until: ago(1), hours: 24, state: "gone", decidedAt: ago(1) }), new Date(), faultFile());
    await check(true);
    expect(incidents()).toEqual([first]);
    // The product reports the fault again, and the check after a newer release says it came back.
    const file = JSON.parse(readFileSync(faultFile(), "utf8")) as { faults: { id: string; count: number; lastSeen: string }[] };
    writeFileSync(faultFile(), JSON.stringify({ ...file, faults: file.faults.map((f) => ({ ...f, count: f.count + 1, lastSeen: ago(1) })) }));
    saveFaultCheck(id, () => ({ issue: 7, tag: "release-2026-06-11", sha: SHA, madeAt: ago(5), until: ago(-60), hours: 24, state: "back", by: "alert", decidedAt: ago(1) }), new Date(), faultFile());
    await check(true);
    await check(true);
    expect(incidents()).toHaveLength(2);
    expect(incidents()[0]).toEqual(first);
    expect(incidents()[1]).toMatchObject({ kind: "product-fault", evidence: { serious: "back" } });
    expect(incidents()[1]!.end).toBeUndefined();
    expect(incidents()[1]!.id).not.toBe(first.id);
    // The postmortem of the first episode is not written again, and the open one waits for its end.
    expect(pmIssues()).toHaveLength(1);
    expect(files()).toHaveLength(1);
    // The file an older version reads and writes holds none of them.
    const main = JSON.parse(readFileSync(join(home, "monitor-incidents.json"), "utf8")) as { incidents: { kind: string }[] };
    expect(main.incidents.some((i) => i.kind === "product-fault")).toBe(false);
    const side = JSON.parse(readFileSync(join(home, "monitor-incidents.product-faults.json"), "utf8")) as { incidents: unknown[] };
    expect(side.incidents).toHaveLength(2);
  });

  it("a repository without an eligible sign-in: nothing is filed, no ambient credentials are used, and the postmortem stays pending", async () => {
    mkdirSync(join(home, "runs"), { recursive: true });
    plant();
    await check(false);
    expect(files()).toHaveLength(1);
    expect(pmIssues()).toEqual([]);
    expect(gapStories()).toEqual([]);
    expect(incidents()[0]!.postmortem!.issue).toBeUndefined();
    expect(incidents()[0]!.postmortem!.triedAt).toBeDefined();
    // Nothing is written to the repository's issues. The repository's own issues watcher (started by the manager) may read them at
    // any moment of the check, so a read is no proof of anything: only a write (POST or PATCH) counts.
    expect(gh.ghLog()).not.toMatch(new RegExp(`repos/${REPO}/issues[^\\n]* -X (?:POST|PATCH)`));
    expect(gh.createdBodies()).toEqual([]);
    expect(gh.updatedBodies()).toEqual([]);
  });
});
