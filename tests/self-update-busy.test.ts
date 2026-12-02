import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPDATE_LOOK_MS, type SelfUpdater } from "../src/self-update.js";
import { saveUpdateState } from "../src/self-update-state.js";
import { RESTART_CODE } from "../src/supervise.js";
import { waitForFile } from "./helpers/gate-wait.js";
import { fixture, git, removeFixtures, sha7, updater, V1, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(20);
  if (!cond()) throw new Error("timed out");
}

/** Rounds that may still be held when an assertion fails: they are let go and stopped before the folders go. */
const held: { u: SelfUpdater; round: Promise<void>; release?: () => void }[] = [];
afterEach(async () => {
  for (const h of held.splice(0)) {
    h.release?.();
    h.u.stop();
    await h.round;
  }
  removeFixtures();
});

const MIN = 60_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const building = (logs: string[]) => logs.filter((l) => l.includes("building and testing"));
const slotWaits = (dir: string) => existsSync(dir) && readdirSync(dir, { recursive: true }).some((n) => String(n).endsWith(".wait"));

/** The files of the marker pair, outside the worktree, and the shell text of a step that waits there until `go` exists. */
function hold(f: Fx) {
  const started = join(f.root, "started");
  const go = join(f.root, "go");
  const sh = `touch "${started}"\n${waitForFile(f.root, "go")}\n`;
  return { started, go, sh, release: () => writeFileSync(go, "") };
}

/** A new updater, as after a restart, builds and tests `commit` to a pass. Returns its "building and testing" lines. */
async function passes(f: Fx, commit: string, now?: () => number) {
  const t = updater(f, now ? { now } : {});
  await t.u.tick(true);
  expect(f.state().tested?.commit).toBe(commit);
  expect(f.state().retry).toBeUndefined();
  expect(f.state().failed).toBeUndefined();
  expect(existsSync(f.stage)).toBe(false);
  return building(t.logs);
}

describe("self-update: busy is the install only", () => {
  it("is not busy while it builds and tests", async () => {
    const f = fixture();
    const h = hold(f);
    const v2 = f.publish({ "test.sh": h.sh });
    let calls = 0;
    const t = updater(f, { busyChanged: () => { calls++; } });
    const round = t.u.tick(true);
    held.push({ u: t.u, round });
    await until(() => existsSync(h.started));
    expect(t.u.busy()).toBe(false);
    expect(calls).toBe(0);
    expect(existsSync(f.stage)).toBe(true);
    h.release();
    await round;
    expect(f.state().tested?.commit).toBe(v2);
    expect(calls).toBe(0);
    expect(t.drained).toBe(1);
  });

  it("says busy before the first step of the install and again when it ends; a hook that throws stops nothing", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });
    const seen: [boolean, string][] = [];
    const t = updater(f, {
      busyChanged: () => {
        seen.push([t.u.busy(), f.head()]);
        throw new Error("hook");
      },
    });
    await t.u.tick(true);
    expect(seen).toEqual([]);
    await t.u.tick(true);
    expect(seen).toEqual([[true, v1], [false, v2]]);
    expect(t.exits).toEqual([RESTART_CODE]);
  });
});

describe("self-update: a restart cuts off the build or the tests", () => {
  for (const step of ["build", "test"] as const) {
    it(`does not count try 1 when it is stopped in the ${step} step`, async () => {
      const f = fixture();
      const h = hold(f);
      // the step waits only while `go` is missing
      const v2 = f.publish({ [`${step}.sh`]: `${h.sh}${V1[`${step}.sh`]}`, "app.txt": "v2\n" });
      const t = updater(f);
      const round = t.u.tick(true);
      held.push({ u: t.u, round });
      await until(() => existsSync(h.started));
      t.u.stop();
      await round;
      expect(f.state().retry).toBeUndefined();
      expect(f.state().failed).toBeUndefined();
      expect(f.state().tested).toBeUndefined();
      expect(t.drained).toBe(0);
      expect(t.logs.join("\n")).not.toContain("failed at");

      h.release();
      expect(await passes(f, v2)).toEqual([`self-update: building and testing ${sha7(v2)}`]);
    });
  }

  it("does not count try 1 when it is stopped while it waits for a test slot", async () => {
    const f = fixture();
    const ran = join(f.root, "ran");
    const v2 = f.publish({ "test.sh": `touch "${ran}"\nexit 0\n` });
    const slots = join(f.root, "data", "test-slots");
    const mine = [join(slots, "slot-1"), join(slots, "slot-2")];
    for (const dir of mine) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pid"), String(process.pid));
    }
    const t = updater(f, { slot: { waitSec: 60, pollMs: 50 } });
    const round = t.u.tick(true);
    held.push({ u: t.u, round });
    await until(() => slotWaits(join(f.root, "data", "test-slot-waits")));
    expect(t.u.busy()).toBe(false);
    t.u.stop();
    await round;
    expect(f.state().retry).toBeUndefined();
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(existsSync(ran)).toBe(false);
    for (const dir of mine) expect(existsSync(dir)).toBe(true);

    for (const dir of mine) rmSync(dir, { recursive: true, force: true });
    expect(await passes(f, v2)).toEqual([`self-update: building and testing ${sha7(v2)}`]);
  });

  it("runs try 2 again, with no new wait, when it was stopped", async () => {
    const f = fixture();
    const h = hold(f);
    const v2 = f.publish({ "test.sh": h.sh });
    const retry = { commit: v2, tries: 1, at: new Date(start).toISOString() };
    saveUpdateState({ retry }, f.file);
    const now = () => start + 25 * MIN;
    const t = updater(f, { now });
    const round = t.u.tick(true);
    held.push({ u: t.u, round });
    await until(() => existsSync(h.started));
    t.u.stop();
    await round;
    expect(f.state().retry).toEqual(retry);
    expect(f.state().failed).toBeUndefined();

    h.release();
    expect(await passes(f, v2, now)).toEqual([`self-update: building and testing ${sha7(v2)} (try 2 of 3)`]);
  });

  it("records nothing when git worktree add fails after the stop", async () => {
    const f = fixture();
    const h = hold(f);
    const v2 = f.publish({ "app.txt": "v2\n" });
    const retry = { commit: v2, tries: 1, at: new Date(start).toISOString() };
    saveUpdateState({ retry }, f.file);
    // stop() does not kill git: the hook holds "worktree add" and then makes it fail
    git(f.install, "config", "core.hooksPath", ".git/hooks");
    mkdirSync(join(f.install, ".git", "hooks"), { recursive: true });
    const hook = join(f.install, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\n${h.sh}exit 1\n`);
    chmodSync(hook, 0o755);
    const t = updater(f, { now: () => start + 25 * MIN });
    const round = t.u.tick(true);
    held.push({ u: t.u, round, release: h.release });
    await until(() => existsSync(h.started));
    t.u.stop();
    h.release();
    await round;
    expect(f.state().retry).toEqual(retry);
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(t.logs.join("\n")).not.toContain("failed at");
  });
});

describe("self-update: after a health restart is asked for", () => {
  it("builds nothing new and says that it comes after the restart", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    const t = updater(f);
    t.u.restartDue("memory");
    expect(t.u.holdsRestart()).toBeUndefined();
    await t.u.tick(true);
    expect(building(t.logs)).toEqual([]);
    expect(t.u.view().update).toEqual({ waiting: true, commit: v2, text: `An update is waiting (${sha7(v2)}): a restart at a safe moment waits; it is built and tested after that restart.` });
    expect(f.state().tested).toBeUndefined();
    expect(f.state().retry).toBeUndefined();
    expect(t.drained).toBe(0);
  });

  it("holds the restart while it builds and tests, and not after that", async () => {
    const f = fixture();
    const h = hold(f);
    const v2 = f.publish({ "test.sh": h.sh });
    const t = updater(f);
    const round = t.u.tick(true);
    held.push({ u: t.u, round, release: h.release });
    await until(() => existsSync(h.started));
    expect(t.u.holdsRestart()).toBe(`${sha7(v2)} is being built and tested`);
    h.release();
    await round;
    expect(t.u.holdsRestart()).toBeUndefined();
  });

  it("holds for a saved tested commit until it was looked at, and no longer than the limit", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    saveUpdateState({ tested: { commit: v2, at: new Date(start).toISOString() } }, f.file);
    let now = start;
    const slow = updater(f, { now: () => now });
    slow.u.restartDue("memory");
    expect(slow.u.holdsRestart()).toBe(`${sha7(v2)} is tested and is looked at again before the restart`);
    now += UPDATE_LOOK_MS;
    expect(slow.u.holdsRestart()).toBeUndefined();

    const failing = updater(f, { originRepo: () => undefined });
    failing.u.restartDue("memory");
    expect(failing.u.holdsRestart()).toBeDefined();
    await failing.u.tick();
    expect(failing.u.holdsRestart()).toBeUndefined();
    expect(failing.drained).toBe(0);
  });

  it("looks at nothing with no tested commit, with an install that is pending or when it is switched off", () => {
    const f = fixture();
    const commit = f.head();
    const tested = { commit, at: new Date(start).toISOString() };
    const asked = (over: Parameters<typeof updater>[1] = {}) => {
      const t = updater(f, over);
      t.u.restartDue("memory");
      return t.u.holdsRestart();
    };
    expect(asked()).toBeUndefined();
    saveUpdateState({ tested, pending: { from: commit, to: commit, phase: "installed" } }, f.file);
    expect(asked()).toBeUndefined();
    saveUpdateState({ tested }, f.file);
    expect(asked({ config: () => ({ enabled: false, repo: "acme/foundry" }) })).toBeUndefined();
    expect(asked()).toBeDefined();
  });
});
