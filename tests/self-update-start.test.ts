import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateCommand } from "../src/self-update-cli.js";
import { confirmStart, rollBack, saveUpdateState, startGuard, updateState, type UpdateState } from "../src/self-update-state.js";
import { START_STAGES } from "../src/start-progress.js";
import { buildStamp, healthWaitMs, progressOf, RESTART_CODE, supervise, type PendingUpdate, type StartGuard } from "../src/supervise.js";
import { fixture, installV2, removeFixtures, sha7, STEPS, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

describe("healthWaitMs", () => {
  it("grows with the load, up to 10 minutes", () => {
    expect([0, 1, 2.3, 100, NaN, Infinity].map((l) => healthWaitMs(l))).toEqual([180_000, 180_000, 219_000, 600_000, 180_000, 180_000]);
  });

  it("is never shorter than the base", () => {
    expect(healthWaitMs(50, { baseMs: 700_000 })).toBe(700_000);
  });
});

describe("the supervisor", () => {
  const P = { from: "a".repeat(40), to: "b".repeat(40), phase: "installed" as const, stamp: 1 };

  /** A child that runs until it is killed; the record is cleared (the start is confirmed) `afterMs` after the first look. */
  async function slowStart(load: number) {
    const f = fixture();
    const child = join(f.root, "child.mjs");
    writeFileSync(child, "if (process.env.FACTORY_NO_OPEN) process.exit(0);\nsetTimeout(() => process.exit(0), 1200);\n");
    const calls: string[] = [];
    const logs: string[] = [];
    let first: number | undefined;
    const g: StartGuard = {
      pending: () => (Date.now() - (first ??= Date.now()) < 600 ? P : undefined),
      rollBack: async (why) => { calls.push(why); return true; },
      healthMs: 150, pollMs: 20, loadStepMs: 5_000, maxHealthMs: 20_000, load: () => load,
    };
    expect(await supervise(child, [], (m) => logs.push(m), g)).toBe(0);
    return { calls, logs };
  }

  it("does not roll back a slow start on a loaded machine, and says so once", async () => {
    const r = await slowStart(3);
    expect(r.calls).toEqual([]);
    expect(r.logs).toEqual(["the machine is busy (load 3.0 per core); the new version may take up to 11 s to start"]);
  });

  it("rolls back the same slow start on a machine without load", async () => {
    expect((await slowStart(0)).calls).toEqual(["timeout"]);
  });

  it("guards a new install of the same commit again, and the same install only once", async () => {
    const f = fixture();
    const count = join(f.root, "starts");
    const child = join(f.root, "child.mjs");
    // starts 1 and 2 fail, each time with a new build; start 3 sees the stamp of start 2 again and is not guarded
    writeFileSync(child, `import { appendFileSync, readFileSync } from "node:fs"; appendFileSync(${JSON.stringify(count)}, "x"); process.exit(readFileSync(${JSON.stringify(count)}, "utf8").length < 3 ? 1 : 0);\n`);
    const stamps = [1, 2, 2];
    let i = 0;
    const calls: number[] = [];
    writeFileSync(join(f.root, "env.mjs"), `process.exit(process.env.FACTORY_START_RETRY === "1" ? 0 : 1);\n`);
    const g: StartGuard = {
      pending: () => ({ ...P, stamp: stamps[Math.min(i, 2)]! }),
      rollBack: async (_why, p) => { calls.push(p.stamp!); i++; return true; },
      pollMs: 20,
    };
    expect(await supervise(child, [], () => {}, g)).toBe(0);
    expect(calls).toEqual([1, 2]);
    // a guarded server is told that a second start is guarded too
    expect(await supervise(join(f.root, "env.mjs"), [], () => {}, { ...g, pending: () => undefined })).toBe(0);
  });
});

describe("progress messages", () => {
  const P = { from: "a".repeat(40), to: "b".repeat(40), phase: "installed" as const, stamp: 1 };

  /** A fake server in a fixture folder. `body` can use say(message, then?), when(marker, fn) and mark(marker). */
  function fake(body: string) {
    const f = fixture();
    const child = join(f.root, "child.mjs");
    writeFileSync(child, `if (process.env.FACTORY_NO_OPEN) process.exit(0);
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const at = (n) => join(${JSON.stringify(f.root)}, n);
const mark = (n) => writeFileSync(at(n), "");
const say = (m, then) => process.send(m, then);
const when = (n, fn) => { const t = setInterval(() => { if (existsSync(at(n))) { clearInterval(t); fn(); } }, 10); };
setInterval(() => {}, 1000);
${body}
`);
    const mark = (n: string) => writeFileSync(join(f.root, n), "");
    const marked = (n: string) => existsSync(join(f.root, n));
    return { child, mark, marked };
  }

  async function run(child: string, g: Partial<StartGuard>) {
    const calls: string[] = [];
    const logs: string[] = [];
    let rolledBackAt = 0;
    const guard: StartGuard = {
      pending: () => P,
      rollBack: async (why) => { rolledBackAt = Date.now(); calls.push(why); return true; },
      pollMs: 20,
      ...g,
    };
    const started = Date.now();
    const code = await supervise(child, [], (m) => logs.push(m), guard);
    return { code, calls, log: logs.join("\n"), started, rolledBackAt };
  }

  /** The load is read on every poll of a silent server only: once it stops growing, progress has arrived. */
  function arrival() {
    let loads = 0;
    let seen = -1;
    let same = 0;
    return {
      load: () => { loads++; return 0; },
      arrived: () => {
        same = loads === seen ? same + 1 : 0;
        seen = loads;
        return same >= 10;
      },
    };
  }

  it("waits past the old limit while the server keeps reporting, and stops reading the load", async () => {
    const x = fake(`say({ type: "stage", stage: "index" }); setInterval(() => say({ type: "beat" }), 20); when("done", () => process.exit(0));`);
    const a = arrival();
    let first: number | undefined;
    let cleared = false;
    const pending = (): PendingUpdate | undefined => {
      first ??= Date.now();
      if (!cleared && a.arrived() && Date.now() - first > 2_500) {
        cleared = true;
        x.mark("done");
      }
      return cleared ? undefined : P;
    };
    const r = await run(x.child, { pending, load: a.load, healthMs: 2_000, stallMs: 10_000, maxHealthMs: 30_000 });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("keeps a start alive through the production sender, past healthMs", async () => {
    // the child uses the built startProgress() without an injected send: the env gate and the IPC transport are the real ones
    const dist = join(process.cwd(), "dist", "start-progress.js");
    const x = fake(`const { startProgress } = await import(${JSON.stringify(dist)});
const p = startProgress();
p.stage("index");
when("done", () => { p.done(); process.exit(0); });`);
    let first: number | undefined;
    let cleared = false;
    const pending = (): PendingUpdate | undefined => {
      first ??= Date.now();
      if (!cleared && Date.now() - first > 1_500) {
        cleared = true;
        x.mark("done");
      }
      return cleared ? undefined : P;
    };
    // without progress this start would be put back at healthMs (500 ms)
    const r = await run(x.child, { pending, healthMs: 500, stallMs: 10_000, maxHealthMs: 30_000 });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("stops a server that stops reporting, and names its stage", async () => {
    const x = fake(`say({ type: "stage", stage: "index" });`);
    // the stall time covers the child's start only after its first message, so a busy machine does not matter
    const r = await run(x.child, { healthMs: 30_000, stallMs: 150 });
    expect(r.calls).toEqual(["timeout"]);
    expect(r.log).toContain("the new version stopped making progress at stage 'index'");
    expect(r.rolledBackAt - r.started).toBeLessThan(30_000);
  });

  it("keeps the old limit for a server that sends no valid message, and never logs their text", async () => {
    const x = fake(`say("hello"); say({ type: "other" }); say({ type: "stage", stage: "Bad Stage\\nX" }); say([1]); say({ stage: "hello" }, () => mark("sent"));`);
    const r = await run(x.child, { healthMs: 2_000, stallMs: 30 });
    expect(x.marked("sent")).toBe(true);
    expect(r.calls).toEqual(["timeout"]);
    expect(r.rolledBackAt - r.started).toBeGreaterThanOrEqual(2_000);
    expect(r.log).not.toMatch(/Bad|hello|stopped making progress/);
  });

  it("is not saved by a message after the upper limit", async () => {
    const x = fake(`say({ type: "stage", stage: "index" }); setInterval(() => say({ type: "beat" }), 20); when("limit", () => say({ type: "stage", stage: "late" }, () => mark("sent")));`);
    let after = 0;
    const claimTimeout = () => {
      x.mark("limit");
      return x.marked("sent") && ++after > 10;
    };
    const r = await run(x.child, { claimTimeout, healthMs: 30_000, stallMs: 60_000, maxHealthMs: 300 });
    expect(r.calls).toEqual(["timeout"]);
    expect(r.log).toMatch(/still starting after \d+ s, the longest wait \(last stage 'late'\)/);
  });

  it("names the stage of a server that ends during its start", async () => {
    const x = fake(`say({ type: "stage", stage: "plugins" }); when("received", () => process.exit(1));`);
    const a = arrival();
    const pending = () => {
      if (a.arrived()) x.mark("received");
      return P;
    };
    const r = await run(x.child, { pending, load: a.load });
    expect(r.calls).toEqual(["exit"]);
    expect(r.log).toContain("the new version ended during its start at stage 'plugins'");
  });

  it("still gives the grace period after an unreadable record", async () => {
    const x = fake(`say({ type: "stage", stage: "index" }, () => mark("sent"));`);
    let polls = 0;
    let readable: number | undefined;
    const pending = () => {
      if (readable === undefined && !(x.marked("sent") && ++polls > 10)) return "unknown" as const;
      readable ??= Date.now();
      return P;
    };
    const r = await run(x.child, { pending, healthMs: 30_000, stallMs: 30, graceMs: 500 });
    expect(r.calls).toEqual(["timeout"]);
    expect(r.rolledBackAt - readable!).toBeGreaterThanOrEqual(500);
  });

  it("accepts only a beat or a well-formed stage", () => {
    expect(progressOf({ type: "beat" })).toEqual({});
    for (const stage of START_STAGES) expect(progressOf({ type: "stage", stage })).toEqual({ stage });
    const bad = [
      { type: "other" }, { type: "stage" }, { type: "stage", stage: 1 }, { type: "stage", stage: "Index" },
      { type: "stage", stage: "index\n" }, { type: "stage", stage: "a".repeat(33) }, null, undefined, "beat", ["beat"],
    ];
    for (const m of bad) expect(progressOf(m), JSON.stringify(m)).toBeUndefined();
  });
});

describe("confirmStart", () => {
  function installed() {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    const stamp = buildStamp(join(f.install, "dist"));
    saveUpdateState({ pending: { from: v1, to: v2, phase: "installed", stamp }, needsSupervisor: v2 }, f.file);
    const logs: string[] = [];
    const waits: number[] = [];
    const base = { stamp, log: (m: string) => logs.push(m), dir: f.install, file: f.file, sleep: async (ms: number) => void waits.push(ms) };
    return { f, v1, v2, stamp, logs, waits, base };
  }

  it("asks again until the server answers", async () => {
    const x = installed();
    let n = 0;
    expect(await confirmStart("http://127.0.0.1:1", { ...x.base, fetch: async () => { if (++n < 3) throw new Error("slow"); return true; } })).toBe(true);
    expect(x.waits).toEqual([5_000, 5_000]);
    expect(x.f.state().pending).toBeUndefined();
    expect(x.f.state().needsSupervisor).toBeUndefined();
    expect(x.logs).toEqual(["self-update: the server did not answer; asking again", `self-update: now running ${sha7(x.v2)}`]);
  });

  it("leaves a record alone that changed while it asked", async () => {
    for (const when of ["between two tries", "during the probe"]) {
      const x = installed();
      const other = { from: x.v1, to: x.v2, phase: "installed" as const, stamp: x.stamp + 1 };
      let n = 0;
      const ok = await confirmStart("http://127.0.0.1:1", {
        ...x.base,
        fetch: async () => {
          if (++n === 1) {
            saveUpdateState({ pending: other }, x.f.file);
            return when === "during the probe";
          }
          return true;
        },
      });
      expect(ok, when).toBe(false);
      expect(x.f.state().pending, when).toEqual(other);
    }
  });

  it("never reports success when the record was not written", async () => {
    const x = installed();
    mkdirSync(`${x.f.file}.lock`);
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      writeFileSync(join(`${x.f.file}.lock`, "pid"), String(holder.pid));
      // untilMs 0: one try, which waits for the lock
      expect(await confirmStart("http://127.0.0.1:1", { ...x.base, untilMs: 0, fetch: async () => true })).toBe(false);
      expect(x.f.state().pending).toBeDefined();
      expect(x.logs).toEqual(["self-update: the record could not be written; the start is not confirmed"]);
    } finally {
      holder.kill("SIGKILL");
    }
  });
});

describe("a held lock does not stop going back", () => {
  it("resets the checkout and says that the record could not be written", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    const pending = { from: v1, to: v2, phase: "installed" as const, stamp: 1 };
    saveUpdateState({ pending }, f.file);
    mkdirSync(`${f.file}.lock`);
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const logs: string[] = [];
    try {
      writeFileSync(join(`${f.file}.lock`, "pid"), String(holder.pid));
      expect(await rollBack({ why: "timeout", pending, log: (m) => logs.push(m), dir: f.install, file: f.file, steps: STEPS })).toBe(true);
    } finally {
      holder.kill("SIGKILL");
    }
    expect(f.head()).toBe(v1);
    expect(logs).toContain("the self-update record could not be written");
    expect(f.state().pending).toEqual(pending);
  });
});

/** The new version was installed and did not start: the supervisor puts the old one back. */
async function failStart(f: Fx) {
  const p = f.state().pending!;
  expect(await rollBack({ why: "timeout", pending: p, log: () => {}, dir: f.install, file: f.file, steps: STEPS })).toBe(true);
}

describe("a failed start", () => {
  it("is tried once more, only on a calm machine; the second failure blocks the commit", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2 } = await installV2(f);
    await failStart(f);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "start", startTries: 1, backOk: true });
    expect(f.state().tested?.commit).toBe(v2);

    let calm = false;
    let now = 1_000_000;
    const t = updater(f, { startRetry: true, calm: () => calm, now: () => now });
    const waiting = `An update is waiting (${sha7(v2)}): it did not start in time on a busy machine; it is installed again once the machine is calm.`;
    await t.u.tick(true);
    await t.u.tick(true);
    expect(t.u.view().update).toEqual({ waiting: true, commit: v2, text: waiting });
    expect(t.drained).toBe(0);
    expect(f.head()).toBe(v1);

    // calm at the drain, runs still active, busy when they are done: nothing is installed
    calm = true;
    t.idle = false;
    await t.u.tick(true);
    expect(t.drained).toBe(1);
    calm = false;
    t.idle = true;
    await t.u.tick(true);
    now += 14 * 60_000;
    await t.u.tick(true);
    expect(f.head()).toBe(v1);
    expect(f.state().pending).toBeUndefined();
    expect(t.exits).toEqual([]);
    expect(t.u.view().update?.text).toBe(waiting);

    calm = true;
    await t.u.tick(true);
    expect(f.head()).toBe(v2);
    expect(f.state().pending).toMatchObject({ to: v2, phase: "installed" });
    expect(t.exits).toEqual([RESTART_CODE]);

    await failStart(f);
    expect(f.state().failed).toMatchObject({ startTries: 2 });
    expect(f.state().tested).toBeUndefined();
    const next = updater(f, { startRetry: true });
    await next.u.tick(true);
    // both starts ran out of time: that looks like a busy machine, so the commit is tried again by itself (#1015)
    expect(next.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): it did not start in time and the Foundry went back to ${sha7(v1)}. It looked like a busy machine, so the Foundry tries it again by itself in about 1 hour.`);
    expect(f.state().later).toMatchObject({ commit: v2, rounds: 0 });
    expect(next.drained).toBe(0);
    expect(existsSync(f.stage)).toBe(false);
  });

  it("is final when the second start ended because the server exited", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2 } = await installV2(f);
    await failStart(f);
    const t = updater(f, { startRetry: true, calm: () => true });
    t.idle = false;
    await t.u.tick(true);
    expect(f.state().pending).toBeUndefined();
    t.idle = true;
    await t.u.tick(true);
    expect(f.head()).toBe(v2);
    expect(await rollBack({ why: "exit", pending: f.state().pending!, log: () => {}, dir: f.install, file: f.file, steps: STEPS })).toBe(true);
    expect(f.state().failed).toMatchObject({ startTries: 2 });
    expect(f.state().failed?.load).toBeUndefined();
    expect(f.state().later).toBeUndefined();
    const next = updater(f, { startRetry: true });
    await next.u.tick(true);
    expect(next.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): it did not start healthy twice and the Foundry went back to ${sha7(v1)}. The Foundry waits for a newer commit on main. "scf update retry" tries it again.`);
  });

  it("gives the drain up when the machine stays busy for 15 minutes with no active run", async () => {
    const f = fixture();
    const v1 = f.head();
    await installV2(f);
    await failStart(f);
    let calm = true;
    let now = 1_000_000;
    const t = updater(f, { startRetry: true, calm: () => calm, now: () => now });
    t.idle = false;
    await t.u.tick(true);
    calm = false;
    t.idle = true;
    await t.u.tick(true);
    now += 15 * 60_000 - 1;
    await t.u.tick(true);
    expect(t.exits).toEqual([]);
    now += 1;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.head()).toBe(v1);
    expect(f.state().pending).toBeUndefined();
  });

  it("is not forgotten when the commit is built and tested again, also after a failed test run", async () => {
    const f = fixture();
    // the tests fail while the file break-test is there
    const flag = join(f.root, "break-test");
    const { v2 } = await installV2(f, { "app.txt": "v2\n", "test.sh": `[ -e '${flag}' ] && exit 1\nexit 0\n` });
    await failStart(f);
    // an old record: no count, and the build is not kept
    const s = f.state();
    delete s.failed!.startTries;
    delete s.tested;
    saveUpdateState(s, f.file);

    writeFileSync(flag, "");
    let now = 1_000_000;
    const t = updater(f, { startRetry: true, now: () => now, retryWaitMs: 1000 });
    await t.u.tick(true);
    expect(f.state().retry?.commit).toBe(v2);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "start" });

    rmSync(flag);
    now += 2000;
    t.idle = false;
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "start" });

    t.idle = true;
    await t.u.tick(true);
    await failStart(f);
    expect(f.state().failed).toMatchObject({ startTries: 2 });
  });

  it("is final under a supervisor that cannot guard a second start, also after scf update retry", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2 } = await installV2(f);
    await failStart(f);
    const blocked = updater(f);
    await blocked.u.tick(true);
    expect(blocked.u.view().update?.text).toContain("Stop and start the Foundry once");
    expect(blocked.drained).toBe(0);

    const out: string[] = [];
    expect(updateCommand(["retry"], { file: f.file }, (l) => out.push(l))).toBe(0);
    const old = updater(f);
    await old.u.tick(true);
    expect(old.u.view().update).toEqual({ waiting: true, commit: v2, text: `An update is waiting (${sha7(v2)}): stop and start the Foundry once, so that it can try this update again.` });
    expect(old.drained).toBe(0);
    expect(f.state().pending).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(f.head()).toBe(v1);
    expect(existsSync(f.stage)).toBe(false);

    const fresh = updater(f, { startRetry: true });
    fresh.idle = false;
    await fresh.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(fresh.drained).toBe(1);
  });
});

describe("the record", () => {
  it("is not written when the change says so", () => {
    const f = fixture();
    saveUpdateState({}, f.file);
    const before = readFileSync(f.file, "utf8");
    expect(updateState((s: UpdateState) => { s.needsSupervisor = "a".repeat(40); return false; }, f.file)).toBe(false);
    expect(readFileSync(f.file, "utf8")).toBe(before);
    expect(existsSync(`${f.file}.lock`)).toBe(false);
  });

  it("gets the load from the start guard", () => {
    const load = () => 2;
    expect(startGuard(() => {}, { load, loadStepMs: 1, maxHealthMs: 2, stallMs: 3 })).toMatchObject({ load, loadStepMs: 1, maxHealthMs: 2, stallMs: 3 });
  });
});
