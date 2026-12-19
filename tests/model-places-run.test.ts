import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelPlaces, type ModelPlace } from "../src/agents/model-places.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { RESTART_INTERRUPT } from "../src/engine/running.js";
import { liveLogFile, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });
const LOCAL = "ollama:qwen3-coder";

/** The real chain (#1584): runFlow, the queue of this process and the fake claude CLI. */
describe("runs that share a local model", () => {
  let tmp: string;
  const places: ModelPlace[] = [];
  const stops: AbortController[] = [];
  const runs: Promise<unknown>[] = [];
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-places-"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const s of stops.splice(0)) s.abort();
    for (const p of places.splice(0)) p.release();
    await Promise.allSettled(runs.splice(0));
    rmSync(tmp, { recursive: true, force: true });
  });

  const hold = () => {
    const place = modelPlaces.tryTake("ollama", 1)!;
    places.push(place);
    return place;
  };
  let n = 0;
  /** Starts a run of one agent step; `waits` resolves on its first update that shows a wait. */
  const start = (prompt: string, o: { model?: string; config?: Config; step?: object } = {}) => {
    const repo = join(tmp, `repo${n++}`);
    mkdirSync(repo);
    const stop = new AbortController();
    stops.push(stop);
    let seen!: (s: RunSummary) => void;
    const waits = new Promise<RunSummary>((r) => (seen = r));
    const states: unknown[] = [];
    const flow = parseFlow(JSON.stringify({ name: "t", workspace: "inplace", steps: [{ id: "a", type: "claude", prompt, model: o.model ?? LOCAL, ...o.step }] }));
    const done = runFlow(flow, {
      task: "t", repo, runsDir: join(tmp, "runs"), claudeBin, config: o.config ?? cfg(), signal: stop.signal,
      onUpdate: (s) => {
        states.push(s.modelWait);
        if (s.modelWait) seen(structuredClone(s));
      },
    });
    runs.push(done);
    return { done, waits, stop, states };
  };
  const logOf = (s: RunSummary) => readFileSync(liveLogFile(s.runDir), "utf8");

  it("waits without starting the agent, and the wait is not part of the time limit", async () => {
    const place = hold();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = start("SAY done", { step: { timeout_sec: 60 } });
    const waiting = await run.waits;
    expect(waiting.modelWait).toMatchObject({ step: "a", provider: "ollama" });
    expect(logOf(waiting)).toContain("⏳ claude:ollama:qwen3-coder waits for the model: 1 of 1 place of ollama in use");
    expect(readFileSync(join(waiting.runDir, "logs", "001-a.log"), "utf8").trim().split("\n")).toHaveLength(1);
    // a time limit that had started before the wait would end the step here
    await vi.advanceTimersByTimeAsync(3_600_000);
    place.release();
    const s = await run.done;
    expect(s.status).toBe("succeeded");
    expect(s.modelWait).toBeUndefined();
    expect(logOf(s)).toContain("▶ a place of ollama is free");
  });

  it.each([
    ["succeeds", "SAY done", "succeeded"],
    ["fails", "ERROR", "failed"],
    ["is cancelled", "", "cancelled"],
  ])("gives the place to the next run when the run that holds it %s", async (_name, ending, status) => {
    const gate = join(tmp, "gate");
    const first = start(`HOLD ${gate}\n${ending}`);
    await vi.waitFor(() => expect(existsSync(`${gate}.started`)).toBe(true), { timeout: 15_000, interval: 20 });
    const second = start("SAY next");
    await second.waits;
    if (status === "cancelled") first.stop.abort();
    else writeFileSync(gate, "1");
    expect((await first.done).status).toBe(status);
    expect((await second.done).status).toBe("succeeded");
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });

  const rule = (extra: object) => cfg({ local_models: { wait_minutes: 1 }, router: { rules: [{ step: "^a$", model: LOCAL, ...extra }] } });

  it("moves to the else model of its rule after waiting too long", async () => {
    hold();
    vi.spyOn(modelPlaces, "after").mockImplementation((_ms, fn) => {
      setImmediate(fn);
      return () => {};
    });
    const s = await start("SAY done", { config: rule({ else: "opus" }) }).done;
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.agent).toBe("claude:anthropic:opus");
    expect(s.history[0]!.switched?.why).toBe("waited too long for the model");
    expect(logOf(s).split("\n").filter((l) => l.includes("↪"))).toHaveLength(1);
  });

  it("keeps waiting without an else model", async () => {
    const place = hold();
    const after = vi.spyOn(modelPlaces, "after");
    const run = start("SAY done", { config: rule({}) });
    await run.waits;
    expect(after).not.toHaveBeenCalled();
    place.release();
    expect((await run.done).history[0]!.agent).toBe("claude:ollama:qwen3-coder");
  });

  it("leaves the queue when the run is cancelled", async () => {
    const place = hold();
    const run = start("SAY done");
    await run.waits;
    run.stop.abort();
    const s = await run.done;
    expect(s.status).toBe("cancelled");
    expect(s.modelWait).toBeUndefined();
    expect(modelPlaces.waiting("ollama")).toBe(0);
    place.release();
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });

  it("leaves the queue at a restart and takes its turn again on resume", async () => {
    const place = hold();
    const run = start("SAY done");
    await run.waits;
    run.stop.abort(RESTART_INTERRUPT);
    const stopped = await run.done;
    expect(stopped.modelWait).toBeUndefined();
    expect(modelPlaces.waiting("ollama")).toBe(0);
    place.release();
    const s = await resumeRun({ runId: stopped.runId, runsDir: join(tmp, "runs"), claudeBin, config: cfg() });
    expect(s.status).toBe("succeeded");
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });

  it("does not hold back a cloud step", async () => {
    hold();
    const run = start("SAY done", { model: "haiku" });
    expect((await run.done).status).toBe("succeeded");
    expect(run.states.filter(Boolean)).toEqual([]);
  });
});
