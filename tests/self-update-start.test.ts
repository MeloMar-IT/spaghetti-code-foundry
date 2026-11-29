import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateCommand } from "../src/self-update-cli.js";
import { confirmStart, rollBack, saveUpdateState, startGuard, updateState, type UpdateState } from "../src/self-update-state.js";
import { buildStamp, healthWaitMs, RESTART_CODE, supervise, type StartGuard } from "../src/supervise.js";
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
    expect(next.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): it did not start healthy twice and the Foundry went back to ${sha7(v1)}. The Foundry waits for a newer commit on main. "scf update retry" tries it again.`);
    expect(next.drained).toBe(0);
    expect(existsSync(f.stage)).toBe(false);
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
    expect(startGuard(() => {}, { load, loadStepMs: 1, maxHealthMs: 2 })).toMatchObject({ load, loadStepMs: 1, maxHealthMs: 2 });
  });
});
