// The lock's holder file, the process groups and the holder check of tools/repo-mirror (#1448). Called in process with a fake
// `process.kill` and fake timers: no process is started, no real time is waited. The real process-group behaviour is covered by
// the spawned-tool cases in tests/repo-mirror.test.ts. Only the processStart case runs `ps`.
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { START_RE, endGroups, groupVerdict, holderFile, parseStart, processStart, stateOf, writeHolder } from "../tools/repo-mirror-lock.mjs";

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

const S = "Sun Dec 13 12:33:55 2026";
const OLD = "Thu Jan 1 00:00:00 1970";
const T = Date.UTC(2026, 11, 13, 12, 33, 55);
type Starts = Record<string, string | null>;
const dead = (g: number[], starts: Starts = Object.fromEntries(g.map((x) => [x, S]))) => ({ groups: g, starts, holderMs: undefined as number | undefined });
/** A holder of the old format: no `starts` at all. */
const legacy = (g: number[], holderMs: number) => ({ groups: g, starts: undefined, holderMs });

describe("groupVerdict", () => {
  it.each([
    ["gone", { alive: false, leaderStart: undefined, recorded: S }, "gone"],
    ["no leader start", { alive: true, leaderStart: undefined, recorded: S }, "unknown"],
    ["recorded null", { alive: true, leaderStart: S, recorded: null }, "unknown"],
    ["same start", { alive: true, leaderStart: S, recorded: S }, "ours"],
    ["other start", { alive: true, leaderStart: S, recorded: OLD }, "other"],
    ["old format, earlier second", { alive: true, leaderStart: S, recorded: undefined, holderMs: T + 5000 }, "ours"],
    ["old format, same second", { alive: true, leaderStart: S, recorded: undefined, holderMs: T + 500 }, "unknown"],
    ["old format, later", { alive: true, leaderStart: S, recorded: undefined, holderMs: T - 5000 }, "other"],
    ["old format, unparsable", { alive: true, leaderStart: "garbage", recorded: undefined, holderMs: T }, "unknown"],
  ])("%s", (_n, input, want) => {
    expect(groupVerdict(input as Parameters<typeof groupVerdict>[0])).toBe(want);
  });
});

describe("parseStart, processStart", () => {
  it("parses a start time as UTC", () => {
    expect(parseStart(S)).toBe(T);
    expect(parseStart(OLD)).toBe(0);
    expect(parseStart("garbage")).toBeUndefined();
  });

  it("reads the start of a running process with ps, and undefined for a gone one", () => {
    const own = processStart(process.pid);
    expect(own).toMatch(START_RE);
    expect(parseStart(own!)!).toBeLessThanOrEqual(Date.now());
    expect(processStart(spawnSync("true").pid)).toBeUndefined();
  });
});

describe("endGroups", () => {
  let leader: string | undefined;
  const startOf = () => leader;
  beforeEach(() => {
    vi.useFakeTimers();
    leader = S;
  });

  it("sends nothing to a group whose leader started at another time (a reused number)", async () => {
    groups.set(500, { ignoresTerm: false, ignoresKill: false });
    leader = OLD;
    expect(await endGroups(dead([500]), 10, 300, 300, startOf)).toBe(true);
    expect(sent).toEqual([]);
    expect(groups.has(500)).toBe(true);
  });

  it("sends nothing and returns false for a group whose leader cannot be read, or whose recorded start is null", async () => {
    groups.set(600, { ignoresTerm: false, ignoresKill: false });
    leader = undefined;
    expect(await endGroups(dead([600]), 10, 300, 300, startOf)).toBe(false);
    leader = S;
    expect(await endGroups(dead([600], { 600: null }), 10, 300, 300, startOf)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("checks an old-format holder against the second the file was written", async () => {
    groups.set(700, { ignoresTerm: false, ignoresKill: false });
    expect(await endGroups(legacy([700], T - 5000), 10, 300, 300, startOf)).toBe(true); // started later: reused
    expect(await endGroups(legacy([700], T + 400), 10, 300, 300, startOf)).toBe(false); // same second: unknown
    expect(sent).toEqual([]);
    const done = endGroups(legacy([700], T + 5000), 10, 300, 300, startOf); // started earlier: ours
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["700:SIGTERM"]);
  });

  it("sends no SIGKILL when the leader's start changes during the wait", async () => {
    groups.set(800, { ignoresTerm: true, ignoresKill: false });
    const done = endGroups(dead([800]), 10, 300, 300, startOf);
    await vi.advanceTimersByTimeAsync(50);
    leader = OLD;
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["800:SIGTERM"]);
  });

  it("still sends SIGKILL when the leader exits on SIGTERM and a child that ignores it keeps the group alive", async () => {
    groups.set(1000, { ignoresTerm: true, ignoresKill: false });
    const done = endGroups(dead([1000]), 10, 300, 300, startOf);
    await vi.advanceTimersByTimeAsync(50);
    leader = undefined; // the leader is gone, its child is not
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["1000:SIGTERM", "1000:SIGKILL"]);
    expect(groups.has(1000)).toBe(false);
  });

  it("signals only the own group of a list with a reused one", async () => {
    groups.set(900, { ignoresTerm: false, ignoresKill: false });
    groups.set(901, { ignoresTerm: false, ignoresKill: false });
    const done = endGroups(dead([900, 901]), 10, 300, 300, (g) => (g === 900 ? OLD : S));
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["901:SIGTERM"]);
  });

  it("ends a group that stops on SIGTERM, and sends no SIGKILL", async () => {
    groups.set(100, { ignoresTerm: false, ignoresKill: false });
    const done = endGroups(dead([100]), 10, 5000, 5000, startOf);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["100:SIGTERM"]);
    expect(groups.has(100)).toBe(false);
  });

  it("sends SIGKILL to a group that ignores SIGTERM, and waits for it to go", async () => {
    groups.set(200, { ignoresTerm: true, ignoresKill: false });
    const done = endGroups(dead([200]), 10, 300, 5000, startOf);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(sent).toEqual(["200:SIGTERM", "200:SIGKILL"]);
    expect(groups.has(200)).toBe(false);
  });

  it("returns false when a group survives SIGKILL too, so the lock is not taken over", async () => {
    groups.set(300, { ignoresTerm: true, ignoresKill: true });
    const done = endGroups(dead([300]), 10, 300, 300, startOf);
    await vi.runAllTimersAsync();
    expect(await done).toBe(false);
    expect(sent).toEqual(["300:SIGTERM", "300:SIGKILL"]);
    expect(groups.has(300)).toBe(true);
  });

  it("sends nothing for a group that is already gone, or for no groups", async () => {
    const done = endGroups(dead([400, 401]), 10, 300, 300, startOf);
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(await endGroups(dead([]), 10, 300, 300, startOf)).toBe(true);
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
    const old = stateOf(dir);
    expect(old).toMatchObject({ state: "dead", groups: [123], starts: undefined });
    expect(old.holderMs).toBeGreaterThan(0);
    utimesSync(join(dir, "holder"), new Date(0), new Date(0));
    expect(stateOf(dir)).toMatchObject({ state: "dead", groups: [] });
  });

  it("keeps the valid start times of the kept groups, null for a bad one, and drops those of dropped groups", () => {
    writeHolder(dir, { pid: 4243, groups: [123, 124], starts: { "123": S, "124": "bad", "125": S } });
    const got = stateOf(dir);
    expect(got).toMatchObject({ state: "dead", groups: [123, 124], starts: { "123": S, "124": null } });
    expect(Object.keys(got.starts as object)).toEqual(["123", "124"]);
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
