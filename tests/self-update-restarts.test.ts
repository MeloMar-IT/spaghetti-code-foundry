import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchDataHome } from "../src/home.js";
import { restartOnGrowth } from "../src/memory-watch.js";
import { createRestartGate, readGuard } from "../src/restart-gate.js";
import { SafeRestart, type StepScheduler } from "../src/safe-restart.js";
import type { SelfUpdater } from "../src/self-update.js";
import { SettingsRestart } from "../src/server/api-restart.js";
import { buildStamp, RESTART_CODE, restartOnNewBuild } from "../src/supervise.js";
import { waitForFile } from "./helpers/gate-wait.js";
import { fixture, removeFixtures, sha7, updater, V1, type Fx } from "./helpers/self-update.js";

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

function safeRestart(w: Wired): SafeRestart {
  const scheduler = { queue: () => ({ active: [], pending: [] }), currentStep: () => undefined, interrupt: async () => true, retryResumes: () => true } as unknown as StepScheduler;
  const safe: SafeRestart = new SafeRestart({
    scheduler, drain: () => {}, busy: () => w.u.busy(), handOff: () => w.u.waitsToInstall(),
    beforeExit: () => { safe.stop(); w.beforeExit(); }, exit: w.exit, supervised: () => true, log: () => {}, everyMs: 3_600_000,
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
  for (const [name, arm] of Object.entries(PATHS)) {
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

      if (name !== "health") return;
      stopRestarts();
      writeFileSync(go, "");
      const again = updater(f);
      await again.u.tick(true);
      expect(again.logs).toContain(`self-update: building and testing ${sha7(v2)}`);
      expect(f.state().tested?.commit).toBe(v2);
    });
  }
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
