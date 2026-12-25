import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { pauseEntry } from "../src/engine/auto-retry.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { RESTART_INTERRUPTED, RESTART_PAUSE } from "../src/engine/running.js";
import { liveLogFile, loadRun, runFile, saveRun, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { runNextStep } from "../src/next-step.js";
import { notifyRun } from "../src/notify.js";
import { inOpenSequence } from "../src/queue/overrule.js";
import { closedOwnIssue, restartPauseFor } from "../src/safe-restart.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const config = () => ConfigSchema.parse({ protected_branches: [] });
let tmp: string;
let runsDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "restart-pause-"));
  runsDir = join(tmp, "runs");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

type Options = Partial<Parameters<typeof resumeRun>[0]>;
const start = (yaml: string, extra: Partial<Parameters<typeof runFlow>[1]> = {}) =>
  runFlow(parseFlow(yaml), { task: "t", repo: tmp, runsDir, claudeBin, config: config(), ...extra });
const resume = (runId: string, extra: Options = {}) => resumeRun({ runId, runsDir, claudeBin, config: config(), ...extra });
const pauseBefore = (step: string) => (id: string) => (id === step ? RESTART_PAUSE : undefined);
const ran = (s: RunSummary) => s.history.map((h) => h.id);
const shell = (ids: string[]) => `name: t\nworkspace: inplace\nsteps:\n${ids.map((id) => `  - {id: ${id}, type: shell, run: 'true'}`).join("\n")}\n`;

const record = (id: string, output = "", ok = true): StepRecord => ({ id, output, ok }) as StepRecord;

describe("inOpenSequence", () => {
  const at = (history: StepRecord[], step: string) => inOpenSequence({ history }, step);

  it("is open from the merge until the push delivered", () => {
    expect(inOpenSequence(undefined, "x")).toBe(false);
    expect(at([], "x")).toBe(false);
    expect(at([record("plan"), record("merge_develop")], "test_develop")).toBe(true);
    expect(at([record("merge_develop")], "wait_develop")).toBe(false);
    expect(at([record("merge_develop"), record("test_develop"), record("push_develop", "COMMIT: abc")], "report")).toBe(false);
    expect(at([record("merge_develop"), record("push_develop"), record("merge_develop")], "x")).toBe(true);
    expect(at([record("sonar_deliver_merge")], "x")).toBe(true);
    expect(at([record("sonar_deliver_merge"), record("sonar_deliver_end")], "x")).toBe(false);
    // the version raise (#1845): open from version_raise; its end, its push or the verify it goes straight to when there is nothing to do close it
    expect(at([record("version_raise")], "version_tests")).toBe(true);
    expect(at([record("version_raise"), record("version_push", "MOVED"), record("version_raise")], "x")).toBe(true);
    expect(at([record("version_raise"), record("version_push", "COMMIT: abc")], "x")).toBe(false);
    expect(at([record("version_raise"), record("version_end")], "x")).toBe(false);
    expect(at([record("version_raise", "VERSION: skip — nothing to release"), record("verify")], "rehearsal")).toBe(false);
    expect(at([record("g/merge_main")], "x")).toBe(true);
    expect(at([record("merge_back"), record("hotfix_done")], "report")).toBe(false);
    expect(inOpenSequence({ history: "no" as unknown as StepRecord[] }, "x")).toBe(false);
  });

  it("stays open when the push only asks to merge or wait again", () => {
    for (const out of ["MOVED", "LOCAL_BUSY", "BATCH_CHANGED"]) {
      expect(at([record("merge_develop"), record("push_develop", out)], "x"), out).toBe(true);
    }
    expect(at([record("merge_develop"), record("push_develop", "", false)], "x")).toBe(true);
  });
});

describe("pauseEntry", () => {
  const flow = parseFlow(shell(["claim_areas", "implement", "push_develop"]));
  const reclaim = { next: "claim_areas", retryStep: "implement" };

  it("takes the areas again after a claim, until they were delivered", () => {
    expect(pauseEntry(parseFlow(shell(["a"])), [record("claim_areas")], "a")).toEqual({ next: "a" });
    expect(pauseEntry(flow, [record("claim_areas", "LOCKED: x")], "implement")).toEqual(reclaim);
    expect(pauseEntry(flow, [record("claim_areas", "WAIT_AREA")], "implement")).toEqual({ next: "implement" });
    expect(pauseEntry(flow, [record("claim_areas", "", false)], "implement")).toEqual({ next: "implement" });
    expect(pauseEntry(flow, [record("claim_areas"), record("push_develop", "COMMIT: abc")], "implement")).toEqual({ next: "implement" });
    expect(pauseEntry(flow, [record("claim_areas"), record("hotfix_done")], "implement")).toEqual({ next: "implement" });
    expect(pauseEntry(flow, [record("claim_areas")], "claim_areas")).toEqual({ next: "claim_areas" });
  });

  it("does not count a push that delivered nothing as a release", () => {
    for (const out of ["MOVED", "LOCAL_BUSY", "BATCH_CHANGED"]) {
      expect(pauseEntry(flow, [record("claim_areas"), record("push_develop", out)], "implement"), out).toEqual(reclaim);
    }
  });
});

describe("closedOwnIssue and restartPauseFor", () => {
  const job = (source: string) => ({ source }) as Parameters<ReturnType<typeof restartPauseFor>["resume"]>[0];
  const cfg = () => ConfigSchema.parse({ watchers: [{ id: "w1", github_repo: "acme/app" }, { id: "w2", github_repo: "acme/b", enabled: false }] });
  const closed = { history: [record("push_main", "PUSHED: main abc\nclosed #3")] };

  it("is active only while a restart waits under the supervisor", () => {
    const ctx: Parameters<typeof restartPauseFor>[0] = { config: cfg };
    const pause = restartPauseFor(ctx, { supervised: () => true });
    expect(pause.active()).toBe(false);
    ctx.restart = { since: "x", reason: "settings" } as unknown as NonNullable<typeof ctx.restart>;
    expect(pause.active()).toBe(true);
    expect(restartPauseFor(ctx, { supervised: () => false }).active()).toBe(false);
  });

  it("saves a resume for every run that no watcher resumes", () => {
    const pause = restartPauseFor({ config: cfg });
    expect(pause.resume(job("watcher w1 issue #3"), undefined)).toBe(false);
    expect(pause.resume(job("ui"), undefined)).toBe(true);
    expect(pause.resume(job("watcher w2 issue #3"), undefined)).toBe(true);
    expect(restartPauseFor({ config: cfg, opts: { watchers: false } }).resume(job("watcher w1 issue #3"), undefined)).toBe(true);
    expect(closedOwnIssue(closed)).toBe(true);
    expect(pause.resume(job("watcher w1 issue #3"), closed as RunSummary)).toBe(true);
    expect(closedOwnIssue({ history: [record("push_main", "PUSHED: main abc")] })).toBe(false);
  });
});

describe("a paused run", () => {
  it("ends before the step, and the resume runs it once with the visit counts kept", async () => {
    const s = await start(shell(["a", "b", "c"]), { stopBefore: pauseBefore("b") });
    expect([s.status, s.reason, s.pausedForUpdate?.step, s.state.next]).toEqual(["cancelled", RESTART_INTERRUPTED, "b", "b"]);
    expect(ran(s)).toEqual(["a"]);
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toContain('paused before "b"');
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    expect(ran(r)).toEqual(["a", "b", "c"]);
    expect(r.pausedForUpdate).toBeUndefined();
    expect(r.state.visits.a).toBe(1);
  });

  it("is not a failure in the healing record", async () => {
    const s = await start(shell(["a", "b"]), { stopBefore: pauseBefore("b") });
    expect(s.healing).toBeUndefined();
    expect((await resume(s.runId)).healing).toBeUndefined();
  });

  it("is the only stop that keeps the visit counts", async () => {
    const s = await start(shell(["a", "b"]), { stopBefore: (id) => (id === "b" ? "overruled" : undefined) });
    const r = await resume(s.runId);
    expect(r.state.visits.a).toBeUndefined();
    expect(r.state.visits.b).toBe(1);
  });

  it("keeps the retry state when it is paused again before its first step", async () => {
    const s = await start(shell(["a", "b"]), { stopBefore: pauseBefore("b") });
    const at = new Date().toISOString();
    const timeLimits = [{ at, step: "a", attempt: 1, of: 2, startedAt: at }];
    const stored = loadRun(runsDir, s.runId)!;
    saveRun({ ...stored, timeLimits, shellRetry: { step: "b", tries: 1 }, retryStep: "b" });
    const r = await resume(s.runId, { stopBefore: () => RESTART_PAUSE });
    expect([r.status, r.state.next]).toEqual(["cancelled", "b"]);
    expect(r.timeLimits).toEqual(timeLimits);
    expect(r.shellRetry).toEqual({ step: "b", tries: 1 });
    expect(r.retryStep).toBe("b");
    expect(r.state.visits.a).toBe(1);
  });

  it("takes the queued pause back and goes on when run.json cannot be written", async () => {
    let runDir = "";
    const calls: string[] = [];
    const s = await start(shell(["a", "b"]), {
      onUpdate: (u) => { runDir = u.runDir; },
      stopBefore: (id) => {
        if (id !== "b") return undefined;
        // a folder where run.json belongs: the checkpoint's rename fails
        rmSync(runFile(runDir));
        mkdirSync(runFile(runDir));
        return RESTART_PAUSE;
      },
      savePause: () => { calls.push("queued"); return true; },
      dropPause: () => { calls.push("dropped"); },
      log: (line) => { if (line.includes("could not pause")) rmSync(runFile(runDir), { recursive: true }); },
    });
    expect(calls).toEqual(["queued", "dropped"]);
    expect(s.status).toBe("succeeded");
    expect(ran(s)).toEqual(["a", "b"]);
    expect(s.pausedForUpdate).toBeUndefined();
  });

  it("applies a queued pause whose run.json was never written (a crash between the two writes)", async () => {
    let intent: unknown;
    let before = "";
    let file = "";
    const s = await start(shell(["claim_areas", "work", "more"]), {
      onUpdate: (u) => { file = runFile(u.runDir); },
      stopBefore: pauseBefore("more"),
      // run.json as it is before the checkpoint: this is what a crash between the two writes leaves behind
      savePause: (i) => { intent = i; before = readFileSync(file, "utf8"); return true; },
    });
    expect(s.status).toBe("cancelled");
    expect(intent).toEqual({ step: "more", next: "claim_areas", retryStep: "more" });
    writeFileSync(file, before);
    const r = await resume(s.runId, { pause: intent as Parameters<typeof resumeRun>[0]["pause"] });
    expect(ran(r)).toEqual(["claim_areas", "work", "claim_areas", "more"]);
    expect(r.state.visits.claim_areas).toBe(1);
    expect(r.pausedForUpdate).toBeUndefined();
  });

  it("goes on when the resume cannot be saved", async () => {
    const s = await start(shell(["a", "b"]), { stopBefore: pauseBefore("b"), savePause: () => false });
    expect(s.status).toBe("succeeded");
    expect(ran(s)).toEqual(["a", "b"]);
    expect(s.pausedForUpdate).toBeUndefined();
  });

  it("keeps its step, its retry target and its counts through a wait for its area and a second restart", async () => {
    const busy = join(tmp, "busy");
    const yaml = `name: t
workspace: inplace
steps:
  - {id: claim_areas, type: shell, run: 'if [ -f "${busy}" ]; then echo "waiting for run B (src/x)"; echo WAIT_AREA; else echo LOCKED; fi', routes: [{if: '^WAIT_AREA$', goto: wait_for_area}]}
  - {id: work1, type: shell, run: 'true'}
  - {id: work2, type: shell, run: 'true', on_success: end}
  - {id: wait_for_area, type: shell, jump_only: true, resume_from: claim_areas, max_visits: 1000, run: 'true', on_success: stop}
`;
    const first = await start(yaml, { stopBefore: pauseBefore("work2") });
    expect([first.state.next, first.retryStep, first.pausedForUpdate?.step]).toEqual(["claim_areas", "work2", "work2"]);

    writeFileSync(busy, "");
    const again = await resume(first.runId, { stopBefore: pauseBefore("wait_for_area") });
    expect([again.state.next, again.retryStep, again.pausedForUpdate?.step]).toEqual(["wait_for_area", "work2", "work2"]);

    const waiting = await resume(first.runId);
    expect([waiting.status, waiting.retryStep, waiting.pausedForUpdate?.step]).toEqual(["stopped", "work2", "work2"]);

    rmSync(busy);
    const done = await resume(first.runId);
    expect(done.status).toBe("succeeded");
    expect(ran(done).filter((id) => id.startsWith("work"))).toEqual(["work1", "work2"]);
    expect(done.state.visits).toMatchObject({ claim_areas: 1, work1: 1, work2: 1 });
    expect(done.pausedForUpdate).toBeUndefined();
  });

  it("asks only before top-level steps", async () => {
    const yaml = `name: t
workspace: inplace
steps:
  - {id: both, type: parallel, steps: [x, y]}
  - {id: after, type: shell, run: 'true'}
  - {id: x, type: shell, jump_only: true, run: 'true'}
  - {id: y, type: shell, jump_only: true, run: 'true'}
`;
    const asked: string[] = [];
    const s = await start(yaml, { stopBefore: (id) => { asked.push(id); return id === "after" ? RESTART_PAUSE : undefined; } });
    expect(asked).toEqual(["both", "after"]);
    expect(ran(s)).toEqual(expect.arrayContaining(["both", "x", "y"]));
    expect(ran(s)).not.toContain("after");
  });
});

describe("the words of a paused run", () => {
  const run = (extra: Partial<RunSummary> = {}): RunSummary =>
    ({ runId: "r1", status: "cancelled", reason: RESTART_INTERRUPTED, vars: {}, repo: "x", task: "t", history: [], startedAt: "2026-01-01T00:00:00Z", pausedForUpdate: { at: "2026-01-01T00:00:00Z", step: "b" }, ...extra }) as RunSummary;

  it("says it is paused and that nothing is needed, watched or not", () => {
    for (const watched of [true, false]) {
      expect(runNextStep(run(), { watched })).toMatchObject({ kind: "cancelled", status: "paused for an update", why: "The run is paused for an update", who: "Foundry" });
    }
  });

  it("says the same for its queued resume while the server drains", () => {
    expect(runNextStep(run(), { queued: { draining: true } })).toMatchObject({ kind: "restart", status: "paused for an update", who: "Foundry" });
  });

  it("keeps the old words for a run that a restart cut", () => {
    expect(runNextStep(run({ pausedForUpdate: undefined }), {}).status).toBe("stopped for an update or a restart");
    expect(runNextStep(run({ pausedForUpdate: {} as RunSummary["pausedForUpdate"] }), {}).status).toBe("stopped for an update or a restart");
  });

  it("sends no run-finished notification", async () => {
    const out = join(tmp, "message");
    const notify = ConfigSchema.parse({ notify: { macos: false, on: ["cancelled"], command: `printf "%s" "$FACTORY_MESSAGE" > ${out}` } });
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      await notifyRun(notify, run());
      expect(existsSync(out)).toBe(false);
      await notifyRun(notify, run({ pausedForUpdate: undefined }));
      expect(existsSync(out)).toBe(true);
    } finally {
      process.env.FACTORY_NO_NOTIFY = saved;
    }
  });
});
