import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeLog, type LogEntry } from "../src/monitor/guard.js";
import { appendStoryLine, appendStoryLines, countStoriesMade, recordStoryMade, settleStories, storyCounted } from "../src/monitor/story-ledger.js";

// The story ledger (#1844): unit tests on a temporary folder; no server, no process.

const DAY1 = new Date("2026-01-09T10:00:00.000Z");
const DAY2 = new Date("2026-01-10T10:00:00.000Z");
const FROM = new Date("2026-01-10T00:00:00.000Z");
const entry = (issue: number, over: Partial<LogEntry> = {}): LogEntry => ({ event: "story-made", detector: "product-fault", fingerprint: `f${issue}`, repo: "acme/shop", issue, id: `pf-${issue}`, ...over });

let dir: string;
let ledger: string;
let log: string;
let older: string;
let errors: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "story-ledger-"));
  ledger = join(dir, "monitor-stories.jsonl");
  log = join(dir, "monitor-log.jsonl");
  older = join(dir, "monitor-log.1.jsonl");
  errors = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const count = (from = FROM, o: { detector?: string } = {}): number => countStoriesMade(from, { ...o, ledger, files: [older, log] });
const record = (e: LogEntry, at = DAY2, o: { waitMs?: number } = {}): boolean => recordStoryMade(e, { ledger, logFile: log, at, onError: (m) => errors.push(m), ...o });
/** A lock this live process holds, so no other writer gets it. */
const holdLock = (): void => {
  mkdirSync(join(dir, "monitor-stories.lock"));
  writeFileSync(join(dir, "monitor-stories.lock", "pid"), String(process.pid));
};
const releaseHeld = (): void => rmSync(join(dir, "monitor-stories.lock"), { recursive: true, force: true });
const ledgerLines = (): { at: string; issue?: number; repo?: string }[] => readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { at: string });

describe("the count of stories made", () => {
  it("counts the story-made lines since a time, of one detector or of all, and skips broken lines and missing files", () => {
    writeLog(entry(1), { file: log, now: DAY1 });
    writeLog(entry(2), { file: log, now: DAY2 });
    writeLog(entry(3, { detector: "restart-loop", repo: "acme/app" }), { file: log, now: DAY2 });
    writeLog({ event: "story-skipped", detector: "product-fault", reason: "off" }, { file: log, now: DAY2 });
    appendFileSync(log, '{"at":"2026-01-10T11:00:00.000Z","event":"story-made" broken\n');
    expect(count()).toBe(2);
    expect(count(FROM, { detector: "product-fault" })).toBe(1);
    expect(count(new Date("2026-01-09T00:00:00.000Z"), { detector: "product-fault" })).toBe(2);
    expect(count(new Date("2026-01-11T00:00:00.000Z"))).toBe(0);
  });

  it("writes one ledger line and one log line, and counts the story once", () => {
    expect(record(entry(5))).toBe(true);
    expect(ledgerLines()).toHaveLength(1);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    expect(count()).toBe(1);
  });

  it("still counts a story after both log files are gone, and counts a log-only story of an older version too", () => {
    record(entry(5));
    rmSync(log);
    expect(count()).toBe(1);
    writeLog(entry(6), { file: older, now: DAY2 });
    expect(count()).toBe(2);
    expect(count(FROM, { detector: "restart-loop" })).toBe(0);
  });

  it("tells repositories apart, and takes the same repository in another letter case for one", () => {
    record(entry(5, { repo: "Acme/Shop" }));
    record(entry(5, { repo: "acme/other" }));
    writeLog(entry(5, { repo: "acme/shop" }), { file: log, now: DAY2 });
    expect(count()).toBe(2);
  });

  it("counts a story the fault record still owes once, with its log line or without it", () => {
    const extra = [{ repo: "acme/shop", issue: 5, at: DAY2.toISOString(), detector: "product-fault" }];
    writeLog(entry(5), { file: log, now: DAY2 });
    expect(countStoriesMade(FROM, { ledger, files: [older, log], extra })).toBe(1);
    rmSync(log);
    expect(countStoriesMade(FROM, { ledger, files: [older, log], extra })).toBe(1);
    expect(countStoriesMade(FROM, { ledger, files: [older, log] })).toBe(0);
  });

  it("gives Infinity for a ledger that exists but cannot be read, and 0 from one that is missing", () => {
    expect(count()).toBe(0);
    mkdirSync(ledger);
    expect(count()).toBe(Number.POSITIVE_INFINITY);
    expect(appendStoryLine(entry(1), DAY2, { ledger })).toBe(false);
  });

  it("keeps two long repository names that start the same apart, and counts a log line of a long name again (the safe side of a limit)", () => {
    const base = `acme/${"x".repeat(110)}`;
    expect(record(entry(9, { repo: `${base}a` }))).toBe(true);
    expect(record(entry(9, { repo: `${base}b` }))).toBe(true);
    // two ledger lines, and their two log lines (cut to 100 characters, so they are counted again): an overcount, never an undercount
    expect(count()).toBe(4);
    rmSync(log);
    expect(count()).toBe(2);
  });
});

describe("a ledger line that could not be written", () => {
  it("fails and says so for a ledger under a file, but the log line is written", () => {
    writeFileSync(join(dir, "file"), "x");
    const under = join(dir, "file", "monitor-stories.jsonl");
    expect(recordStoryMade(entry(1), { ledger: under, logFile: log, at: DAY2, onError: (m) => errors.push(m) })).toBe(false);
    expect(errors.join("\n")).toContain("monitor-stories.jsonl could not be written");
    expect(readFileSync(log, "utf8")).toContain('"story-made"');
  });

  it("is not written by a settle while the lock is held, and is written once the lock is free, with its own time", () => {
    holdLock();
    expect(record(entry(7), DAY2, { waitMs: 0 })).toBe(false);
    expect(existsSync(ledger)).toBe(false);
    expect(count()).toBe(1); // the log has it
    expect(settleStories({ ledger, files: [log], now: DAY2, waitMs: 0 })).toBe(false);
    expect(existsSync(ledger)).toBe(false);
    releaseHeld();
    expect(settleStories({ ledger, files: [log], now: DAY2 })).toBe(true);
    expect(ledgerLines()).toMatchObject([{ at: DAY2.toISOString(), issue: 7 }]);
    expect(count()).toBe(1);
  });

  it("does not take a log line for the ledger's: storyCounted asks the ledger only", () => {
    writeLog(entry(7), { file: log, now: DAY2 });
    expect(storyCounted({ repo: "acme/shop", issue: 7, id: "pf-7" }, { ledger })).toBe(false);
  });

  it("writes a batch under one lock, and gives up at once while the lock is held", () => {
    holdLock();
    const items = Array.from({ length: 20 }, (_, i) => ({ e: entry(i + 1), at: DAY2 }));
    const t = Date.now();
    expect(appendStoryLines(items, { ledger, waitMs: 0 })).toBe(false);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(existsSync(ledger)).toBe(false);
    releaseHeld();
    expect(appendStoryLines(items, { ledger, waitMs: 0 })).toBe(true);
    expect(ledgerLines()).toHaveLength(20);
  });
});

describe("settling the ledger", () => {
  it("imports the log-only stories of an older version with their times and repositories, once, and they outlive the logs", () => {
    writeLog(entry(1), { file: older, now: DAY1 });
    writeLog(entry(2, { repo: "acme/other" }), { file: log, now: DAY2 });
    expect(settleStories({ ledger, files: [older, log], now: DAY2 })).toBe(true);
    expect(settleStories({ ledger, files: [older, log], now: DAY2 })).toBe(true);
    expect(ledgerLines()).toMatchObject([{ at: DAY1.toISOString(), issue: 1 }, { at: DAY2.toISOString(), issue: 2, repo: "acme/other" }]);
    rmSync(log);
    rmSync(older);
    expect(count(new Date("2026-01-09T00:00:00.000Z"))).toBe(2);
  });

  it("imports no line older than the days it keeps, and does not import a story the ledger has", () => {
    writeLog(entry(1), { file: log, now: new Date("2026-01-01T00:00:00.000Z") });
    record(entry(2));
    writeLog(entry(2), { file: older, now: DAY2 });
    settleStories({ ledger, files: [older, log], now: DAY2 });
    expect(ledgerLines()).toHaveLength(1);
  });

  it("does nothing, and says so, when the ledger cannot be read", () => {
    writeLog(entry(1), { file: log, now: DAY2 });
    mkdirSync(ledger);
    expect(settleStories({ ledger, files: [log], now: DAY2 })).toBe(false);
  });
});

describe("pruning", () => {
  it("drops the lines older than the days kept, keeps newer and unreadable lines, and appends the new one", () => {
    writeFileSync(ledger, [
      JSON.stringify({ at: "2026-01-01T00:00:00.000Z", event: "story-made", repo: "acme/shop", issue: 1 }),
      JSON.stringify({ at: "2026-01-09T00:00:00.000Z", event: "story-made", repo: "acme/shop", issue: 2 }),
      "not json",
      "",
    ].join("\n"));
    expect(appendStoryLine(entry(3), DAY2, { ledger, pruneBytes: 1 })).toBe(true);
    const text = readFileSync(ledger, "utf8");
    expect(text).not.toContain('"issue":1}');
    expect(text).toContain('"issue":2}');
    expect(text).toContain("not json");
    expect(text).toContain('"issue":3');
  });

  it("leaves a small file as it is", () => {
    writeFileSync(ledger, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", event: "story-made", repo: "acme/shop", issue: 1 })}\n`);
    expect(appendStoryLine(entry(3), DAY2, { ledger })).toBe(true);
    expect(readFileSync(ledger, "utf8")).toContain('"issue":1}');
  });

  it("closes a cut last line before it appends", () => {
    writeFileSync(ledger, '{"at":"2026-01-10T09:00:00.000Z","event":"story-m');
    expect(appendStoryLine(entry(4), DAY2, { ledger })).toBe(true);
    expect(count()).toBe(1);
  });
});

describe("storyCounted", () => {
  const q = { repo: "acme/shop", issue: 77, id: "pf-abc" };
  it("matches by id, or by repository (any letter case) and issue, and not by the issue number of another repository", () => {
    expect(storyCounted(q, { ledger })).toBe(false);
    appendStoryLine(entry(77, { repo: "acme/other", id: "pf-77" }), DAY2, { ledger });
    expect(storyCounted(q, { ledger })).toBe(false);
    appendStoryLine(entry(77, { repo: "Acme/Shop", id: "pf-77" }), DAY2, { ledger });
    expect(storyCounted(q, { ledger })).toBe(true);
    expect(storyCounted({ repo: "acme/shop", issue: 1, id: "pf-77" }, { ledger })).toBe(false); // an old id alone says nothing
    appendStoryLine(entry(5, { repo: "acme/x", id: "pf-0123456789abcdef01234567" }), DAY2, { ledger });
    expect(storyCounted({ repo: "acme/shop", issue: 1, id: "pf-0123456789abcdef01234567" }, { ledger })).toBe(true);
  });

  it("is false for a ledger that cannot be read", () => {
    mkdirSync(ledger);
    expect(storyCounted(q, { ledger })).toBe(false);
  });
});
