import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { causeMarkerFor, causeOf } from "../src/monitor/cause.js";
import type { Names } from "../src/monitor/clean.js";
import { DETECTORS, type DetectorInput } from "../src/monitor/detectors.js";
import { loadFindings, mergeFindings, saveFindings, type Finding, type StoryRef } from "../src/monitor/findings.js";
import { checkFixes } from "../src/monitor/fix.js";
import type { LogEntry } from "../src/monitor/guard.js";
import { Reporter } from "../src/monitor/report.js";
import { markerFor } from "../src/monitor/story.js";
import { WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

const T0 = new Date(2026, 9, 3, 12, 0, 0);
const HOUR = 3_600_000;
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

describe("one bug story for one cause", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let records: LogEntry[];
  let saved: Finding[];
  let limits: { per_check: number; per_day: number };

  const config = () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: limits } }).monitor;
  const reporter = () => new Reporter({ config, buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), record: (e) => records.push(e), log: () => {} });
  const check = (list: Finding[], now = T0) => reporter().report(list, now, (f) => (saved = f));

  const finding = (detector: string, step = "build", over: Partial<Finding> = {}, now = T0): Finding => ({
    detector, fingerprint: `${detector}|${step}`, severity: "major", summary: "s", about: "project", repo: TARGET,
    evidence: { flows: ["issue-gitflow"], steps: [step], lines: ["AssertionError: boom"], repos: [TARGET] },
    firstSeen: at(-72).toISOString(), lastSeen: now.toISOString(), count: 2, streak: 2, gone: false, ...over,
  });
  const lead = () => finding("same-step-failing");
  const other = (over: Partial<Finding> = {}) => finding("unexplained-failure", "build", { days: ["2026-10-01", "2026-10-02", "2026-10-03"], ...over });
  const cause = causeOf(lead())!;
  const ref = (over: Partial<StoryRef> = {}): StoryRef => ({ repo: TARGET, issue: 101, url: "u", at: at(-72).toISOString(), seen: 1, lookedAt: T0.toISOString(), cause, ...over });
  const joined = (over: Partial<StoryRef> = {}) => other({ report: ref({ shares: lead().fingerprint, ...over }) });
  const issue = (over: Partial<FakeIssue> = {}): FakeIssue => ({
    number: 101, state: "open", state_reason: null, title: "t", body: `text\n\n${markerFor(lead().fingerprint)}`, labels: [{ name: "bug" }],
    html_url: `https://github.com/${TARGET}/issues/101`, created_at: at(-72).toISOString(), closed_at: null, ...over,
  });
  const closed: Partial<FakeIssue> = { state: "closed", state_reason: "completed", closed_at: at(-48).toISOString() };
  const readOne = /api repos\/acme\/app\/issues\/101\b/;

  // One fake GitHub for the file (creating it clones a repository); each test resets what it changes.
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    writeFileSync(join(gh.tmp, "gh.log"), "");
    gh.setBugIssues([]);
    gh.setLabels([]);
    rmSync(join(gh.tmp, "monitor-findings.json"), { force: true });
    records = [];
    saved = [];
    limits = { per_check: 1, per_day: 5 };
  });
  afterEach(() => {
    delete process.env.FAKE_GH_FAIL;
    delete process.env.FAKE_GH_FAIL_API;
  });

  it("joins a story whose save was lost, by the cause it was made for", async () => {
    // The story is made, but the save of the check is lost.
    await reporter().report([lead()], T0, () => {});
    expect(gh.createdBodies()).toHaveLength(1);
    // The next check recovers the story by its marker, and the other finding joins it.
    const r = await check([lead(), other()]);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(r.findings[1]!.report).toMatchObject({ issue: 101, shares: lead().fingerprint });
  });

  it("does not let a story whose error changed before recovery take findings of the new error", async () => {
    limits = { per_check: 2, per_day: 5 };
    await reporter().report([lead()], T0, () => {});
    // The error changes before the next check (a new reporter, as after a restart) recovers the story.
    const moved = (f: Finding): Finding => ({ ...f, evidence: { ...f.evidence, lines: ["TypeError: other"] } });
    const r = await check([moved(lead()), moved(other())]);
    expect(r.findings[0]!.report).toMatchObject({ issue: 101 });
    expect(r.findings[0]!.report!.cause).toBeUndefined();
    expect(r.findings[1]!.report!.shares).toBeUndefined();
    expect(r.findings[1]!.report!.issue).not.toBe(101);
    const made = gh.createdBodies();
    expect(made).toHaveLength(2);
    expect(made[0]!.body).toContain(causeMarkerFor(cause));
    expect(made[0]!.body).not.toContain(cause);
  });

  it("makes one story for two findings of the same cause, in one check", async () => {
    const r = await check([lead(), other()]);
    const made = gh.createdBodies();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain(markerFor(lead().fingerprint));
    expect(made[0]!.body).not.toContain(markerFor(other().fingerprint));
    expect(r.findings.map((f) => f.report!.issue)).toEqual([101, 101]);
    expect(saved[1]!.report!.shares).toBe(lead().fingerprint);
    expect(records.map((e) => e.event)).toEqual(["story-made", "story-shared"]);
    expect(r.actions).toEqual(["bug story #101 made (same-step-failing)", "bug story #101 shared (unexplained-failure)"]);
    expect(r.notes).toEqual([]);
  });

  it("makes two stories for two causes", async () => {
    limits = { per_check: 2, per_day: 5 };
    await check([lead(), finding("unexplained-failure", "test", { days: other().days })]);
    expect(gh.createdBodies()).toHaveLength(2);
    expect(records.map((e) => e.event)).toEqual(["story-made", "story-made"]);
  });

  it("closes both through the shared marker, without reading the issue on its own", async () => {
    gh.setBugIssues([issue(closed)]);
    const old = { lookedAt: at(-7).toISOString() };
    const r = await check([{ ...lead(), report: ref(old) }, joined(old)]);
    expect(r.findings.map((f) => f.report!.closedAt)).toEqual([at(-48).toISOString(), at(-48).toISOString()]);
    expect(gh.ghLog()).not.toMatch(readOne);
  });

  it("joins although the limit for the day is used up, after asking about a story looked at just now", async () => {
    limits = { per_check: 1, per_day: 1 };
    gh.setBugIssues([issue()]);
    const r = await check([{ ...lead(), report: ref({ at: T0.toISOString() }) }, other()]);
    expect(r.findings[1]!.report).toMatchObject({ issue: 101, shares: lead().fingerprint });
    expect(gh.createdBodies()).toEqual([]);
  });

  it("does not join a story that GitHub says is closed: it makes its own", async () => {
    for (const state_reason of ["completed", "not_planned"]) {
      gh.setBugIssues([issue({ ...closed, state_reason })]);
      const r = await check([{ ...lead(), lastSeen: at(-1).toISOString(), report: ref() }, other()]);
      expect(r.findings[1]!.report!.issue).not.toBe(101);
      expect(r.findings[1]!.report!.shares).toBeUndefined();
    }
    expect(gh.createdBodies()).toHaveLength(2);
  });

  it("waits when GitHub cannot be asked about the story", async () => {
    gh.setBugIssues([issue()]);
    process.env.FAKE_GH_FAIL_API = "list";
    const r = await check([{ ...lead(), report: ref() }, other()]);
    expect(r.findings[1]!.report).toBeUndefined();
    expect(r.findings[1]!.due).toBeDefined();
    expect(gh.createdBodies()).toEqual([]);
  });

  describe("the not-seen-since-the-fix comment", () => {
    const fixed = { closedAt: at(-48).toISOString(), clockAt: at(-40).toISOString(), fixedAt: at(-1).toISOString(), fixNote: "due" as const };
    const away = (f: Finding) => ({ ...f, lastSeen: at(-40).toISOString() });
    beforeEach(() => gh.setBugIssues([issue(closed)]));

    it("is posted once when every finding of the story is fixed", async () => {
      const first = await check([away({ ...lead(), report: ref(fixed) }), away(joined(fixed))]);
      await check(first.findings);
      expect(gh.comments().filter((c) => c.body.includes("Not seen since the fix"))).toHaveLength(1);
      expect(saved.map((f) => [f.report!.notedAt, f.report!.fixNote])).toEqual([[T0.toISOString(), undefined], [T0.toISOString(), undefined]]);
    });

    it("waits while one is still watched", async () => {
      const r = await check([away({ ...lead(), report: ref(fixed) }), away(joined({ closedAt: fixed.closedAt, clockAt: fixed.clockAt }))]);
      expect(gh.comments()).toEqual([]);
      expect(r.findings[0]!.report!.fixNote).toBe("due");
    });

    it("is dropped when one came back", async () => {
      const r = await check([away({ ...lead(), report: ref(fixed) }), joined({ closedAt: fixed.closedAt, clockAt: fixed.clockAt, seenAfter: at(-2).toISOString() })]);
      expect(r.findings[0]!.report!.fixNote).toBeUndefined();
      expect(gh.comments().filter((c) => c.body.includes("Not seen since the fix"))).toEqual([]);
    });
  });

  it("comments seen again once for the story, also when the answer is lost", async () => {
    gh.setBugIssues([issue()]);
    const old = { lookedAt: at(-7).toISOString() };
    process.env.FAKE_GH_FAIL = "issue comment";
    await check([{ ...lead(), report: ref(old) }, joined(old)]);
    delete process.env.FAKE_GH_FAIL;
    expect(saved.map((f) => f.report!.lookedAt)).toEqual([T0.toISOString(), T0.toISOString()]);
    saveFindings(saved, join(gh.tmp, "f.json"));
    const later = loadFindings(join(gh.tmp, "f.json")).findings.map((f) => ({ ...f, lastSeen: at(1).toISOString() }));
    await check(later, at(1));
    expect(gh.ghLog().match(/^gh issue comment|^issue comment/gm) ?? []).toHaveLength(1);
  });

  describe("make a story now", () => {
    const press = (list: Finding[]) => reporter().storyNow(list, other().fingerprint, T0, "admin-1", (f) => (saved = [f]));

    it("joins the open story of the same cause", async () => {
      gh.setBugIssues([issue()]);
      expect(await press([{ ...lead(), report: ref() }, other()])).toMatchObject({ ok: true, made: false, issue: 101 });
      expect(saved[0]!.report!.shares).toBe(lead().fingerprint);
      expect(records).toEqual([expect.objectContaining({ event: "story-shared", by: "admin-1", issue: 101 })]);
      expect(gh.createdBodies()).toEqual([]);
    });

    it("makes its own when that story was closed meanwhile", async () => {
      gh.setBugIssues([issue(closed)]);
      expect(await press([{ ...lead(), report: ref() }, other()])).toMatchObject({ ok: true, made: true });
    });
  });

  it("real chain: detectors, the saved file, the reporter and the fix check share one story", async () => {
    const file = join(gh.tmp, "monitor-findings.json");
    const thresholds = config();
    const detectors = [WORK_DETECTORS.find((d) => d.name === "same-step-failing")!, DETECTORS.find((d) => d.name === "unexplained-failure")!];
    const error = "output did not match pass_if /ok/";
    const runs = (now: Date) => [1, 2, 3].map((n) => ({
      runId: `r${n}`, flow: "issue-gitflow", task: "t", status: "failed", startedAt: new Date(now.getTime() - HOUR).toISOString(), finishedAt: new Date(now.getTime() - 60_000).toISOString(),
      vars: { github_repo: TARGET, issue: String(n) }, reason: `step "build" failed: ${error}`, history: [{ id: "build", type: "shell", visit: 1, ok: false, error, output: "", startedAt: now.toISOString(), durationMs: 1, logFile: "x" }],
      totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, flowDef: { steps: [] }, runDir: "/tmp/none",
    }) as unknown as RunSummary);
    const tick = async (now: Date) => {
      const input: DetectorInput = { now, asleep: false, config: thresholds, runs: runs(now), watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon" };
      const merged = mergeFindings(loadFindings(file).findings, detectors.flatMap((d) => d.run(input)), now);
      saveFindings(merged.findings, file);
      await reporter().report(merged.findings, now, (f) => saveFindings(f, file));
    };
    for (const hours of [0, 0.1, 24, 48]) await tick(at(hours));

    const stored = loadFindings(file).findings;
    expect(stored.map((f) => f.detector).sort((a, b) => a.localeCompare(b))).toEqual(["same-step-failing", "unexplained-failure"]);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(new Set(stored.map((f) => f.report?.issue))).toEqual(new Set([101]));
    expect(records.filter((e) => e.event === "story-shared")).toHaveLength(1);

    gh.setBugIssues(gh.bugIssues().map((i) => ({ ...i, state: "closed", state_reason: "completed", closed_at: at(49).toISOString() })));
    await reporter().report(loadFindings(file).findings, at(60), (f) => saveFindings(f, file));
    const after = checkFixes(loadFindings(file).findings, { target: TARGET, now: at(90), startedAt: at(61), waitDays: 7, worked: 24 * HOUR }).findings;
    expect(after.map((f) => [f.report!.fixedAt, f.report!.fixNote])).toEqual([[at(90).toISOString(), "due"], [at(90).toISOString(), "due"]]);
    await reporter().report(after, at(91), (f) => saveFindings(f, file));
    expect(gh.comments().filter((c) => c.body.includes("Not seen since the fix"))).toHaveLength(1);
  }, 20_000);
});
