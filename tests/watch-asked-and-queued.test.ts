// test-budget: one fake GitHub repository for the whole file (built in beforeAll); each case runs a few watcher checks against the fake gh.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { nextStepEnv } from "../src/next-step.js";
import { repairFile, repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { StatusComments } from "../src/queue/status-comment.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

// #2106: the needs-info label next to the queued label ("factory:waiting") keeps only needs-info.
const T = "claude-factory";
const QUEUED = "factory:waiting";
const ASKS = "factory:needs-info";
const FAILED = "factory:failed";
const WORKING = "factory:working";
const TOOL = resolve("tools/post-questions");

const question = { author: { login: "bot" }, body: "**Q1.** Which database? <!-- claude-factory run=pre1 questions -->", createdAt: "2026-01-01T00:00:00Z" };
const answer = { author: { login: "marcel" }, body: "Use Postgres", createdAt: "2026-01-01T01:00:00Z" };

describe("needs-info next to the queued label", () => {
  // One fake repository for the file: creating it is the expensive part.
  let gh: ReturnType<typeof fakeGithub>;
  let issuesFile: string;
  let logFile: string;
  beforeAll(() => {
    gh = fakeGithub();
    logFile = process.env.FAKE_GH_LOG!;
    issuesFile = `${logFile}.issues.json`;
  });
  afterAll(() => gh.restore());

  let scheduler: Scheduler;
  let submit: ReturnType<typeof vi.spyOn>;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  beforeEach(() => {
    // Each case starts from nothing: no runs, no issue store, no comments, no repair entries, no status comments.
    rmSync(join(gh.tmp, "runs"), { recursive: true, force: true });
    rmSync(issuesFile, { force: true });
    writeFileSync(logFile, "");
    rmSync(repairFile(), { recursive: true, force: true });
    resetRepairMemory();
    rmSync(join(process.env.FACTORY_HOME ?? gh.tmp, "status-comments.json"), { force: true });
    process.env.FAKE_GH_PERMISSION = "write";
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
    submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ["FAKE_GH_FAIL", "FAKE_GH_COMMENTS", "FAKE_GH_ISSUES", "FAKE_GH_PERMISSION"]) delete process.env[k];
    rmSync(repairFile(), { recursive: true, force: true });
  });

  const watcher = (over: Record<string, unknown> = {}, sched: Scheduler = scheduler) => {
    const sc = new StatusComments("acme/app", () => {});
    vi.spyOn(sc, "report").mockResolvedValue(undefined as never);
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), ...over }), {
      scheduler: sched, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {}, statusComments: sc,
    });
  };
  /** The issue store (the fake gh's file) and what the watcher lists from it. */
  const seed = (labels: string[]) => {
    writeFileSync(issuesFile, JSON.stringify([{ number: 4, title: "issue 4", state: "OPEN", labels: labels.map((name) => ({ name })) }]));
    syncWatcherView();
  };
  const storedLabels = () => (JSON.parse(readFileSync(issuesFile, "utf8")) as { number: number; labels: { name: string }[] }[]).find((i) => i.number === 4)!.labels.map((l) => l.name);
  /** The watcher sees the labels the store has now; the comments are the ones on the fake gh log plus the given ones. */
  const syncWatcherView = (...extra: unknown[]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 4, title: "issue 4", state: "OPEN", labels: storedLabels().map((name) => ({ name })) }]);
    const logged = [...readFileSync(logFile, "utf8").matchAll(/^--- comment on #4:\n([\s\S]*?)\n--- end comment$/gm)].map((m) => ({ author: { login: "bot" }, body: m[1]!, createdAt: "2026-01-01T00:00:00Z" }));
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [...logged, ...extra] });
  };
  const plant = (status: RunSummary["status"]) => {
    const runDir = join(gh.tmp, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const flow = oldFlowFor({});
    saveRun({
      runId: "r1", flow, flowDef: { name: flow, steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: "4" }, repo: gh.tmp, status, runDir,
      reason: 'stopped at step "ask_for_info"',
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [],
      state: { next: "ask_for_info", steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  const hold4 = (w: Watcher) => w.status.holds?.find((h) => h.issue === 4);
  const repair = () => repairsSince(0).filter((r) => r.repair === "correct-labels");
  /** The waiting label removed by an edit (not the approval label, whose name starts the same way). */
  const removedQueued = () => /--remove-label factory:waiting(\s|$)/m.test(gh.ghLog());
  const submittedRuns = () => submit.mock.calls.filter((c) => (c[0] as { kind?: string }).kind === "run");

  for (const labels of [[T, QUEUED, ASKS], [T, ASKS, QUEUED]]) {
    it(`${labels.slice(1).join(", ")} with no run (a legacy mix): the queued label goes, the question holds`, async () => {
      seed(labels); syncWatcherView(question);
      const w = watcher();
      await w.tick();
      expect(removedQueued()).toBe(true);
      expect(storedLabels()).toEqual([T, ASKS]);
      expect(hold4(w)).toMatchObject({ next: { kind: "questions" } });
      expect(submit).not.toHaveBeenCalled();
      expect(repair().some((r) => r.result === "done")).toBe(true);
      expect(w.tracked.find((t) => t.issue === 4)?.labelOff).toBeUndefined();
    });
  }

  /** A real scheduler that is drained: what the watcher queues stays in its queue and nothing starts. */
  const realScheduler = () => {
    mkdirSync(join(gh.tmp, "runs"), { recursive: true });
    const s = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
    s.drain();
    vi.spyOn(s, "wait").mockResolvedValue(undefined);
    return s;
  };
  /** What the precheck run does: the real question tool with the variables the watcher passed and the run ID it queued. */
  const postQuestions = (vars: Record<string, string>, runId: string, extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [TOOL], {
      input: "### #4\n**Q1. Which database?**\n**Kind:** product\nWhich one?\n**Recommendation:** Postgres\n",
      encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH, ...nextStepEnv(),
        FACTORY_VAR_GITHUB_REPO: vars.github_repo ?? "", FACTORY_VAR_ISSUES: vars.issues ?? "", FACTORY_VAR_NEEDS_INFO_LABEL: vars.needs_info_label ?? "",
        FACTORY_VAR_STATUS_LABEL_NAMES: vars.status_label_names ?? "", FACTORY_RUN_ID: runId, FACTORY_DECIDE_TECHNICAL: "0",
        FACTORY_GH_BIN: join(gh.tmp, "bin", "gh"), FAKE_GH_LOG: logFile, FAKE_GH_COMMENTS_FROM_LOG: "1", ...extra,
      },
    });
  const questionComments = () => [...readFileSync(logFile, "utf8").matchAll(/^--- comment on #4:\n([\s\S]*?)\n--- end comment$/gm)].filter((m) => m[1]!.includes("questions -->"));
  /** The watcher queues the up-front check; the check run is over (its job is taken off the queue). */
  const checkQueued = async (real: Scheduler) => {
    seed([T]);
    const w = watcher({ precheck_flow: oldFlowFor({}) }, real);
    await w.tick();
    const [pre] = real.queue().pending;
    expect(pre).toMatchObject({ source: "watcher w precheck #4" });
    expect(hold4(w)).toMatchObject({ next: { kind: "checking" } });
    const vars = real.queuedJob(pre!.runId)!.job.vars as Record<string, string>;
    expect(JSON.parse(vars.status_label_names!)).toEqual(expect.arrayContaining([QUEUED, WORKING, FAILED]));
    expect(storedLabels()).toEqual([T]); // the watcher labels nothing when it queues a check (only a story job gets the queued label)
    expect(real.cancel(pre!.runId)).toBe(true);
    return { w, vars, id: pre!.runId };
  };
  const storyJobs = (real: Scheduler) => real.queue().pending.filter((p) => p.issue === "4");

  // The real chain: the up-front check queued on the issue, the real question tool asks, the answer starts the story.
  it("waiting for the check, then questions (the real tool), then an answer: the real scheduler queues the story", async () => {
    const real = realScheduler();
    try {
      const { w, vars, id } = await checkQueued(real);
      const r = postQuestions(vars, id);
      expect(r.status).toBe(0);
      expect(storedLabels()).toEqual([T, ASKS]); // the tool added needs-info
      expect(readFileSync(logFile, "utf8")).toContain(`<!-- claude-factory run=${id} questions -->`);

      syncWatcherView(); // the watcher reads the issue as the tool left it
      await w.tick();
      expect(hold4(w)).toMatchObject({ next: { kind: "questions" } });
      expect(real.queue().pending).toHaveLength(0);

      syncWatcherView(answer);
      await w.tick();
      expect(real.queue().pending).toHaveLength(1);
      expect(real.queue().pending[0]).toMatchObject({ kind: "run", issue: "4", githubRepo: "acme/app", source: "watcher w issue #4" });
      expect(storedLabels()).not.toContain(ASKS);
    } finally {
      real.close();
    }
  });

  it("the label write fails, an answer comes, then the retry: one question comment and the story starts", async () => {
    const real = realScheduler();
    try {
      const { w, vars, id } = await checkQueued(real);
      const failed = postQuestions(vars, id, { FAKE_GH_FAIL_ON: "issue edit 4 " });
      expect(failed.status).not.toBe(0);
      expect(questionComments()).toHaveLength(1);
      expect(storedLabels()).toEqual([T]); // the failed write changed nothing

      // The answer is in the shared state: the tool and the watcher both read it.
      const retry = postQuestions(vars, id, { FAKE_GH_COMMENTS: JSON.stringify({ comments: [answer] }), FAKE_GH_COMMENTS_PLUS_LOG: "1" });
      expect(retry.status).toBe(0);
      expect(retry.stdout).toContain("already posted");
      expect(questionComments()).toHaveLength(1);
      expect(storedLabels()).toEqual([T, ASKS]);

      syncWatcherView(answer);
      await w.tick();
      expect(storyJobs(real)).toHaveLength(1);
      expect(storyJobs(real)[0]).toMatchObject({ kind: "run", issue: "4", source: "watcher w issue #4" });
    } finally {
      real.close();
    }
  });

  it("a stopped run that asks, with both labels: the queued label goes, the run's hold stays", async () => {
    plant("stopped"); seed([T, ASKS, QUEUED]); syncWatcherView(question);
    const w = watcher();
    await w.tick();
    expect(removedQueued()).toBe(true);
    expect(hold4(w)).toMatchObject({ next: { runId: "r1" } });
    expect(submit).not.toHaveBeenCalled();
  });

  it("failed or working next to needs-info stay label holds", async () => {
    for (const labels of [[T, QUEUED, ASKS, FAILED], [T, WORKING, ASKS]]) {
      seed(labels); syncWatcherView(question);
      const w = watcher();
      await w.tick();
      expect(hold4(w)).toMatchObject({ byLabel: true, next: { kind: "questions" } });
      expect(gh.ghLog()).not.toContain("issue edit 4");
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it("a queued job of the issue: the repair does not run", async () => {
    seed([T, QUEUED, ASKS]); syncWatcherView(question);
    const w = watcher();
    vi.spyOn(scheduler, "queue").mockReturnValue({
      pending: [{ runId: "q1", githubRepo: "acme/app", issue: "4", source: "watcher w issue #4" }], active: [],
    } as never);
    await w.tick();
    // The existing rule for a queued job puts the waiting label on the issue; the new repair must not write needs-info.
    expect(removedQueued()).toBe(false);
    expect(repair().some((r) => r.what.includes(`set to ${ASKS}`))).toBe(false);
  });

  it("a failed write: nothing starts and the repair is recorded as failed", async () => {
    seed([T, QUEUED, ASKS]); syncWatcherView(question, answer);
    process.env.FAKE_GH_FAIL = "issue edit";
    const w = watcher();
    await w.tick().catch(() => undefined);
    expect(submit).not.toHaveBeenCalled();
    expect(repair().some((r) => r.result === "failed")).toBe(true);
  });
});
