// Urgent alerts (#2032): a rollback to 0.14.0 does not send a plugin alert again. The 0.14.0 record code is the real one
// (tests/helpers/alerts-0.14.ts). Unit tests on a temporary data folder; no server.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alertsFile, backfillMirror, failAlert, failedFile, pendingFile, pluginFile, queueAlerts, readAlerts, startDelivery, type Alert,
} from "../src/reliability/alerts.js";
import { sendAlerts, startAlertRetrySweep } from "../src/server/alert-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claimAlerts } from "./helpers/alerts.js";
import * as older from "./helpers/alerts-0.14.js";

const NOW = new Date("2026-12-07T06:30:00.000Z");
const sec = (n: number): Date => new Date(NOW.getTime() + n * 1000);
const min = (n: number): Date => sec(n * 60);
const mk = (key: string): Alert => ({ key, kind: "plugin", title: "t", text: "x" });

let dir: string;
let file: string;
const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alerts-rollback-"));
  file = alertsFile(dir);
  process.env.FACTORY_HOME = dir;
  delete process.env.FACTORY_NO_NOTIFY;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
  if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
  vi.unstubAllGlobals();
});

const ctx = (): ApiContext =>
  ({
    config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5 }, server: {} }),
    notices: { record: () => true },
    diagLog: () => undefined,
  }) as unknown as ApiContext;

/** The four files of the record, as text; null where a file is not there. */
const parts = (): (string | null)[] => [file, pluginFile(file), pendingFile(file), failedFile(file)].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : null));
const restore = (state: (string | null)[]): void => {
  [file, pluginFile(file), pendingFile(file), failedFile(file)].forEach((f, i) => {
    const text = state[i];
    if (text === null || text === undefined) rmSync(f, { force: true });
    else writeFileSync(f, text);
  });
};

/** Runs `action`, then for each file boundary of its save the state a stop there leaves: files before the boundary are new, the others old. */
function boundaries(action: () => void, order: number[]): (string | null)[][] {
  const before = parts();
  action();
  const after = parts();
  return order.map((_, k) => before.map((b, i) => (order.slice(0, k + 1).includes(i) ? after[i]! : b)));
}

describe("a rollback to 0.14.0", () => {
  it("does not send a plugin alert again that was delivered", async () => {
    expect(await sendAlerts(ctx(), [mk("plugin|f|a")], NOW)).toBe(1);
    expect(older.queueAlerts(file, [mk("plugin|f|a")], sec(60))).toEqual([]);
  });

  it("does not send a plugin alert again that failed", () => {
    expect(queueAlerts(file, [mk("plugin|f|a")], NOW)).toEqual(["plugin|f|a"]);
    for (let i = 1; i <= 3; i++) expect(startDelivery(file, "plugin|f|a", min(i * 10))).toMatchObject({ attempts: i });
    expect(failAlert(file, "plugin|f|a", min(40))).toBe(true);
    expect(older.queueAlerts(file, [mk("plugin|f|a")], sec(60))).toEqual([]);
  });

  it("reads every state that a stop between two files of a claim leaves", () => {
    queueAlerts(file, [mk("plugin|f|a")], NOW);
    // settle: main (with the copy), plugin file, pending
    const states = boundaries(() => void claimAlerts(file, [mk("plugin|f|a")], sec(1)), [0, 1, 2]);
    expect(states).toHaveLength(3);
    for (const s of states) {
      restore(s);
      expect(older.queueAlerts(file, [mk("plugin|f|a")], sec(5))).toEqual([]);
    }
    // the same for a failed alert, which saves the failed file first
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "alerts-rollback-"));
    file = alertsFile(dir);
    process.env.FACTORY_HOME = dir;
    queueAlerts(file, [mk("plugin|f|b")], NOW);
    for (let i = 1; i <= 3; i++) startDelivery(file, "plugin|f|b", min(i * 10));
    const failedStates = boundaries(() => void failAlert(file, "plugin|f|b", min(40)), [3, 0, 1, 2]);
    // from the main file on, the key reads as sent
    for (const s of failedStates.slice(1)) {
      restore(s);
      expect(older.queueAlerts(file, [mk("plugin|f|b")], sec(5))).toEqual([]);
    }
  });

  it("backfills a record of the old layout once, and a second start writes nothing", () => {
    claimAlerts(file, [mk("plugin|f|a"), mk("plugin|f|b")], NOW);
    writeFileSync(file, JSON.stringify({ version: 1, sent: { "incident|x": NOW.toISOString() } }));
    const past = new Date(NOW.getTime() - 3_600_000);
    utimesSync(file, past, past);
    expect(backfillMirror(file)).toBe(true);
    const written = readFileSync(file, "utf8");
    const main = (JSON.parse(written) as { sent: Record<string, string> }).sent;
    expect(Object.keys(main).sort((a, b) => a.localeCompare(b))).toEqual(["incident|x", "plugin|f|a", "plugin|f|b"]);
    expect(main["plugin|f|a"]).toBe("1970-01-01T00:00:00.000Z");
    // a second run changes neither the bytes nor the time of the file
    utimesSync(file, past, past);
    expect(backfillMirror(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(written);
    expect(statSync(file).mtimeMs).toBe(past.getTime());
    expect(older.queueAlerts(file, [mk("plugin|f|a"), mk("plugin|f|b")], sec(60))).toEqual([]);
  });

  it("numbers a key that 0.14.0 sent or saw again as the newest, and loses no key of the plugin file", () => {
    const plugins = Array.from({ length: 1000 }, (_, i) => mk(`plugin|f|k${i}`));
    claimAlerts(file, plugins, NOW);
    // 0.14.0 sees k0 again, then sends a new key; its save keeps the newest 1000 plugin keys, so it drops the oldest copy
    expect(older.queueAlerts(file, [mk("plugin|f|k0")], sec(10))).toEqual([]);
    expect(older.queueAlerts(file, [mk("plugin|f|o")], sec(20))).toEqual(["plugin|f|o"]);
    expect(older.settleAlerts(file, ["plugin|f|o"])).toBe(true);
    // the current build migrates both keys, and the plugin file still knows every other key
    expect(backfillMirror(file)).toBe(true);
    const known = Object.keys(readAlerts(file).plugin);
    expect(known).toContain("plugin|f|o");
    expect(known).toContain("plugin|f|k0");
    for (let i = 2; i < 1000; i++) expect(known).toContain(`plugin|f|k${i}`);
    // 998 new keys push out the oldest ones; k0 and o were seen last, so they stay
    claimAlerts(file, Array.from({ length: 998 }, (_, i) => mk(`plugin|f|n${i}`)), sec(30));
    expect(queueAlerts(file, [mk("plugin|f|k1")], sec(31))).toEqual(["plugin|f|k1"]);
    expect(queueAlerts(file, [mk("plugin|f|k0")], sec(31))).toEqual([]);
    expect(queueAlerts(file, [mk("plugin|f|o")], sec(31))).toEqual([]);
  });

  it("retries a failed copy on the next check, and an older build's claim does not bring the alert back", async () => {
    claimAlerts(file, [mk("plugin|f|a")], NOW);
    const oldLayout = JSON.stringify({ version: 1, sent: { "incident|x": NOW.toISOString() } });
    // the record cannot be read: the copy cannot be written, and the check says so once
    writeFileSync(file, "{ not json");
    const logs: string[] = [];
    const c = { ...ctx(), diagLog: (m: string) => logs.push(m) } as unknown as ApiContext;
    const sweep = startAlertRetrySweep(c, { everyMs: 3_600_000, now: () => NOW });
    try {
      await sweep.tick();
      expect(logs.filter((m) => m.includes("could not be written"))).toHaveLength(1);
      // the old layout is back, and an older build claims another alert on it
      writeFileSync(file, oldLayout);
      expect(older.queueAlerts(file, [mk("plugin|f|z")], sec(30))).toEqual(["plugin|f|z"]);
      await sweep.tick();
      expect(logs.filter((m) => m.includes("now in place"))).toHaveLength(1);
      const copy = (JSON.parse(readFileSync(file, "utf8")) as { sent: Record<string, string> }).sent;
      expect(Date.parse(copy["plugin|f|a"]!)).toBeLessThan(1000);
      expect(older.queueAlerts(file, [mk("plugin|f|a")], sec(60))).toEqual([]);
    } finally {
      await sweep.stop();
    }
  });

  it("keeps a copy-only key as a claim when the plugin file was lost", () => {
    claimAlerts(file, [mk("plugin|f|a")], NOW);
    rmSync(pluginFile(file), { force: true });
    expect(queueAlerts(file, [mk("plugin|f|a")], sec(5))).toEqual([]);
  });
});
