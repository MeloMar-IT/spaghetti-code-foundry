import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootTime, DRIVER_LOCK_FILE, RUN_HELD_PREFIX, RunHeldError, runDriverHolder, takeRunDriver } from "../src/engine/run-driver.js";

const DEAD = 999999;
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "driver-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = () => join(dir, DRIVER_LOCK_FILE);
const read = () => JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
const write = (o: Record<string, unknown> = {}) =>
  writeFileSync(file(), JSON.stringify({ version: 1, pid: process.ppid, host: hostname(), startedAt: new Date().toISOString(), token: "other", ...o }));
const runJson = (o: Record<string, unknown>) => writeFileSync(join(dir, "run.json"), JSON.stringify(o));
const refusal = (): string => {
  try {
    takeRunDriver(dir).release();
  } catch (e) {
    expect(e).toBeInstanceOf(RunHeldError);
    return (e as Error).message;
  }
  return "";
};

describe("the driver lock", () => {
  it("holds the pid, the host, the start time and a token, for the owner only, and leaves no other file", () => {
    const d = takeRunDriver(dir);
    expect(read()).toMatchObject({ version: 1, pid: process.pid, host: hostname(), token: d.token });
    expect(Date.parse(String(read().startedAt))).toBeGreaterThan(Date.now() - 10_000);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([DRIVER_LOCK_FILE]);
    expect(d.tookOver).toBeUndefined();
    expect(d.lost()).toBe(false);
    d.release();
    expect(readdirSync(dir)).toEqual([]);
    expect(d.lost()).toBe(false);
  });

  it("refuses a second driver, also in the same process, naming the pid and the time", () => {
    const d = takeRunDriver(dir);
    expect(refusal()).toBe(`${RUN_HELD_PREFIX} (process ${process.pid}, since ${read().startedAt})`);
    expect(runDriverHolder(dir)).toMatchObject({ pid: process.pid });
    d.release();
    expect(refusal()).toBe("");
  });

  it("holds for another live process of this host, and changes nothing", () => {
    write();
    const before = readFileSync(file(), "utf8");
    expect(refusal()).toContain(`process ${process.ppid}, since `);
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  it("always holds for another host, and names it", () => {
    write({ pid: DEAD, host: "other-box", startedAt: "2020-01-01T00:00:00.000Z" });
    expect(refusal()).toBe(`${RUN_HELD_PREFIX} (process ${DEAD} on other-box, since 2020-01-01T00:00:00.000Z)`);
  });

  it.each([
    ["a dead pid", () => ({ pid: DEAD })],
    ["a lock from before the last boot", () => ({ startedAt: new Date(bootTime() - 3_600_000).toISOString() })],
    ["this process's pid on a lock older than this process", () => ({ pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000 - 60_000).toISOString() })],
  ])("takes over %s", (_name, over) => {
    const o = over();
    write(o);
    expect(runDriverHolder(dir)).toBeUndefined();
    const d = takeRunDriver(dir);
    expect(d.tookOver).toMatchObject({ pid: "pid" in o ? o.pid : process.ppid });
    expect(read().token).toBe(d.token);
    d.release();
  });

  it("counts its own pid as gone only when told so", () => {
    write({ pid: process.pid });
    expect(runDriverHolder(dir)).toBeDefined();
    expect(runDriverHolder(dir, { ownPidDead: true })).toBeUndefined();
  });

  it.each([
    ["garbage", () => writeFileSync(file(), "{ nope")],
    ["a lock without a token", () => write({ token: "" })],
    ["a link", () => (writeFileSync(join(dir, "elsewhere"), "{}"), symlinkSync(join(dir, "elsewhere"), file()))],
    ["a folder", () => mkdirSync(file())],
    ["a file that cannot be read", () => (write({ pid: DEAD }), chmodSync(file(), 0o000))],
  ])("never takes over %s: nothing says its driver is gone", (name, make) => {
    // root reads every file
    if (name === "a file that cannot be read" && process.getuid?.() === 0) return;
    make();
    expect(refusal()).toContain(`remove ${DRIVER_LOCK_FILE} from the run folder`);
    expect(refusal().startsWith(RUN_HELD_PREFIX)).toBe(true);
    // also not for this process: damage does not let a second driver in
    expect(runDriverHolder(dir, { ownPidDead: true })).toMatchObject({ unreadable: true });
  });

  it("counts a running run.json of an older driver with another live pid, written after boot", () => {
    runJson({ status: "running", pid: process.ppid });
    expect(refusal()).toContain(`process ${process.ppid}, since `);
    // also next to a lock that is left over
    write({ pid: DEAD });
    expect(refusal()).toContain(`process ${process.ppid}`);
    rmSync(file());
    const old = new Date(bootTime() - 3_600_000);
    utimesSync(join(dir, "run.json"), old, old);
    expect(runDriverHolder(dir)).toBeUndefined();
  });

  it.each([
    ["running with a dead pid", { status: "running", pid: DEAD }],
    ["running with this process's pid", { status: "running", pid: process.pid }],
    ["stopped with a live pid", { status: "stopped", pid: process.ppid }],
  ])("is free for a run.json that is %s", (_name, run) => {
    runJson(run);
    expect(refusal()).toBe("");
  });

  it("is lost once the lock holds another token or is gone, stays lost, and release leaves the other lock", () => {
    const d = takeRunDriver(dir);
    write();
    expect(d.lost()).toBe(true);
    d.release();
    expect(read().token).toBe("other");
    rmSync(file());
    expect(d.lost()).toBe(true);

    const gone = takeRunDriver(dir);
    rmSync(file());
    expect(gone.lost()).toBe(true);
  });

  it("is not lost by a damaged file, which keeps every other driver out too", () => {
    const d = takeRunDriver(dir);
    writeFileSync(file(), "{ nope");
    expect(d.lost()).toBe(false);
    expect(refusal()).toContain(RUN_HELD_PREFIX);
  });
});
