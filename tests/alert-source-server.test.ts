// Urgent alerts through the real server (#1913): a fixture plugin's alert source, a real local notify command, the notice log, the
// record on disk and a restart. The sweeps run every 50 ms; every wait is for an event, never a fixed time.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

let tmp: string;
let home: string;
let out: string;
let startTestServer: typeof import("./helpers/port.js").startTestServer;
const old = { no: process.env.FACTORY_NO_NOTIFY };
const polls = () => (globalThis as { __scfAlertPolls?: number }).__scfAlertPolls ?? 0;
const fixture = resolve("tests/fixtures/plugins/alert-source.mjs");
const files = () => ({
  main: join(home, "reliability-alerts.json"),
  plugin: join(home, "reliability-alerts-plugin.json"),
  pending: join(home, "reliability-alerts-pending.json"),
});
const json = (file: string): Record<string, Record<string, unknown>> => JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
const commandRuns = (): number => (existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).length : 0);
/** The alert notices that the notice log saved to disk. */
const alertNotices = (): number => {
  const file = join(home, "notices.json");
  if (!existsSync(file)) return 0;
  return ((JSON.parse(readFileSync(file, "utf8")) as { notices: { kind: string }[] }).notices).filter((n) => n.kind === "alert").length;
};

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-alerts-srv-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home; // read at import time, so import afterwards
  delete process.env.FACTORY_NO_NOTIFY;
  ({ startTestServer } = await import("./helpers/port.js"));
});
afterAll(() => {
  if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  for (const f of ["reliability-alerts.json", "reliability-alerts-plugin.json", "reliability-alerts-pending.json", "reliability-alerts-failed.json", "notices.json"]) rmSync(join(home, f), { force: true });
  rmSync(out, { force: true });
});

const start = (withPlugin: boolean) => {
  out = join(tmp, "out");
  const yaml = `${withPlugin ? `plugins:\n  - module: ${JSON.stringify(fixture)}\n    options: {}\n` : ""}notify:\n  macos: false\n  command: ${JSON.stringify(`echo x >> '${out}'`)}\n`;
  writeFileSync(join(home, "config.yaml"), yaml);
  return startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), alertSourceSweepMs: 50, alertRetrySweepMs: 50 });
};
const pendingEntry = (key: string) => ({ alert: { key, kind: "rollback", title: "Foundry · update rolled back", text: "The self-update was rolled back." }, at: new Date().toISOString(), attempts: 0, done: [] as string[] });

describe("urgent alerts through the server", () => {
  it("delivers a plugin alert once, keeps its key in the plugin file, and sends nothing twice after a restart", async () => {
    out = join(tmp, "out");
    const first = await start(true);
    try {
      await expect.poll(() => commandRuns() === 1 && existsSync(files().plugin) && !existsSync(files().pending) && alertNotices() === 1, { timeout: 20_000 }).toBe(true);
    } finally {
      await first.close();
    }
    expect(Object.keys(json(files().plugin).sent!)).toEqual(["plugin|fixture|a1"]);
    // the main file holds a copy with a time in 1970, which 0.14.0 reads as sent (#2032)
    const copy = json(files().main).sent as Record<string, string>;
    expect(Object.keys(copy).filter((k) => k.startsWith("plugin|"))).toEqual(["plugin|fixture|a1"]);
    expect(Date.parse(copy["plugin|fixture|a1"]!)).toBeLessThan(1000);
    // a new start: the source fires the same alert on every poll, and nothing is sent again
    const before = polls();
    const second = await start(true);
    try {
      await expect.poll(() => polls() >= before + 3, { timeout: 20_000 }).toBe(true);
    } finally {
      await second.close();
    }
    expect(commandRuns()).toBe(1);
    expect(alertNotices()).toBe(1);
  });

  it("delivers a pending alert that an earlier server left, with no source returning it, also to the notice log", async () => {
    writeFileSync(files().pending, JSON.stringify({ version: 1, pending: { "incident|t1": pendingEntry("incident|t1") } }));
    const s = await start(false);
    try {
      await expect.poll(() => commandRuns() === 1 && !existsSync(files().pending) && alertNotices() === 1, { timeout: 20_000 }).toBe(true);
    } finally {
      await s.close();
    }
    expect(Object.keys(json(files().main).sent!)).toEqual(["incident|t1"]);
    expect(commandRuns()).toBe(1);
  });

  it("sends a pending alert through the sweep once a record that could not be read can be read again", async () => {
    // the record cannot be read at the start: nothing is sent, and nothing is replaced
    writeFileSync(files().main, "{ not json");
    writeFileSync(files().pending, JSON.stringify({ version: 1, pending: { "incident|t2": pendingEntry("incident|t2") } }));
    const s = await start(false);
    try {
      expect(commandRuns()).toBe(0);
      expect(readFileSync(files().main, "utf8")).toBe("{ not json");
      writeFileSync(files().main, JSON.stringify({ version: 1, sent: {} }));
      await expect.poll(() => commandRuns() === 1 && !existsSync(files().pending) && alertNotices() === 1, { timeout: 20_000 }).toBe(true);
    } finally {
      await s.close();
    }
    expect(Object.keys(json(files().main).sent!)).toEqual(["incident|t2"]);
  });
});
