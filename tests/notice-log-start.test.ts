// NoticeLog.start() (#2032): a notices.json that cannot be read is never replaced by an empty one, and a damaged one is kept as a backup.
// Unit tests on a temporary data folder; no server.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refOf, type RaisedNotice } from "../src/notices.js";
import { alertsFile, readAlerts, type Alert } from "../src/reliability/alerts.js";
import { sendAlerts } from "../src/server/alert-service.js";
import { NoticeLog } from "../src/server/notices.js";
import type { ApiContext } from "../src/server/server.js";

const isRoot = process.getuid?.() === 0;
const NOW = new Date("2026-12-07T06:30:00.000Z");
const raise = (text: string): RaisedNotice => ({ kind: "turn", title: "Foundry · your turn", text, ref: refOf(`t|${text}`) });

let dir: string;
let file: string;
let logs: string[];
let made: NoticeLog[];
const oldHome = process.env.FACTORY_HOME;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notice-start-"));
  file = join(dir, "notices.json");
  process.env.FACTORY_HOME = dir;
  logs = [];
  made = [];
});
afterEach(() => {
  for (const l of made) l.stop();
  try {
    chmodSync(dir, 0o700);
    chmodSync(file, 0o600);
  } catch {
    // the file or folder may not be there
  }
  rmSync(dir, { recursive: true, force: true });
  if (oldHome === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = oldHome;
});

const open = (): NoticeLog => {
  const l = new NoticeLog({ log: (m) => logs.push(m) });
  made.push(l);
  l.start();
  return l;
};
const backups = (): string[] => readdirSync(dir).filter((f) => f.startsWith("notices.json.broken-")).sort((a, b) => a.localeCompare(b));

describe("NoticeLog.start", () => {
  it("starts a new empty file, mode 0600, when there is none", () => {
    open();
    const j = JSON.parse(readFileSync(file, "utf8")) as { version: number; notices: unknown[] };
    expect(j.version).toBe(1);
    expect(j.notices).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(backups()).toEqual([]);
  });

  it.each(["{ not json", '{"version":1}'])("keeps a file that is not a notice record as a backup: %s", (text) => {
    writeFileSync(file, text, { mode: 0o644 });
    open();
    const [b, ...rest] = backups();
    expect(rest).toEqual([]);
    expect(readFileSync(join(dir, b!), "utf8")).toBe(text);
    expect(statSync(join(dir, b!)).mode & 0o777).toBe(0o600);
    expect((JSON.parse(readFileSync(file, "utf8")) as { notices: unknown[] }).notices).toEqual([]);
    expect(logs.filter((l) => l.includes("kept as"))).toHaveLength(1);
  });

  it("never replaces a backup that exists, even with the same clock value", () => {
    writeFileSync(file, "{ broken");
    const now = 1_700_000_000_000;
    const first = join(dir, `notices.json.broken-${now}-0`);
    writeFileSync(first, "older bytes");
    const l = new NoticeLog({ log: (m) => logs.push(m), now: () => now });
    made.push(l);
    l.start();
    expect(readFileSync(first, "utf8")).toBe("older bytes");
    const other = backups().filter((f) => join(dir, f) !== first);
    expect(other).toHaveLength(1);
    expect(readFileSync(join(dir, other[0]!), "utf8")).toBe("{ broken");
  });

  it("leaves a folder in the place of the file, keeps notices in memory and says so once", () => {
    mkdirSync(file);
    const l = open();
    expect(logs.filter((m) => m.includes("cannot be read (EISDIR)"))).toHaveLength(1);
    const since = l.answer(undefined).seq;
    // memory only: record says so, so an alert that depends on it is not settled
    expect(l.record([raise("hello")])).toBe(false);
    expect(l.answer(since).notices.map((n) => n.text)).toEqual(["hello"]);
    l.stop();
    expect(statSync(file).isDirectory()).toBe(true);
    expect(backups()).toEqual([]);
  });

  it.skipIf(isRoot)("leaves a valid file that cannot be read exactly as it was", () => {
    const first = open();
    first.record([raise("kept")]);
    first.stop();
    const before = readFileSync(file);
    chmodSync(file, 0o000);
    try {
      const l = open();
      expect(logs.some((m) => m.includes("cannot be read"))).toBe(true);
      expect(l.record([raise("new")])).toBe(false);
      l.stop();
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it("keeps an alert pending while its notice is only in memory, so a delivery is tried again", async () => {
    mkdirSync(file);
    const notices = open();
    const logs: string[] = [];
    const incident: Alert = { key: "incident|abc", kind: "rollback", title: "Foundry · update rolled back", text: "x" };
    const ctx = {
      config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5 }, server: {} }),
      notices,
      diagLog: (m: string) => logs.push(m),
    } as unknown as ApiContext;
    const oldNo = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      await sendAlerts(ctx, [incident], NOW);
    } finally {
      if (oldNo === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = oldNo;
    }
    const rec = readAlerts(alertsFile(dir));
    expect(rec.sent[incident.key]).toBeUndefined();
    expect(Object.keys(rec.pending)).toEqual([incident.key]);
  });

  it.skipIf(isRoot)("leaves an unparsable file alone when no backup can be made", () => {
    writeFileSync(file, "{ broken");
    chmodSync(dir, 0o500);
    try {
      const l = open();
      expect(logs.some((m) => m.includes("could not be set aside"))).toBe(true);
      expect(l.record([raise("x")])).toBe(false);
      l.stop();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readFileSync(file, "utf8")).toBe("{ broken");
    expect(backups()).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });
});
