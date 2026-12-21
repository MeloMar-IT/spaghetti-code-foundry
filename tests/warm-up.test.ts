import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { MARKER_NAME, NOTE_NAME, dataHomePending, homePaths } from "../src/home.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WARM_UP_NO_CHANNEL, untilReady, warmUpFromEnv, type WarmUpMessage, type WarmUpProcess } from "../src/server/warm-up.js";

describe("untilReady", () => {
  // the deadline timers are fake: the test advances the clock to the deadline (no real waiting, no timing race)
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the index again until it is complete", async () => {
    let passes = 0;
    let stops = 0;
    const index = { ready: false, whenReady: async () => {}, refresh: async () => void (passes++, (index.ready = passes >= 2)), stop: () => void stops++ };
    await untilReady(index, { wait: async () => {} });
    expect(index.ready).toBe(true);
    expect(passes).toBe(2);
    expect(stops).toBe(0);
  });

  it("fails past the deadline instead of reporting an incomplete index", async () => {
    let stops = 0;
    const index = { ready: false, whenReady: async () => {}, refresh: async () => {}, stop: () => void stops++ };
    await expect(untilReady(index, { deadlineMs: 0, now: () => 1000, wait: async () => {} })).rejects.toThrow("not complete");
    expect(stops).toBe(1);
  });

  it("fails at the deadline when the first pass never ends (#1700)", async () => {
    let stops = 0;
    let started = false;
    const index = {
      ready: false,
      whenReady: () => {
        started = true;
        return new Promise<void>(() => {});
      },
      refresh: async () => {},
      stop: () => void stops++,
    };
    const outcome = expect(untilReady(index, { deadlineMs: 20 })).rejects.toThrow("not complete");
    await vi.advanceTimersByTimeAsync(20);
    await outcome;
    expect(started).toBe(true);
    expect(stops).toBe(1);
  });

  it("fails at the deadline when a refresh never ends (#1700)", async () => {
    let stops = 0;
    let refreshed = false;
    const index = {
      ready: false,
      whenReady: async () => {},
      refresh: () => {
        refreshed = true;
        return new Promise<void>(() => {});
      },
      stop: () => void stops++,
    };
    const outcome = expect(untilReady(index, { deadlineMs: 20, wait: async () => {} })).rejects.toThrow("not complete");
    await vi.advanceTimersByTimeAsync(20);
    await outcome;
    expect(refreshed).toBe(true);
    expect(stops).toBe(1);
  });
});

class FakeProcess extends EventEmitter {
  connected = true;
  sent: WarmUpMessage[] = [];
  fail = false;
  send = (m: WarmUpMessage) => {
    if (this.fail) throw new Error("closed");
    this.sent.push(m);
  };
}

const marked = () => ({ FACTORY_WARM_UP: "1", SCF_WARM_UP: "1" }) as NodeJS.ProcessEnv;
const make = (proc = new FakeProcess()) => ({ proc, warmUp: warmUpFromEnv({ env: marked(), proc: proc as WarmUpProcess })! });

describe("warmUpFromEnv", () => {
  it("removes both variables, and is off without the marker", () => {
    for (const value of ["1", "0", undefined]) {
      const env: NodeJS.ProcessEnv = { SCF_WARM_UP: "1", ...(value ? { FACTORY_WARM_UP: value } : {}) };
      expect(!!warmUpFromEnv({ env, proc: new FakeProcess() as WarmUpProcess })).toBe(value === "1");
      expect(env).toEqual({});
    }
  });

  it("takes a valid port to listen on until go, and removes the variables", () => {
    for (const [value, port] of [["1", 1], ["65535", 65535], ["0", undefined], ["65536", undefined], ["80x", undefined], ["", undefined]] as const) {
      const env: NodeJS.ProcessEnv = { FACTORY_WARM_UP: "1", FACTORY_WARM_UP_PORT: value, SCF_WARM_UP_PORT: value };
      expect(warmUpFromEnv({ env, proc: new FakeProcess() as WarmUpProcess })!.port, value).toBe(port);
      expect(env).toEqual({});
    }
  });

  it("says so and starts normally without a channel", () => {
    const logs: string[] = [];
    const proc = new FakeProcess();
    proc.connected = false;
    expect(warmUpFromEnv({ env: marked(), proc: proc as WarmUpProcess, log: (m) => void logs.push(m) })).toBeUndefined();
    expect(logs).toEqual([WARM_UP_NO_CHANNEL]);
  });

  it("sends the stages and ready, and swallows a send error", () => {
    const { proc, warmUp } = make();
    warmUp.stage("config");
    warmUp.ready();
    expect(proc.sent).toEqual([{ type: "stage", stage: "config" }, { type: "ready" }]);
    proc.fail = true;
    expect(() => warmUp.ready()).not.toThrow();
  });

  it("keeps the first valid go, also one that comes early, and stops listening", async () => {
    const { proc, warmUp } = make();
    for (const m of ["go", null, { type: "go" }, { type: "go", port: 0 }, { type: "go", port: 65536 }, { type: "go", port: 1.5 }, { type: "go", port: "80" }]) {
      proc.emit("message", m);
    }
    proc.emit("message", { type: "go", port: 4802 });
    proc.emit("message", { type: "go", port: 4803 });
    proc.emit("disconnect");
    expect(await warmUp.go()).toEqual({ port: 4802 });
    expect(proc.listenerCount("message") + proc.listenerCount("disconnect")).toBe(0);
  });

  it("resolves with nothing when the channel closes first", async () => {
    const { proc, warmUp } = make();
    proc.emit("disconnect");
    expect(await warmUp.go()).toBeUndefined();
    expect(proc.listenerCount("message")).toBe(0);
  });
});

describe("dataHomePending", () => {
  let home: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ["HOME", "FACTORY_HOME", "SCF_HOME"]) saved[k] = process.env[k];
    home = mkdtempSync(join(tmpdir(), "pending-home-"));
    process.env.HOME = home;
    delete process.env.FACTORY_HOME;
    delete process.env.SCF_HOME;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const listing = () => (readdirSync(home, { recursive: true }) as string[]).sort();
  const check = () => {
    const before = listing();
    const reason = dataHomePending();
    expect(listing()).toEqual(before);
    return reason;
  };

  it("is silent for a fresh install, the new folder and an explicit folder", () => {
    expect(check()).toBeUndefined();
    mkdirSync(homePaths().newHome);
    expect(check()).toBeUndefined();
    rmSync(homePaths().newHome, { recursive: true });
    mkdirSync(homePaths().oldHome);
    process.env.FACTORY_HOME = join(home, "explicit");
    expect(check()).toBeUndefined();
  });

  it("names a folder that is not moved yet, and a moved one that is missing", () => {
    const { oldHome, note } = homePaths();
    mkdirSync(oldHome);
    expect(check()).toContain("is not moved");
    writeFileSync(note, "moved");
    expect(check()).toContain("is missing");
    expect(existsSync(homePaths().newHome)).toBe(false);
  });

  it("names an unfinished move, a note that is still to be written, and a held lock", () => {
    const { oldHome, newHome, lock } = homePaths();
    mkdirSync(oldHome);
    mkdirSync(newHome);
    const mark = (state: string) => writeFileSync(join(newHome, MARKER_NAME), JSON.stringify({ from: oldHome, state }));
    mark("repairing");
    expect(check()).toContain("not finished");
    mark("done");
    expect(check()).toContain("still has to write");
    writeFileSync(join(oldHome, NOTE_NAME), "moved");
    expect(check()).toBeUndefined();
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    expect(check()).toContain("holds");
  });
});

describe("Scheduler.reload", () => {
  it("keeps its jobs and throws when the queue file cannot be read again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reload-bad-"));
    const queueFile = join(dir, "queue.json");
    const options = { runsDir: join(dir, "runs"), queueFile, config: () => ConfigSchema.parse({}) };
    const flow = parseFlow('name: quick\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
    const writer = new Scheduler(options);
    writer.drain();
    const id = writer.submit({ kind: "run", flow, task: "t", repo: dir, vars: {} }, { source: "ui" });
    writer.close();
    const held = new Scheduler(options);
    held.holdUntil(new Promise<void>(() => {}));
    held.drain();
    expect(held.isQueued(id)).toBe(true);
    for (const broken of ["{ not json", '{"runId": "x"}']) {
      writeFileSync(queueFile, broken);
      expect(() => held.reload()).toThrow();
      expect(held.isQueued(id)).toBe(true);
    }
    held.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes the queue file as it is now, only while held", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reload-"));
    const options = { runsDir: join(dir, "runs"), queueFile: join(dir, "queue.json"), config: () => ConfigSchema.parse({}) };
    const flow = parseFlow('name: quick\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
    const writer = new Scheduler(options);
    writer.drain();
    const submit = () => writer.submit({ kind: "run", flow, task: "t", repo: dir, vars: {} }, { source: "ui" });
    const first = submit();
    let release!: () => void;
    const held = new Scheduler(options);
    held.holdUntil(new Promise<void>((r) => (release = r)));
    held.drain();
    expect(held.isQueued(first)).toBe(true);
    const second = submit();
    writer.cancel(first);
    held.reload();
    expect([held.isQueued(first), held.isQueued(second)]).toEqual([false, true]);
    release();
    await new Promise((r) => setImmediate(r));
    expect(() => held.reload()).toThrow("held");
    held.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
