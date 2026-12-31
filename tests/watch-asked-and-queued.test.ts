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

  const watcher = (over: Record<string, unknown> = {}) => {
    const sc = new StatusComments("acme/app", () => {});
    vi.spyOn(sc, "report").mockResolvedValue(undefined as never);
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), ...over }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {}, statusComments: sc,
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

  // The real chain: the up-front check queued on the issue, the real question tool asks, the answer starts the story.
  it("waiting, then questions (the real tool), then an answer: the story starts", async () => {
    seed([T]);
    const w = watcher({ precheck_flow: oldFlowFor({}) });
    await w.tick();
    const pre = submit.mock.calls.map((c) => (c[0] as { vars?: Record<string, string> }).vars).find((v) => v?.status_label_names !== undefined);
    expect(pre).toBeDefined();
    expect(JSON.parse(pre!.status_label_names!)).toEqual(expect.arrayContaining([QUEUED, WORKING, FAILED]));
    // The watcher puts the waiting label on an issue whose check is queued; the mocked scheduler queues nothing, so the label is set here.
    seed([T, QUEUED]);

    // What the precheck run does: post-questions with the variables the watcher passed.
    const r = spawnSync(process.execPath, [TOOL], {
      input: "### #4\n**Q1. Which database?**\n**Kind:** product\nWhich one?\n**Recommendation:** Postgres\n",
      encoding: "utf8",
      env: {
        PATH: process.env.PATH, ...nextStepEnv(),
        FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_ISSUES: "4", FACTORY_VAR_NEEDS_INFO_LABEL: pre!.needs_info_label,
        FACTORY_VAR_STATUS_LABEL_NAMES: pre!.status_label_names, FACTORY_RUN_ID: "pre1", FACTORY_DECIDE_TECHNICAL: "0",
        FACTORY_GH_BIN: join(gh.tmp, "bin", "gh"), FAKE_GH_LOG: logFile,
      },
    });
    expect(r.status).toBe(0);
    expect(storedLabels()).toEqual([T, ASKS]); // the tool removed the waiting label and added needs-info
    expect(readFileSync(logFile, "utf8")).toContain("<!-- claude-factory run=pre1 questions -->");

    const runsBefore = submittedRuns().length; // the precheck itself was one of them
    syncWatcherView(); // the watcher reads the issue as the tool left it
    await w.tick();
    expect(hold4(w)).toMatchObject({ next: { kind: "questions" } });
    expect(submittedRuns()).toHaveLength(runsBefore);

    syncWatcherView(answer);
    await w.tick();
    expect(submittedRuns()).toHaveLength(runsBefore + 1);
    expect(submittedRuns().at(-1)![0]).toEqual(expect.objectContaining({ kind: "run" }));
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
