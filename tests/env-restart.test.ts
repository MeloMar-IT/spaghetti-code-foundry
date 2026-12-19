import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi, afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { isEnvironmentFailure } from "../src/failure.js";
import { runNextStep } from "../src/next-step.js";
import { ENV_BACKOFF_MS, envRestart, envSpentSentence, hasLimitSpentNote, limitSpentComment, limitSpentMarker, restartCause, restartWhy } from "../src/queue/env-restart.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// test-budget: about 40 s — the retry limits are driven through the real engine and scheduler (setup, workspace, usage limit, red tests).
const MIN = 60_000;
const END = "2030-01-01T00:00:00.000Z";
const endMs = Date.parse(END);
const rec = (over: object = {}) => ({ id: "work", type: "shell", visit: 1, ok: false, error: "exit 1", output: "", startedAt: END, durationMs: 1, costUsd: 0, ...over });
const failed = (over: Partial<RunSummary> = {}) => ({
  status: "failed", reason: 'step "work" failed: exit 1', history: [rec()], finishedAt: END,
  failureNote: { kind: "environment", why: "the network was cut", by: "m" }, ...over,
}) as RunSummary;

describe("envRestart (pure)", () => {
  it("waits 5, 15 and 45 minutes for the first, second and third restart", () => {
    expect(ENV_BACKOFF_MS).toEqual([5 * MIN, 15 * MIN, 45 * MIN]);
    expect(envRestart(failed(), endMs + 4 * MIN)).toEqual({ kind: "wait", at: endMs + 5 * MIN, tries: 0 });
    expect(envRestart(failed(), endMs + 5 * MIN)).toEqual({ kind: "due", tries: 0 });
    expect(envRestart(failed({ envRestarts: 1 }), endMs + 14 * MIN)).toMatchObject({ kind: "wait", tries: 1 });
    expect(envRestart(failed({ envRestarts: 1 }), endMs + 15 * MIN)).toEqual({ kind: "due", tries: 1 });
    expect(envRestart(failed({ envRestarts: 2 }), endMs + 44 * MIN)).toMatchObject({ kind: "wait", tries: 2 });
    expect(envRestart(failed({ envRestarts: 2 }), endMs + 45 * MIN)).toEqual({ kind: "due", tries: 2 });
  });

  it("stops after 3 restarts, and takes an injected backoff", () => {
    expect(envRestart(failed({ envRestarts: 3 }), endMs + 999 * MIN)).toEqual({ kind: "spent", tries: 3 });
    expect(envRestart(failed(), endMs, [0, 0, 0])).toEqual({ kind: "due", tries: 0 });
  });

  it("never restarts a failure of the code, a run that did not fail or a decision", () => {
    expect(envRestart(failed({ failureNote: { kind: "code", why: "a test fails", by: "m" } }), endMs + 999 * MIN).kind).toBe("none");
    expect(envRestart(failed({ failureNote: undefined }), endMs + 999 * MIN).kind).toBe("none");
    expect(envRestart(failed({ status: "stopped" }), endMs + 999 * MIN).kind).toBe("none");
    expect(envRestart(failed({ status: "cancelled" }), endMs + 999 * MIN).kind).toBe("none");
  });

  it("a fixed rule for a cut network counts too, without a model's note", () => {
    const net = failed({ failureNote: undefined, history: [rec({ output: "fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443" })] });
    expect(isEnvironmentFailure(net)).toBe(true);
    // a failed login is not a network failure
    const login = failed({ failureNote: undefined, history: [rec({ output: "fatal: Authentication failed for 'https://github.com/a/b.git/'" })] });
    expect(isEnvironmentFailure(login)).toBe(false);
  });

  it("restarts a run that failed before the work or on a usage limit, with no model note", () => {
    const setup = failed({ failureNote: undefined, history: [rec({ id: "feature_branch" })] });
    expect(restartCause(setup)).toBe("setup");
    expect(envRestart(setup, endMs + 5 * MIN)).toEqual({ kind: "due", tries: 0 });
    expect(envRestart(setup, endMs + 1 * MIN).kind).toBe("wait");
    expect(envRestart({ ...setup, envRestarts: 3 }, endMs + 999 * MIN)).toEqual({ kind: "spent", tries: 3 });
    const limit = failed({ failureNote: undefined, history: [rec({ id: "implement", limited: true })] });
    expect(restartCause(limit)).toBe("limit");
    expect(envRestart(limit, endMs + 5 * MIN).kind).toBe("due");
    expect(restartCause(failed())).toBe("network");
    // No step records: only a failed workspace is restarted, never a refusal.
    expect(restartCause(failed({ failureNote: undefined, history: [] }))).toBeUndefined();
    expect(restartCause(failed({ failureNote: undefined, history: [], workspaceFailed: true }))).toBe("setup");
  });

  it("does not restart tests that were red before the change, or a code failure", () => {
    const base = failed({ failureNote: undefined, history: [rec({ id: "baseline_failed" })] });
    expect(restartCause(base)).toBeUndefined();
    expect(envRestart(base, endMs + 999 * MIN).kind).toBe("none");
    expect(envRestart(failed({ failureNote: undefined, history: [rec({ id: "implement" })] }), endMs + 999 * MIN).kind).toBe("none");
  });

  it("has a fixed sentence for each cause; the network one is unchanged", () => {
    expect(envSpentSentence()).toBe(envSpentSentence("network"));
    expect(envSpentSentence()).toMatch(/after the network failed/);
    expect(envSpentSentence("setup")).toMatch(/before the work started/);
    expect(envSpentSentence("limit")).toMatch(/usage limit/);
    expect(restartWhy("setup")).not.toBe(restartWhy("limit"));
  });

  it("the failure message names the network", () => {
    expect(runNextStep(failed(), { watched: true }).why).toBe("The network failed, not the code: the network was cut");
    expect(runNextStep(failed(), { watched: true, forUser: true }).why).toBe("The network failed, not the code");
    expect(runNextStep(failed({ failureNote: { kind: "code", why: "x", by: "m" } }), { watched: true }).why).not.toMatch(/network/);
  });
});

describe("a watcher restarts a run that failed because of the environment", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: [], concurrency: 2 });
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
  });
  afterEach(() => gh.restore());

  const issues = (status?: string) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 8, title: "issue 8", labels: [{ name: "claude-factory" }, ...(status ? [{ name: status }] : [])] }]);
  };
  const settle = async () => { await scheduler.idle(); await new Promise((r) => setTimeout(r, 300)); };
  const runsOf = () => scheduler.list().filter((s) => s.vars.issue === "8");
  const watcher = (now: () => number, over: Record<string, unknown> = {}, reachable: () => Promise<boolean> = async () => true, log: (m: string) => void = () => {}) => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "quick.yaml"), "name: quick\nworkspace: inplace\nsteps:\n  - {id: work, type: shell, run: 'true'}\n");
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "quick", ...over }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log, now, envBackoffMs: ENV_BACKOFF_MS, reachable,
    });
  };
  /** The story ran once, and then failed because of the network at `END`. */
  const fail = async (w: Watcher, over: Partial<RunSummary> = {}) => {
    issues();
    await w.tick();
    await settle();
    const run = runsOf()[0]!;
    saveRun({ ...run, ...failed(over), state: { ...run.state, next: "work" } });
    issues("factory:failed");
    return run;
  };

  it("waits for the backoff, then resumes the same run and counts it", async () => {
    let now = endMs + 1 * MIN;
    const w = watcher(() => now);
    const run = await fail(w);
    await w.tick();
    await settle();
    expect(runsOf()).toHaveLength(1);
    expect(runsOf()[0]!.status).toBe("failed");
    expect(runsOf()[0]!.envRestarts).toBeUndefined();
    now = endMs + 5 * MIN;
    await w.tick();
    await settle();
    expect(runsOf()).toHaveLength(1);
    expect(runsOf()[0]).toMatchObject({ runId: run.runId, status: "succeeded", envRestarts: 1 });
  });

  it("does not use up a try while GitHub cannot be reached", async () => {
    let up = false;
    const w = watcher(() => endMs + 6 * MIN, {}, async () => up);
    await fail(w);
    await w.tick();
    await settle();
    expect(runsOf()[0]).toMatchObject({ status: "failed" });
    expect(runsOf()[0]!.envRestarts).toBeUndefined();
    up = true;
    await w.tick();
    await settle();
    expect(runsOf()[0]).toMatchObject({ status: "succeeded", envRestarts: 1 });
  });

  /** A watcher on a flow of its own, so the engine itself makes the failure; `clock.ahead` moves the watcher's time. */
  const real = (steps: string, top = "workspace: inplace") => {
    const clock = { ahead: 0 };
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "real.yaml"), `name: real\n${top}\nsteps:\n${steps}\n`);
    const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "real" }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {}, now: () => Date.now() + clock.ahead, envBackoffMs: ENV_BACKOFF_MS, reachable: async () => true,
    });
    const tick = async (label?: string) => {
      issues(label);
      await w.tick();
      await settle();
    };
    return { clock, tick };
  };
  const newest = () => runsOf().sort((a, b) => b.runId.localeCompare(a.runId));

  it("a run that fails at its branch setup is restarted and goes on once the cause is gone", async () => {
    const { clock, tick } = real("  - {id: feature_branch, type: shell, run: 'test -f ok'}");
    await tick();
    expect(runsOf()[0]).toMatchObject({ status: "failed" });
    writeFileSync(join(gh.tmp, "ok"), "");
    clock.ahead = 6 * MIN;
    await tick("factory:failed");
    expect(runsOf()).toHaveLength(1);
    expect(runsOf()[0]).toMatchObject({ status: "succeeded", envRestarts: 1 });
  });

  it("a setup that keeps failing is restarted 3 times, then a person is told", async () => {
    const { clock, tick } = real("  - {id: feature_branch, type: shell, run: 'false'}");
    await tick();
    for (const min of [60, 120, 180, 240]) {
      clock.ahead = min * MIN;
      await tick("factory:failed");
    }
    expect(runsOf()).toHaveLength(1);
    expect(runsOf()[0]).toMatchObject({ status: "failed", envRestarts: 3 });
    expect(gh.comments().filter((c) => c.body.includes("before the work started"))).toHaveLength(1);
  });

  it("a workspace that was never made gets a new run that keeps the count, at most 3 times", async () => {
    const { tick } = real("  - {id: work, type: shell, run: 'true'}", "workspace: worktree");
    // Run ids sort by their second: the clock moves on between the runs, as the restart waits make it in real use.
    const base = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: base });
    try {
      await tick(); // the folder is no git repository: no worktree can be made
      expect(runsOf()[0]).toMatchObject({ status: "failed" });
      expect(runsOf()[0]!.workdir).toBeFalsy();
      for (const min of [60, 120, 180, 240]) {
        vi.setSystemTime(base + min * MIN);
        await tick("factory:failed");
      }
    } finally {
      vi.useRealTimers();
    }
    expect(runsOf()).toHaveLength(4);
    expect(newest().map((r) => r.envRestarts ?? 0).sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  });

  it("a run stopped on a usage limit is tried 3 times, then it gets the failed label and a comment", async () => {
    const { clock, tick } = real("  - {id: implement, type: claude, prompt: CLAUDE_LIMIT}");
    await tick();
    expect(runsOf()[0]).toMatchObject({ status: "stopped" });
    await tick("factory:working"); // the first wait is 30 minutes
    expect(runsOf()[0]!.envRestarts).toBeUndefined();
    for (const hours of [1, 4, 12]) {
      clock.ahead = hours * 60 * MIN;
      await tick("factory:working");
    }
    expect(runsOf()[0]).toMatchObject({ status: "stopped", envRestarts: 3 });
    clock.ahead = 48 * 60 * MIN;
    await tick("factory:working");
    expect(runsOf()[0]).toMatchObject({ status: "stopped", envRestarts: 3 });
    expect(gh.comments().filter((c) => c.body.includes("usage limit"))).toHaveLength(1);
    expect(gh.ghLog()).toContain("factory:failed");
  });

  it("tests that are red before the change in the first run and 3 new ones leave the story failed", async () => {
    const stop = JSON.stringify({ version: 1, branch: "develop", commit: "a".repeat(40), clean: true, at: END, failing: ["a.B.c"], assertions: [] });
    const { tick } = real(`  - {id: baseline_tests, type: shell, run: 'printf %s ''${stop}'' > "{{run.dir}}/baseline-stop.json"'}\n  - {id: baseline_failed, type: shell, run: 'exit 1'}`, "workspace: inplace\nvars: {develop_branch: develop}");
    for (let i = 0; i < 3; i++) saveEarlierRed(i);
    await tick();
    expect(gh.comments().filter((c) => c.body.includes("Foundry stops trying"))).toHaveLength(1);
    expect(gh.ghLog()).toContain("factory:failed");
  });

  /** An earlier run of the story that stopped on red tests (older than any run the watcher makes). */
  const saveEarlierRed = (i: number) => {
    const runId = `20200101-00000${i}-aaaa`;
    const runDir = join(gh.tmp, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    saveRun({ runId, flow: "real", task: "t", status: "failed", startedAt: END, finishedAt: END, vars: { github_repo: "acme/app", issue: "8" }, runDir, history: [rec({ id: "baseline_failed" })], totalCostUsd: 0 } as unknown as RunSummary);
  };

  it("restarts nothing after the third try, nor a failure of the code, nor when the setting is off", async () => {
    const now = () => endMs + 999 * MIN;
    const spent = watcher(now);
    await fail(spent, { envRestarts: 3 });
    await spent.tick();
    await settle();
    expect(runsOf()[0]).toMatchObject({ status: "failed", envRestarts: 3 });
  });

  it("a failure of the code is never restarted", async () => {
    const w = watcher(() => endMs + 999 * MIN);
    await fail(w, { failureNote: { kind: "code", why: "a test fails", by: "m" } });
    await w.tick();
    await settle();
    expect(runsOf()[0]).toMatchObject({ status: "failed" });
  });

  /** A run that stopped on a usage limit with every retry used, written straight into the runs folder (no flow runs here). */
  const seedSpent = () => {
    const runId = "20291231-235959-spnt";
    const runDir = join(gh.tmp, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId, flow: "quick", task: "t", status: "stopped", reason: "usage limit reached", startedAt: END, finishedAt: END, envRestarts: 3,
      vars: { trigger_label: "claude-factory", github_repo: "acme/app", issue: "8" }, runDir, history: [rec({ id: "implement", limited: true })],
      totalCostUsd: 0, state: { next: "implement", steps: {}, visits: {} },
    } as unknown as RunSummary);
    return { runId };
  };
  const limitNotes = () => gh.comments().filter((c) => c.body.includes("limit-spent"));
  const later = () => endMs + 999 * MIN;

  it("the comment after the last usage-limit retry comes on a later check when its post failed, and only once", async () => {
    const log: string[] = [];
    const w = watcher(later, {}, undefined, (m) => log.push(m));
    const run = seedSpent();
    Object.assign(process.env, { FAKE_GH_FAIL: "issue comment", FAKE_GH_FAIL_TIMES: "1", FAKE_GH_COMMENTS_FROM_LOG: "1" });
    issues("factory:working");
    await w.tick();
    await settle();
    expect(gh.ghLog()).toContain("factory:failed");
    expect(limitNotes()).toHaveLength(0);
    expect(log.filter((m) => m.includes("comment on the used up usage limit retries"))).toHaveLength(1);
    issues("factory:failed");
    const before = gh.ghLog().length;
    await w.tick();
    expect(limitNotes()).toHaveLength(1);
    expect(limitNotes()[0]!.body).toContain(limitSpentMarker(run.runId));
    await w.tick();
    await watcher(later).tick(); // after a restart
    expect(limitNotes()).toHaveLength(1);
    // the failed label stays: the story is not moved back to the queued label
    expect(gh.ghLog().slice(before)).not.toContain("--add-label factory:waiting");
  });

  it("a working label that is listed again does not repeat the comment, also after a restart", async () => {
    const w = watcher(later);
    seedSpent();
    process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
    issues("factory:working");
    await w.tick();
    await w.tick();
    await watcher(later).tick();
    expect(limitNotes()).toHaveLength(1);
  });

  it("a write that does not answer is stopped, and a later check posts the comment", async () => {
    const log: string[] = [];
    const w = watcher(later, {}, undefined, (m) => log.push(m));
    w.noteWriteMs = 300;
    seedSpent();
    const hold = join(gh.tmp, "hold");
    writeFileSync(hold, "");
    Object.assign(process.env, { FAKE_GH_HOLD: hold, FAKE_GH_HOLD_ON: "issue comment", FAKE_GH_COMMENTS_FROM_LOG: "1" });
    issues("factory:failed");
    await w.tick();
    expect(limitNotes()).toHaveLength(0);
    expect(log.some((m) => m.includes("comment on the used up usage limit retries"))).toBe(true);
    rmSync(hold);
    w.noteWriteMs = 30_000;
    await w.tick();
    expect(limitNotes()).toHaveLength(1);
  });

  it("a failed issue that shows the note already, also in the old form, gets none; nor with comment_on_failure off", async () => {
    const w = watcher(later);
    const run = seedSpent();
    issues("factory:failed");
    await watcher(later, { comment_on_failure: false }).tick();
    expect(limitNotes()).toHaveLength(0);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [{ author: { login: "bot" }, body: `${envSpentSentence("limit")}\n\n<!-- claude-factory run=${run.runId} -->` }] });
    await w.tick();
    expect(limitNotes()).toHaveLength(0);
  });

  it("the setting turns it off", async () => {
    expect(WatcherSchema.parse({ id: "w", github_repo: "acme/app" }).restart_on_environment_failure).toBe(true);
    const w = watcher(() => endMs + 999 * MIN, { restart_on_environment_failure: false });
    await fail(w);
    await w.tick();
    await settle();
    expect(runsOf()[0]).toMatchObject({ status: "failed" });
  });
});
