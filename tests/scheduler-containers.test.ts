import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { nextStep } from "../src/next-step.js";
import { Scheduler, type SchedulerOptions } from "../src/queue/scheduler.js";
import { statusHelp, statusName } from "../src/words.js";

// The queue waits while the run container service or its Docker is down. A stand-in for `start`: no run is really made.

const FLOW = parseFlow('name: plain\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
const DOWN = "the run container service is not running (x)";

let tmp: string;
let s: Scheduler;
let started: string[];
let lines: string[];
let onStart: () => void;

function make(extra: Partial<SchedulerOptions> = {}) {
  s = new Scheduler({ runsDir: join(tmp, "runs"), config: () => ConfigSchema.parse({ concurrency: 5 }), onProblem: (l) => void lines.push(l), ...extra });
  (s as unknown as { start: (q: { source?: string }) => void }).start = (q) => {
    started.push(q.source!);
    onStart();
  };
  return s;
}
const submit = (source: string) => s.submit({ kind: "run", flow: FLOW, task: "t", repo: tmp, vars: {} }, { source });
const limitOf = (runId: string) => s.queue().pending.find((p) => p.runId === runId)?.limit;
const down = (why: () => string | undefined, more: Partial<NonNullable<SchedulerOptions["containerService"]>> = {}) => ({ containerService: { down: why, recheck: async () => {}, ...more } });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-containers-queue-"));
  mkdirSync(join(tmp, "runs"));
  started = [];
  lines = [];
  onStart = () => {};
});
afterEach(() => {
  s?.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the queue without the run container service", () => {
  it("holds new runs and chores, and says it once", () => {
    make(down(() => DOWN));
    const run = submit("ui");
    const chore = submit("watcher rel schedule");
    s.recheck();
    expect(started).toEqual([]);
    for (const id of [run, chore]) expect(limitOf(id)).toBe("containers");
    expect(lines.filter((l) => l.includes("no new run starts"))).toEqual([`✘ no new run starts: ${DOWN}`]);
  });

  it("names Docker when Docker is the reason", () => {
    make(down(() => "Docker does not answer", { dockerDown: () => true }));
    expect(limitOf(submit("ui"))).toBe("docker");
  });

  it("does not hold a resume", () => {
    const runId = "20261001-120000-aaaa";
    mkdirSync(join(tmp, "runs", runId));
    writeFileSync(join(tmp, "runs", runId, "run.json"), JSON.stringify({ runId, flow: "f", flowDef: FLOW, repo: tmp, status: "stopped", startedAt: new Date().toISOString(), vars: {}, history: [], totalCostUsd: 0 }));
    make(down(() => DOWN));
    s.submit({ kind: "resume", runId }, { source: "resume" });
    expect(started).toEqual(["resume"]);
  });

  it("holds the retry after an outage like a new run, also until an old answer is checked again (#1600)", async () => {
    const runId = "20261001-120000-bbbb";
    mkdirSync(join(tmp, "runs", runId));
    writeFileSync(join(tmp, "runs", runId, "run.json"), JSON.stringify({ runId, flow: "f", flowDef: FLOW, repo: tmp, status: "failed", startedAt: new Date().toISOString(), vars: {}, history: [], totalCostUsd: 0 }));
    let why: string | undefined;
    let answer: () => void = () => {};
    const asked = new Promise<void>((r) => (answer = r));
    make(down(() => why, { stale: () => true, recheck: () => asked }));
    s.submit({ kind: "resume", runId, dependencyRetry: true }, { source: "retry" });
    expect(started).toEqual([]); // the answer is too old to start on
    why = DOWN;
    answer();
    await vi.waitFor(() => expect(limitOf(runId)).toBe("containers"));
    expect(started).toEqual([]);
  });

  it("asks again by itself on a fake clock and starts the held run once the service answers", async () => {
    vi.useFakeTimers();
    try {
      let why: string | undefined = DOWN;
      let rechecks = 0;
      make({ containersRecheckMs: 10, ...down(() => why, { recheck: async () => void (++rechecks === 2 && (why = undefined)) }) });
      submit("ui");
      expect(started).toEqual([]);
      await vi.advanceTimersByTimeAsync(10); // the first recheck: still down
      expect(rechecks).toBe(1);
      expect(started).toEqual([]);
      await vi.advanceTimersByTimeAsync(10); // the second: up, so the run starts
      expect(rechecks).toBe(2);
      expect(started).toEqual(["ui"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["answers", "fails"])("asks before it starts on an old answer, and starts when the check %s", async (outcome) => {
    let asked = 0;
    make(down(() => undefined, {
      stale: () => true,
      recheck: async () => {
        asked++;
        if (outcome === "fails") throw new Error("x");
      },
    }));
    const start = new Promise<void>((done) => (onStart = done));
    const id = submit("ui");
    expect(started).toEqual([]);
    expect(limitOf(id)).toBeUndefined();
    await start;
    expect(asked).toBe(1);
  });

  it("holds nothing without the option, when the state cannot be read, or in an eval", () => {
    make();
    submit("cli");
    s.close();
    make(down(() => { throw new Error("x"); }, { stale: () => { throw new Error("x"); } }));
    submit("broken");
    s.close();
    make({ localTest: true, ...down(() => DOWN, { stale: () => true }) });
    submit("eval");
    expect(started).toEqual(["cli", "broken", "eval"]);
  });

  it("leaves no timer after close", () => {
    make(down(() => DOWN));
    submit("ui");
    const timer = () => (s as unknown as { containersTimer?: unknown }).containersTimer;
    expect(timer()).toBeDefined();
    s.close();
    expect(timer()).toBeUndefined();
  });
});

describe("the words for the wait", () => {
  it("names the container service or Docker, without commands for a user", () => {
    expect(nextStep("user_limit", {}, { userLimit: "containers" }).text).toContain("The run container service is not running, so no new run starts");
    expect(nextStep("user_limit", {}, { userLimit: "containers", forUser: true }).text).not.toContain("scf");
    expect(statusName("user_limit", { containers: true })).toBe("waiting — the run container service is not running");
    expect(statusHelp("user_limit", { containers: true })).toContain("scf containers install");
    expect(statusHelp("user_limit", { containers: true, user: true })).not.toContain("scf");
    const docker = nextStep("user_limit", {}, { userLimit: "docker" }).text;
    expect(docker).toContain("Docker does not answer");
    expect(docker).not.toContain("scf containers");
    expect(statusName("user_limit", { docker: true })).toBe("waiting — Docker is not running");
    expect(statusHelp("user_limit", { docker: true })).toContain("Start Docker");
  });
});
