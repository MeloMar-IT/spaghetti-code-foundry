// test-budget: this file runs the real Monitor and Reporter against the fake GitHub (a repository and a process-backed `gh`), which is
// what the day-limit chain needs (#1804, #1852, #1990). Its cases take 0.1-1.3 s each, and it was over the 20 s budget before #1990 with
// the existing cases alone; the three cases added for #1990 take about 0.6 s together. Splitting it would not remove that cost.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repairFile, repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { Names } from "../src/monitor/clean.js";
import type { FindingInput } from "../src/monitor/findings.js";
import type { RateReading } from "../src/github.js";
import { loadFindings, saveFindings } from "../src/monitor/findings.js";
import { logFile, writeLog } from "../src/monitor/guard.js";
import { Monitor } from "../src/monitor/monitor.js";
import { readLedger, storyLedgerFile, storyMadeId } from "../src/monitor/story-ledger.js";
import { buildLabelFor, Reporter } from "../src/monitor/report.js";
import { markerFor } from "../src/monitor/story.js";
import { mergeAlert } from "../src/product-faults/model.js";
import { pendingFaultStories } from "../src/product-faults/stories.js";
import { saveFaultStory, storiesFile } from "../src/product-faults/story-files.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

const HOUR = 3_600_000;
const T0 = new Date(2026, 9, 1, 12, 0, 0); // local noon, so +24 hours is the next day
const at = (h: number) => new Date(T0.getTime() + h * HOUR);
const NAMES: Names = { target: "acme/app", users: [], emails: [], repos: [], watchers: [], complete: true };
const TARGET = "acme/app";

describe("bug stories from the monitor", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let file: string;
  let scheduler: Scheduler;
  let found: FindingInput[];
  let report_to: string | undefined;
  let limits: { per_day: number; per_check: number };
  /** The product-fault stories that are pending (the Reporter's places of the day limit). */
  let pendingFaults: () => number | undefined;
  let label: string | undefined;
  let rate: (() => RateReading) | undefined;
  let clock: Date;
  let logLines: string[];

  const fi = (id: string, severity: FindingInput["severity"] = "critical", over: Partial<FindingInput> = {}): FindingInput => ({
    detector: "restart-loop", fingerprint: `restart-loop|${id}`, severity, summary: "s", about: "foundry",
    evidence: { counts: { runs: 2 }, times: [at(0).toISOString()], steps: ["claim_areas"], flows: ["issue-gitflow"], lines: ["exit code 1"] }, ...over,
  });
  const cfg = () => ConfigSchema.parse({ monitor: { ...(report_to ? { report_to } : {}), report_limits: limits } }).monitor;
  const newReporter = () => new Reporter({ config: cfg, buildLabel: () => label, names: () => NAMES, builtinSteps: () => ({ "issue-gitflow": ["claim_areas"] }), rateLimit: () => rate?.(), log: (m) => logLines.push(m), pendingFaults: () => pendingFaults() });
  const newMonitor = (reporter = newReporter(), startedAt?: Date) =>
    new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: startedAt ? "1h" : "5m" }), {
      scheduler, watchers: () => [], thresholds: cfg, log: () => {}, file, now: () => clock, reporter, detectors: [{ name: "t", description: "test", run: () => found }],
      ...(startedAt ? { guard: { startedAt } } : {}),
    });
  /** The server restarts at hour h: a monitor with the guard (the 24-hour clock needs a server start) that checks every hour. */
  const restart = (h: number) => (monitor = newMonitor(newReporter(), at(h)));
  let monitor: Monitor;
  const check = async (h: number, m = monitor) => {
    clock = at(h);
    await m.tick();
    return m.status;
  };
  const stored = () => loadFindings(file).findings;
  const calls = () => gh.ghLog().split("\n").filter((l) => /^gh (api|label|issue comment)/.test(l) && !l.startsWith("gh api rate_limit"));
  const issue = (n: number, fp: string, over: Partial<FakeIssue> = {}): FakeIssue => ({
    number: n, state: "open", state_reason: null, title: "t", body: `text\n\n${markerFor(`restart-loop|${fp}`)}`, labels: [{ name: "bug" }],
    html_url: `https://github.com/${TARGET}/issues/${n}`, created_at: at(0).toISOString(), closed_at: null, ...over,
  });
  const close = (n: number, h: number, reason = "completed") => gh.setBugIssues(gh.bugIssues().map((i) => (i.number === n ? { ...i, state: "closed", state_reason: reason, closed_at: at(h).toISOString() } : i)));
  const reopen = (n: number) => gh.setBugIssues(gh.bugIssues().map((i) => (i.number === n ? { ...i, state: "open", state_reason: "reopened", closed_at: null } : i)));

  beforeEach(() => {
    gh = fakeGithub();
    file = join(gh.tmp, "monitor-findings.json");
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({}) });
    found = [fi("a")];
    report_to = TARGET;
    limits = { per_day: 3, per_check: 1 };
    pendingFaults = () => 0;
    label = "go";
    rate = undefined;
    logLines = [];
    monitor = newMonitor();
  });
  afterEach(() => {
    gh.restore();
    rmSync(storyLedgerFile(), { recursive: true, force: true }); // the count of stories is shared by the checks of a test file
  });

  it("does nothing without report_to", async () => {
    report_to = undefined;
    await check(0);
    await check(1);
    expect(gh.ghLog()).toBe("");
    expect(stored()[0]!.report).toBeUndefined();
  });

  it("makes a story at the second check, with the text on stdin and not in the command line", async () => {
    await check(0);
    expect(calls()).toHaveLength(0);
    await check(1);
    const made = gh.createdBodies();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: "Runs that step aside are restarted in a loop", labels: ["bug", "go"] });
    expect(made[0]!.body).toContain(markerFor("restart-loop|a"));
    for (const l of gh.ghLog().split("\n").filter((x) => x.startsWith("gh "))) {
      expect(l).not.toContain("Runs that step aside");
      expect(l).not.toContain("## What happened");
    }
    expect(stored()[0]!.report).toMatchObject({ repo: TARGET, issue: 101, seen: 0 });
    expect(stored()[0]!.due).toBeUndefined();
  });

  it("writes one line in the repair log for the story it made, also none for the checks without one", async () => {
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    await check(0);
    expect(repairsSince(0)).toEqual([]);
    await check(1);
    await check(2);
    expect(repairsSince(0)).toMatchObject([{ repair: "bug-story", result: "done", where: TARGET, what: "bug story #101 made for restart-loop" }]);
  });

  describe("a finding that asks first", () => {
    const chain = (over: Partial<FindingInput> = {}) => fi("chain", "critical", { detector: "dead-chain", ...over });
    const skips: { reason?: string; detector?: string }[] = [];
    const asking = () => new Reporter({ config: cfg, buildLabel: () => label, names: () => NAMES, builtinSteps: () => ({}), record: (e) => skips.push(e), log: () => {} });

    beforeEach(() => {
      skips.length = 0;
      monitor = newMonitor(asking());
    });

    it("gets no story by itself and is logged once, while another finding gets its story", async () => {
      rmSync(repairFile(), { force: true });
      resetRepairMemory();
      limits = { per_day: 3, per_check: 3 };
      found = [chain(), fi("a")];
      for (const h of [0, 1, 2]) await check(h);
      expect(gh.createdBodies()).toHaveLength(1);
      const kept = stored().find((f) => f.detector === "dead-chain")!;
      expect(kept.report).toBeUndefined();
      expect(kept.due).toBeUndefined();
      expect(skips.filter((e) => e.detector === "dead-chain")).toMatchObject([{ reason: "ask" }]);
      expect(repairsSince(0).map((e) => e.what)).toEqual(["bug story #101 made for restart-loop"]);
    });

    it("forgets a story that was owed before it asked first", async () => {
      found = [chain()];
      await check(0);
      saveFindings(stored().map((f) => ({ ...f, due: at(0).toISOString() })), file);
      await check(1);
      expect(stored()[0]!.due).toBeUndefined();
      expect(gh.createdBodies()).toEqual([]);
    });

    it("still goes to a person when two stories did not fix it", async () => {
      const report = { repo: TARGET, issue: 101, url: "u", at: at(0).toISOString(), seen: 1, closedAt: at(0).toISOString(), clockAt: at(0).toISOString(), seenAfter: at(0).toISOString() };
      gh.setBugIssues([{ ...issue(101, "chain", { state: "closed", state_reason: "completed", closed_at: at(0).toISOString() }), body: `text\n\n${markerFor("restart-loop|chain")}` }]);
      const f = { ...chain(), firstSeen: at(0).toISOString(), lastSeen: at(2).toISOString(), count: 3, streak: 3, gone: false, tries: 2, report };
      const r = await asking().report([f], at(2), () => {});
      expect(r.findings[0]!.needsYou).toBe(at(2).toISOString());
      expect(gh.createdBodies()).toEqual([]);
    });
  });

  it("writes only the label bug and says so when no watcher builds stories; picks the issue-gitflow watcher's label", async () => {
    label = undefined;
    await check(0);
    const st = await check(1);
    expect(gh.createdBodies()[0]!.labels).toEqual(["bug"]);
    expect(st.notes?.join(" ")).toContain("No watcher builds bug stories");
    const w = (id: string, flow: string, l: string, over: Record<string, unknown> = {}) => ({ id, enabled: true, source: "issues", github_repo: "Acme/App", flow, label: l, ...over });
    expect(buildLabelFor([w("p", "issue-plan", "plan"), w("b", "issue-gitflow", "build")], TARGET)).toBe("build");
    expect(buildLabelFor([w("p", "issue-plan", "plan"), w("o", "other", "x")], TARGET)).toBe("plan");
    expect(buildLabelFor([w("d", "default", "go", { enabled: false })], TARGET)).toBeUndefined();
    expect(buildLabelFor([w("d", "default", "go", { source: "ci-failures" })], TARGET)).toBeUndefined();
  });

  it("does not make a story for a problem that was seen, missed and seen again (not two checks in a row)", async () => {
    await check(0);
    found = [];
    await check(1);
    found = [fi("a")];
    await check(2);
    expect(gh.createdBodies()).toHaveLength(0);
    await check(3);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("still makes the owed story when GitHub was down for more than 30 days", async () => {
    await check(0);
    process.env.FAKE_GH_FAIL_API = "list";
    await check(1);
    found = [];
    await check(30); // gone
    await check(24 * 45);
    expect(stored()[0]!.due).toBeDefined();
    delete process.env.FAKE_GH_FAIL_API;
    await check(24 * 45 + 1);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("makes no second story; comments at most every 6 hours", async () => {
    await check(0);
    await check(1);
    await check(2);
    await check(6);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.comments()).toHaveLength(0);
    await check(7);
    expect(gh.comments()).toHaveLength(1);
    expect(gh.comments()[0]).toMatchObject({ issue: 101 });
    expect(gh.comments()[0]!.body).toMatch(/^Seen again: \d+ times since 2026-10-01/);
    await check(8);
    await check(12);
    expect(gh.comments()).toHaveLength(1);
    await check(13);
    expect(gh.comments()).toHaveLength(2);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("does not comment twice when the answer of the first comment was lost", async () => {
    await check(0);
    await check(1);
    process.env.FAKE_GH_FAIL = "issue comment";
    await check(7);
    expect(gh.comments()).toHaveLength(0);
    delete process.env.FAKE_GH_FAIL;
    const again = newMonitor(newReporter()); // a new instance, as after a restart
    await check(8, again);
    await check(10, again);
    expect(gh.comments()).toHaveLength(0);
    await check(13, again);
    expect(gh.comments()).toHaveLength(1);
  });

  it("makes an owed story later, also when the problem is gone, after GitHub was down", async () => {
    await check(0);
    process.env.FAKE_GH_FAIL_API = "list";
    const st = await check(1);
    expect(st.lastError).toBeUndefined();
    expect(st.notes?.join(" ")).toContain("1 bug story waits: GitHub did not answer");
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
    delete process.env.FAKE_GH_FAIL_API;
    found = [];
    await check(2);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(stored()[0]!.report?.issue).toBe(101);
  });

  it("makes an owed story later when the per-check limit held it back", async () => {
    found = [fi("a"), fi("b", "major")];
    await check(0);
    const st = await check(1);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(st.notes?.join(" ")).toContain("1 bug story waits: at most 1 new bug story per check.");
    found = [];
    await check(2);
    expect(gh.createdBodies()).toHaveLength(2);
  });

  describe("adoption", () => {
    it("an open match: no new story", async () => {
      gh.setBugIssues([issue(40, "a")]);
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored()[0]!.report).toMatchObject({ issue: 40 });
    });

    it("a closed completed match: a successor that links it", async () => {
      gh.setBugIssues([issue(40, "a", { state: "closed", state_reason: "completed", closed_at: at(-48).toISOString() })]);
      restart(-1);
      await check(0);
      await check(1); // adopted: closed, no story
      expect(gh.createdBodies()).toHaveLength(0);
      await check(2); // the clock starts at the restart; the problem was first seen after it
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored()[0]!.report).toMatchObject({ issue: 40, clockWhy: "restart", seenAfter: at(2).toISOString() });
      await check(3);
      const made = gh.createdBodies();
      expect(made).toHaveLength(1);
      expect(made[0]!.body).toContain("Came back after the fix");
      expect(made[0]!.body).toContain("#40");
    });

    it("a match closed as not planned: muted, no story", async () => {
      gh.setBugIssues([issue(40, "a", { state: "closed", state_reason: "not_planned", closed_at: at(-48).toISOString() })]);
      await check(0);
      const st = await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored()[0]!.report?.muted).toBe(true);
      expect(st.notes?.join(" ")).toContain("#40");
    });

    it("an older open story wins over a newer closed one", async () => {
      gh.setBugIssues([issue(40, "a"), issue(41, "a", { state: "closed", state_reason: "completed", closed_at: at(-1).toISOString() })]);
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored()[0]!.report).toMatchObject({ issue: 40 });
      expect(stored()[0]!.report?.closedAt).toBeUndefined();
    });

    it("a known story that the list does not show is read with one call and no new story is made", async () => {
      await check(0);
      await check(1);
      process.env.FAKE_GH_BUG_ISSUES = "[]"; // the list shows nothing (older than the newest 100, or its label was removed)
      await check(8);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(gh.ghLog().split("\n").filter((l) => l === "gh api repos/acme/app/issues/101")).toHaveLength(1);
      expect(gh.comments()).toHaveLength(1);
    });

    it("a story that does not exist any more is forgotten and written again", async () => {
      await check(0);
      await check(1);
      process.env.FAKE_GH_BUG_ISSUES = "[]";
      gh.setBugIssues([]);
      await check(8); // read: 404, report dropped; next check: the finding is ripe again
      await check(9);
      expect(gh.createdBodies()).toHaveLength(2);
    });
  });

  describe("coming back", () => {
    const made = async () => {
      await check(0);
      await check(1);
      close(101, 2);
    };

    it("is not a new story while the problem is seen but there is no new evidence", async () => {
      await made();
      restart(5);
      await check(8); // the close is noticed
      await check(9); // the clock starts at the restart
      await check(30);
      await check(50);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(stored()[0]!.report).toMatchObject({ closedAt: at(2).toISOString(), clockAt: at(5).toISOString(), clockWhy: "restart" });
      expect(stored()[0]!.report?.seenAfter).toBeUndefined();
      expect(stored()[0]!.report?.fixedAt).toBeUndefined(); // seen all the time: never fixed
    });

    it("needs new evidence from after the clock: a sighting at the clock check, the story at the next", async () => {
      found = [fi("a", "critical", { evidence: { counts: { runs: 2 }, times: [at(6).toISOString()], flows: ["issue-gitflow"] } })];
      await made();
      restart(5);
      await check(8);
      expect(gh.createdBodies()).toHaveLength(1);
      await check(9);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(stored()[0]!.report?.seenAfter).toBe(at(9).toISOString());
      await check(10);
      const bodies = gh.createdBodies();
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.body).toContain("Came back after the fix");
      expect(bodies[1]!.body).toContain("#101");
    });

    it("counts a missed check after the clock as proof", async () => {
      await made();
      restart(5);
      await check(8);
      await check(9);
      found = [];
      await check(10);
      found = [fi("a")];
      await check(11);
      expect(gh.createdBodies()).toHaveLength(1);
      await check(12);
      expect(gh.createdBodies()).toHaveLength(2);
    });

    it("counts a gone and fresh finding as proof", async () => {
      await made();
      restart(5);
      await check(8);
      await check(9);
      found = [];
      await check(10);
      await check(35); // not seen for more than 24 hours: gone
      found = [fi("a")];
      await check(36);
      expect(gh.createdBodies()).toHaveLength(1);
      await check(37);
      expect(gh.createdBodies()).toHaveLength(2);
    });

    it("a story closed as not planned is muted until it is reopened; then it is commented again", async () => {
      await check(0);
      await check(1);
      close(101, 2, "not_planned");
      await check(8);
      let st = await check(30);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(st.notes?.join(" ")).toContain("#101");
      expect(stored()[0]!.report?.muted).toBe(true);
      reopen(101);
      await check(37);
      st = await check(38);
      expect(stored()[0]!.report?.muted).toBeUndefined();
      expect(gh.comments().length).toBeGreaterThan(0);
      expect(gh.createdBodies()).toHaveLength(1);
    });
  });

  describe("minor findings", () => {
    beforeEach(() => {
      found = [fi("m", "minor")];
    });

    it("make a story on the third different day", async () => {
      await check(0);
      await check(1); // same day
      await check(24);
      expect(gh.createdBodies()).toHaveLength(0);
      await check(48);
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("come back after 3 different days after the clock started", async () => {
      await check(0);
      await check(24);
      await check(48);
      close(101, 49);
      found = [fi("m", "minor", { evidence: { counts: { runs: 2 }, times: [at(51).toISOString()], flows: ["issue-gitflow"] } })];
      restart(50);
      await check(72);
      await check(96);
      expect(gh.createdBodies()).toHaveLength(1);
      await check(120);
      expect(gh.createdBodies()).toHaveLength(2);
    });
  });

  describe("limits", () => {
    it("makes the most severe first, one per check, and says what waits", async () => {
      found = [fi("a", "major"), fi("b", "critical"), fi("c", "major")];
      await check(0);
      const st = await check(1);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(gh.createdBodies()[0]!.body).toContain(markerFor("restart-loop|b"));
      expect(st.notes?.join(" ")).toContain("2 bug stories wait");
      await check(2);
      await check(3);
      expect(gh.createdBodies()).toHaveLength(3);
    });

    it("stops at the day limit and goes on the next day", async () => {
      limits = { per_day: 3, per_check: 3 };
      found = [fi("a"), fi("b"), fi("c"), fi("d")];
      await check(0);
      const st = await check(1);
      expect(gh.createdBodies()).toHaveLength(3);
      expect(st.notes?.join(" ")).toContain("1 bug story waits: at most 3 new bug stories a day.");
      await check(2);
      expect(gh.createdBodies()).toHaveLength(3);
      await check(25);
      expect(gh.createdBodies()).toHaveLength(4);
    });

    it("counts a story adopted today against the day limit", async () => {
      limits = { per_day: 1, per_check: 1 };
      found = [fi("a"), fi("b")];
      gh.setBugIssues([issue(40, "a")]);
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored().find((f) => f.fingerprint.endsWith("|b"))!.due).toBeDefined();
    });
  });

  it("counts the bug story of a product fault made today against the day limit, and not one of yesterday (#1804)", async () => {
    limits = { per_day: 1, per_check: 1 };
    try {
      writeLog({ event: "story-made", detector: "product-fault", fingerprint: "f".repeat(64), repo: "acme/shop", issue: 3 }, { now: at(-30) }); // yesterday
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(1); // yesterday's line does not count
    } finally {
      rmSync(logFile(), { force: true });
    }
  });

  it("makes no story when the fault stories of today used up the day limit (#1804)", async () => {
    limits = { per_day: 1, per_check: 1 };
    try {
      writeLog({ event: "story-made", detector: "product-fault", fingerprint: "f".repeat(64), repo: "acme/shop", issue: 3 }, { now: at(0) }); // today
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(stored()[0]!.due).toBeDefined();
    } finally {
      rmSync(logFile(), { force: true });
    }
  });

  it("holds the day limit from the count file when the monitor log is gone (#1852)", async () => {
    limits = { per_day: 1, per_check: 1 };
    writeFileSync(storyLedgerFile(), JSON.stringify({ version: 1, entries: [{ at: at(0).toISOString(), detector: "product-fault", id: "pf-x" }] }));
    rmSync(logFile(), { force: true });
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
  });

  it("holds the day limit for a product-fault story that may exist but is not counted yet (#1852 review)", async () => {
    limits = { per_day: 1, per_check: 1 };
    pendingFaults = () => 1; // a create whose answer got lost: its story may exist and is not counted
    found = [fi("a")];
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
  });

  it("holds the day limit for a real pending product-fault story with no log and no count (#1990)", async () => {
    limits = { per_day: 1, per_check: 1 };
    const faultFile = join(gh.tmp, "product-faults.json");
    const fault = mergeAlert([], { repo: TARGET, title: "TypeError", frame: "at f (app.js:1:2)", text: "boom" }, at(0), (t) => t).fault;
    writeFileSync(faultFile, JSON.stringify({ version: 1, faults: [fault] }));
    saveFaultStory(fault.id, () => ({ at: at(0).toISOString(), pending: { at: at(0).toISOString() } }), at(0), faultFile);
    expect(pendingFaultStories(faultFile)).toBe(1);
    pendingFaults = () => pendingFaultStories(faultFile);
    rmSync(logFile(), { force: true });
    rmSync(storyLedgerFile(), { force: true });
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
  });

  it("makes no story when the fault story file is damaged (#1990)", async () => {
    limits = { per_day: 3, per_check: 1 };
    const faultFile = join(gh.tmp, "product-faults.json");
    writeFileSync(storiesFile(faultFile), "{ broken");
    expect(pendingFaultStories(faultFile)).toBeUndefined();
    pendingFaults = () => pendingFaultStories(faultFile);
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
  });

  it("makes no story when the count file cannot be read, and does not overwrite it (#1852)", async () => {
    limits = { per_day: 3, per_check: 1 };
    writeFileSync(storyLedgerFile(), "{ broken");
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(stored()[0]!.due).toBeDefined();
    expect(readLedger(storyLedgerFile())).toEqual({ ok: false });
  });

  it("counts a story of the count file against the day limit after the report reference of its finding is gone (#1852)", async () => {
    limits = { per_day: 1, per_check: 1 };
    found = [fi("a")];
    await check(0);
    await check(1);
    expect(gh.createdBodies()).toHaveLength(1);
    // the Reporter of this test counts nothing itself: put the made story in the count file, then drop the reference of the finding
    writeFileSync(storyLedgerFile(), JSON.stringify({ version: 1, entries: [{ at: at(0).toISOString(), detector: "restart-loop", id: storyMadeId(TARGET, 101), repo: TARGET, issue: 101 }] }));
    saveFindings(stored().map((f) => { const { report, ...rest } = f; void report; return rest; }), file);
    found = [fi("a"), fi("b")];
    await check(2);
    await check(3);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("when GitHub is down, loses nothing and shows a note", async () => {
    await check(0);
    process.env.FAKE_GH_FAIL_API = "list";
    const st = await check(1);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(st.lastError).toBeUndefined();
    expect(st.notes?.join(" ")).toContain("GitHub did not answer or refused the call");
    expect(stored()).toHaveLength(1);
    delete process.env.FAKE_GH_FAIL_API;
    await check(2);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("asks nothing while the request limit is used up", async () => {
    rate = () => ({ at: at(1).toISOString(), resources: { core: { limit: 5000, used: 5000, remaining: 0, reset: at(2).getTime() / 1000 } } });
    await check(0);
    const st = await check(1);
    expect(calls()).toHaveLength(0);
    expect(st.notes?.join(" ")).toContain("request limit is used up");
    rate = undefined;
    await check(3);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("records nothing when the create fails after a good list, and makes exactly one story next time", async () => {
    await check(0);
    process.env.FAKE_GH_FAIL_API = "create";
    await check(1);
    expect(stored()[0]!.report).toBeUndefined();
    expect(gh.createdBodies()).toHaveLength(0);
    delete process.env.FAKE_GH_FAIL_API;
    await check(2);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  describe("labels", () => {
    const labelCalls = () => gh.ghLog().split("\n").filter((l) => l.startsWith("gh label create"));

    it("creates missing labels without --force", async () => {
      await check(0);
      await check(1);
      expect(labelCalls()).toHaveLength(2);
      expect(labelCalls().every((l) => !l.includes("--force"))).toBe(true);
      expect(gh.labels()).toEqual(["bug", "go"]);
    });

    it("accepts labels that exist", async () => {
      gh.setLabels(["bug", "go"]);
      await check(0);
      const st = await check(1);
      expect(st.lastError).toBeUndefined();
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("creates each label once over two stories", async () => {
      limits = { per_day: 3, per_check: 2 };
      found = [fi("a"), fi("b")];
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toHaveLength(2);
      expect(labelCalls()).toHaveLength(2);
    });

    it("lets the story wait when a label cannot be made", async () => {
      await check(0);
      process.env.FAKE_GH_FAIL = "label create";
      const st = await check(1);
      expect(gh.createdBodies()).toHaveLength(0);
      expect(st.notes?.join(" ")).toContain("GitHub did not answer");
      delete process.env.FAKE_GH_FAIL;
      await check(2);
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("makes a deleted label again after a failed create", async () => {
      found = [fi("a")];
      await check(0);
      await check(1);
      expect(labelCalls()).toHaveLength(2);
      found = [fi("a"), fi("b")];
      await check(2);
      process.env.FAKE_GH_FAIL_API = "create";
      await check(3);
      delete process.env.FAKE_GH_FAIL_API;
      gh.setLabels([]);
      await check(4);
      expect(labelCalls().length).toBeGreaterThanOrEqual(4);
      expect(gh.createdBodies()).toHaveLength(2);
    });
  });

  it("defers the comment when the budget is used up", async () => {
    await check(0);
    await check(1);
    limits = { per_day: 10, per_check: 3 };
    found = [fi("a"), fi("b"), fi("c"), fi("d")];
    const fresh = newMonitor(newReporter()); // labels are not known yet: 2 label calls
    await check(2, fresh); // b, c and d are seen for the first time
    const before = calls().length;
    await check(8, fresh); // they are owed now, and story 101 is due for a comment
    expect(calls().length - before).toBeLessThanOrEqual(6);
    expect(gh.createdBodies()).toHaveLength(4); // 1 + 3 new
    expect(gh.comments()).toHaveLength(0); // list 1 + labels 2 + creates 3 = 6: no call left
    await check(9, fresh);
    expect(gh.comments()).toHaveLength(1);
  });

  it("ignores a story in another repository when report_to changes", async () => {
    await check(0);
    await check(1);
    report_to = "acme/other";
    process.env.FAKE_GH_BUG_ISSUES = "[]";
    await check(2);
    expect(gh.createdBodies()).toHaveLength(2);
  });

  describe("a heavy test file", () => {
    const fp = (name: string) => `slow-test-file|acme/app|tests/${name}.test.ts`;
    const slow = (name = "a"): FindingInput => ({
      detector: "slow-test-file", fingerprint: fp(name), severity: "major", summary: "s", about: "foundry", repo: TARGET,
      evidence: { testFile: { file: `tests/${name}.test.ts`, days: [{ day: "2026-10-01", percent: 15, seconds: 15, suiteSeconds: 100, reports: 1 }] } },
    });
    const open = (n: number, over: Partial<FakeIssue> = {}) => issue(n, "none", { body: "another story", labels: [{ name: "enhancement" }], ...over });
    const planted = (n: number, over: Partial<FakeIssue> = {}) => open(n, { body: markerFor(fp("a")), ...over });
    const many = (n: number) => Array.from({ length: n }, (_, i) => open(i + 1));
    const enhancementLists = () => calls().filter((l) => l.includes("labels=enhancement"));

    beforeEach(() => {
      found = [slow()];
    });

    it("gets one story with the enhancement and the build label, once per file", async () => {
      await check(0);
      expect(calls()).toHaveLength(0);
      await check(1);
      expect(gh.createdBodies()).toMatchObject([{ title: "Speed up the test file tests/a.test.ts", labels: ["enhancement", label] }]);
      expect(enhancementLists()).toHaveLength(1);
      expect(gh.labels()).toEqual(["enhancement", label]);
      for (const h of [2, 3, 8, 15]) await check(h);
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("gives a second file its own story", async () => {
      await check(0);
      await check(1);
      found = [slow(), slow("b")];
      await check(2);
      await check(3);
      expect(gh.createdBodies().map((s) => s.title)).toEqual(["Speed up the test file tests/a.test.ts", "Speed up the test file tests/b.test.ts"]);
      expect(gh.createdBodies()[1]!.body).toContain(markerFor(fp("b")));
    });

    it("makes every file's story over the checks, within the limits", async () => {
      found = ["a", "b", "c", "d", "e"].map(slow);
      limits = { per_day: 3, per_check: 1 };
      for (const h of [0, 1, 2, 3, 4]) await check(h);
      expect(gh.createdBodies()).toHaveLength(3);
      for (const h of [25, 26, 27]) await check(h);
      expect(new Set(gh.createdBodies().map((s) => s.title)).size).toBe(5);
      expect(gh.createdBodies()).toHaveLength(5);
    });

    it("takes up an open story beyond the first page when the local save was lost", async () => {
      gh.setBugIssues([...many(100), planted(150)]);
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toEqual([]);
      expect(stored()[0]!.report).toMatchObject({ issue: 150 });
      expect(enhancementLists()).toHaveLength(2);
    });

    it("makes the story once all open stories were searched, though they span more than three pages", async () => {
      gh.setBugIssues(many(350));
      await check(0);
      await check(1);
      expect(gh.createdBodies()).toEqual([]); // pages 1 to 3 read: 300 open stories, the rest not yet
      await check(2); // page 4 (the last) read: the search is complete
      expect(gh.createdBodies()).toMatchObject([{ title: "Speed up the test file tests/a.test.ts", labels: ["enhancement", label] }]);
    });

    it("makes no story while not every open story can be searched", async () => {
      gh.setBugIssues([...many(300), planted(350)]);
      await check(0);
      const status = await check(1);
      expect(gh.createdBodies()).toEqual([]);
      expect(status.notes?.join(" ")).toContain("not every open story on GitHub could be searched");
      expect(stored()[0]!.due).toBeDefined();
      expect(stored()[0]!.skipped).toEqual(["lookup"]);
    });

    it("does not hold up a bug story while it waits for the search", async () => {
      gh.setBugIssues(many(300));
      found = [slow(), fi("a", "major")];
      await check(0);
      await check(1);
      await check(2);
      // The bug story is made at check 2 although the search of the open stories is still going; the file's story may follow.
      expect(gh.createdBodies().map((s) => s.labels)).toContainEqual(["bug", "go"]);
    });

    it("costs no extra call in a check without such a finding", async () => {
      found = [fi("a")];
      await check(0);
      await check(1);
      expect(enhancementLists()).toEqual([]);
    });
  });

  it("refuses bad settings and has defaults", () => {
    expect(ConfigSchema.safeParse({ monitor: { report_to: "x" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ monitor: { report_limits: { per_check: 4 } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ monitor: { report_to: "acme/app" } }).success).toBe(true);
    const m = ConfigSchema.parse({}).monitor;
    expect(m.report_limits).toEqual({ per_day: 3, per_check: 1 });
    expect(m.report_to).toBeUndefined();
    expect(m.cooldown_minutes).toBe(10);
    expect(ConfigSchema.safeParse({ monitor: { cooldown_minutes: 0 } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ monitor: { cooldown_minutes: -1 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ monitor: { cooldown_minutes: 1.5 } }).success).toBe(false);
    expect(m.fix_wait_days).toBe(7);
    expect(ConfigSchema.safeParse({ monitor: { fix_wait_days: 1 } }).success).toBe(true);
    for (const bad of [0, 1.5, 366]) expect(ConfigSchema.safeParse({ monitor: { fix_wait_days: bad } }).success).toBe(false);
  });
});
