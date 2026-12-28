import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeLog } from "../src/monitor/guard.js";
import { loadFindings, saveFindings } from "../src/monitor/findings.js";
import { addEntries, addToLedger, countMade, ledgerKey, placesTaken, RESERVATION_RE, readLedger, readMade, recordStoryMade, releaseReservation, reserveStory, storyMadeId, type LedgerEntry } from "../src/monitor/story-ledger.js";

// The count file of the bug stories (#1852): unit tests with temporary files, no server and no process.

const NOW = new Date("2026-01-10T12:00:00.000Z");
const DAY = new Date("2026-01-10T00:00:00.000Z");
let dir: string;
let file: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "story-ledger-"));
  file = join(dir, "monitor-stories.json");
  log = join(dir, "monitor-log.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (id: string | undefined, at = "2026-01-10T01:00:00.000Z", detector = "product-fault"): LedgerEntry => ({ at, detector, ...(id ? { id } : {}) });
const entries = (): LedgerEntry[] => {
  const r = readLedger(file);
  if (!r.ok) throw new Error("not readable");
  return r.entries;
};

describe("the count file", () => {
  it("is made with mode 0600, writes an entry with an id once, and writes entries without an id every time", () => {
    expect(addToLedger(entry("a"), { file, now: NOW })).toBe(true);
    expect(addToLedger(entry("a"), { file, now: NOW })).toBe(false);
    expect(addToLedger(entry(undefined), { file, now: NOW })).toBe(true);
    expect(addToLedger(entry(undefined), { file, now: NOW })).toBe(true);
    expect(entries()).toHaveLength(3);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "monitor-stories.lock"))).toBe(false);
  });

  it("drops entries older than 7 days and keeps at most 2000", () => {
    addEntries([entry("old", "2026-01-02T11:59:00.000Z"), entry("kept", "2026-01-03T12:01:00.000Z")], { file, now: NOW });
    expect(entries().map((e) => e.id)).toEqual(["kept"]);
    const many = Array.from({ length: 2100 }, (_, n) => entry(`id-${n}`, new Date(NOW.getTime() - (2100 - n) * 1000).toISOString()));
    addEntries(many, { file, now: NOW });
    const kept = entries();
    expect(kept).toHaveLength(2000);
    expect(kept.at(-1)?.id).toBe("id-2099");
  });

  it("reads a missing file as empty, and a broken file, another version, a bad entry or a folder as not readable", () => {
    expect(readLedger(file)).toEqual({ ok: true, entries: [] });
    for (const text of ["{ broken", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [{ at: "nope", detector: "x" }] }), JSON.stringify({ version: 1, entries: [{ at: "2026-01-10T00:00:00.000Z", detector: "x", issue: 0 }] })]) {
      writeFileSync(file, text);
      expect(readLedger(file)).toEqual({ ok: false });
    }
    rmSync(file);
    mkdirSync(file);
    expect(readLedger(file)).toEqual({ ok: false });
  });

  it("never overwrites a file it cannot read: adding throws and the bytes stay", () => {
    writeFileSync(file, "{ broken");
    expect(() => addToLedger(entry("a"), { file, now: NOW })).toThrow(/cannot be read/);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
    expect(existsSync(join(dir, "monitor-stories.lock"))).toBe(false);
  });

  it("throws when the lock is held by a live process", () => {
    const lock = join(dir, "monitor-stories.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    expect(() => addToLedger(entry("a"), { file, now: NOW, waitMs: 0 })).toThrow(/locked/);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a malformed entry", () => {
    expect(() => addToLedger({ at: "nope", detector: "x" }, { file, now: NOW })).toThrow(/malformed/);
  });
});

describe("the count of the stories made", () => {
  it("counts from the file with no log at all, filtered by time and detector", () => {
    addEntries([entry("a", "2026-01-09T23:00:00.000Z"), entry("b"), entry("c", "2026-01-10T02:00:00.000Z", "other")], { file, now: NOW });
    const o = { file, logFiles: [log], now: NOW };
    expect(countMade(DAY, o)).toBe(2);
    expect(countMade(DAY, { ...o, detector: "product-fault" })).toBe(1);
    expect(countMade(new Date("2026-01-09T00:00:00.000Z"), o)).toBe(3);
  });

  it("moves the story lines of a log into the file, so a log that rotates or is lost does not lose them", () => {
    writeLog({ event: "story-made", detector: "product-fault", repo: "acme/shop", issue: 5, id: "pf-5" }, { file: log, now: new Date("2026-01-10T03:00:00.000Z") });
    writeLog({ event: "story-made", detector: "monitor", repo: "acme/shop", issue: 6 }, { file: log, now: new Date("2026-01-10T04:00:00.000Z") });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(2);
    expect(entries()).toHaveLength(2);
    rmSync(log);
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(2);
  });

  it("counts a story that is in the file and the log once, and the stories only one of them has", () => {
    addEntries([entry("pf-1"), entry("only-file")], { file, now: NOW });
    writeLog({ event: "story-made", detector: "product-fault", id: "pf-1" }, { file: log, now: new Date("2026-01-10T01:00:00.000Z") });
    writeLog({ event: "story-made", detector: "product-fault", id: "only-log" }, { file: log, now: new Date("2026-01-10T02:00:00.000Z") });
    expect(readMade(DAY, { file, logFiles: [log], now: NOW })?.map((e) => e.id).sort((a, b) => (a! < b! ? -1 : 1))).toEqual(["only-file", "only-log", "pf-1"]);
    expect(entries()).toHaveLength(3);
  });

  it("keeps the legacy lines of two repositories with the same issue number apart, and counts a recovered legacy story once (#1852 review)", () => {
    // older lines carry only the old id `pf-<n>`; the repository and the issue make the id of the story
    writeLog({ event: "story-made", detector: "product-fault", repo: "acme/shop", issue: 101, id: "pf-101" }, { file: log, now: new Date("2026-01-10T01:00:00.000Z") });
    writeLog({ event: "story-made", detector: "product-fault", repo: "acme/other", issue: 101, id: "pf-101" }, { file: log, now: new Date("2026-01-10T02:00:00.000Z") });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(2);
    // the story of acme/shop #101 is recovered after the upgrade: it is the one already counted, not a second one
    expect(addToLedger(entry(storyMadeId("acme/shop", 101)), { file, now: NOW })).toBe(false);
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(2);
  });

  it("is undefined, so the limits fail closed, when the file or a log file cannot be read", () => {
    writeFileSync(file, "{ broken");
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBeUndefined();
    rmSync(file);
    mkdirSync(log); // a folder in place of the log
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBeUndefined();
  });
});

describe("recordStoryMade", () => {
  const rec = (e: Parameters<typeof recordStoryMade>[0], at?: Date) => recordStoryMade(e, { at, now: NOW, file, logFile: log });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.includes('"story-made"')) : []);

  it("writes one entry and one log line, and nothing the second time", () => {
    const e = { event: "story-made", detector: "product-fault", repo: "acme/shop", issue: 7, id: storyMadeId("acme/shop", 7) } as const;
    expect(rec(e, new Date("2026-01-10T05:00:00.000Z"))).toBe(true);
    expect(rec(e)).toBe(false);
    expect(entries()).toMatchObject([{ at: "2026-01-10T05:00:00.000Z", detector: "product-fault", id: e.id, issue: 7 }]);
    expect(lines()).toHaveLength(1);
  });

  it("gives one id to the same story of two writers, and two ids to the same number in two repositories", () => {
    expect(rec({ event: "story-made", detector: "product-fault", repo: "acme/shop", issue: 7 })).toBe(true);
    expect(rec({ event: "story-made", detector: "monitor", repo: "Acme/Shop.git", issue: 7 })).toBe(false);
    expect(rec({ event: "story-made", detector: "monitor", repo: "acme/other", issue: 7 })).toBe(true);
    expect(entries()).toHaveLength(2);
  });

  it("throws and writes no log line when the file cannot be read", () => {
    writeFileSync(file, "{ broken");
    expect(() => rec({ event: "story-made", detector: "monitor", repo: "acme/shop", issue: 8 })).toThrow();
    expect(lines()).toHaveLength(0);
  });

  it("writes and reads again a repository name of more than 100 characters", () => {
    const repo = `${"o".repeat(39)}/${"r".repeat(100)}`;
    expect(rec({ event: "story-made", detector: "monitor", repo, issue: 9 })).toBe(true);
    expect(entries()[0]?.repo).toBe(repo);
    expect(storyMadeId(repo, 9).length).toBeLessThanOrEqual(40);
  });
});

// The Reporter's stories saved with its findings, and one key for duplicates (#1985).
const FINDINGS = () => join(dir, "monitor-findings.json");
const finding = (report?: { repo: string; issue: number; at: string; reservation?: string }) => ({
  detector: "monitor", fingerprint: "fp", severity: "minor", summary: "s", firstSeen: "2026-01-10T00:00:00.000Z", lastSeen: "2026-01-10T00:00:00.000Z",
  count: 1, gone: false, evidence: {}, ...(report ? { report: { ...report, url: "https://example.invalid/1", seen: 1 } } : {}),
});
const writeFindingsFile = (...list: unknown[]) => writeFileSync(FINDINGS(), JSON.stringify({ version: 1, findings: list }));
const made = () => ({ file, logFiles: [log], findingsFile: FINDINGS(), now: NOW });

describe("stories saved with the findings", () => {
  it("counts a story of the findings file that is not in the count file, moves it there, and keeps it when the findings go", () => {
    writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z" }), finding());
    expect(countMade(DAY, made())).toBe(1);
    expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
    rmSync(FINDINGS());
    expect(countMade(DAY, made())).toBe(1);
  });

  it("counts a story once when it is in the findings, the log and the count file", () => {
    writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z" }));
    recordStoryMade({ event: "story-made", detector: "monitor", repo: "acme/shop", issue: 7 }, { at: new Date("2026-01-10T03:00:00.000Z"), now: NOW, file, logFile: log });
    expect(countMade(DAY, made())).toBe(1);
    expect(entries()).toHaveLength(1);
  });

  it("does not count a report older than 7 days", () => {
    writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: "2026-01-02T11:00:00.000Z" }));
    expect(countMade(new Date("2025-12-01T00:00:00.000Z"), made())).toBe(0);
  });

  it("cannot tell the count when the findings file is broken, and changes neither file", () => {
    writeFileSync(FINDINGS(), "{ broken");
    writeFileSync(file, JSON.stringify({ version: 1, entries: [] }));
    const before = readFileSync(file, "utf8");
    expect(countMade(DAY, made())).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(FINDINGS(), "utf8")).toBe("{ broken");
    expect(existsSync(`${FINDINGS()}.broken`)).toBe(false);
  });
});

describe("the accounting of a report the findings reader would drop (#1985 review)", () => {
  it("counts a report with a malformed optional field, which the findings reader drops", () => {
    writeFindingsFile({ ...finding({ repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z" }), report: { repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z", url: "https://example.invalid/7", seen: 1, lookedAt: "not a time" } });
    expect(countMade(DAY, made())).toBe(1);
  });

  it("makes the count unknown when the accounting fields of a report are malformed", () => {
    writeFindingsFile({ ...finding(), report: { repo: "acme/shop", issue: "7", at: "2026-01-10T03:00:00.000Z" } });
    expect(countMade(DAY, made())).toBeUndefined();
    expect(existsSync(FINDINGS())).toBe(true);
  });
});

describe("a place held before the story is made (#2001)", () => {
  const holdLock = () => {
    const lock = join(dir, "monitor-stories.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    return lock;
  };
  const story = { event: "story-made", detector: "monitor", repo: "acme/shop", issue: 7 } as const;

  it("writes an ordinary version 1 entry that an older version counts, and never a settles field", () => {
    const id = reserveStory({ detector: "monitor", repo: "acme/shop", fingerprint: "fp" }, { file, now: NOW });
    expect(RESERVATION_RE.test(id)).toBe(true);
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(1);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    expect(raw.version).toBe(1);
    expect(raw.entries).toHaveLength(1);
    expect(Object.keys(raw.entries[0]!).sort((a, b) => (a < b ? -1 : 1))).toEqual(["at", "detector", "id", "repo"]);
  });

  it("is replaced by the story entry in one write", () => {
    const id = reserveStory({ detector: "monitor", repo: "acme/shop" }, { file, now: NOW });
    expect(recordStoryMade({ ...story, reservation: id }, { now: NOW, file, logFile: log })).toBe(true);
    expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
    expect(entries()[0]).not.toHaveProperty("settles");
    expect(readFileSync(log, "utf8")).toContain(`"reservation":"${id}"`);
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(1);
  });

  it("keeps counting when the count fails, and the log line with the reservation settles it later", () => {
    const id = reserveStory({ detector: "monitor", repo: "acme/shop" }, { file, now: NOW });
    const lock = holdLock();
    expect(() => recordStoryMade({ ...story, reservation: id }, { now: NOW, file, logFile: log, waitMs: 0 })).toThrow(/locked/);
    rmSync(lock, { recursive: true });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(1);
    // what the watcher does after the failure: the line goes to the log with the same id and the reservation
    writeLog({ ...story, id: storyMadeId("acme/shop", 7), reservation: id }, { file: log, now: NOW });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(1);
    expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
  });

  it("settles a reservation whose story is in the file already", () => {
    const id = reserveStory({ detector: "monitor", repo: "acme/shop" }, { file, now: NOW });
    addToLedger({ at: NOW.toISOString(), detector: "monitor", id: storyMadeId("acme/shop", 7), repo: "acme/shop", issue: 7 }, { file, now: NOW });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(2);
    writeLog({ ...story, id: storyMadeId("acme/shop", 7), reservation: id }, { file: log, now: NOW });
    expect(countMade(DAY, { file, logFiles: [log], now: NOW })).toBe(1);
    expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
  });

  it("is given back by its id only, and nothing else is ever dropped", () => {
    const id = reserveStory({ detector: "monitor", repo: "acme/shop" }, { file, now: NOW });
    addEntries([entry("pf-1")], { file, now: NOW });
    addEntries([], { file, now: NOW, drop: ["pf-1"] });
    expect(entries().map((e) => e.id)).toContain("pf-1");
    releaseReservation(id, { file, now: NOW });
    expect(entries().map((e) => e.id)).toEqual(["pf-1"]);
    expect(() => releaseReservation("pf-1", { file, now: NOW })).toThrow(/reservation/);
    expect(entries().map((e) => e.id)).toEqual(["pf-1"]);
  });

  it("throws when the place cannot be held, and nothing is written", () => {
    holdLock();
    expect(() => reserveStory({ detector: "monitor", repo: "acme/shop" }, { file, now: NOW, waitMs: 0 })).toThrow(/locked/);
    expect(existsSync(file)).toBe(false);
  });

  it("fails closed when a story only the findings file has cannot be moved into the count, but not for a log-only line", () => {
    writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z" }));
    const lock = holdLock();
    expect(countMade(DAY, { ...made(), waitMs: 0 })).toBeUndefined();
    rmSync(lock, { recursive: true });
    rmSync(FINDINGS());
    writeLog({ event: "story-made", detector: "monitor", repo: "acme/shop", issue: 8 }, { file: log, now: new Date("2026-01-10T03:00:00.000Z") });
    holdLock();
    expect(countMade(DAY, { ...made(), waitMs: 0 })).toBe(1);
  });

  describe("settled from the findings file (#2021)", () => {
    const AT = NOW.toISOString();
    const reserve = (repo = "acme/shop") => reserveStory({ detector: "monitor", repo }, { file, now: NOW });
    const storyEntry = { at: AT, detector: "monitor", id: storyMadeId("acme/shop", 7), repo: "acme/shop", issue: 7 };

    it("settles the place a story only the findings file knows names", () => {
      const id = reserve();
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: id }));
      expect(countMade(DAY, made())).toBe(1);
      expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
      expect(readFileSync(file, "utf8")).not.toContain("settles");
    });

    it("settles the place when the story is in the count already", () => {
      const id = reserve();
      addToLedger(storyEntry, { file, now: NOW });
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: id }));
      expect(countMade(DAY, made())).toBe(1);
      expect(entries().map((e) => e.id)).toEqual([storyMadeId("acme/shop", 7)]);
    });

    it("fails closed and keeps the place when the settle cannot be written", () => {
      const id = reserve();
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: id }));
      const lock = holdLock();
      expect(countMade(DAY, { ...made(), waitMs: 0 })).toBeUndefined();
      expect(entries().map((e) => e.id)).toEqual([id]);
      rmSync(lock, { recursive: true });
      expect(countMade(DAY, made())).toBe(1);
    });

    it("fails closed when the story and the place are in the count and the drop cannot be written", () => {
      const id = reserve();
      addToLedger(storyEntry, { file, now: NOW });
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: id }));
      const lock = holdLock();
      expect(countMade(DAY, { ...made(), waitMs: 0 })).toBeUndefined();
      expect(entries()).toHaveLength(2);
      rmSync(lock, { recursive: true });
      expect(countMade(DAY, made())).toBe(1);
    });

    it("counts the story and keeps the place for a report without or with a bad reservation", () => {
      for (const reservation of [undefined, "rs-xyz"]) {
        rmSync(file, { force: true });
        const id = reserve();
        writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, ...(reservation ? { reservation } : {}) }));
        expect(countMade(DAY, made())).toBe(2);
        expect(entries().map((e) => e.id)).toContain(id);
      }
    });

    it("settles only the place its story names", () => {
      const first = reserve("acme/shop");
      const second = reserve("acme/other");
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: first }));
      expect(countMade(DAY, made())).toBe(2);
      expect(entries().map((e) => e.id).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : 1))).toEqual([second, storyMadeId("acme/shop", 7)].sort((a, b) => (a < b ? -1 : 1)));
    });

    it("writes nothing more when read twice", () => {
      const id = reserve();
      writeFindingsFile(finding({ repo: "acme/shop", issue: 7, at: AT, reservation: id }));
      expect(countMade(DAY, made())).toBe(1);
      const before = readFileSync(file, "utf8");
      expect(countMade(DAY, made())).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(before);
    });
  });

  it("keeps counting a report with a bad optional field through a load and a save of the findings", () => {
    writeFindingsFile({ ...finding(), report: { repo: "acme/shop", issue: 7, at: "2026-01-10T03:00:00.000Z", url: "https://example.invalid/7", seen: 1, lookedAt: "not a time" } });
    const loaded = loadFindings(FINDINGS());
    saveFindings(loaded.findings, FINDINGS());
    const raw = JSON.parse(readFileSync(FINDINGS(), "utf8")) as { findings: { report?: { repo: string; issue: number } }[] };
    expect(raw.findings[0]?.report).toMatchObject({ repo: "acme/shop", issue: 7 });
    expect(countMade(DAY, made())).toBe(1);
  });
});

describe("one key for duplicates", () => {
  it("makes the key of the repository and issue, else the id, else nothing", () => {
    expect(ledgerKey({ repo: "acme/shop", issue: 7 })).toBe(storyMadeId("acme/shop", 7));
    expect(ledgerKey({ repo: "Acme/Shop.git", issue: 7, id: "pf-7" })).toBe(storyMadeId("acme/shop", 7));
    expect(ledgerKey({ id: "x" })).toBe("x");
    expect(ledgerKey({})).toBeUndefined();
  });

  it("adds nothing for the sm- form of a story that has an old id, and counts #101 of another repository apart", () => {
    const old = { ...entry("pf-101"), repo: "acme/shop", issue: 101 };
    writeFileSync(file, JSON.stringify({ version: 1, entries: [old] }));
    expect(addToLedger({ ...entry(storyMadeId("acme/shop", 101)), repo: "acme/shop", issue: 101 }, { file, now: NOW })).toBe(false);
    expect(addToLedger({ ...old, repo: "acme/other" }, { file, now: NOW })).toBe(true);
    expect(countMade(DAY, made())).toBe(2);
  });

  it("reads two entries of one story as one", () => {
    const a = { ...entry("pf-101"), repo: "acme/shop", issue: 101 };
    const b = { ...entry(storyMadeId("acme/shop", 101)), repo: "acme/shop", issue: 101 };
    writeFileSync(file, JSON.stringify({ version: 1, entries: [a, b] }));
    expect(readMade(DAY, made())).toHaveLength(1);
  });
});

describe("placesTaken (#1990)", () => {
  const T = NOW.toISOString();
  const ref = (repo: string, issue: number, at = T) => ({ repo, issue, at });
  const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({ at: T, detector: "d", ...over });

  it("counts a reference once when the ledger has its id", () => {
    expect(placesTaken(DAY, [entry({ id: storyMadeId("acme/app", 7) })], [ref("acme/app", 7)], 0)).toBe(1);
  });
  it("a ledger entry with repository and issue but no id still covers the reference", () => {
    expect(placesTaken(DAY, [entry({ repo: "acme/app", issue: 7 })], [ref("acme/app", 7)], 0)).toBe(1);
  });
  it("does not count a reference from before the start", () => {
    expect(placesTaken(DAY, [], [ref("acme/app", 7, "2026-01-09T12:00:00.000Z")], 0)).toBe(0);
  });
  it("counts the same story once, ignoring the case of the repository", () => {
    expect(placesTaken(DAY, [], [ref("Acme/App", 7), ref("acme/app", 7)], 0)).toBe(1);
  });
  it("counts the same issue number of another repository", () => {
    expect(placesTaken(DAY, [entry({ id: storyMadeId("acme/app", 7) })], [ref("acme/other", 7)], 0)).toBe(2);
  });
  it("adds the pending creates", () => {
    expect(placesTaken(DAY, [entry()], [ref("acme/app", 7)], 2)).toBe(4);
  });
  it("counts a reference whose time cannot be read", () => {
    expect(placesTaken(DAY, [], [ref("acme/app", 7, "nonsense")], 0)).toBe(1);
  });
  it("is undefined when the entries or the pending count cannot be read", () => {
    expect(placesTaken(DAY, undefined, [], 0)).toBeUndefined();
    expect(placesTaken(DAY, [], [], undefined)).toBeUndefined();
  });
});
