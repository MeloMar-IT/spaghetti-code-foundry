// Recovery of an unfinished Copilot token change when auth.lock is held at start (#1685).
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CopilotPendingOutcome } from "../src/auth/copilot-token.js";
import { startCopilotTokenRecovery } from "../src/auth/copilot-token-recovery.js";
import { copilotPurgeKeeperLocked, copilotTokenPendingPath, pendingRef } from "../src/auth/copilot-token-pending.js";
import { auditSweeper, purgeAudit } from "../src/auth/audit.js";
import { withAuthLock } from "../src/auth/store.js";

let dir: string;
let home: string;
let savedHome: string | undefined;
let child: ChildProcess | undefined;
let stops: (() => void)[] = [];

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "copilot-recovery-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  for (const s of stops) s();
  stops = [];
  vi.useRealTimers();
  if (child && child.exitCode === null) child.kill("SIGKILL");
  child = undefined;
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const auditFile = () => join(home, "audit.jsonl");
const auditLines = () => (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8").split("\n").filter(Boolean) : []);
const lockDir = () => join(home, "auth.lock");

function plant(id = randomUUID(), time = new Date().toISOString()): string {
  writeFileSync(copilotTokenPendingPath(), JSON.stringify({ version: 1, id, action: "copilot-token-set", by: "cli", time }));
  return pendingRef(id);
}
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
const copilotLine = (time: string, id: string, result: "ok" | "failed" = "ok", action = "copilot-token-set") =>
  JSON.stringify({ time, by: "cli", action, result, target: "copilot", detail: pendingRef(id) });
const otherLine = (time: string) => JSON.stringify({ time, by: "cli", action: "run-start", result: "ok", target: "run-1" });
const seedAudit = (lines: string[]) => writeFileSync(auditFile(), lines.map((l) => `${l}\n`).join(""));
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "11111111-2222-4222-8222-222222222222";
/** A lock of another live process (the parent of this one). */
function holdLock(): void {
  mkdirSync(lockDir());
  writeFileSync(join(lockDir(), "pid"), String(process.ppid));
}
const releaseLock = () => rmSync(lockDir(), { recursive: true, force: true });

function start(o?: Parameters<typeof startCopilotTokenRecovery>[0]) {
  const log: string[] = [];
  const outcomes: CopilotPendingOutcome[] = [];
  const stop = startCopilotTokenRecovery({ log: (m) => log.push(m), onAttempt: (x) => outcomes.push(x), ...o });
  stops.push(stop);
  return { log, outcomes, stop };
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

describe("copilot token recovery", () => {
  it("does nothing without a record", () => {
    fakeTimers();
    const r = start();
    expect(r.outcomes).toEqual(["done"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(r.log).toEqual([]);
  });

  it("settles at once when the lock is free", () => {
    fakeTimers();
    const ref = plant();
    const r = start();
    expect(r.log).toEqual(["audit: the outcome of an unfinished Copilot token change was written"]);
    expect(auditLines()).toHaveLength(1);
    expect(auditLines()[0]).toContain(ref);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a fixed number of times, then periodically, until the lock is free", () => {
    fakeTimers();
    holdLock();
    const ref = plant();
    const r = start({ retryMs: [10, 20, 30], everyMs: 100, waitMs: 0 });
    expect(r.outcomes).toEqual(["locked"]);
    for (const [ms, count] of [[10, 2], [20, 3], [30, 4], [100, 5], [100, 6]] as const) {
      vi.advanceTimersByTime(ms);
      expect(r.outcomes).toHaveLength(count);
    }
    expect(new Set(r.outcomes)).toEqual(new Set(["locked"]));
    expect(r.log.filter((m) => m.includes("waits for auth.lock"))).toHaveLength(1);
    expect(r.log.filter((m) => m.includes("every few minutes"))).toHaveLength(1);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    expect(auditLines()).toEqual([]);
    releaseLock();
    vi.advanceTimersByTime(100);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()).toHaveLength(1);
    expect(auditLines()[0]).toContain(ref);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when another process removed the record", () => {
    fakeTimers();
    holdLock();
    plant();
    const r = start({ retryMs: [10], everyMs: 100, waitMs: 0 });
    rmSync(copilotTokenPendingPath());
    releaseLock();
    vi.advanceTimersByTime(10);
    expect(r.outcomes.at(-1)).toBe("done");
    expect(auditLines()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries an unreadable record once it can be read, logging the error once", () => {
    fakeTimers();
    // a dangling link: the record may exist but cannot be read
    symlinkSync(join(dir, "nowhere"), copilotTokenPendingPath());
    const r = start({ retryMs: [10, 10, 10], everyMs: 10, waitMs: 0 });
    vi.advanceTimersByTime(30);
    expect(r.outcomes).toEqual(["failed", "failed", "failed", "failed"]);
    expect(r.log.filter((m) => m.includes("could not be resolved"))).toHaveLength(1);
    expect(r.log.join("\n")).not.toContain(dir);
    rmSync(copilotTokenPendingPath());
    const ref = plant();
    vi.advanceTimersByTime(10);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()[0]).toContain(ref);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a broken record once and keeps it", () => {
    fakeTimers();
    writeFileSync(copilotTokenPendingPath(), "{ not json");
    const r = start({ retryMs: [10], everyMs: 10, waitMs: 0 });
    vi.advanceTimersByTime(40);
    expect(r.outcomes.length).toBeGreaterThan(2);
    expect(new Set(r.outcomes)).toEqual(new Set(["failed"]));
    expect(r.log.filter((m) => m.includes("could not be resolved"))).toHaveLength(1);
    expect(readFileSync(copilotTokenPendingPath(), "utf8")).toBe("{ not json");
  });

  it("skips attempts while off() is true and keeps the timer", () => {
    fakeTimers();
    holdLock();
    plant();
    let off = true;
    const r = start({ retryMs: [10], everyMs: 10, waitMs: 0, off: () => off });
    vi.advanceTimersByTime(30);
    expect(r.outcomes).toEqual(["locked"]);
    expect(vi.getTimerCount()).toBe(1);
    off = false;
    releaseLock();
    vi.advanceTimersByTime(10);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()).toHaveLength(1);
  });

  it("stop() leaves no timer and no further attempt", () => {
    fakeTimers();
    holdLock();
    plant();
    const r = start({ retryMs: [10], everyMs: 10, waitMs: 0 });
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(r.outcomes).toEqual(["locked"]);
  });

  it("a real process holds and releases the lock", async () => {
    const script = [
      "const fs=require('fs'),p=require('path');",
      "const d=p.join(process.argv[1],'auth.lock');",
      "fs.mkdirSync(d);fs.writeFileSync(p.join(d,'pid'),String(process.pid));",
      "console.log('held');",
      "process.stdin.once('data',()=>{fs.rmSync(d,{recursive:true,force:true});process.exit(0);});",
    ].join("");
    child = spawn(process.execPath, ["-e", script, home], { stdio: ["pipe", "pipe", "ignore"] });
    const c = child;
    await new Promise<void>((resolve, reject) => {
      c.once("error", reject);
      c.stdout?.on("data", (b: Buffer) => {
        if (b.toString().includes("held")) resolve();
      });
    });
    const ref = plant();
    const r = start({ retryMs: [20, 20, 20], everyMs: 50, waitMs: 10 });
    await vi.waitFor(() => expect(r.outcomes.filter((x) => x === "locked").length).toBeGreaterThanOrEqual(5), { timeout: 10_000 });
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    expect(auditLines()).toEqual([]);
    const closed = new Promise<void>((resolve) => c.once("close", () => resolve()));
    c.stdin?.write("go\n");
    await closed;
    await vi.waitFor(() => expect(existsSync(copilotTokenPendingPath())).toBe(false), { timeout: 10_000 });
    expect(auditLines()).toHaveLength(1);
    expect(auditLines()[0]).toContain(ref);
    expect(r.log).toContain("audit: the outcome of an unfinished Copilot token change was written");
  });
});

describe("audit clean-up while a record is pending (#1699)", () => {
  const keep = { keepLocked: copilotPurgeKeeperLocked };

  it("the rule needs the lock", () => {
    expect(() => copilotPurgeKeeperLocked()).toThrow();
  });

  it("keeps nothing without a record", () => {
    seedAudit([copilotLine(daysAgo(10), FIRST), otherLine(daysAgo(10))]);
    expect(purgeAudit(1, keep)).toBe(2);
  });

  it("keeps the lines of the record, both results, and nothing else", () => {
    plant(FIRST, daysAgo(10));
    const ok = copilotLine(daysAgo(10), FIRST);
    const failed = copilotLine(daysAgo(9), FIRST, "failed", "copilot-token-clear");
    seedAudit([ok, copilotLine(daysAgo(10), SECOND), otherLine(daysAgo(10)), failed]);
    expect(purgeAudit(1, keep)).toBe(2);
    expect(auditLines()).toEqual([ok, failed]);
  });

  it("keeps every old Copilot line when the record is broken", () => {
    writeFileSync(copilotTokenPendingPath(), "{ not json");
    const a = copilotLine(daysAgo(10), FIRST);
    const b = copilotLine(daysAgo(10), SECOND, "failed", "copilot-token-clear");
    seedAudit([a, otherLine(daysAgo(10)), b]);
    expect(purgeAudit(1, keep)).toBe(1);
    expect(auditLines()).toEqual([a, b]);
    expect(readFileSync(copilotTokenPendingPath(), "utf8")).toBe("{ not json");
  });

  function scenario(withRule: boolean) {
    fakeTimers();
    const ref = plant(FIRST, daysAgo(10));
    const ok = copilotLine(daysAgo(10), FIRST);
    seedAudit([ok, otherLine(daysAgo(10))]);
    holdLock();
    const r = start({ retryMs: [10], everyMs: 100, waitMs: 0 });
    expect(r.outcomes).toEqual(["locked"]);
    releaseLock();
    auditSweeper(() => 1, undefined, withRule ? copilotPurgeKeeperLocked : undefined)();
    vi.advanceTimersByTime(10);
    return { r, ok, ref };
  }

  it("recovery finds the line the clean-up kept and writes no failed line", () => {
    const { r, ok } = scenario(true);
    expect(r.outcomes.at(-1)).toBe("done");
    expect(auditLines()).toEqual([ok]);
    expect(readFileSync(auditFile(), "utf8")).not.toContain('"result":"failed"');
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(purgeAudit(1, keep)).toBe(1);
  });

  it("without the rule the clean-up loses the line (guard)", () => {
    const { r } = scenario(false);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(readFileSync(auditFile(), "utf8")).toContain('"result":"failed"');
  });

  it("the rule is a function under the lock", () => {
    expect(typeof withAuthLock(() => copilotPurgeKeeperLocked())).toBe("function");
  });
});
