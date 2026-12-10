import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { noRetryLeftLine, pause, shellRetryAction, shellRetryLine, transientWaits } from "../src/engine/transient-retry.js";
import { parseFlow } from "../src/flow/load.js";

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_TRANSIENT_RETRY_MS;
  process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10";
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_TRANSIENT_RETRY_MS;
  else process.env.FACTORY_TRANSIENT_RETRY_MS = saved;
});

const ask = { stepType: "shell" as const, ownFailurePath: false, error: "exit code 1", output: "503 Service Unavailable", accessFailed: false, tries: 0 };

describe("shellRetryAction", () => {
  it("retries a transient failure twice, then stops", () => {
    expect(shellRetryAction(ask)).toEqual({ attempt: 1, of: 2, waitMs: 10 });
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
    const a = { attempt: 1, of: 2, waitMs: 60000 };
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
