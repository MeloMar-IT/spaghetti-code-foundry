// The lock's holder file, the process groups and the holder check of tools/repo-mirror (#1448). Called in process with a fake
// `process.kill` and fake timers: no process is started, no real time is waited. The real process-group behaviour is covered by
// the spawned-tool cases in tests/repo-mirror.test.ts.
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endGroups, holderFile, stateOf, writeHolder } from "../tools/repo-mirror-lock.mjs";

// The fake system: process groups that are alive (and whether they ignore SIGTERM or SIGKILL), pids that are gone.
const groups = new Map<number, { ignoresTerm: boolean; ignoresKill: boolean }>();
const deadPids = new Set<number>();
const sent: string[] = [];

const esrch = () => Object.assign(new Error("ESRCH"), { code: "ESRCH" });

function fakeKill(target: number, signal: string | number = 0): true {
  const name = String(signal);
  if (target < 0) {
    const g = groups.get(-target);
    if (!g) throw esrch();
    if (name === "0") return true;
    sent.push(`${-target}:${name}`);
    if (name === "SIGTERM" && g.ignoresTerm) return true;
    if (name === "SIGKILL" && g.ignoresKill) return true;
    groups.delete(-target);
    return true;
  }
  // only this test process answers for itself; every other pid is gone
  if (target === process.pid && name === "0") return true;
  throw esrch();
}

beforeEach(() => {
  vi.spyOn(process, "kill").mockImplementation(fakeKill);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  groups.clear();
  deadPids.clear();
  sent.splice(0);
});

describe("endGroups", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("ends a group that stops on SIGTERM, and sends no SIGKILL", async () => {
    groups.set(100, { ignoresTerm: false, ignoresKill: false });
    const done = endGroups([100], 10, 5000, 5000);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["100:SIGTERM"]);
    expect(groups.has(100)).toBe(false);
  });

  it("sends SIGKILL to a group that ignores SIGTERM, and waits for it to go", async () => {
    groups.set(200, { ignoresTerm: true, ignoresKill: false });
    const done = endGroups([200], 10, 300, 5000);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["200:SIGTERM", "200:SIGKILL"]);
    expect(groups.has(200)).toBe(false);
  });

  it("returns false when a group survives SIGKILL too, so the lock is not taken over", async () => {
    groups.set(300, { ignoresTerm: true, ignoresKill: true });
    const done = endGroups([300], 10, 300, 300);
    await vi.runAllTimersAsync();
    expect(await done).toBe(false);
    expect(sent).toEqual(["300:SIGTERM", "300:SIGKILL"]);
    expect(groups.has(300)).toBe(true);
  });

  it("sends nothing for a group that is already gone, or for no groups", async () => {
    const done = endGroups([400, 401], 10, 300, 300);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(await endGroups([], 10, 300, 300)).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("stateOf, writeHolder, holderFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mirror-lock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("says live for a holder that runs", () => {
    writeHolder(dir, { pid: process.pid, groups: [] });
    expect(stateOf(dir)).toEqual({ state: "live" });
  });

  it("says dead with the valid groups for a holder that is gone, and no groups for a holder from before the boot", () => {
    deadPids.add(4243);
    writeHolder(dir, { pid: 4243, groups: [123, -1, "x", 1.5] });
    expect(stateOf(dir)).toEqual({ state: "dead", groups: [123] });
    utimesSync(join(dir, "holder"), new Date(0), new Date(0));
    expect(stateOf(dir)).toEqual({ state: "dead", groups: [] });
  });

  it("says free for a released lock", () => {
    writeHolder(dir, { pid: null, groups: [] });
    expect(stateOf(dir)).toEqual({ state: "free" });
  });

  it("gives a folder without a holder file 30 s before it is free", () => {
    expect(stateOf(dir)).toEqual({ state: "live" });
    utimesSync(dir, new Date(0), new Date(0));
    expect(stateOf(dir)).toEqual({ state: "free" });
  });

  it("writes the holder file whole and leaves no temporary file; a missing or broken file reads as undefined", () => {
    expect(holderFile(dir)).toBeUndefined();
    writeHolder(dir, { pid: 7, groups: [8] });
    expect(holderFile(dir)).toEqual({ pid: 7, groups: [8] });
    expect(readdirSync(dir)).toEqual(["holder"]);
    writeFileSync(join(dir, "holder"), "{ not json");
    expect(holderFile(dir)).toBeUndefined();
  });
});
