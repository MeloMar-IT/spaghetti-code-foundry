import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DrainLimit } from "../src/drain-limit.js";
import { watchDataHome } from "../src/home.js";
import { restartOnGrowth } from "../src/memory-watch.js";
import { createRestartGate, readGuard } from "../src/restart-gate.js";
import { otherRestartIdle, SafeRestart, UPDATE_HOLD_MS, type SafeRestartOptions, type StepScheduler } from "../src/safe-restart.js";
import { UPDATE_LOOK_MS, type SelfUpdater } from "../src/self-update.js";
import { rollBack, saveUpdateState } from "../src/self-update-state.js";
import { SettingsRestart } from "../src/server/api-restart.js";
import { buildStamp, RESTART_CODE, restartForNewSupervisor, restartOnNewBuild } from "../src/supervise.js";
import { waitForFile } from "./helpers/gate-wait.js";
import { fixture, removeFixtures, sha7, STEPS, updater, V1, type Fx } from "./helpers/self-update.js";

// Each restart path of src/cli.ts, connected to a real updater in the same way: idle = the queue is empty and the updater is not busy.
vi.setConfig({ testTimeout: 60_000 });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(20);
  if (!cond()) throw new Error("timed out");
}

const stops: (() => void)[] = [];
const held: { u: SelfUpdater; round: Promise<void> }[] = [];
const stopRestarts = () => stops.splice(0).forEach((stop) => stop());
afterEach(async () => {
  stopRestarts();
  for (const h of held.splice(0)) {
    h.u.stop();
    await h.round;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeFixtures();
});

interface Wired {
  u: SelfUpdater;
  root: string;
  idle: () => boolean;
  beforeExit: () => void;
  exit: (code: number) => void;
}

/** Arms one restart path. Returns what makes it look again; the paths with a timer look by themselves. */
const PATHS: Record<string, (w: Wired) => { check?: () => Promise<void> }> = {
  health: (w) => {
    const safe = safeRestart(w);
    safe.request("health");
    return { check: () => safe.tick() };
  },
  memory: (w) => {
    const safe = safeRestart(w);
    restartOnGrowth(safe, () => {})({ samples: [{ mb: 900 }], limit_mb: 500 } as Parameters<ReturnType<typeof restartOnGrowth>>[0]);
    return { check: () => safe.tick() };
  },
  settings: (w) => {
    const r = new SettingsRestart({
      idle: w.idle, beforeExit: () => { r.stop(); w.beforeExit(); }, exit: w.exit, supervised: () => true,
      drain: () => {}, undrain: () => {}, other: () => false, log: () => {}, everyMs: 10,
    });
    stops.push(() => r.stop());
    r.request();
    return {};
  },
  "data folder": (w) => {
    vi.stubEnv("FACTORY_SUPERVISED", "1");
    stops.push(watchDataHome({ idle: w.idle, beforeExit: w.beforeExit, exit: w.exit, reason: () => "the data folder moved", log: () => {}, everyMs: 10 }));
    return {};
  },
  "new build": (w) => {
    vi.spyOn(process, "exit").mockImplementation(((code: number) => w.exit(code)) as never);
    const dist = join(w.root, "server-dist");
    mkdirSync(dist);
    const file = join(dist, "cli.js");
    writeFileSync(file, "1\n");
    utimesSync(file, new Date(1_000_000), new Date(1_000_000));
    const before = buildStamp(dist);
    stops.push(restartOnNewBuild({ distDir: dist, idle: w.idle, beforeExit: w.beforeExit, log: () => {}, everyMs: 10 }));
    utimesSync(file, new Date(2_000_000), new Date(2_000_000));
    expect(buildStamp(dist)).not.toBe(before);
    return {};
  },
};

function safeRestart(w: Wired, o: Partial<SafeRestartOptions> & { runs?: string[] } = {}): SafeRestart {
  const runs = o.runs ?? [];
  const scheduler = {
    queue: () => ({ active: runs.map((runId) => ({ runId })), pending: [] }),
    currentStep: () => "implement",
    interrupt: async () => { runs.splice(0); return true; },
    retryResumes: () => true,
  } as unknown as StepScheduler;
  const safe: SafeRestart = new SafeRestart({
    scheduler, drain: () => {}, busy: () => w.u.busy(), handOff: () => w.u.waitsToInstall(),
    hold: () => w.u.holdsRestart(), onRequest: (r) => w.u.restartDue(r),
    beforeExit: () => { safe.stop(); w.beforeExit(); }, exit: w.exit, supervised: () => true, log: () => {}, everyMs: 3_600_000,
    ...o,
  });
  stops.push(() => safe.stop());
  return safe;
}

/** What the watchdog reads. */
function guardOf(f: Fx, u: SelfUpdater) {
  const dir = join(f.root, "data");
  createRestartGate({ dir, uncuttable: () => [], updating: () => u.busy(), pause: () => {} }).publish();
  return readGuard(dir);
}

describe("self-update: other restarts while it builds and tests", () => {
  // health and memory restarts wait for the stage instead (below)
  for (const name of ["settings", "data folder", "new build"]) {
    const arm = PATHS[name]!;
    it(`lets the ${name} restart go ahead, which stops the stage with nothing counted`, async () => {
      const f = fixture();
      const started = join(f.root, "started");
      const go = join(f.root, "go");
      const v2 = f.publish({ "test.sh": `touch "${started}"\n[ -e "${go}" ] && exit 0\nsleep 30\n` });
      const t = updater(f);
      const round = t.u.tick(true);
      held.push({ u: t.u, round });
      await until(() => existsSync(started));
      expect(guardOf(f, t.u)?.updating).toBe(false);

      const exits: number[] = [];
      const path = arm({ u: t.u, root: f.root, idle: () => !t.u.busy(), beforeExit: () => t.u.stop(), exit: (c) => { exits.push(c); } });
      await path.check?.();
      await until(() => exits.length > 0);
      await round;
      expect(exits).toEqual([RESTART_CODE]);
      expect(f.state().retry).toBeUndefined();
      expect(f.state().failed).toBeUndefined();
      expect(f.state().tested).toBeUndefined();
      expect(t.drained).toBe(0);
    });
  }
});

const MEMORY = "memory 900 MB is above the limit of 500 MB";
const installedLine = (commit: string) => `self-update: installed ${sha7(commit)}; restarting — this is also the restart for health (${MEMORY})`;

/** The parts of src/cli.ts a health restart and the updater share: a beforeExit that stops the updater, and the exits. */
function wired(f: Fx, t: ReturnType<typeof updater>, exits: number[] = t.exits): Wired {
  return { u: t.u, root: f.root, idle: () => t.idle, beforeExit: () => t.u.stop(), exit: (c) => { exits.push(c); } };
}

/** A test step that waits until `go` exists. */
function heldTests(f: Fx) {
  const started = join(f.root, "started");
  const sh = `touch "${started}"\n${waitForFile(f.root, "go")}\n`;
  return { started, sh, release: () => writeFileSync(join(f.root, "go"), "") };
}

describe("self-update: a health or memory restart installs the tested update", () => {
  it("hands a memory restart over to a drained update: one exit, and the log names the restart", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    const t = updater(f);
    t.idle = false;
    await t.u.tick(true);
    expect(t.drained).toBe(1);

    const runs = ["a"];
    const safe = safeRestart(wired(f, t), { runs });
    safe.request(MEMORY);
    await safe.tick();
    expect(runs).toEqual([]);
    expect(t.exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.state().pending?.phase).toBe("installed");
    expect(t.logs).toContain(installedLine(v2));
  });

  /** A tested update is saved, and a new updater has just failed to check it, so it is in the pause between two checks. */
  async function savedUpdate(over: { now?: () => number } = {}) {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    const a = updater(f);
    a.idle = false;
    await a.u.tick(true);
    a.u.stop();
    const origin = { fails: 1 };
    const b = updater(f, { originRepo: () => (origin.fails-- > 0 ? undefined : "acme/foundry"), ...over });
    await b.u.tick();
    expect(b.u.waitsToInstall()).toBe(false);
    return { f, v2, b, origin };
  }

  it("waits for one new look at a saved update, which the next normal round does", async () => {
    const { f, v2, b } = await savedUpdate();
    const runs = ["a"];
    const safe = safeRestart(wired(f, b), { runs });
    safe.request(MEMORY);
    await safe.tick();
    expect(runs).toEqual(["a"]);
    expect(b.exits).toEqual([]);

    b.idle = false;
    await b.u.tick();
    expect(b.u.waitsToInstall()).toBe(true);
    await safe.tick();
    expect(runs).toEqual([]);
    expect(b.exits).toEqual([]);

    b.idle = true;
    await b.u.tick();
    expect(b.exits).toEqual([RESTART_CODE]);
    expect(f.state().pending?.phase).toBe("installed");
    expect(b.logs).toContain(installedLine(v2));
  });

  it("restarts when that look fails", async () => {
    const { f, b, origin } = await savedUpdate();
    const safe = safeRestart(wired(f, b));
    safe.request(MEMORY);
    origin.fails = 1;
    await safe.tick();
    expect(b.exits).toEqual([]);
    await b.u.tick();
    await safe.tick();
    expect(b.exits).toEqual([RESTART_CODE]);
    expect(f.state().pending).toBeUndefined();
  });

  it("restarts when that look does not come in time", async () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const { f, b } = await savedUpdate({ now: () => now });
    const safe = safeRestart(wired(f, b));
    safe.request(MEMORY);
    await safe.tick();
    expect(b.exits).toEqual([]);
    now += UPDATE_LOOK_MS;
    await safe.tick();
    expect(b.exits).toEqual([RESTART_CODE]);
  });

  it("waits for the tests of a memory restart without stopping a run; then one restart installs the update", async () => {
    const f = fixture();
    const h = heldTests(f);
    const v2 = f.publish({ "test.sh": h.sh, "app.txt": "v2\n" });
    const t = updater(f);
    const round = t.u.tick(true);
    held.push({ u: t.u, round });
    await until(() => existsSync(h.started));
    t.idle = false;

    const runs = ["a"];
    const safe = safeRestart(wired(f, t), { runs });
    safe.request(MEMORY);
    await safe.tick();
    expect(runs).toEqual(["a"]);
    expect(t.exits).toEqual([]);

    h.release();
    await round;
    expect(f.state().tested?.commit).toBe(v2);
    await safe.tick();
    expect(runs).toEqual([]);
    expect(t.exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.state().pending?.phase).toBe("installed");
    expect(f.state().retry).toBeUndefined();
    expect(t.logs).toContain(installedLine(v2));
  });

  for (const n of [1, 2]) {
    it(`does not count try ${n} when the wait for the tests runs out; it runs again after the restart`, async () => {
      const f = fixture();
      const h = heldTests(f);
      const v2 = f.publish({ "test.sh": h.sh });
      const start = Date.parse("2026-01-01T00:00:00Z");
      if (n === 2) saveUpdateState({ retry: { commit: v2, tries: 1, at: new Date(start - 3_600_000).toISOString() } }, f.file);
      const t = updater(f, { now: () => start });
      const round = t.u.tick(true);
      held.push({ u: t.u, round });
      await until(() => existsSync(h.started));
      const before = f.state();

      let now = start;
      const safe = safeRestart(wired(f, t), { now: () => now });
      safe.request(MEMORY);
      await safe.tick();
      expect(t.exits).toEqual([]);
      now += UPDATE_HOLD_MS;
      await safe.tick();
      await round;
      expect(t.exits).toEqual([RESTART_CODE]);
      expect(f.state()).toEqual(before);
      expect(f.state().failed).toBeUndefined();
      expect(f.state().tested).toBeUndefined();

      h.release();
      const again = updater(f, { now: () => start });
      await again.u.tick(true);
      expect(again.logs).toContain(`self-update: building and testing ${sha7(v2)}${n === 2 ? " (try 2 of 3)" : ""}`);
      expect(f.state().tested?.commit).toBe(v2);
    });
  }

  it("keeps the other restart timers waiting when the drain limit switches to it; the update is installed with one exit", async () => {
    vi.stubEnv("FACTORY_SUPERVISED", "1");
    const f = fixture();
    f.publish({ "app.txt": "v2\n" });
    const t = updater(f);
    t.idle = false;
    await t.u.tick(true);

    const exits: number[] = []; // of the restarts that are not the updater's
    const runs = ["a"];
    const w = wired(f, t, exits);
    const safe = safeRestart({ ...w, beforeExit: () => {} }, { runs });
    let asked = 0;
    const idle = otherRestartIdle(() => runs.length === 0, () => t.u.busy(), () => { asked++; return !!safe.waiting(); });
    const since = new Date().toISOString();
    const limit = new DrainLimit({ restart: () => ({ why: "new_version", since }), limitMinutes: () => 1, safeRestart: safe, log: () => {}, now: () => Date.parse(since) + 120_000 });
    expect(limit.check()).toBe("started");

    PATHS["new build"]!({ ...w, idle });
    stops.push(watchDataHome({ idle, beforeExit: () => {}, exit: w.exit, reason: () => "the data folder moved", log: () => {}, everyMs: 10 }));
    expect(restartForNewSupervisor({ supervisor: { code: "a".repeat(12), renew: true }, installed: "b".repeat(12), idle, drain: () => {}, beforeExit: () => {}, log: () => {}, everyMs: 10, exit: w.exit })).toBe("waiting");

    await safe.tick();
    expect(runs).toEqual([]);
    // three timers: each looks at the empty queue at least twice
    const from = asked;
    await until(() => asked - from >= 9);
    expect(exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(f.state().pending?.phase).toBe("installed");
    expect([...t.exits, ...exits]).toEqual([RESTART_CODE]);
  });
});

describe("self-update: a side-by-side start (#1112)", () => {
  it("asks for the restart instead of exiting, and after a failed start installs once more, then blocks", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });
    let asked = 0;
    // what the handover does when it opens
    const t = updater(f, { startRetry: true, restart: () => { asked++; t.u.stop(); } });
    const fail = () => rollBack({ why: "timeout", pending: f.state().pending!, log: () => {}, dir: f.install, file: f.file, steps: STEPS });
    const install = async () => {
      t.idle = false;
      await t.u.tick(true);
      t.idle = true;
      await t.u.tick(true);
    };
    await install();
    expect([asked, t.exits.length, t.before]).toEqual([1, 0, 0]);
    expect(await fail()).toBe(true);

    t.u.reopen();
    await install();
    expect(asked).toBe(2);
    expect(t.drained).toBe(2);
    expect(await fail()).toBe(true);
    expect(f.state().failed).toMatchObject({ commit: v2, startTries: 2 });

    t.u.reopen();
    await install();
    expect(asked).toBe(2);
    expect(f.head()).toBe(v1);
    expect(t.exits).toEqual([]);
  });

  it("restartOnNewBuild waits while held, and counts the build on disk as its own after a stay", () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const dist = join(f.root, "server-dist");
      mkdirSync(dist);
      const file = join(dist, "cli.js");
      writeFileSync(file, "1\n");
      const build = (at: number) => utimesSync(file, new Date(at), new Date(at));
      build(1_000_000);
      let held = false;
      let stays = 0;
      let asked = 0;
      stops.push(restartOnNewBuild({
        distDir: dist, idle: () => true, beforeExit: () => { throw new Error("not called"); }, log: () => {}, everyMs: 10,
        restart: () => { asked++; held = true; }, paused: () => held, stays: () => stays,
      }));
      build(2_000_000);
      vi.advanceTimersByTime(100);
      expect(asked).toBe(1);
      // the checkout is put back and built again, and the server stays
      build(3_000_000);
      stays = 1;
      held = false;
      vi.advanceTimersByTime(100);
      expect(asked).toBe(1);
      build(4_000_000);
      vi.advanceTimersByTime(100);
      expect(asked).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("self-update: other restarts while it installs", () => {
  it("holds every restart until the install is done", async () => {
    const f = fixture();
    const mark = join(f.root, "hold");
    const started = join(f.root, "started");
    const go = join(f.root, "go");
    // the build waits only once `hold` exists: the stage builds right through, the install is held
    const wait = `if [ -e "${mark}" ]; then touch "${started}"; ${waitForFile(f.root, "go")}; fi\n`;
    f.publish({ "build.sh": wait + V1["build.sh"], "app.txt": "v2\n" });
    const t = updater(f);
    await t.u.tick(true);
    expect(f.state().tested).toBeDefined();
    writeFileSync(mark, "");
    const round = t.u.tick(true);
    held.push({ u: t.u, round });
    await until(() => existsSync(started));
    expect(guardOf(f, t.u)?.updating).toBe(true);

    const exits: string[] = [];
    const looked: Record<string, number> = {};
    const checks: (() => Promise<void>)[] = [];
    for (const [name, arm] of Object.entries(PATHS)) {
      looked[name] = 0;
      const path = arm({
        u: t.u, root: f.root,
        idle: () => { looked[name]!++; return !t.u.busy(); },
        beforeExit: () => t.u.stop(),
        exit: () => { exits.push(name); },
      });
      if (path.check) checks.push(path.check);
    }
    for (const check of checks) await check();
    // the new build asks only once the changed build has been stable for one look
    await until(() => ["settings", "data folder", "new build"].every((n) => looked[n]! >= 2));
    expect(exits).toEqual([]);

    stopRestarts();
    writeFileSync(go, "");
    await round;
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.state().pending?.phase).toBe("installed");
    expect(guardOf(f, t.u)?.updating).toBe(false);
  });
});
