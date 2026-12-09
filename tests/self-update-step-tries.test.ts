import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STEP_RETRY_WAIT_MS, STEP_TRIES, runWithTries } from "../src/self-update-step-tries.js";
import { rollBack, startGuard, type StepResult } from "../src/self-update-state.js";
import { V1, STEPS, fixture, git, installV2, removeFixtures } from "./helpers/self-update.js";

const FAIL: StepResult = { ok: false, output: "no" };
const PASS: StepResult = { ok: true, output: "" };
const IN_PLACE_ONLY = 'case "$PWD" in *self-update-stage*) ;; *) %;; esac\n';

function setup(results: StepResult[], over: Partial<Parameters<typeof runWithTries>[1]> = {}) {
  const logs: string[] = [];
  const waits: number[] = [];
  let calls = 0;
  const run = async () => results[Math.min(calls++, results.length - 1)] as StepResult;
  const go = () => runWithTries(run, { what: "the build of abc1234", log: (m) => logs.push(m), sleep: async (ms) => { waits.push(ms); }, ...over });
  return { logs, waits, go, calls: () => calls };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  removeFixtures();
});

describe("runWithTries", () => {
  it("has the documented limits", () => {
    expect(STEP_TRIES).toBe(3);
    expect(STEP_RETRY_WAIT_MS).toBe(30_000);
  });

  it("retries a step that failed once", async () => {
    const s = setup([FAIL, PASS]);
    const r = await s.go();
    expect(r.ok).toBe(true);
    expect(s.calls()).toBe(2);
    expect(s.waits).toEqual([30_000]);
    expect(s.logs.join("\n")).toContain("the build of abc1234 failed (try 1 of 3); it is tried again in 30 seconds");
    expect(s.logs).toContain("the build of abc1234: try 2 of 3");
  });

  it("stops after 3 tries", async () => {
    const s = setup([FAIL]);
    const r = await s.go();
    expect(r).toBe(FAIL);
    expect(s.calls()).toBe(3);
    expect(s.waits).toHaveLength(2);
    expect(s.logs.at(-1)).toBe("the build of abc1234 failed (try 3 of 3); no more tries");
  });

  it("does one try and no wait when tries is 1", async () => {
    const s = setup([FAIL], { tries: 1 });
    expect((await s.go()).ok).toBe(false);
    expect(s.calls()).toBe(1);
    expect(s.waits).toEqual([]);
  });

  it("does not retry a killed step", async () => {
    const s = setup([{ ...FAIL, killed: true }]);
    expect((await s.go()).killed).toBe(true);
    expect(s.calls()).toBe(1);
    expect(s.waits).toEqual([]);
  });

  it("stops when stopped during the wait", async () => {
    let stop = false;
    const s = setup([FAIL], { stopped: () => stop, sleep: async () => { stop = true; } });
    expect((await s.go()).ok).toBe(false);
    expect(s.calls()).toBe(1);
  });

  it("does not try again when stopped before the wait", async () => {
    const s = setup([FAIL], { stopped: () => true });
    await s.go();
    expect(s.calls()).toBe(1);
    expect(s.waits).toEqual([]);
  });

  it("does not wait with waitMs 0", async () => {
    const s = setup([FAIL, PASS], { waitMs: 0 });
    expect((await s.go()).ok).toBe(true);
    expect(s.waits).toEqual([]);
    expect(s.logs.join("\n")).toContain("it is tried again at once");
  });

  it("logs nothing when the first try passes", async () => {
    const s = setup([PASS]);
    await s.go();
    expect(s.calls()).toBe(1);
    expect(s.logs).toEqual([]);
  });

  it("starts the next try only when the wait has passed (fake clock)", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = runWithTries(async () => { calls++; return calls === 1 ? FAIL : PASS; }, { what: "x", log: () => {}, waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await done).ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("waits with a referenced timer, and a stop during the wait starts no further try (fake clock)", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, "setTimeout");
    let calls = 0;
    let stop = false;
    const done = runWithTries(async () => { calls++; return FAIL; }, { what: "x", log: () => {}, waitMs: 30_000, stopped: () => stop });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);
    const timers = spy.mock.results.map((r) => r.value as { hasRef(): boolean });
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((t) => t.hasRef())).toBe(true);
    stop = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect((await done).ok).toBe(false);
    expect(calls).toBe(1);
  });
});

describe("self-update steps are tried again", () => {
  it("installs in place when the build fails once", async () => {
    const f = fixture();
    const once = IN_PLACE_ONLY.replace("%", "[ -e break-once ] || { touch break-once; echo flaky; exit 1; }");
    const { v2, t } = await installV2(f, { "app.txt": "v2\n", "build.sh": once + V1["build.sh"] });
    expect(f.head()).toBe(v2);
    expect(f.dist()).toBe("v2");
    expect(f.state().pending?.phase).toBe("installed");
    expect(f.state().failed).toBeUndefined();
    const logs = t.logs.join("\n");
    expect(logs).toContain("failed (try 1 of 3)");
    expect(logs).toContain("try 2 of 3");
  });
});

describe("self-update going back is tried again", () => {
  // One real checkout for the cases below. Each case resets it to the first commit and publishes its own two commits.
  let f: ReturnType<typeof fixture>;
  let base = "";
  beforeAll(() => {
    f = fixture();
    base = f.head();
  });
  beforeEach(() => {
    git(f.install, "reset", "--hard", "--quiet", base);
    rmSync(join(f.install, "break-once"), { force: true });
    rmSync(f.file, { force: true });
  });

  // The old install fails once (its marker file), and the new commit changes the lock file, so the install runs.
  // each case publishes new content, so a commit is never empty
  let cases = 0;
  function twoCommits() {
    cases++;
    const from = f.publish({ "install.sh": `[ -e break-once ] || { touch break-once; exit 1; }\nexit 0 # ${cases}\n` });
    git(f.install, "fetch", "origin");
    git(f.install, "merge", "--ff-only", from);
    const to = f.publish({ "package-lock.json": `{"case":${cases}}\n` });
    git(f.install, "fetch", "origin");
    git(f.install, "merge", "--ff-only", to);
    return { from, to };
  }

  it("goes back when the old install fails once", async () => {
    const { from, to } = twoCommits();
    const logs: string[] = [];
    const ok = await rollBack({ why: "apply", pending: { from, to, phase: "apply" }, log: (m) => logs.push(m), dir: f.install, file: f.file, steps: STEPS, stepRetryWaitMs: 0 });
    expect(ok).toBe(true);
    expect(git(f.install, "rev-parse", "HEAD")).toBe(from);
    expect(f.state().failed).toMatchObject({ commit: to, back: from, backOk: true });
    expect(logs.join("\n")).toContain("the install of the previous version failed (try 1 of 3)");
  });

  it("leaves the go-back for the next start when stopped during the tries", async () => {
    const { from, to } = twoCommits();
    const logs: string[] = [];
    const ok = await rollBack({ why: "apply", pending: { from, to, phase: "apply" }, log: (m) => logs.push(m), dir: f.install, file: f.file, steps: STEPS, stepRetryWaitMs: 0, stopped: () => true });
    expect(ok).toBe(false);
    expect(logs.join("\n")).not.toContain("try 2 of 3"); // the stop ends the tries after the first failed try
    expect(f.state().pending?.phase).toBe("apply");
    expect(f.state().failed).toBeUndefined();
  });

  it("passes the supervisor's stop through the start guard, so the tries end", async () => {
    const { from, to } = twoCommits();
    const logs: string[] = [];
    const guard = startGuard((m) => logs.push(m), { dir: f.install, file: f.file, steps: STEPS, stepRetryWaitMs: 0 });
    expect(await guard.rollBack("timeout", { from, to, phase: "apply" }, () => true)).toBe(false);
    expect(logs.join("\n")).not.toContain("try 2 of 3");
    expect(f.state().pending?.phase).toBe("apply");
  });
});
