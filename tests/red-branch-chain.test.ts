// The whole chain of a branch that stayed red (#1258, from postmortem #1256): two story runs stop at the baseline on the same
// develop commit → the watcher's red check (red-base.json, one fix story, the other stories held) → the red-branch incident after
// an hour → the postmortem and its gap stories → a new commit on develop clears the red state → the incident ends.
// Real modules in one process, with the fake gh; no flow run starts (scheduler concurrency 0), except in the third case (#1824,
// from postmortem #1822): there the fix story's run fails in the real scheduler and engine, and the production monitor check does the rest.
// test-budget: three end-to-end chains in one file, each with the real baseline tool, watcher and monitor; the tests take about 20 s, and the file takes about 50 s with the compile of its imports (a real issue-gitflow run per fix would take about 10 s more each, so the fix run is a stand-in).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { saveRun } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { FlowSchema } from "../src/flow/schema.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { readFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { checkIncidents, redBranchSources, type IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { ciReds, ciWatchFile, readCi, writeCi } from "../src/ci-watch.js";
import { liveReds, readRed, redFile } from "../src/red-base.js";
import { alertsOfIncidents } from "../src/server/alert-service.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const MIN = 60_000;
const REPO = "acme/app";
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
/** A tiny stand-in for the issue-gitflow run of the fix story: it fails at step "implement" unless the outcome is "ok". */
const FIX_FLOW = parseFlow(
  "name: red-fix\nworkspace: empty\nsteps:\n  - id: implement\n    type: shell\n    run: '[ \"$FACTORY_VAR_OUTCOME\" = ok ] || { echo \"a.B.c still fails\"; exit 1; }'\n",
);

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits until the scheduler has no job left, for at most `ms`. A job that does not stop in time fails the case. */
async function settle(s: Scheduler, ms = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the runs did not stop in time")), ms);
  });
  try {
    await Promise.race([s.idle(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

describe("the red branch chain, from two baseline stops to the end of the incident", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let saved: Record<"FACTORY_HOME" | "FACTORY_NO_NOTIFY", string | undefined>;
  let scheduler: Scheduler;
  let made: Scheduler | undefined; // the scheduler of the running case, for the cleanup
  let dir: string;
  let fresh: Incident[];
  let acts: string[];
  let concurrency = 0;
  const cfg = (): Config => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency });
  const runsDir = () => join(gh.tmp, "runs");

  /**
   * A story run that stopped at the baseline on a commit of develop. The stop file is written by the real producer,
   * tools/baseline-tests (red mode), from a JUnit report that fails a.B.c; the issue names no failing test, so it stops.
   */
  const stopRun = (issue: number, commit: string) => {
    const runDir = join(runsDir(), `r${issue}`);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "issue-body.md"), "Please fix the parser.\n");
    const work = join(dir, `work-${issue}`);
    mkdirSync(work, { recursive: true });
    const marker = join(work, "marker");
    writeFileSync(marker, "");
    writeFileSync(join(work, "TEST-a.xml"), '<testsuite tests="1"><testcase classname="a.B" name="c"><failure message="expected 1">boom</failure></testcase></testsuite>');
    const run = spawnSync(process.execPath, [resolve("tools/baseline-tests"), "red", marker, runDir], {
      cwd: work, encoding: "utf8",
      env: { ...process.env, FACTORY_BASE_BRANCH: "develop", FACTORY_BASE_SHA: commit, FACTORY_BASE_CLEAN: "no", FACTORY_VAR_ISSUE: String(issue) },
    });
    expect(run.error, `step 1: the baseline step of issue ${issue} runs`).toBeUndefined();
    expect(run.stdout, `step 1: the baseline step of issue ${issue} stops`).toContain("BASELINE: stopped — the issue names no failing tests to fix");
    saveRun({
      runId: `r${issue}`, flow: "issue-gitflow", flowDef: FlowSchema.parse({ name: "issue-gitflow", steps: [{ id: "baseline_failed", type: "shell", run: "false" }] }), task: "t",
      vars: { github_repo: REPO, issue: String(issue) }, repo: gh.tmp, status: "failed", runDir,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0,
      history: [{ id: "baseline_failed", ok: false, type: "shell", visit: 1, output: "", startedAt: "2026-01-01T00:00:30.000Z", durationMs: 0, logFile: "baseline_failed.log" }],
      state: { next: "baseline_failed", steps: {}, visits: {} },
    });
  };

  const watcher = () => new Watcher(WatcherSchema.parse({
    id: "w", github_repo: REPO, flow: "issue-gitflow", max_per_tick: 5, vars: { test_cmd: "true", base_check: "no" },
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const head = (sha: string) => { process.env.FAKE_GH_MAIN_SHA = sha; };
  const story5 = () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 5, title: "issue 5", createdAt: "2026-01-05T00:00:00Z", labels: [{ name: "claude-factory" }] }]);
  };
  const file = () => join(dir, "monitor-incidents.json");
  const sources = (): IncidentSources => ({
    file: file(), repairsFile: join(dir, "repairs.json"), postmortemsDir: join(dir, "postmortems"),
    ...redBranchSources(runsDir(), () => new Set([REPO])),
    fresh: (list) => fresh.push(...list),
    names: () => ({ ...NO_NAMES, repos: [REPO] }),
    gapPolicy: () => ({ allowed: true, buildLabel: "claude-factory" }),
    clean: { scan: async (t) => t },
  });
  const check = (now: Date) => checkIncidents({ now, briefs: [], load: () => undefined, findings: [], sources: sources(), log: () => {}, act: (m) => acts.push(m) });
  const postmortems = (now: Date) => checkPostmortems({ now, load: () => undefined, findings: [], target: REPO, sources: sources(), log: () => {}, act: (m) => acts.push(m) });
  const incidents = () => readIncidents(file()).file.incidents.filter((i) => i.kind === "red-branch");
  const redHolds = (w: Watcher) => (w.status.holds ?? []).filter((h) => h.next.kind === "red_base");
  const queued = () => scheduler.queue().pending.map((p) => p.issue);
  const red = () => readRed(redFile(runsDir()), REPO, "develop");
  const at = (since: string, min: number) => new Date(Date.parse(since) + min * MIN);

  // The fake gh is made once for the file; each case resets its own state below.
  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY };
    home = mkdtempSync(join(tmpdir(), "red-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    gh = fakeGithub();
  });
  beforeEach(() => {
    rmSync(runsDir(), { recursive: true, force: true });
    rmSync(redFile(runsDir()), { force: true });
    rmSync(ciWatchFile(runsDir()), { force: true });
    mkdirSync(runsDir(), { recursive: true });
    dir = mkdtempSync(join(gh.tmp, "case-"));
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    resetIssueListReads();
    fresh = [];
    acts = [];
    concurrency = 0;
  });
  afterEach(async () => {
    // A run still going when a case ends (a failed case) is cancelled and waited for, so none writes into the next case.
    const s = made;
    made = undefined;
    if (s) {
      s.close();
      const q = s.queue();
      for (const id of [...q.pending.map((p) => p.runId), ...q.active.map((a) => a.runId)]) s.cancel(id);
      await settle(s);
    }
    delete process.env.FAKE_GH_MAIN_SHA;
    delete process.env.FAKE_GH_ISSUES;
    for (const key of ["FAKE_GH_ACTION_RUNS", "FAKE_GH_ACTION_JOBS", "FAKE_GH_JOB_LOG", "FAKE_GH_STORIES", "FAKE_GH_COMMENTS_FROM_LOG"]) delete process.env[key];
  });
  afterAll(() => {
    gh.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("two baseline stops on develop make it red: one fix story, the other stories held, a red-branch incident after an hour with its postmortem and gap stories; a new commit clears it and the incident ends", async () => {
    stopRun(3, C1);
    stopRun(4, C1);
    made = scheduler = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    story5();
    head(C1);

    const w = watcher();
    await w.tick();
    const state = red();
    expect(state?.commit, "step 2: red-base.json holds the red state of develop at C1").toBe(C1);
    expect(state?.held, "step 2: the branch is held").toBe(true);
    expect(state?.cleared, "step 2: it is not cleared").toBeUndefined();
    const fixes = gh.createdBodies().filter((b) => b.title.startsWith("Fix the failing tests on develop"));
    expect(fixes.map((f) => f.title), "step 2: one fix story is created").toEqual(["Fix the failing tests on develop (aaaaaaa)"]);
    expect(fixes[0]?.labels, "step 2: it carries the trigger label").toContain("claude-factory");
    expect(state?.fix?.issue, "step 2: the state names the fix story").toBe(101);
    expect(redHolds(w).map((h) => h.issue), "step 2: story 5 is held for the red base").toEqual([5]);
    expect(queued(), "step 2: the fix story is queued, story 5 is not").toEqual(["101"]);
    const since = state!.since;

    await check(at(since, 30));
    expect(incidents(), "step 3: no incident before the hour is over").toEqual([]);
    await check(at(since, 61));
    const found = incidents();
    expect(found.map((i) => ({ repo: i.repo, end: i.end })), "step 3: one open red-branch incident").toEqual([{ repo: REPO, end: undefined }]);
    expect(found[0]?.evidence.branch, "step 3: it names the branch").toBe("develop");
    expect(found[0]?.evidence.commit, "step 3: it names the commit").toBe(C1);
    expect(fresh, "step 3: fresh is told once").toHaveLength(1);
    expect(acts.filter((a) => a.startsWith("incident recorded (red-branch)")), "step 3: it is announced once").toHaveLength(1);
    expect(alertsOfIncidents(fresh, at(since, 61)), "step 3: a red develop is no urgent alert").toEqual([]);
    await check(at(since, 61));
    expect(incidents(), "step 3: a second check records no second incident").toHaveLength(1);
    expect(fresh, "step 3: fresh is not told again").toHaveLength(1);

    await postmortems(at(since, 62));
    const ref = incidents()[0]?.postmortem;
    const titles = gh.createdBodies().map((b) => b.title);
    expect(readdirSync(join(dir, "postmortems")), "step 4: one postmortem file").toHaveLength(1);
    expect(titles.filter((t) => /^Postmortem \d{4}-\d{2}-\d{2}: A branch stayed red$/.test(t)), "step 4: one postmortem issue").toHaveLength(1);
    expect(titles, "step 4: the detector gap story").toContain("Add a detector after: A branch stayed red");
    expect(titles, "step 4: the chain-test gap story").toContain("Add a test of the real chain after: A branch stayed red");
    expect(ref?.issue, "step 4: the postmortem issue is saved").toBeDefined();
    expect(ref?.gapsListed, "step 4: the gaps are listed").toBe(true);
    const gapIssues = (ref?.gaps ?? []).map((g) => g.issue);
    expect(gapIssues.length, "step 4: both gaps have a story").toBe(2);
    expect(gapIssues.every((n) => n !== undefined), "step 4: both gap references are saved").toBe(true);
    const text = readFileSync(join(dir, "postmortems", readdirSync(join(dir, "postmortems"))[0]!), "utf8");
    const edited = gh.updatedBodies().find((u) => u.issue === ref?.issue)?.body ?? "";
    for (const n of gapIssues) {
      expect(text, `step 4: the postmortem file links story #${n}`).toContain(`#${n}`);
      expect(edited, `step 4: the postmortem issue links story #${n}`).toContain(`#${n}`);
    }

    head(C2);
    await w.tick();
    expect(red()?.cleared, "step 5: a new commit on develop clears the red state").toBeTruthy();
    expect(liveReds(redFile(runsDir())), "step 5: nothing is live red").toEqual([]);
    expect(redHolds(w), "step 5: no story is held any more").toEqual([]);
    expect(queued(), "step 5: story 5 is queued").toContain("5");
    const over = at(since, 63);
    await check(over);
    expect(incidents()[0]?.end, "step 5: the incident ends").toBe(over.toISOString());
    expect(acts.some((a) => a.startsWith("incident over (red-branch)")), "step 5: the end is announced").toBe(true);
  });

  it("base red and CI red on the same develop make one incident; it stays open while the base is red, and ends when both are green", async () => {
    const t0 = Date.now() - 5 * MIN;
    const ciRun = (id: number, conclusion: string, when: number) =>
      ({ id, workflow_id: 7, name: "Build", path: ".github/workflows/build.yml", event: "push", conclusion, created_at: new Date(when).toISOString() });
    stopRun(3, C1);
    stopRun(4, C1);
    made = scheduler = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    process.env.FAKE_GH_STORIES = "1";
    process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop: [ciRun(2, "failure", t0 + MIN), ciRun(1, "failure", t0)] });
    process.env.FAKE_GH_ACTION_JOBS = JSON.stringify({ jobs: [{ id: 5, name: "unit", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] });
    process.env.FAKE_GH_JOB_LOG = "expected 2, got 3";
    head(C1);

    const w = watcher();
    await w.tick();
    expect(w.status.lastError, "step 1: the watcher check ends without an error").toBeUndefined();
    expect(red()?.commit, "step 1: the base is red at C1").toBe(C1);
    expect(ciReds(ciWatchFile(runsDir())), "step 1: CI is red on develop").toHaveLength(1);

    const start = Math.min(t0, Date.parse(red()!.since));
    await check(at(new Date(start).toISOString(), 61));
    expect(incidents().map((i) => i.end), "step 2: one open incident for the two sources").toEqual([undefined]);
    expect(incidents()[0]?.evidence.workflowRuns, "step 2: it names the CI run").toContain(2);

    // CI turns green; the next CI read is due after 15 minutes: move the last read back instead of waiting.
    const stored = readCi(ciWatchFile(runsDir()), REPO)!;
    writeCi(ciWatchFile(runsDir()), REPO, { ...stored, checkedAt: new Date(Date.parse(stored.checkedAt) - 16 * MIN).toISOString() });
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop: [ciRun(3, "success", t0 + 6 * MIN), ciRun(2, "failure", t0 + MIN)] });
    await w.tick();
    expect(ciReds(ciWatchFile(runsDir())), "step 3: CI is green").toEqual([]);
    expect(red()?.cleared, "step 3: the base is still red").toBeFalsy();
    await check(at(new Date(start).toISOString(), 62));
    expect(incidents(), "step 3: still one incident").toHaveLength(1);
    expect(incidents()[0]?.end, "step 3: the incident stays open while the base is red").toBeUndefined();

    head(C2);
    await w.tick();
    expect(red()?.cleared, "step 4: a new commit clears the base red").toBeTruthy();
    const over = at(new Date(start).toISOString(), 63);
    await check(over);
    expect(incidents(), "step 4: still one incident").toHaveLength(1);
    expect(incidents()[0]?.end, "step 4: the incident ends when both are green").toBe(over.toISOString());
  });

  it("the fix story fails and the branch stays red: red-fix-failed at the next check, then the incident and its postmortem from the monitor's own check; a fix that works and a new commit end it", async () => {
    process.env.FAKE_GH_STORIES = "1";
    process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
    stopRun(3, C1);
    stopRun(4, C1);
    const s = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    made = scheduler = s;
    story5();
    head(C1);
    const findingsFile = join(dir, "findings.json");
    let clock = new Date();
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: s, watchers: () => [], thresholds: () => ({ ...ConfigSchema.parse({}).monitor, report_to: REPO }),
      log: (l) => acts.push(l), file: findingsFile, now: () => clock, incidents: sources(),
    });
    const tickAt = async (since: string, min: number, what: string) => {
      clock = at(since, min);
      await monitor.tick(true);
      expect(monitor.status.lastError, `${what}: the monitor check ran`).toBeUndefined();
    };
    const found = (detector: string) => readFindings(findingsFile).findings.filter((f) => f.detector === detector);
    const redIncidentsFresh = () => fresh.filter((i) => i.kind === "red-branch");

    // step 1: the watcher makes the red state and the fix story
    const w = watcher();
    await w.tick();
    expect(w.status.lastError, "step 1: the watcher check ends without an error").toBeUndefined();
    const state = need(red(), "step 1: the red state");
    expect(state.commit, "step 1: red at C1").toBe(C1);
    expect(state.held, "step 1: the branch is held").toBe(true);
    const fix = need(state.fix?.issue, "step 1: the fix story number");
    expect(gh.createdBodies().filter((b) => b.title.startsWith("Fix the failing tests on develop")), "step 1: one fix story").toHaveLength(1);
    expect(redHolds(w).map((h) => h.issue), "step 1: story 5 is held").toEqual([5]);
    expect(queued(), "step 1: the fix story is queued").toEqual([String(fix)]);
    const since = state.since;

    // step 2: the fix story's run fails in the real scheduler and engine. The watcher's job is taken off the queue and a small flow
    // stands in for issue-gitflow, with the repository and issue of that job.
    const pending = need(s.queue().pending.find((p) => p.issue === String(fix)), "step 2: the queued fix job");
    expect({ flow: pending.flow, repo: pending.githubRepo }, "step 2: the watcher queued issue-gitflow for the fix story").toEqual({ flow: "issue-gitflow", repo: REPO });
    expect(s.cancel(pending.runId), "step 2: the queued job is taken off").toBe(true);
    const fixRun = async (outcome: "ok" | "fail") => {
      concurrency = 1;
      const id = s.submit({ kind: "run", flow: FIX_FLOW, task: "t", repo: dir, vars: { github_repo: need(pending.githubRepo, "the repository of the job"), issue: String(fix), outcome } });
      try {
        await settle(s);
      } finally {
        concurrency = 0;
      }
      return need(s.get(id), "the fix run");
    };
    const failed = await fixRun("fail");
    expect(failed.status, "step 2: the fix run failed").toBe("failed");
    const lastStep = failed.history.at(-1);
    expect({ id: lastStep?.id, ok: lastStep?.ok }, "step 2: it failed at its step").toEqual({ id: "implement", ok: false });

    // step 3: the first monitor check after 15 minutes: red-fix-failed, no branch-red, no incident
    await tickAt(since, 15, "step 3");
    const rff = found("red-fix-failed");
    expect(rff.map((f) => ({ fp: f.fingerprint, gone: f.gone })), "step 3: one red-fix-failed finding").toEqual([{ fp: "red-fix-failed|acme/app|develop", gone: false }]);
    expect(rff[0]?.evidence.steps, "step 3: it names the failed step").toEqual(["implement"]);
    expect(rff[0]?.summary, "step 3: it names the fix story").toContain(`#${fix}`);
    expect(found("branch-red"), "step 3: no branch-red yet").toEqual([]);
    expect(incidents(), "step 3: no incident yet").toEqual([]);

    // step 4: after an hour the same check records the incident
    await tickAt(since, 61, "step 4");
    const open = incidents();
    expect(open.map((i) => ({ repo: i.repo, end: i.end })), "step 4: one open red-branch incident").toEqual([{ repo: REPO, end: undefined }]);
    expect(open[0]?.evidence.commit, "step 4: it names the commit").toBe(C1);
    expect(open[0]?.evidence.branch, "step 4: it names the branch").toBe("develop");
    expect(redIncidentsFresh(), "step 4: fresh is told once").toHaveLength(1);
    expect(acts.filter((a) => a.includes("incident recorded (red-branch)")), "step 4: it is announced once").toHaveLength(1);
    expect(found("branch-red").map((f) => f.gone), "step 4: branch-red is open").toEqual([false]);
    expect(found("red-fix-failed").map((f) => f.gone), "step 4: red-fix-failed is still open").toEqual([false]);

    // step 5: the next check files the postmortem and its gap stories
    await tickAt(since, 62, "step 5");
    const ref = need(incidents()[0]?.postmortem, "step 5: the postmortem record");
    const titles = gh.createdBodies().map((b) => b.title);
    expect(titles.filter((t) => /^Postmortem \d{4}-\d{2}-\d{2}: A branch stayed red$/.test(t)), "step 5: one postmortem issue").toHaveLength(1);
    expect(titles, "step 5: the detector gap story").toContain("Add a detector after: A branch stayed red");
    expect(titles, "step 5: the chain-test gap story").toContain("Add a test of the real chain after: A branch stayed red");
    expect(ref.gapsListed, "step 5: the gaps are listed").toBe(true);
    expect((ref.gaps ?? []).map((g) => g.issue !== undefined), "step 5: both gaps have a story").toEqual([true, true]);
    expect(readdirSync(join(dir, "postmortems")), "step 5: the postmortem file is there").toContain(ref.file);

    // step 6: a fix run that works is not a failure any more
    const before = need(found("red-fix-failed")[0], "step 6: the finding");
    const ok = await fixRun("ok");
    expect(ok.status, "step 6: the second fix run succeeded").toBe("succeeded");
    await tickAt(since, 63, "step 6");
    const after = need(found("red-fix-failed")[0], "step 6: the finding");
    expect({ count: after.count, lastSeen: after.lastSeen, gone: after.gone }, "step 6: it is not seen again").toEqual({ count: before.count, lastSeen: before.lastSeen, gone: false });

    // step 7: a new commit on develop clears the red state
    head(C2);
    await w.tick();
    expect(red()?.cleared, "step 7: the red state is cleared").toBeTruthy();
    expect(liveReds(redFile(runsDir())), "step 7: nothing is live red").toEqual([]);
    expect(redHolds(w), "step 7: no story is held").toEqual([]);
    expect(queued(), "step 7: story 5 is queued").toContain("5");

    // step 8: the incident ends
    await tickAt(since, 64, "step 8");
    expect(incidents()[0]?.end, "step 8: the incident ends").toBe(at(since, 64).toISOString());
    expect(acts.some((a) => a.includes("incident over (red-branch)")), "step 8: the end is announced").toBe(true);

    // step 9: a day later the findings are gone (one more check in case the first only marks the monitor awake)
    await tickAt(since, 64 + 25 * 60, "step 9");
    await tickAt(since, 64 + 25 * 60 + 5, "step 9");
    expect(found("branch-red").map((f) => f.gone), "step 9: branch-red is gone").toEqual([true]);
    expect(found("red-fix-failed").map((f) => f.gone), "step 9: red-fix-failed is gone").toEqual([true]);
    expect(incidents(), "step 9: still one incident").toHaveLength(1);
    expect(incidents()[0]?.end, "step 9: it stays ended").toBeDefined();
    expect(gh.createdBodies().map((b) => b.title).filter((t) => /^Postmortem \d{4}-\d{2}-\d{2}: A branch stayed red$/.test(t)), "step 9: still one postmortem").toHaveLength(1);
  });
});
