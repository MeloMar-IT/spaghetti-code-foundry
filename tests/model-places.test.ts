import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimReservedPlace, keepReservedPlace, ModelPlaces, modelCancelledLine, modelGoLine, modelWaitLine, releaseEndedReservations, releaseReservedPlace, releaseStaleReservations, reserveKeptPlace, waitForModel, waitsForPlace, type ModelPlace } from "../src/agents/model-places.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import type { ContainerResponse } from "../src/containers/requests.js";
import { specOf, toTarget } from "../src/agents/targets.js";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { userRun } from "../src/server/user-view.js";

const cfg = (over: Record<string, unknown> = {}) => ConfigSchema.parse(over);
const target = (spec: string, config = cfg()) => toTarget(specOf(spec, config), config);
const local = target("ollama:qwen3-coder");
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const held = (places: ModelPlaces): ModelPlace => places.tryTake("ollama", 1)!;

describe("ModelPlaces", () => {
  it("keeps one queue per provider, first come first served", async () => {
    const places = new ModelPlaces();
    const first = held(places);
    expect(places.tryTake("lmstudio", 1)).toBeDefined();
    const seen: number[] = [];
    const order: string[] = [];
    const b = places.wait("ollama", 1, { onWait: (n) => seen.push(n) }).then((r) => (order.push("b"), r));
    const c = places.wait("ollama", 1).then((r) => (order.push("c"), r));
    expect(seen).toEqual([1]);
    expect(places.waiting("ollama")).toBe(2);
    first.release();
    first.release();
    const got = await b;
    expect(places.inUse("ollama")).toBe(1);
    if ("place" in got) got.place.release();
    await c;
    expect(order).toEqual(["b", "c"]);
  });

  it("limit 0 never waits, and a change of the limit applies to who waits and to what already runs", async () => {
    const places = new ModelPlaces();
    const onWait = vi.fn();
    held(places);
    const waiting = places.wait("ollama", 1);
    expect(await places.wait("ollama", 0, { onWait })).toHaveProperty("place");
    expect(await waiting).toHaveProperty("place");
    expect(onWait).not.toHaveBeenCalled();
    // the three that run without a limit still count when a limit comes back
    expect(places.inUse("ollama")).toBe(3);
    expect(places.tryTake("ollama", 1)).toBeUndefined();
  });

  it("leaves the queue when cancelled, also when already cancelled", async () => {
    const places = new ModelPlaces();
    const first = held(places);
    const stop = new AbortController();
    const wait = places.wait("ollama", 1, { signal: stop.signal });
    stop.abort();
    expect(await wait).toMatchObject({ ended: "cancelled" });
    expect(places.waiting("ollama")).toBe(0);
    first.release();
    expect(places.inUse("ollama")).toBe(0);
    expect(await places.wait("ollama", 1, { signal: stop.signal })).toMatchObject({ ended: "cancelled" });
    expect(places.inUse("ollama")).toBe(0);
  });

  it("gives up after the set time, only when one is set, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const places = new ModelPlaces();
    const first = held(places);
    const giveUp = places.wait("ollama", 1, { giveUpMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await giveUp).toMatchObject({ ended: "too-long", waitedMs: 60_000 });
    expect(places.waiting("ollama")).toBe(0);
    const forever = places.wait("ollama", 1);
    expect(vi.getTimerCount()).toBe(0);
    const timed = places.wait("ollama", 1, { giveUpMs: 60_000 });
    first.release();
    const got = await forever;
    if ("place" in got) got.place.release();
    expect(await timed).toHaveProperty("place");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reserves the place of a resumed step before a new run can queue ahead of it", async () => {
    const places = new ModelPlaces();
    reserveKeptPlace("run-kept", "ollama", places);
    expect(places.inUse("ollama")).toBe(1);
    // a run admitted after the restart finds no free place and waits
    const newcomer = places.wait("ollama", 1);
    expect(places.waiting("ollama")).toBe(1);
    // the kept step claims the very place: nothing new is taken
    const mine = claimReservedPlace("run-kept", "ollama");
    expect(mine).toBeDefined();
    expect(places.inUse("ollama")).toBe(1);
    expect(claimReservedPlace("run-kept", "ollama")).toBeUndefined();
    mine!.release();
    expect(await newcomer).toHaveProperty("place");
    expect(places.inUse("ollama")).toBe(1);
  });

  it("gives back a reservation nobody claims, and one for another provider", () => {
    const places = new ModelPlaces();
    reserveKeptPlace("run-a", "ollama", places);
    releaseReservedPlace("run-a");
    expect(places.inUse("ollama")).toBe(0);
    reserveKeptPlace("run-b", "lmstudio", places);
    expect(claimReservedPlace("run-b", "ollama")).toBeUndefined();
    expect(places.inUse("lmstudio")).toBe(0);
  });

  it("keeps the reservation when the run reserves again, so no waiting step gets in between (#1657)", async () => {
    const places = new ModelPlaces();
    reserveKeptPlace("run-again", "ollama", places);
    const stop = new AbortController();
    const newcomer = places.wait("ollama", 1, { signal: stop.signal });
    reserveKeptPlace("run-again", "ollama", places);
    expect([places.inUse("ollama"), places.waiting("ollama")]).toEqual([1, 1]);
    releaseReservedPlace("run-again");
    expect(await newcomer).toHaveProperty("place");
  });

  it("makes the place of a try the run's reservation without a gap", () => {
    const places = new ModelPlaces();
    const place = held(places);
    keepReservedPlace("run-hand", "ollama", place);
    keepReservedPlace("run-hand", "ollama", place);
    expect(places.inUse("ollama")).toBe(1);
    keepReservedPlace("run-hand", "ollama", places.takeNow("ollama"));
    expect(places.inUse("ollama")).toBe(1);
    releaseReservedPlace("run-hand");
    expect(places.inUse("ollama")).toBe(0);
  });

  it("gives back only the reservations whose run no longer waits", () => {
    const places = new ModelPlaces();
    reserveKeptPlace("run-a", "ollama", places);
    reserveKeptPlace("run-b", "lmstudio", places);
    expect(releaseStaleReservations((id) => id === "run-a")).toEqual(["run-b"]);
    expect([places.inUse("ollama"), places.inUse("lmstudio")]).toEqual([1, 0]);
    expect(releaseStaleReservations(() => {
      throw new Error("not known");
    })).toEqual([]);
    expect(places.inUse("ollama")).toBe(1);
    releaseReservedPlace("run-a");
  });

  it("gives back the place once its kept step ended in the container, with no resume (#1657 review)", async () => {
    const places = new ModelPlaces();
    const kept = { requestId: "0123456789abcdef0123456789abcdef", stepId: "build", stdoutBytes: 0, stderrBytes: 0 };
    reserveKeptPlace("run-ended", "ollama", places);
    reserveKeptPlace("run-going", "ollama", places);
    // a fake service that knows two runs: the step of "run-ended" finished, the other step still runs
    const service: ContainerClient = {
      request: (req) => {
        const finished = "runId" in req && req.runId === "run-ended" && req.op === "step";
        return Promise.resolve(finished ? ({ ok: true, step: { state: "finished", code: 0 } } as ContainerResponse) : ({ ok: true, state: "running" } as ContainerResponse));
      },
    };
    const runs: Record<string, { containerStep?: unknown }> = { "run-ended": { containerStep: kept }, "run-going": { containerStep: kept } };
    expect(places.inUse("ollama")).toBe(2);
    const released = await releaseEndedReservations({ client: () => service, load: (id) => runs[id], isActive: () => false });
    expect(released).toEqual(["run-ended"]);
    expect(places.inUse("ollama")).toBe(1);
    releaseReservedPlace("run-going");
    expect(places.inUse("ollama")).toBe(0);
  });

  it("keeps the place while the run is active, has no kept record, or the question fails", async () => {
    const kept = { requestId: "0123456789abcdef0123456789abcdef", stepId: "build", stdoutBytes: 0, stderrBytes: 0 };
    // the container of "run-gone" is absent; the question about "run-fails" fails
    const service: ContainerClient = {
      request: (req) => ("runId" in req && req.runId === "run-fails" ? Promise.reject(new Error("no answer")) : Promise.resolve({ ok: true, state: "absent" } as ContainerResponse)),
    };
    for (const id of ["run-active", "run-noclaim", "run-fails", "run-gone"]) reserveKeptPlace(id, "ollama", new ModelPlaces());
    const runs: Record<string, { containerStep?: unknown }> = { "run-active": { containerStep: kept }, "run-noclaim": {}, "run-fails": { containerStep: kept }, "run-gone": { containerStep: kept } };
    const released = await releaseEndedReservations({ client: () => service, load: (id) => runs[id], isActive: (id) => id === "run-active" });
    expect(released).toEqual(["run-gone"]);
    for (const id of ["run-active", "run-noclaim", "run-fails"]) expect(claimReservedPlace(id, "ollama")).toBeDefined();
    expect(claimReservedPlace("run-gone", "ollama")).toBeUndefined();
  });

  describe("a late answer about an ended step (#1669)", () => {
    const step = (requestId: string) => ({ requestId, stepId: "build", stdoutBytes: 0, stderrBytes: 0 });
    const OLD = "0123456789abcdef0123456789abcdef";
    const NEW = "fedcba9876543210fedcba9876543210";

    /** Starts a sweep whose container answer ("the container is gone") waits until the test calls `answer`. */
    const sweep = (runId: string) => {
      const places = new ModelPlaces();
      const run: { containerStep?: unknown; active: boolean } = { containerStep: step(OLD), active: false };
      let answer: () => void = () => {
        throw new Error("the service was not asked");
      };
      const service: ContainerClient = {
        request: () =>
          new Promise<ContainerResponse>((resolve) => {
            answer = () => resolve({ ok: true, state: "absent" } as ContainerResponse);
          }),
      };
      reserveKeptPlace(runId, "ollama", places);
      const done = releaseEndedReservations({ client: () => service, load: () => run, isActive: () => run.active });
      return { places, run, done, answer: () => answer() };
    };
    const claim = (runId: string): ModelPlace => {
      const place = claimReservedPlace(runId, "ollama");
      if (!place) throw new Error("no reservation");
      return place;
    };
    afterEach(() => releaseReservedPlace("run-late"));

    it.each([
      ["the new step", NEW],
      ["the same step id", OLD],
    ])("does not free the reservation that replaced the one it asked about, with %s in the record", async (_, requestId) => {
      const s = sweep("run-late");
      const mine = claim("run-late");
      keepReservedPlace("run-late", "ollama", s.places.takeNow("ollama"));
      mine.release();
      s.run.containerStep = step(requestId);
      s.answer();
      expect(await s.done).toEqual([]);
      expect(s.places.inUse("ollama")).toBe(1);
      expect(claimReservedPlace("run-late", "ollama")).toBeDefined();
    });

    it("does not free a claimed place that the step handed back", async () => {
      const s = sweep("run-late");
      keepReservedPlace("run-late", "ollama", claim("run-late"));
      s.answer();
      expect(await s.done).toEqual([]);
      expect(s.places.inUse("ollama")).toBe(1);
    });

    it.each([
      ["another step", (run: { containerStep?: unknown }) => void (run.containerStep = step(NEW))],
      ["another step, written into the same record", (run: { containerStep?: unknown }) => void Object.assign(run.containerStep as object, { requestId: NEW })],
      ["no kept step", (run: { containerStep?: unknown }) => void delete run.containerStep],
    ])("keeps the place when the run now names %s", async (_, change) => {
      const s = sweep("run-late");
      change(s.run);
      s.answer();
      expect(await s.done).toEqual([]);
      expect(s.places.inUse("ollama")).toBe(1);
    });

    it("keeps the place of a run that became active", async () => {
      const s = sweep("run-late");
      s.run.active = true;
      s.answer();
      expect(await s.done).toEqual([]);
      expect(s.places.inUse("ollama")).toBe(1);
    });

    it("does not free a place that was claimed meanwhile", async () => {
      const s = sweep("run-late");
      const mine = claim("run-late");
      s.answer();
      expect(await s.done).toEqual([]);
      expect(s.places.inUse("ollama")).toBe(1);
      mine.release();
      expect(s.places.inUse("ollama")).toBe(0);
    });

    it("still frees the place when nothing changed", async () => {
      const s = sweep("run-late");
      s.answer();
      expect(await s.done).toEqual(["run-late"]);
      expect(s.places.inUse("ollama")).toBe(0);
    });
  });

  it("is only for local providers", () => {
    const own = cfg({ providers: { mine: { kind: "anthropic-compatible", base_url: "https://example.invalid/v1" } } });
    expect(waitsForPlace(local)).toBe(true);
    expect(waitsForPlace(target("lmstudio:q"))).toBe(true);
    expect(waitsForPlace(toTarget({ model: "haiku" }, cfg()))).toBe(false);
    expect(waitsForPlace(toTarget({ agent: "codex" }, cfg()))).toBe(false);
    expect(waitsForPlace(target("mine:q", own))).toBe(false);
  });

  it("writes its lines", () => {
    expect(modelWaitLine("claude:ollama:q", "ollama", 1, 1)).toBe("⏳ claude:ollama:q waits for the model: 1 of 1 place of ollama in use");
    expect(modelWaitLine("x", "lmstudio", 2, 2)).toBe("⏳ x waits for the model: 2 of 2 places of lmstudio in use");
    expect(modelGoLine("ollama", 120_000)).toMatch(/^▶ a place of ollama is free after .+; the step starts$/);
    expect(modelCancelledLine(120_000)).toMatch(/^■ the run was cancelled after waiting .+ for the model$/);
  });
});

describe("waitForModel", () => {
  const world = (over: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "places-"));
    dirs.push(dir);
    const log: string[] = [];
    const stop = new AbortController();
    const engine = { config: cfg(over), summary: {} as RunSummary, save: vi.fn(), log: (l: string) => void log.push(l), signal: stop.signal };
    const places = new ModelPlaces();
    const wait = (stepId = "a", more: { canGiveUp?: boolean; running?: boolean } = {}) =>
      waitForModel(engine, { target: local, stepId, logFile: join(dir, `${stepId}.log`), canGiveUp: false, places, ...more });
    return { dir, log, stop, engine, places, wait };
  };
  const release = (r: Awaited<ReturnType<typeof waitForModel>>) => ("place" in r ? r.place?.release() : undefined);

  it("shows the wait in the run and the logs until the place is there", async () => {
    const w = world();
    const first = held(w.places);
    const wait = w.wait();
    expect(w.engine.summary.modelWait).toMatchObject({ step: "a", provider: "ollama", target: local.label });
    expect(w.engine.save).toHaveBeenCalledTimes(1);
    first.release();
    const got = await wait;
    expect(w.engine.summary.modelWait).toBeUndefined();
    expect(w.log[0]).toContain("⏳");
    expect(w.log[1]).toContain("▶");
    expect(readFileSync(join(w.dir, "a.log"), "utf8").split("\n")[0]).toContain("⏳");
    release(got);
    expect(w.places.inUse("ollama")).toBe(0);
  });

  it.each([["a", "b"], ["b", "a"]])("keeps the wait of the other branch when %s gets a place first", async (one, two) => {
    const w = world({ local_models: { places: 2 } });
    const taken = [w.places.tryTake("ollama", 2)!, w.places.tryTake("ollama", 2)!];
    const stops = { a: new AbortController(), b: new AbortController() };
    const waits = Object.fromEntries((["a", "b"] as const).map((id) => [id, waitForModel({ ...w.engine, signal: stops[id].signal }, { target: local, stepId: id, logFile: join(w.dir, id), canGiveUp: false, places: w.places })]));
    expect(w.engine.summary.modelWait?.step).toBe("a");
    stops[one as "a"].abort();
    await waits[one];
    expect(w.engine.summary.modelWait?.step).toBe(two);
    taken[0]!.release();
    release(await waits[two]!);
    expect(w.engine.summary.modelWait).toBeUndefined();
  });

  it("touches nothing for a cloud step, and takes a place at once for a step that already runs", async () => {
    const w = world();
    held(w.places);
    expect(await waitForModel(w.engine, { target: toTarget({ model: "haiku" }, cfg()), stepId: "a", logFile: join(w.dir, "a"), canGiveUp: true, places: w.places })).toEqual({});
    release(await w.wait("a", { running: true }));
    expect(w.engine.save).not.toHaveBeenCalled();
    expect(w.places.inUse("ollama")).toBe(1);
  });

  it("gives a resumed step its reserved place, not a second one", async () => {
    const w = world();
    w.engine.summary.runId = "run-resumed";
    reserveKeptPlace("run-resumed", "ollama", w.places);
    const got = await w.wait("a", { running: true });
    expect(w.places.inUse("ollama")).toBe(1);
    release(got);
    expect(w.places.inUse("ollama")).toBe(0);
  });

  it("never lets a later try of the step wait behind its run's own reservation", async () => {
    const w = world();
    w.engine.summary.runId = "run-retry";
    reserveKeptPlace("run-retry", "ollama", w.places);
    const got = await w.wait("a");
    expect([w.places.inUse("ollama"), w.places.waiting("ollama")]).toEqual([1, 0]);
    release(got);
    expect(w.places.inUse("ollama")).toBe(0);
  });

  it("gives up only when the step can, and never with wait_minutes 0", async () => {
    vi.useFakeTimers();
    const w = world({ local_models: { wait_minutes: 1 } });
    held(w.places);
    const wait = w.wait("a", { canGiveUp: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await wait).toEqual({ tooLong: true });
    expect(w.engine.summary.modelWait).toBeUndefined();
    const never = world({ local_models: { wait_minutes: 0 } });
    held(never.places);
    void never.wait("a", { canGiveUp: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps no place when cancelled right after it got one", async () => {
    const w = world();
    const first = held(w.places);
    // the save that ends the wait cancels the run: the place is granted by then
    w.engine.save.mockImplementation(() => {
      if (!w.engine.summary.modelWait) w.stop.abort();
    });
    const wait = w.wait();
    first.release();
    expect(await wait).toEqual({ cancelled: true });
    expect(w.places.inUse("ollama")).toBe(0);
  });

  it("keeps no place when saving or logging fails after the grant", async () => {
    const w = world();
    const first = held(w.places);
    w.engine.save.mockImplementation(() => {
      throw new Error("disk full");
    });
    const saving = w.wait();
    first.release();
    const got = await saving;
    release(got);
    expect(w.places.inUse("ollama")).toBe(0);
    expect(w.log.join("\n")).toContain("could not be saved: disk full");

    const again = held(w.places);
    w.engine.log = (l: string) => {
      if (l.includes("▶")) throw new Error("log gone");
    };
    const logging = w.wait();
    again.release();
    await expect(logging).rejects.toThrow("log gone");
    expect(w.places.inUse("ollama")).toBe(0);
  });
});

describe("a user's view of a waiting run", () => {
  it("says since when, without the model or provider", () => {
    const since = "2026-10-01T12:00:00.000Z";
    const summary = { runId: "r", status: "running", flow: "f", task: "t", history: [], startedAt: since, totalCostUsd: 0, state: { next: "a", steps: {}, visits: {} }, vars: {}, modelWait: { step: "a", provider: "ollama", target: "claude:ollama:q", since } } as unknown as RunSummary;
    expect(userRun(summary).modelWait).toEqual({ since });
  });
});
