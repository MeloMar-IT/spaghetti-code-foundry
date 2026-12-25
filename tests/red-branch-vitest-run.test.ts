// The red-branch chain with real flow runs, starting from the JUnit report this repository's own vitest setting writes
// (#1580, #1589): two story runs stop at the baseline on develop → the watcher records the red state and files the fix
// story → a red-branch incident → the fix story runs issue-gitflow and merges → develop moves → the watcher clears the red
// state → the held story runs to the end → the incident ends. No saved run history and no push by the test: every run and
// the merge come from the scheduler and the flow. (red-branch-vitest-chain.test.ts covers the single step decisions.)
// test-budget: four real issue-gitflow runs (two baseline stops, the fix run with its merge, the held story); about 40 s on
// a heavily loaded machine. On the GitHub runners a real issue-gitflow run takes 15 to 60 s (tests/gitflow-hotfix.test.ts), so
// four of them do not fit the default 60 s of one test: the timeout is that of the other test files with real runs (#1900).
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { checkIncidents, redBranchSources, type IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents } from "../src/monitor/incidents.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { liveReds, readRed, redFile } from "../src/red-base.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { NAME, testCmd, writeReport } from "./helpers/vitest-report.js";

const MIN = 60_000;
const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const ENV = ["FACTORY_HOME", "FACTORY_NO_NOTIFY", "FACTORY_CODEX_BIN", "AREA_LOCK_POLL_MS"] as const;
const byText = (a: unknown, b: unknown) => String(a).localeCompare(String(b));
const stories = (...numbers: (number | string)[]) =>
  JSON.stringify(numbers.map((n) => ({ number: Number(n), title: `issue ${n}`, createdAt: `2026-01-0${n}T00:00:00Z`, labels: [{ name: "Factory_go" }] })));

describe("the red branch chain with real runs, from this repository's own vitest report", { timeout: 240_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scratch: string;
  let home: string;
  let savedTmp: string | undefined;
  let saved: Partial<Record<(typeof ENV)[number], string>>;
  let command: string;
  let scheduler: Scheduler;
  let w: Watcher;
  let concurrency: number;
  let acts: string[];
  const config = (): Config => ({ ...ConfigSchema.parse({ protected_branches: ["main"] }), concurrency });
  const runsDir = () => join(gh.tmp, "runs");

  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 1200 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ok(), what).toBe(true);
  };

  beforeAll(async () => {
    // The flow's git wrapper refuses a folder outside the workspace, so the scratch folder is inside it (git-ignored).
    // Its own folder per invocation: two test runs in one checkout must not delete each other's files.
    savedTmp = process.env.TMPDIR;
    mkdirSync(join(process.cwd(), ".test-reports"), { recursive: true });
    scratch = mkdtempSync(join(process.cwd(), ".test-reports", "red-branch-vitest-run-"));
    process.env.TMPDIR = scratch;
    const fail = await writeReport(join(scratch, "report-fail"), "fail");
    const pass = await writeReport(join(scratch, "report-pass"), "pass");
    // The copied report is kept out of the commit of the run.
    command = [
      "mkdir -p .test-reports; grep -qx '.test-reports/' .git/info/exclude 2>/dev/null || echo '.test-reports/' >> .git/info/exclude",
      testCmd(fail, pass),
    ].join("\n");
  });

  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    home = mkdtempSync(join(scratch, "home-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
    process.env.AREA_LOCK_POLL_MS = "100";
    gh = fakeGithub(); // its restore() undoes the variables below
    process.env.FACTORY_LOCK_DIR = join(gh.tmp, "locks");
    process.env.FAKE_GH_STORIES = "1";
    process.env.FAKE_GH_REF_FROM_REMOTE = "1";
    gh.remoteGit("branch", "develop", "main");
    concurrency = 2;
    acts = [];
    scheduler = new Scheduler({ runsDir: runsDir(), config, claudeBin });
    w = new Watcher(WatcherSchema.parse({
      // 3 per check: after the merge the two stopped stories and the held one are queued by the same check.
      id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-gitflow", max_per_tick: 3,
      status_labels: LABELS, remove_on_done: ["Factory_go"], dependency_done_labels: ["Factory_done"],
      // base_check: no — this test is about the red base itself; the base check (#1759) has its own tests
      vars: { test_cmd: command, docs_required: "docs/CHANGELOG.md", union_merge_files: "docs/CHANGELOG.md", base_check: "no" },
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  });

  // Also after a failed step: nothing may start or still run when the fixture's files go.
  afterEach(async () => {
    w.stop(true);
    scheduler.close();
    const { pending, active } = scheduler.queue();
    for (const job of [...pending, ...active]) scheduler.cancel(job.runId);
    await scheduler.idle();
    await until(() => !w.busy(), "teardown: the watcher is idle");
    gh.restore();
    rmSync(home, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  afterAll(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    rmSync(scratch, { recursive: true, force: true });
  });

  /** One whole check. A finished run kicks the watcher by itself, so wait for that check first. */
  const tick = async (step: string) => {
    await until(() => !w.busy(), `${step}: the watcher is free`);
    await w.tick();
    expect(w.status.lastError, `${step}: the watcher check ends without an error`).toBeUndefined();
  };
  /** Starts the next queued run; what is queued after it waits. */
  const startOne = () => {
    concurrency = 1;
    scheduler.recheck();
    concurrency = 0;
  };
  const runOf = (issue: string) => scheduler.list().find((s) => s.flow === "issue-gitflow" && s.vars.issue === issue);
  const ended = (issue: string) => ["succeeded", "failed", "stopped", "cancelled"].includes(runOf(issue)?.status ?? "");
  const output = (issue: string, step: string) => runOf(issue)?.history.find((h) => h.id === step)?.output ?? "";
  const queued = () => scheduler.queue().pending.map((p) => p.issue).sort(byText);
  const redHolds = () => (w.status.holds ?? []).filter((h) => h.next.kind === "red_base").map((h) => h.issue).sort(byText);
  const red = () => readRed(redFile(runsDir()), REPO, "develop");
  const develop = () => gh.remoteGit("rev-parse", "develop").trim();

  const file = () => join(home, "monitor-incidents.json");
  const sources = (): IncidentSources => ({
    file: file(), repairsFile: join(home, "repairs.json"), postmortemsDir: join(home, "postmortems"),
    ...redBranchSources(runsDir(), () => new Set([REPO])),
    fresh: () => {},
    names: () => ({ ...NO_NAMES, repos: [REPO] }),
    gapPolicy: () => ({ allowed: true, buildLabel: "Factory_go" }),
    clean: { scan: async (t) => t },
  });
  const check = (now: Date) => checkIncidents({ now, briefs: [], load: () => undefined, findings: [], sources: sources(), log: () => {}, act: (m) => acts.push(m) });
  const incidents = () => readIncidents(file()).file.incidents.filter((i) => i.kind === "red-branch");

  it("two stops, the fix story runs and merges, the held story runs to the end and the incident ends", async () => {
    const before = develop();

    // Step 1: two real runs stop at the baseline.
    process.env.FAKE_GH_ISSUES = stories(3, 4);
    await tick("step 1");
    expect(scheduler.queue().active, "step 1: both stories run").toHaveLength(2);
    concurrency = 0; // the fix story, queued by the check that a stop kicks, waits until step 4
    await until(() => ended("3") && ended("4"), "step 1: both runs end");
    for (const n of ["3", "4"]) {
      expect(runOf(n)?.history.at(-1)?.id, `step 1: the run of issue ${n} stops at the baseline`).toBe("baseline_failed");
      expect(output(n, "baseline_tests"), `step 1: the baseline step of issue ${n} stops`).toContain("BASELINE: stopped");
      expect(output(n, "baseline_tests"), `step 1: the baseline step of issue ${n} names the vitest test`).toContain(NAME);
    }

    // Step 2: the red state, the fix story, and a new story that is held.
    await until(() => red()?.fix !== undefined, "step 2: the red state names a fix story");
    process.env.FAKE_GH_ISSUES = stories(3, 4, 5);
    await tick("step 2");
    expect(red()?.commit, "step 2: develop is red at its head").toBe(before);
    expect(red()?.held, "step 2: the branch is held").toBe(true);
    const fixes = gh.createdBodies().filter((b) => b.title.startsWith("Fix the failing tests on develop"));
    expect(fixes.map((f) => f.title), "step 2: one fix story is created").toEqual([`Fix the failing tests on develop (${before.slice(0, 7)})`]);
    expect(fixes[0]?.body, "step 2: the fix story lists the vitest test name").toContain(`## Failing tests to fix\n\n- \`${NAME}\``);
    const fix = String(red()?.fix?.issue);
    expect(redHolds(), "step 2: the stopped stories and the new one are held").toEqual([3, 4, 5]);
    expect(queued(), "step 2: only the fix story is queued").toEqual([fix]);
    expect(runOf("5"), "step 2: story 5 has not run").toBeUndefined();
    const since = red()!.since;
    const at = (min: number) => new Date(Date.parse(since) + min * MIN);

    // Step 3: the incident.
    await check(at(61));
    expect(incidents().map((i) => i.end), "step 3: one open red-branch incident").toEqual([undefined]);
    expect(incidents()[0]?.evidence.branch, "step 3: it names the branch").toBe("develop");
    expect(incidents()[0]?.evidence.commit, "step 3: it names the commit").toBe(before);

    // Step 4: the fix story's own run, with its merge.
    startOne();
    await until(() => ended(fix), "step 4: the fix run ends");
    expect(output(fix, "baseline_tests"), "step 4: the fix run gets past the baseline").toContain("BASELINE: going on");
    expect(output(fix, "baseline_tests"), "step 4: it names the vitest test").toContain(NAME);
    expect(output(fix, "fixed_tests"), "step 4: the named test passes after the change").toContain("FIXED TESTS: ok");
    expect(runOf(fix)?.status, "step 4: the fix run succeeds").toBe("succeeded");
    expect(readFileSync(join(runOf(fix)!.runDir, "issue-body.md"), "utf8"), "step 4: the run reads the body the Foundry wrote, unchanged").toBe(`${fixes[0]?.body}\n`);
    expect(gh.remoteGit("show", "develop:feature.txt"), "step 5: the fix is merged into develop").toBe(`implemented #${fix}\n`);
    expect(develop(), "step 5: develop moved").not.toBe(before);

    // Step 6: the watcher reads the new head from the remote.
    await tick("step 6");
    expect(red()?.cleared, "step 6: the red state is cleared").toBeTruthy();
    expect(liveReds(redFile(runsDir())), "step 6: nothing is live red").toEqual([]);
    expect(redHolds(), "step 6: no story is held for the red base").toEqual([]);
    expect(queued(), "step 6: the stopped and the held stories are queued").toEqual(["3", "4", "5"]);

    // Step 7: the held story runs to the end. The stopped ones are cancelled, to keep the run short.
    for (const job of scheduler.queue().pending.filter((p) => p.issue !== "5")) {
      expect(scheduler.cancel(job.runId), `step 7: the queued run of issue ${job.issue} is cancelled`).toBe(true);
    }
    expect(queued(), "step 7: only the held story is queued").toEqual(["5"]);
    startOne();
    await until(() => ended("5"), "step 7: the run of the held story ends");
    expect(runOf("5")?.status, "step 7: the held story succeeds").toBe("succeeded");
    expect(gh.remoteGit("show", "develop:feature.txt"), "step 7: its change is merged into develop").toBe("implemented #5\n");

    // Step 8: the incident ends.
    await check(at(63));
    expect(incidents().map((i) => i.end), "step 8: the incident ends").toEqual([at(63).toISOString()]);
    expect(acts.some((a) => a.startsWith("incident over (red-branch)")), "step 8: the end is announced").toBe(true);
  });
});
