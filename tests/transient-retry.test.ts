import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile, runFile } from "../src/engine/state.js";
import { agentFailureRetries, hasFailureHandler, noRetryLeft, noRetryLeftLine, ownTestRunNotStarted, pause, shellFailureRetries, shellRetryAction, shellRetryLine, stepRetryAction, transientWaits } from "../src/engine/transient-retry.js";
import { parseFlow } from "../src/flow/load.js";

let saved: string | undefined;
let savedFailures: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_TRANSIENT_RETRY_MS;
  savedFailures = process.env.FACTORY_SHELL_FAILURE_RETRIES;
  process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10";
  process.env.FACTORY_SHELL_FAILURE_RETRIES = "2";
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_TRANSIENT_RETRY_MS;
  else process.env.FACTORY_TRANSIENT_RETRY_MS = saved;
  if (savedFailures === undefined) delete process.env.FACTORY_SHELL_FAILURE_RETRIES;
  else process.env.FACTORY_SHELL_FAILURE_RETRIES = savedFailures;
});

const ask = { stepType: "shell" as const, ownFailurePath: false, error: "exit code 1", output: "503 Service Unavailable", accessFailed: false, tries: 0 };

describe("shellRetryAction", () => {
  it("retries a transient failure twice, then stops", () => {
    expect(shellRetryAction(ask)).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "outage" });
    expect(shellRetryAction({ ...ask, tries: 1 })).toMatchObject({ attempt: 2, of: 2 });
    expect(shellRetryAction({ ...ask, tries: 2 })).toBeUndefined();
  });
  it("does not retry anything else", () => {
    const cases: Record<string, unknown>[] = [
      { stepType: "claude" }, { stepType: "flow" }, { stepType: "parallel" }, { ownFailurePath: true },
      { output: "AssertionError: expected 1 to be 2" }, { output: `503 ${"x".repeat(500)}` },
      { error: "timed out" }, { error: "cancelled" }, { accessFailed: true }, { envFailed: true },
      { output: "HTTP 401: bad credentials" }, { ranAndFailed: false },
    ];
    for (const c of cases) expect(shellRetryAction({ ...ask, ...c }), JSON.stringify(c)).toBeUndefined();
  });

  const plain = { ...ask, output: "AssertionError: expected 1 to be 2" };
  it("retries a plain failure up to failureRetries times", () => {
    expect(shellRetryAction({ ...plain, failureRetries: 2 })).toMatchObject({ attempt: 1, of: 2, cause: "failure" });
    expect(shellRetryAction({ ...plain, failureRetries: 2, tries: 1 })).toMatchObject({ attempt: 2 });
    expect(shellRetryAction({ ...plain, failureRetries: 2, tries: 2 })).toBeUndefined();
    expect(shellRetryAction(plain)).toBeUndefined();
  });
  it("keeps exactly 2 retries for an outage", () => {
    expect(shellRetryAction({ ...ask, failureRetries: 4 })).toMatchObject({ of: 2, cause: "outage" });
    expect(shellRetryAction({ ...ask, failureRetries: 4, tries: 2 })).toBeUndefined();
  });
  it("shares the count between failures and outages", () => {
    expect(shellRetryAction({ ...ask, failureRetries: 2, tries: 1 })).toMatchObject({ attempt: 2, of: 2, cause: "outage" });
    expect(shellRetryAction({ ...ask, failureRetries: 2, tries: 2 })).toBeUndefined();
    expect(shellRetryAction({ ...ask, failureRetries: 4, tries: 2 })).toBeUndefined();
    expect(shellRetryAction({ ...plain, failureRetries: 4, tries: 3 })).toMatchObject({ attempt: 4, of: 4 });
    expect(shellRetryAction({ ...plain, failureRetries: 4, tries: 4 })).toBeUndefined();
    expect(shellRetryAction({ ...plain, failureRetries: 0, tries: 1 })).toBeUndefined();
    expect(shellRetryAction({ ...plain, failureRetries: 2, tries: 1 })).toMatchObject({ attempt: 2 });
  });
  it("keeps every exclusion for a plain failure too", () => {
    const cases: Record<string, unknown>[] = [
      { stepType: "claude" }, { stepType: "flow" }, { stepType: "parallel" }, { ownFailurePath: true },
      { error: "timed out" }, { error: "cancelled" }, { accessFailed: true }, { envFailed: true },
      { output: "HTTP 401: bad credentials" }, { ranAndFailed: false },
    ];
    for (const base of [ask, plain]) {
      for (const c of cases) expect(shellRetryAction({ ...base, ...c, failureRetries: 2 }), JSON.stringify(c)).toBeUndefined();
    }
  });
});

describe("an outage of a step with an on_failure handler (#2028)", () => {
  const handled = { ...ask, ownFailurePath: true, failureHandler: true };
  const plain = { ...ask, output: "AssertionError: expected 1 to be 2" };

  it("retries an outage twice, then stops", () => {
    expect(shellRetryAction(handled)).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "outage" });
    expect(shellRetryAction({ ...handled, tries: 1 })).toMatchObject({ attempt: 2, of: 2 });
    expect(shellRetryAction({ ...handled, tries: 2 })).toBeUndefined();
    expect(shellRetryAction({ ...handled, failureRetries: 4 })).toMatchObject({ of: 2, cause: "outage" });
  });
  it("does not retry a plain failure, or an outage without a handler", () => {
    expect(shellRetryAction({ ...plain, ownFailurePath: true, failureHandler: true, failureRetries: 2 })).toBeUndefined();
    expect(shellRetryAction({ ...ask, ownFailurePath: true })).toBeUndefined();
  });
  it("keeps every exclusion", () => {
    const cases: Record<string, unknown>[] = [
      { stepType: "claude" }, { error: "timed out" }, { error: "cancelled" }, { output: "HTTP 401: bad credentials" },
      { accessFailed: true }, { envFailed: true }, { ranAndFailed: false }, { output: `503 ${"x".repeat(500)}` },
    ];
    for (const c of cases) expect(shellRetryAction({ ...handled, ...c }), JSON.stringify(c)).toBeUndefined();
  });
  it("hasFailureHandler is true only for a shell step that names another step", () => {
    expect(hasFailureHandler({ type: "shell", on_failure: "h" })).toBe(true);
    for (const on_failure of ["fail", "end", "next", "stop", "", undefined]) {
      expect(hasFailureHandler({ type: "shell", on_failure }), String(on_failure)).toBe(false);
    }
    expect(hasFailureHandler({ type: "claude", on_failure: "h" })).toBe(false);
  });
  it("noRetryLeft is true for a spent outage with a handler only", () => {
    const spent = { stepType: "shell" as const, ownFailurePath: true, failureHandler: true, error: "exit code 1", output: "503 Service Unavailable", ranAndFailed: true, tries: 2 };
    expect(noRetryLeft(spent)).toBe(true);
    expect(noRetryLeft({ ...spent, output: "boom" })).toBe(false);
    expect(noRetryLeft({ ...spent, tries: 0 })).toBe(false);
  });
});

describe("a test run that did not start", () => {
  const refused = (dir: string) => `test-slot: cannot record the test run in ${dir} — not running`;
  const own = refused("/scf/files/slot-waits/003-tests");
  const check = (output: string) => ownTestRunNotStarted(output, "/r/logs/003-tests.log");

  it("is found by the line that names the step's own folder", () => {
    expect(check(own)).toBe(true);
    expect(check(`$ npm test\ntest lanes: off\n  ${own}  \n`)).toBe(true);
    expect(check(refused("/tmp/runs/x/slot-waits/003-tests"))).toBe(true);
    expect(check(`${own}\n\n=== summary ===\nresult: FAILED (exit 75)\nBASELINE: stopped`)).toBe(true);
  });

  it("is not found for another folder, another refusal or no output", () => {
    for (const output of [
      "",
      refused("/scf/files/slot-waits/003-baseline_tests"),
      refused("/scf/files/other/003-tests"),
      own.replace(" — not running", ""),
      "test-slot: no free slot after 60 s — not running",
    ]) expect(check(output), output).toBe(false);
  });

  it("is not found when a test summary that is not exit 75 is in the output, whatever the order", () => {
    // steps/shell.ts puts stdout before stderr: the refusal (stderr) can come last although the tests ran (stdout) before it
    expect(check(`running the whole suite\n1 test failed\nresult: FAILED (exit 1)\n${own}`)).toBe(false);
    expect(check(`${own}\nresult: FAILED (exit 75)\nrunning again\nresult: FAILED (exit 1)`)).toBe(false);
    expect(check(`${own}\nresult: PASSED`)).toBe(false);
    expect(check(`result: FAILED (exit 75)\n${own}`)).toBe(true);
  });

  const notRun = { ...ask, output: own, ownFailurePath: true, notRun: true, failureRetries: 2 };

  it("is tried again also with a failure path, up to the limit", () => {
    expect(shellRetryAction(notRun)).toMatchObject({ attempt: 1, of: 2, cause: "not-run" });
    expect(shellRetryAction({ ...notRun, tries: 1 })).toMatchObject({ attempt: 2, of: 2 });
    expect(shellRetryAction({ ...notRun, tries: 2 })).toBeUndefined();
    expect(shellRetryAction({ ...notRun, failureRetries: 0 })).toBeUndefined();
    expect(shellRetryAction({ ...notRun, notRun: false })).toBeUndefined();
  });

  it("keeps the other exclusions", () => {
    const cases: Record<string, unknown>[] = [
      { stepType: "claude" }, { accessFailed: true }, { envFailed: true }, { error: "timed out" }, { error: "cancelled" },
      { output: "HTTP 401: bad credentials" }, { ranAndFailed: false },
    ];
    for (const c of cases) expect(shellRetryAction({ ...notRun, ...c }), JSON.stringify(c)).toBeUndefined();
  });

  it("is named in the log line", () => {
    const a = { attempt: 1, of: 2, waitMs: 60000, cause: "not-run" as const };
    expect(shellRetryLine("x", "exit code 75", own, a)).toBe(
      "    ↻ x: the tests did not start (test-slot could not record the test run) — trying again in 60s (retry 1 of 2)",
    );
  });
});

describe("a run that failed in a row (#1871): the default retry", () => {
  let savedAgent: string | undefined;
  beforeEach(() => {
    savedAgent = process.env.FACTORY_AGENT_FAILURE_RETRIES;
    delete process.env.FACTORY_AGENT_FAILURE_RETRIES;
    delete process.env.FACTORY_SHELL_FAILURE_RETRIES;
    delete process.env.FACTORY_TRANSIENT_RETRY_MS;
  });
  afterEach(() => {
    if (savedAgent === undefined) delete process.env.FACTORY_AGENT_FAILURE_RETRIES;
    else process.env.FACTORY_AGENT_FAILURE_RETRIES = savedAgent;
  });

  const shell = { stepType: "shell" as const, ownFailurePath: false, error: "exit code 1", output: "boom", accessFailed: false, ranAndFailed: true };
  const agent = { stepType: "claude" as const, ownFailurePath: false, error: "claude result: error_during_execution", output: "", accessFailed: false, ranAndFailed: true };
  const decide = (base: typeof shell | typeof agent, tries: number, ownFailurePath = false) =>
    stepRetryAction({ ...base, ownFailurePath, tries, failureRetries: shellFailureRetries(), agentRetries: agentFailureRetries() });

  it("retries a plain shell failure with the default limit, logs each try, and stops at the limit", () => {
    expect(shellFailureRetries()).toBe(2);
    const first = decide(shell, 0);
    const second = decide(shell, 1);
    expect(first).toEqual({ attempt: 1, of: 2, waitMs: 60000, cause: "failure" });
    expect(second).toEqual({ attempt: 2, of: 2, waitMs: 180000, cause: "failure" });
    expect(decide(shell, 2)).toBeUndefined();
    expect(first && shellRetryLine("x", shell.error, shell.output, first)).toBe("    ↻ x: exit code 1 — trying again in 60s (retry 1 of 2)");
    expect(second && shellRetryLine("x", shell.error, shell.output, second)).toBe("    ↻ x: exit code 1 — trying again in 180s (retry 2 of 2)");
    expect(noRetryLeft({ ...shell, tries: 2 })).toBe(true);
    expect(noRetryLeftLine("x", 2)).toBe("    ! x: still failing after 3 tries — no retry left");
  });

  it("retries a crashed top-level agent step with the default limit, and stops at the limit", () => {
    expect(agentFailureRetries()).toBe(2);
    expect(decide(agent, 0)).toMatchObject({ attempt: 1, of: 2, cause: "agent" });
    expect(decide(agent, 1)).toMatchObject({ attempt: 2, of: 2, cause: "agent" });
    expect(decide(agent, 2)).toBeUndefined();
    expect(noRetryLeft({ ...agent, tries: 2 })).toBe(true);
  });

  it("does not retry a plain failure that has its own failure path", () => {
    expect(decide(shell, 0, true)).toBeUndefined();
    expect(noRetryLeft({ ...shell, ownFailurePath: true, tries: 0 })).toBe(false);
  });
});

describe("shellFailureRetries", () => {
  it("reads 0 to 5 and falls back to 2", () => {
    const read = (v: string | undefined): number => {
      if (v === undefined) delete process.env.FACTORY_SHELL_FAILURE_RETRIES;
      else process.env.FACTORY_SHELL_FAILURE_RETRIES = v;
      return shellFailureRetries();
    };
    expect(read("0")).toBe(0);
    expect(read("5")).toBe(5);
    for (const bad of [undefined, "", "x", "-1", "9", " 0 ", " 5 "]) expect(read(bad), String(bad)).toBe(2);
  });
});

describe("transientWaits", () => {
  it("reads the list, with a default for a missing or bad value", () => {
    process.env.FACTORY_TRANSIENT_RETRY_MS = "20,30";
    expect(transientWaits()).toEqual([20, 30]);
    process.env.FACTORY_TRANSIENT_RETRY_MS = "x,5";
    expect(transientWaits()).toEqual([60000, 180000]);
    delete process.env.FACTORY_TRANSIENT_RETRY_MS;
    expect(transientWaits()).toEqual([60000, 180000]);
  });
});

describe("pause", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves true when the wait ends", async () => {
    const p = pause(5);
    await vi.advanceTimersByTimeAsync(5);
    expect(await p).toBe(true);
  });
  it("resolves false at once with an already aborted signal", async () => {
    const done = new AbortController();
    done.abort();
    expect(await pause(10_000, done.signal)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("resolves false when aborted during the wait, and clears the timer", async () => {
    const c = new AbortController();
    const p = pause(10_000, c.signal);
    c.abort();
    expect(await p).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("removes its abort listener when the wait ends normally", async () => {
    const c = new AbortController();
    const remove = vi.spyOn(c.signal, "removeEventListener");
    const p = pause(5, c.signal);
    await vi.advanceTimersByTimeAsync(5);
    expect(await p).toBe(true);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
  it("can use one signal for repeated waits", async () => {
    const c = new AbortController();
    const first = pause(1, c.signal);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBe(true);
    const second = pause(1, c.signal);
    await vi.advanceTimersByTimeAsync(1);
    expect(await second).toBe(true);
    const last = pause(10_000, c.signal);
    c.abort();
    expect(await last).toBe(false);
  });
});

describe("log lines", () => {
  it("names the outage and cuts a long text", () => {
    const a = { attempt: 1, of: 2, waitMs: 60000, cause: "outage" as const };
    expect(shellRetryLine("x", "exit code 1", "503 Service Unavailable", a)).toBe("    ↻ x: 503 Service Unavailable — trying again in 60s (retry 1 of 2)");
    expect(shellRetryLine("x", `503 ${"y".repeat(200)}`, "", a).length).toBeLessThan(200);
    expect(noRetryLeftLine("x", 2)).toBe("    ! x: still failing after 3 tries — no retry left");
  });
});

describe("the engine", () => {
  let tmp: string;
  let repo: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "transient-retry-"));
    repo = join(tmp, "repo");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const cfg = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
  const flowOf = (xRun: string) => parseFlow(`
name: t
workspace: inplace
steps:
  - {id: x, type: shell, run: ${JSON.stringify(xRun)}}
`);
  const go = (xRun: string, extra: Record<string, unknown> = {}) => runFlow(flowOf(xRun), { task: "t", repo, runsDir: join(tmp, "runs"), config: cfg, ...extra });
  const flaky = 'n=$(cat count 2>/dev/null || echo 0); echo $((n+1)) > count; if [ "$n" -ge 1 ]; then echo ok; exit 0; fi; echo "503 Service Unavailable"; exit 1';
  const always = 'echo "503 Service Unavailable"; exit 1';
  const recordsOf = (s: { history: { id: string; ok: boolean }[] }) => s.history.filter((r) => r.id === "x");

  it("retries once and then succeeds", async () => {
    const s = await go(`cd ${JSON.stringify(repo)}; ${flaky}`);
    expect(s.status).toBe("succeeded");
    expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("↻ x: 503 Service Unavailable");
    expect(log).toContain("retry 1 of 2");
  });

  it("stops after the limit and fails as before", async () => {
    const s = await go(always);
    expect(s.status).toBe("failed");
    expect(recordsOf(s)).toHaveLength(3);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("retry 1 of 2");
    expect(log).toContain("retry 2 of 2");
    expect(log).toContain("no retry left");
  });

  const plainFlaky = flaky.replace('echo "503 Service Unavailable"', 'echo boom');
  const plainAlways = "echo boom; exit 1";

  it("retries a plain failure once and then succeeds", async () => {
    const s = await go(`cd ${JSON.stringify(repo)}; ${plainFlaky}`);
    expect(s.status).toBe("succeeded");
    expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("↻ x:");
    expect(log).toContain("retry 1 of 2");
  });

  it("fails after 3 tries of a permanent plain failure", async () => {
    const s = await go(plainAlways);
    expect(s.status).toBe("failed");
    expect(recordsOf(s)).toHaveLength(3);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("retry 2 of 2");
    expect(log).toContain("no retry left");
  });

  it("runs a step with on_failure: fail once", async () => {
    const f = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: x, type: shell, run: ${JSON.stringify(plainAlways)}, on_failure: fail}
`);
    const s = await runFlow(f, { task: "t", repo, runsDir: join(tmp, "runs"), config: cfg });
    expect(recordsOf(s)).toHaveLength(1);
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).not.toContain("↻");
  });

  it("retries a jump_only step reached by a jump", async () => {
    const f = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: "true", on_success: x}
  - {id: x, type: shell, jump_only: true, run: ${JSON.stringify(`cd ${repo}; ${plainFlaky}`)}}
`);
    const s = await runFlow(f, { task: "t", repo, runsDir: join(tmp, "runs"), config: cfg });
    expect(s.status).toBe("succeeded");
    expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
  });

  it("with the variable at 0 runs a plain failure once, but still retries an outage", async () => {
    process.env.FACTORY_SHELL_FAILURE_RETRIES = "0";
    expect(recordsOf(await go(plainAlways))).toHaveLength(1);
    expect(recordsOf(await go(always))).toHaveLength(3);
  });

  it("saves the failed record and the used retry together, before the line is logged", async () => {
    let onDisk: { shellRetry?: unknown; history: { id: string; ok: boolean }[] } | undefined;
    const runsDir = join(tmp, "runs");
    await runFlow(flowOf(plainAlways), {
      task: "t", repo, runsDir, config: cfg,
      log: (line) => {
        if (!line.includes("↻") || onDisk) return;
        const dir = join(runsDir, readdirSync(runsDir)[0] ?? "");
        onDisk = JSON.parse(readFileSync(runFile(dir), "utf8"));
      },
    });
    expect(onDisk?.shellRetry).toEqual({ step: "x", tries: 1 });
    expect(onDisk?.history.filter((r) => r.id === "x" && !r.ok)).toHaveLength(1);
  });

  it("keeps the retries used when a restart happens during the wait", async () => {
    process.env.FACTORY_TRANSIENT_RETRY_MS = "60000,60000";
    const ac = new AbortController();
    const first = await runFlow(flowOf(always), {
      task: "t", repo, runsDir: join(tmp, "runs"), config: cfg, signal: ac.signal,
      log: (line) => { if (line.includes("↻")) ac.abort(); }, // the wait starts: the run is stopped there
    });
    expect(first.status).toBe("cancelled");
    expect(recordsOf(first)).toHaveLength(1);

    process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10";
    const s = await resumeRun({ runId: first.runId, runsDir: join(tmp, "runs"), config: cfg });
    // one retry was used before the restart: the resumed run has one retry left, not two
    expect(s.status).toBe("failed");
    expect(recordsOf(s)).toHaveLength(3);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log.split("retry 1 of 2").length - 1).toBe(1);
    expect(log).toContain("no retry left");
  });

  describe("a step with an on_failure handler (#2028)", () => {
    const handlerFlow = (xRun: string, onFailure = "h") => parseFlow(`
name: t
workspace: inplace
steps:
  - {id: x, type: shell, run: ${JSON.stringify(xRun)}, on_failure: ${onFailure}, on_success: end}
  - {id: h, type: shell, jump_only: true, run: "echo handled", on_success: end}
`);
    const goH = (xRun: string, onFailure?: string) => runFlow(handlerFlow(xRun, onFailure), { task: "t", repo, runsDir: join(tmp, "runs"), config: cfg });
    const count = (s: { history: { id: string }[] }, id: string) => s.history.filter((r) => r.id === id).length;

    it("retries an outage and the handler never runs when it works", async () => {
      const s = await goH(`cd ${JSON.stringify(repo)}; ${flaky}`);
      expect(s.status).toBe("succeeded");
      expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
      expect(count(s, "h")).toBe(0);
      expect(readFileSync(liveLogFile(s.runDir), "utf8")).toContain("retry 1 of 2");
    });

    it("stops after the limit and then runs the handler once", async () => {
      const s = await goH(always);
      expect(recordsOf(s)).toHaveLength(3);
      expect(count(s, "h")).toBe(1);
      const log = readFileSync(liveLogFile(s.runDir), "utf8");
      expect(log).toContain("retry 2 of 2");
      expect(log).toContain("no retry left");
    });

    it("sends a plain failure to the handler at once", async () => {
      const s = await goH(plainAlways);
      expect(recordsOf(s)).toHaveLength(1);
      expect(count(s, "h")).toBe(1);
      expect(readFileSync(liveLogFile(s.runDir), "utf8")).not.toContain("↻");
    });

    it("does not retry an outage when on_failure is fail", async () => {
      const s = await goH(always, "fail");
      expect(s.status).toBe("failed");
      expect(recordsOf(s)).toHaveLength(1);
      expect(readFileSync(liveLogFile(s.runDir), "utf8")).not.toContain("↻");
    });

    it("keeps the retries used when a restart happens during the wait", async () => {
      process.env.FACTORY_TRANSIENT_RETRY_MS = "60000,60000";
      const ac = new AbortController();
      const first = await runFlow(handlerFlow(always), {
        task: "t", repo, runsDir: join(tmp, "runs"), config: cfg, signal: ac.signal,
        log: (line) => { if (line.includes("↻")) ac.abort(); },
      });
      expect(first.status).toBe("cancelled");
      expect(recordsOf(first)).toHaveLength(1);
      process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10";
      const s = await resumeRun({ runId: first.runId, runsDir: join(tmp, "runs"), config: cfg });
      expect(recordsOf(s)).toHaveLength(3);
      expect(count(s, "h")).toBe(1);
      const log = readFileSync(liveLogFile(s.runDir), "utf8");
      expect(log.split("retry 1 of 2").length - 1).toBe(1);
      expect(log).toContain("no retry left");
    });
  });

  // The real chain: the engine's step folder, tools/test-slot and its refusal (a file where its record folder goes).
  describe("a step whose test run test-slot cannot record", () => {
    const slotRun = (command: string) =>
      `FACTORY_IN_TEST_SLOT= FACTORY_TEST_SLOT_KIND=full FACTORY_VAR_TEST_SLOTS=0 ${JSON.stringify(resolve("tools/test-slot"))} ${JSON.stringify(join(tmp, "slots"))} ${command}`;
    const block = 'rm -rf "$FACTORY_TEST_SLOT_WAIT_DIR" && : > "$FACTORY_TEST_SLOT_WAIT_DIR"';
    const firstTime = () => `[ ! -f ${JSON.stringify(join(tmp, "once"))} ] && touch ${JSON.stringify(join(tmp, "once"))}`;
    const start = async (x: string) => {
      const f = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: x, type: shell, run: ${JSON.stringify(x)}, on_failure: h, on_success: end}
  - {id: h, type: shell, jump_only: true, run: "echo handled"}
`);
      const s = await runFlow(f, { task: "t", repo, runsDir: join(tmp, "runs"), config: cfg });
      return { s, log: readFileSync(liveLogFile(s.runDir), "utf8"), handled: s.history.filter((r) => r.id === "h").length };
    };

    it("is tried again and succeeds once the record can be written", async () => {
      const { s, log, handled } = await start(`if ${firstTime()}; then ${block}; fi; ${slotRun("echo ran")}`);
      expect(s.status).toBe("succeeded");
      expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
      expect(handled).toBe(0);
      expect(log).toContain("the tests did not start");
      expect(log).toContain("retry 1 of 2");
    });

    it("follows its failure path after the last try", async () => {
      const { s, log, handled } = await start(`${block}; ${slotRun("echo ran")}`);
      expect(recordsOf(s)).toHaveLength(3);
      expect(handled).toBe(1);
      expect(log).toContain("retry 2 of 2");
      expect(log).toContain("no retry left");
    });
  });
});
