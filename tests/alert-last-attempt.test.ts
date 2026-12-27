// The delivery of an urgent alert has one owner (#1913): another process neither sends nor finalizes it while the owner lives, and a
// channel that got the alert is never forgotten when the alert is settled or failed. Real record files in a temporary folder; Slack
// is a stub; the other server is a real process that holds the delivery lock.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimDelivery, deliveryDir } from "../src/reliability/alert-owner.js";
import { alertsFile, failedAlerts, pendingFile, readAlerts, type Alert } from "../src/reliability/alerts.js";
import { resumeAlerts, sendAlerts } from "../src/server/alert-service.js";
import type { ApiContext } from "../src/server/server.js";

const NOW = new Date("2026-12-07T06:30:00.000Z");
const sec = (n: number): Date => new Date(NOW.getTime() + n * 1000);
const alert: Alert = { key: "incident|last", kind: "rollback", title: "t", text: "x" };

let dir: string;
let file: string;
const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alerts-last-"));
  file = alertsFile(dir);
  process.env.FACTORY_HOME = dir;
  delete process.env.FACTORY_NO_NOTIFY;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
  if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
});

const makeCtx = (command?: string) => ({
  config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, slack_webhook: "https://example.invalid/hook", ...(command ? { command } : {}) }, server: {} }),
  notices: { record: () => true },
  diagLog: () => {},
}) as unknown as ApiContext;
/** Two attempts are used up: the next one is the last. */
const twoAttemptsUsed = () => writeFileSync(pendingFile(file), JSON.stringify({ version: 1, pending: { [alert.key]: { alert, at: NOW.toISOString(), attempts: 2, done: [] } } }));

/** The delivery lock of the alert, as a server with process id `pid` leaves it on disk. */
const lockOwnedBy = (pid: number) => {
  const lock = join(deliveryDir(file), createHash("sha256").update(alert.key).digest("hex").slice(0, 32));
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "pid"), String(pid));
};

describe("another server", () => {
  it.each([
    ["an earlier attempt", 1],
    ["the last attempt", 3],
  ])("leaves %s alone while its owner lives, however long it takes, and takes it over when the owner is gone", async (_, attempts) => {
    writeFileSync(pendingFile(file), JSON.stringify({ version: 1, pending: { [alert.key]: { alert, at: NOW.toISOString(), attempts, done: ["notices"] } } }));
    const slack = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", slack);
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const gone = new Promise((resolve) => owner.once("exit", resolve));
    try {
      lockOwnedBy(owner.pid!);
      await resumeAlerts(makeCtx(), undefined, sec(3600));
      expect(slack).not.toHaveBeenCalled();
      expect(failedAlerts(file)).toEqual([]);
      expect(readAlerts(file).pending[alert.key]).toMatchObject({ attempts, done: ["notices"] });
    } finally {
      owner.kill("SIGKILL");
      await gone;
    }
    await resumeAlerts(makeCtx(), undefined, sec(3601));
    expect(slack).toHaveBeenCalledTimes(attempts < 3 ? 1 : 0);
    expect(failedAlerts(file)).toHaveLength(attempts < 3 ? 0 : 1);
    expect(readAlerts(file).pending).toEqual({});
  });

  it("takes over a lock left by an earlier process that had the same process id", async () => {
    twoAttemptsUsed();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
    lockOwnedBy(process.pid);
    expect(await resumeAlerts(makeCtx(), undefined, NOW)).toBe(1);
    expect(readAlerts(file).pending).toEqual({});
  });
});

describe("the last attempt", () => {
  it("keeps the delivery after a stop until every channel has answered, and records the late success", async () => {
    twoAttemptsUsed();
    let answer: (v: { ok: boolean }) => void = () => {};
    const slack = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { answer = resolve; }));
    vi.stubGlobal("fetch", slack);
    const cancel = new AbortController();
    const sending = resumeAlerts(makeCtx(), cancel.signal, NOW);
    await vi.waitFor(() => expect(slack).toHaveBeenCalledTimes(1));
    cancel.abort();
    await sending;
    expect(claimDelivery(file, alert.key)).toBeUndefined();
    answer({ ok: true });
    await vi.waitFor(() => expect(readdirSync(deliveryDir(file))).toEqual([]));
    expect([...(readAlerts(file).pending[alert.key]?.done ?? [])].sort((a, b) => a.localeCompare(b))).toEqual(["notices", "slack"]);
  });

  it("does not send a channel again whose success could not be saved, on a later attempt either", async () => {
    const blocked = `${file}.${process.pid}.tmp`;
    let full = true;
    const slack = vi.fn(async () => {
      if (full) mkdirSync(blocked);
      return { ok: true };
    });
    vi.stubGlobal("fetch", slack);
    await sendAlerts(makeCtx(), [alert], NOW);
    // the delivery stays owned while the success is only in memory
    expect(readdirSync(deliveryDir(file))).toHaveLength(1);
    full = false;
    rmSync(blocked, { recursive: true });
    await resumeAlerts(makeCtx(), undefined, sec(120));
    expect(slack).toHaveBeenCalledTimes(1);
    expect(Object.keys(readAlerts(file).sent)).toEqual([alert.key]);
    expect(readdirSync(deliveryDir(file))).toEqual([]);
  });

  it("is not finalized by another process while a channel still answers", async () => {
    twoAttemptsUsed();
    let answer: (v: { ok: boolean }) => void = () => {};
    const slack = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { answer = resolve; }));
    vi.stubGlobal("fetch", slack);
    const sending = resumeAlerts(makeCtx(), undefined, NOW);
    await vi.waitFor(() => expect(slack).toHaveBeenCalledTimes(1));
    expect(claimDelivery(file, alert.key)).toBeUndefined();
    await resumeAlerts(makeCtx(), undefined, sec(3600));
    expect(failedAlerts(file)).toEqual([]);
    expect(slack).toHaveBeenCalledTimes(1);
    answer({ ok: true });
    expect(await sending).toBe(1);
    expect(failedAlerts(file)).toEqual([]);
    expect(Object.keys(readAlerts(file).sent)).toEqual([alert.key]);
  });

  it("counts its wait from its own start, not from the start of a slow batch", async () => {
    let passed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => passed);
    // each Slack call takes 90 s
    vi.stubGlobal("fetch", vi.fn(async () => {
      passed += 90_000;
      return { ok: false };
    }));
    await sendAlerts(makeCtx(), [alert, { ...alert, key: "incident|second" }], NOW);
    expect(readAlerts(file).pending["incident|second"]?.next).toBe(sec(90 + 60).toISOString());
  });

  it.each([
    ["sent when every channel got it", undefined],
    ["failed with the channels that got it", "exit 1"],
  ])("whose outcome could not be saved is later %s, and no channel gets it again", async (_, command) => {
    twoAttemptsUsed();
    const blocked = `${file}.${process.pid}.tmp`;
    // the disk fills while the alert is on its way
    const slack = vi.fn(async () => {
      mkdirSync(blocked);
      return { ok: true };
    });
    vi.stubGlobal("fetch", slack);
    const ctx = makeCtx(command);
    await resumeAlerts(ctx, undefined, NOW);
    expect(readAlerts(file).pending[alert.key]).toMatchObject({ attempts: 3, done: [] });
    rmSync(blocked, { recursive: true });
    await resumeAlerts(ctx, undefined, sec(120));
    expect(slack).toHaveBeenCalledTimes(1);
    const rec = readAlerts(file);
    expect(rec.pending).toEqual({});
    expect(Object.keys(rec.sent)).toEqual([alert.key]);
    const done = failedAlerts(file).map((f) => [...f.done].sort((a, b) => a.localeCompare(b)));
    expect(done).toEqual(command ? [["notices", "slack"]] : []);
  });
});
