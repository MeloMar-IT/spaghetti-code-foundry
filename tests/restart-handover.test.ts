import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRestartHandover, pinLazyModules, type HandoverProcess, type RestartHandoverOptions } from "../src/restart-handover.js";
import { SafeRestart, type StepScheduler } from "../src/safe-restart.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function make(over: Partial<RestartHandoverOptions> & { connected?: boolean } = {}) {
  const calls: string[] = [];
  const state = { runs: [] as { runId: string; step: string }[], busy: false, saved: true, interrupted: async () => {} };
  const proc = Object.assign(new EventEmitter(), {
    connected: over.connected ?? true,
    send: (m: object) => void calls.push(`send ${JSON.stringify(m)}`),
  });
  const resumes: boolean[] = [];
  const scheduler = {
    queue: () => ({ active: state.runs.map((r) => ({ runId: r.runId })), pending: [] }),
    currentStep: (id: string) => state.runs.find((r) => r.runId === id)?.step,
    interrupt: async (_ids: string[], _by: unknown, o: { resume: (q: { source?: string }) => boolean }) => {
      calls.push("interrupt");
      resumes.push(o.resume({ source: "watcher" }), o.resume({ source: "ui" }));
      await state.interrupted();
      state.runs = [];
      return true;
    },
    retryResumes: () => state.saved,
  } as unknown as StepScheduler;
  const handover = createRestartHandover({
    port: 4777, scheduler, watcherResumes: (s) => s === "watcher", updaterBusy: () => state.busy,
    onOpen: () => calls.push("open"), onStay: (u) => calls.push(`stay ${u}`), beforeExit: () => calls.push("beforeExit"),
    exit: (c) => calls.push(`exit ${c}`), log: () => {}, proc: proc as HandoverProcess, ...over,
  });
  const hear = async (m: object) => {
    proc.emit("message", m);
    await vi.advanceTimersByTimeAsync(0);
  };
  const exited = () => calls.includes("exit 75");
  return { handover, calls, state, proc, hear, exited, resumes };
}
const SENT = 'send {"type":"handover","port":4777}';

describe("restart handover", () => {
  it("drains before it asks, once, and stays up while the new version warms up", async () => {
    const t = make();
    t.handover.restart();
    t.handover.restart();
    expect(t.calls).toEqual(["open", SENT]);
    await t.hear({ type: "warming" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.exited()).toBe(false);
    expect(t.handover.held()).toBe(true);
  });

  it("exits at once without a channel", () => {
    const t = make({ connected: false });
    t.handover.restart();
    expect(t.calls).toEqual(["open", "beforeExit", "exit 75"]);
  });

  it("exits after 5 s without an answer, or on the answer restart", async () => {
    const silent = make();
    silent.handover.restart();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(silent.exited()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.calls.slice(-2)).toEqual(["beforeExit", "exit 75"]);

    const told = make();
    told.handover.restart();
    await told.hear({ type: "restart" });
    expect(told.exited()).toBe(true);
  });

  it("stops only outside a push, merge or release step and while the updater is not busy", async () => {
    const t = make();
    t.handover.restart();
    await t.hear({ type: "warming" });
    t.state.runs = [{ runId: "a", step: "push" }];
    await t.hear({ type: "stop" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls).not.toContain("interrupt");
    t.state.runs = [];
    t.state.busy = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.exited()).toBe(false);
    t.state.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.exited()).toBe(true);
  });

  it("interrupts other runs with a resume, and waits until it is saved", async () => {
    const t = make();
    t.handover.restart();
    t.state.runs = [{ runId: "a", step: "implement" }];
    t.state.saved = false;
    await t.hear({ type: "stop" });
    expect(t.calls).toContain("interrupt");
    expect(t.resumes).toEqual([false, true]);
    expect(t.exited()).toBe(false);
    t.state.saved = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.exited()).toBe(true);
  });

  it("does not exit after a cancel that comes during an interrupt", async () => {
    const t = make();
    let release!: () => void;
    t.state.interrupted = () => new Promise<void>((r) => (release = r));
    t.handover.restart();
    t.state.runs = [{ runId: "a", step: "implement" }];
    await t.hear({ type: "stop" });
    await t.hear({ type: "cancel" });
    expect(t.calls.at(-1)).toBe('send {"type":"cancelled"}');
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.exited()).toBe(false);
  });

  it("goes on after stay; without updates nothing restarts it again", async () => {
    const good = make();
    good.handover.restart();
    await good.hear({ type: "stay", updates: "yes" });
    expect(good.handover.open()).toBe(true);
    await good.hear({ type: "stay", updates: true });
    expect(good.calls.at(-1)).toBe("stay true");
    expect([good.handover.held(), good.handover.stays()]).toEqual([false, 1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(good.exited()).toBe(false);

    const bad = make();
    bad.handover.restart();
    await bad.hear({ type: "stay", updates: false });
    expect([bad.handover.open(), bad.handover.held(), bad.handover.broken(), bad.handover.stays()]).toEqual([false, true, true, 0]);
    bad.handover.restart();
    expect(bad.calls.filter((c) => c === "open")).toHaveLength(1);

    const gone = make();
    gone.handover.restart();
    gone.proc.emit("disconnect");
    expect(gone.calls.at(-1)).toBe("stay false");
  });

  it("holds a waiting health restart, and refuses a new one after an incomplete recovery", async () => {
    let blocked = true;
    let refused = false;
    const calls: string[] = [];
    const safe = new SafeRestart({
      scheduler: { queue: () => ({ active: [], pending: [] }), currentStep: () => undefined, interrupt: async () => true, retryResumes: () => true } as unknown as StepScheduler,
      drain: () => calls.push("drain"), blocked: () => blocked, refused: () => refused, handOff: () => true, handOffChecks: 2,
      beforeExit: () => {}, exit: () => calls.push("exit"), supervised: () => true, log: () => {}, everyMs: 3_600_000,
    });
    safe.request("health");
    for (let i = 0; i < 10; i++) await safe.tick();
    expect(calls).toEqual(["drain"]);
    // the held checks did not count
    blocked = false;
    await safe.tick();
    await safe.tick();
    expect(calls).toEqual(["drain"]);
    await safe.tick();
    expect(calls).toEqual(["drain", "exit"]);
    refused = true;
    expect(safe.request("health")).toBe("waiting");
    expect(safe.waiting()).toBeUndefined();
    expect(calls).toEqual(["drain", "exit"]);
  });
});

describe("pinLazyModules", () => {
  // only commands of the command line import these, never the running server
  const CLI_ONLY = ["cli.ts", "factory.ts", "ops/cli.ts"];

  it("covers every relative lazy import of the server", () => {
    const lazy = (file: string) =>
      [...readFileSync(join("src", file), "utf8").matchAll(/(?<!typeof )\bimport\(\s*["'](\.[^"']+)["']\s*\)(?!\.[A-Z])/g)]
        .map((m) => posix.join(posix.dirname(file), m[1]!).replace(/\.js$/, ".ts"));
    const pinned = new Set(lazy("restart-handover.ts"));
    const files = (readdirSync("src", { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/")).filter((f) => f.endsWith(".ts") && !CLI_ONLY.includes(f));
    const missing = files.flatMap((f) => lazy(f).filter((target) => !pinned.has(target)).map((target) => `${f} → ${target}`));
    expect(missing).toEqual([]);
  });

  it("loads them all", async () => {
    vi.useRealTimers();
    const logs: string[] = [];
    await pinLazyModules((m) => logs.push(m));
    expect(logs).toEqual([]);
  });
});
