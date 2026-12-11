import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile, runFile } from "../src/engine/state.js";
import { noRetryLeftLine, pause, shellFailureRetries, shellRetryAction, shellRetryLine, transientWaits } from "../src/engine/transient-retry.js";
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
});
