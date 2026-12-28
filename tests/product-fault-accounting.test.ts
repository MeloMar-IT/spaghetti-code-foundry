import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findingsFile } from "../src/monitor/findings.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { writeLog, type LogEntry, type Verdict } from "../src/monitor/guard.js";
import { countMade, readLedger, recordStoryMade, storyMadeId } from "../src/monitor/story-ledger.js";
import type { RestIssue } from "../src/github.js";
import { mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import {
  FAULT_PROBLEM_COUNT, faultLimitNote, faultMarker, faultsWantingStory, fileFaultStories, type FaultStoryDeps,
} from "../src/product-faults/stories.js";
import { listProductFaults, readFaultStories, saveFaultStory, type FaultStory } from "../src/product-faults/story-files.js";
import type { StoryStore } from "../src/stories/store.js";

// The accounting and the turn-taking of the bug stories of product faults (#1852), as decisions: an in-process fake store, no `gh`, no
// repository. The chain through `gh` is in product-fault-stories-chain.test.ts.

const REPO = "acme/shop";
const NOW = new Date("2026-01-10T12:00:00.000Z");
const SHA = "a".repeat(40);
const INV: FaultInvestigation = {
  at: "2026-01-09T00:00:00.000Z", base: SHA, verdict: "bug", commit: SHA, cause: "The parser drops the last line.",
  evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"],
};
const CLEAN = { scan: async (t: string) => t };
const NAMES = { target: REPO, users: [], emails: [], repos: [], watchers: [], complete: true };

let dir: string;
let file: string;
let ledger: string;
let log: string;
let findings: string;
let logs: string[];
let left: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "product-fault-accounting-"));
  file = join(dir, "product-faults.json");
  ledger = join(dir, "monitor-stories.json");
  log = join(dir, "monitor-log.jsonl");
  findings = join(dir, "monitor-findings.json");
  logs = [];
  left = 6;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fault = (n: number): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom in the parser ${n}` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  investigation: { ...INV, at: `2026-01-0${n + 1}T00:00:00.000Z` },
});
const write = (...faults: ProductFault[]) => writeFileSync(file, JSON.stringify({ version: 1, faults }));
const stories = () => readFaultStories(file).map;
const problemOf = (f: ProductFault) => listProductFaults(REPO, file).faults.find((x) => x.id === f.id)?.problem;
const cfg = (limits: { per_day?: number; per_check?: number } = {}): Config =>
  ConfigSchema.parse({ monitor: { report_limits: { per_day: 5, per_check: 3, ...limits } }, product_signals: { repositories: { [REPO]: {} } } });

/** An in-process store: the issues live in `issues`; `failLists` makes the first listings fail; `failCreate` makes every create fail. */
function memStore(o: { failLists?: number; failCreate?: boolean } = {}) {
  const issues: RestIssue[] = [];
  const created: { title: string; body: string }[] = [];
  const pagesAsked: number[] = [];
  let lists = 0;
  const store: Pick<StoryStore, "listAll" | "create" | "setLabels" | "stateAndLabels"> = {
    listAll: async (q) => {
      pagesAsked.push(q?.pages ?? 0);
      if (lists++ < (o.failLists ?? 0)) throw new Error("the listing failed");
      return { issues: [...issues], cut: false };
    },
    create: async (c) => {
      if (o.failCreate) throw new Error("GitHub refused the create");
      created.push({ title: c.title, body: c.body });
      const n = 100 + created.length;
      const issue: RestIssue = {
        number: n, state: "open", state_reason: null, title: c.title, body: c.body, labels: c.labels.map((name) => ({ name })),
        html_url: `https://github.com/${REPO}/issues/${n}`, created_at: NOW.toISOString(), closed_at: null,
      };
      issues.push(issue);
      return issue;
    },
    setLabels: async () => undefined,
    stateAndLabels: async () => ({ state: "OPEN", labels: [] }),
  };
  return { store, created, issues, pagesAsked };
}

/** A story of a fault that is already on GitHub (with its marker), as a listing shows it. */
const markedIssue = (f: ProductFault, n: number): RestIssue => ({
  number: n, state: "open", state_reason: null, title: "t", body: `x\n\n${faultMarker(REPO, f.id)}`, labels: [],
  html_url: `https://github.com/${REPO}/issues/${n}`, created_at: NOW.toISOString(), closed_at: null,
});

const pendingAt = (f: ProductFault) => saveFaultStory(f.id, () => ({ at: NOW.toISOString(), pending: { at: NOW.toISOString() } }), NOW, file);

function deps(over: Partial<FaultStoryDeps> = {}, s = memStore()): FaultStoryDeps {
  return {
    config: () => cfg(), names: () => NAMES, guard: (): Verdict => ({ go: true }), policy: () => ({ buildLabel: "build", allowed: true }),
    signIn: (_r, fn) => fn(), act: () => undefined, log: (m) => logs.push(m),
    record: (e, at) => recordStoryMade(e, { at: at ?? NOW, now: NOW, file: ledger, logFile: log }),
    budget: { left: () => left, spend: (n) => { left -= n; } },
    file, lock: (fn) => fn(), clean: CLEAN, store: () => s.store, visibility: async () => "private",
    ledgerFile: ledger, logFiles: [log], findingsFile: findings, ...over,
  };
}
const run = (over: Partial<FaultStoryDeps> = {}, s = memStore()) => fileFaultStories(NOW, deps(over, s));

describe("two faults waiting while each holds a pending mark (#1852 review)", () => {
  it("a complete listing without the story clears the pending mark, so both faults are taken in turn and one story is made", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    pendingAt(a);
    pendingAt(b);
    const s = memStore();
    left = 20; // room for both listings in one check
    const r = await run({ config: () => cfg({ per_day: 5, per_check: 1 }) }, s);
    // a waits: b's pending mark still holds the one place when a is looked at. b's listing clears it, and b takes the place.
    expect(r).toEqual({ made: 1, taken: 0 });
    expect(s.created).toHaveLength(1);
    expect(stories().get(b.id)?.issue).toBe(101);
    expect(stories().get(a.id)?.pending).toBeUndefined();
    expect(stories().get(a.id)?.issue).toBeUndefined();
    expect(problemOf(a)).toBe(faultLimitNote(5, 1));
  });
});

describe("the count of the stories made", () => {
  it("makes no story and says why when the count cannot be read, and the file is not overwritten", async () => {
    const f = fault(1);
    write(f);
    writeFileSync(ledger, "{ broken");
    const s = memStore();
    expect(await run({ madeToday: () => undefined }, s)).toEqual({ made: 0, taken: 0 });
    expect(problemOf(f)).toBe(FAULT_PROBLEM_COUNT);
    expect(s.created).toHaveLength(0);
    expect(readFileSync(ledger, "utf8")).toBe("{ broken");
  });

  it("counts #101 of one repository apart from #101 of another", async () => {
    const f = fault(1);
    write(f);
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: [{ at: "2026-01-10T01:00:00.000Z", detector: "product-fault", id: storyMadeId("acme/other", 101) }] }));
    pendingAt(f);
    const s = memStore();
    s.issues.push(markedIssue(f, 101)); // the story is on GitHub already; its record is lost
    expect(await run({}, s)).toEqual({ made: 1, taken: 1 });
    const read = readLedger(ledger);
    expect(read.ok && read.entries.map((e) => e.id).sort()).toEqual([storyMadeId("acme/other", 101), storyMadeId(REPO, 101)].sort());
    expect(countMade(new Date("2026-01-10T00:00:00.000Z"), { file: ledger, logFiles: [log], now: NOW })).toBe(2);
  });

  it("keeps the pending mark when the story cannot be counted, and counts it at the next check without a second story", async () => {
    const f = fault(1);
    write(f);
    const s = memStore();
    const r1 = await run({ record: () => { throw new Error("count locked"); } }, s);
    expect(r1.made).toBe(1);
    expect(logs.join("\n")).toContain("made but not counted");
    expect(stories().get(f.id)?.issue).toBeUndefined();
    const pendingAt1 = stories().get(f.id)!.pending!.at;
    left = 6;
    const times: (Date | undefined)[] = [];
    const r2 = await run({ record: (e, at) => { times.push(at); return recordStoryMade(e, { at: at ?? NOW, now: NOW, file: ledger, logFile: log }); } }, s);
    expect(r2).toEqual({ made: 1, taken: 1 });
    expect(s.created).toHaveLength(1);
    expect(times[0]).toEqual(new Date(pendingAt1));
    expect(stories().get(f.id)?.issue).toBe(101);
    expect(stories().get(f.id)).not.toHaveProperty("pending");
  });

  it("holds the day's place of a pending story while its listing fails, so another fault makes no story", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    pendingAt(a);
    const s = memStore({ failLists: 1 });
    left = 20;
    await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s);
    expect(s.created).toHaveLength(0);
    expect(stories().get(a.id)?.pending).toBeDefined();
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
  });
});

/** A Reporter story made today that only the findings file has. */
const reporterStory = () => writeFileSync(findings, JSON.stringify({ version: 1, findings: [{
  detector: "monitor", fingerprint: "fp", severity: "minor", summary: "s", firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), count: 1, gone: false, evidence: {},
  report: { repo: REPO, issue: 7, url: "https://example.invalid/7", at: "2026-01-10T03:00:00.000Z", seen: 1 },
}] }));

describe("stories of the Reporter in the findings file (#1985)", () => {
  it("counts it against the daily limit, so no product-fault story is made", async () => {
    const f = fault(1);
    write(f);
    reporterStory();
    const s = memStore();
    expect(await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s)).toEqual({ made: 0, taken: 0 });
    expect(s.created).toHaveLength(0);
    expect(problemOf(f)).toBe(faultLimitNote(1, 3));
  });

  it("leaves room when the limit is 2: one story is made and the count file has both", async () => {
    write(fault(1));
    reporterStory();
    const s = memStore();
    expect((await run({ config: () => cfg({ per_day: 2, per_check: 3 }) }, s)).made).toBe(1);
    const r = readLedger(ledger);
    expect(r.ok && r.entries).toHaveLength(2);
  });

  it("a story whose count write failed is kept by its log line; the limit counts it once the count file is repaired", async () => {
    // The chain of the Reporter's record with real files: the count write fails (the count file is broken), the log line is written as
    // the watcher's fallback does, and the next counts read it from the log.
    const f = fault(1);
    write(f);
    const AT = new Date("2026-01-10T03:00:00.000Z");
    const e: LogEntry = { event: "story-made", detector: "monitor", repo: REPO, issue: 7, id: storyMadeId(REPO, 7) };
    writeFileSync(ledger, "{ broken");
    expect(() => recordStoryMade(e, { at: AT, now: NOW, file: ledger, logFile: log })).toThrow();
    writeLog(e, { now: AT, file: log });
    const s = memStore();
    expect(await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s)).toEqual({ made: 0, taken: 0 });
    expect(problemOf(f)).toBe(FAULT_PROBLEM_COUNT);
    expect(readFileSync(ledger, "utf8")).toBe("{ broken");
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: [] }));
    expect(await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s)).toEqual({ made: 0, taken: 0 });
    expect(problemOf(f)).toBe(faultLimitNote(1, 3));
    expect(s.created).toHaveLength(0);
    expect(countMade(new Date("2026-01-10T00:00:00.000Z"), { file: ledger, logFiles: [log], now: NOW })).toBe(1);
  });

  it("makes no story and says so when the findings file cannot be read", async () => {
    const f = fault(1);
    write(f);
    writeFileSync(findings, "{ broken");
    const s = memStore();
    expect(await run({}, s)).toEqual({ made: 0, taken: 0 });
    expect(problemOf(f)).toBe(FAULT_PROBLEM_COUNT);
    expect(readFileSync(findings, "utf8")).toBe("{ broken");
  });
});

describe("one count of the day limit for both writers (#1990)", () => {
  const todayRef = { repo: "acme/app", issue: 7, at: NOW.toISOString() };

  it("finding 1: a never-tried fault does not take the place of a pending create whose story exists", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    saveFaultStory(a.id, () => ({ at: NOW.toISOString(), pending: { at: NOW.toISOString() }, tried: "2026-01-10T10:00:00.000Z" }), NOW, file);
    const s = memStore();
    s.issues.push(markedIssue(a, 101));
    left = 20;
    expect(await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s)).toEqual({ made: 1, taken: 1 });
    expect(s.created).toHaveLength(0);
    expect(stories().get(a.id)?.issue).toBe(101);
    expect(stories().get(a.id)?.pending).toBeUndefined();
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
    expect(stories().get(b.id)?.tried).toBeUndefined();
    left = 20;
    await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s);
    expect(s.created).toHaveLength(0);
  });

  it("counts a Reporter story that only its finding still refers to", async () => {
    const f = fault(1);
    write(f);
    const s = memStore();
    await run({ config: () => cfg({ per_day: 1, per_check: 3 }), reported: () => [todayRef] }, s);
    expect(s.created).toHaveLength(0);
    expect(problemOf(f)).toBe(faultLimitNote(1, 3));
  });

  it("makes no story when the Reporter's references cannot be read", async () => {
    const f = fault(1);
    write(f);
    const s = memStore();
    await run({ reported: () => undefined }, s);
    expect(s.created).toHaveLength(0);
    expect(problemOf(f)).toBe(FAULT_PROBLEM_COUNT);
  });

  it("a reference already in the count is not counted twice", async () => {
    const f = fault(1);
    write(f);
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: [{ at: NOW.toISOString(), detector: "restart-loop", id: storyMadeId("acme/app", 7), repo: "acme/app", issue: 7 }] }));
    const s = memStore();
    await run({ config: () => cfg({ per_day: 2, per_check: 3 }), reported: () => [todayRef] }, s);
    expect(s.created).toHaveLength(1);
  });

  it("the default reads the monitor findings file, and a damaged reference makes no story", async () => {
    const f = fault(1);
    write(f);
    const ff = findingsFile();
    mkdirSync(dirname(ff), { recursive: true });
    const finding = (report: unknown) => ({ detector: "d", fingerprint: "d|1", severity: "minor", summary: "s", firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), count: 1, gone: false, evidence: {}, report });
    try {
      writeFileSync(ff, JSON.stringify({ version: 1, findings: [finding({ repo: "acme/app", issue: 7, url: "https://example.invalid/7", at: NOW.toISOString(), seen: 1 })] }));
      const s = memStore();
      await run({ config: () => cfg({ per_day: 1, per_check: 3 }) }, s);
      expect(s.created).toHaveLength(0);
      expect(problemOf(f)).toBe(faultLimitNote(1, 3));
      writeFileSync(ff, JSON.stringify({ version: 1, findings: [finding({ repo: "acme/app", issue: 7, at: "not a time" })] }));
      await run({}, memStore());
      expect(problemOf(f)).toBe(FAULT_PROBLEM_COUNT);
    } finally {
      rmSync(ff, { force: true });
    }
  });
});

describe("turn-taking", () => {
  it("a pending fault whose listing keeps failing does not stop another fault's story at the next check", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    pendingAt(a);
    await run({}, memStore({ failLists: 1 }));
    expect(stories().get(a.id)?.tried).toBeDefined();
    expect(stories().get(b.id)?.tried).toBeUndefined();
    left = 6;
    const s = memStore();
    await run({}, s);
    expect(stories().get(b.id)?.issue).toBe(101);
    expect(stories().get(a.id)?.pending).toBeDefined();
  });

  it("a fault whose listing keeps failing does not block the one after it", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    // budget of 6 calls: the older fault a is tried first and its listing fails, which uses the budget of this check
    await run({}, memStore({ failLists: 1 }));
    expect(stories().get(a.id)?.tried).toBeDefined();
    expect(stories().get(b.id)?.tried).toBeUndefined();
    // at the next check b is first (never tried), so its story is made
    left = 6;
    const s = memStore();
    await run({}, s);
    expect(s.created).toHaveLength(1);
    expect(stories().get(b.id)?.issue).toBe(101);
    expect(stories().get(a.id)?.issue).toBeUndefined();
  });

  it("orders the faults by the time of their last try, a pending one as the others: never tried first", () => {
    const a = fault(1);
    const b = fault(2);
    const c = fault(3);
    const repos = new Set([REPO]);
    const at = (t: string): FaultStory => ({ at: NOW.toISOString(), tried: t });
    const m = new Map<string, FaultStory>([[a.id, at("2026-01-10T10:00:00.000Z")], [b.id, at("2026-01-10T09:00:00.000Z")]]);
    expect(faultsWantingStory([a, b, c], m, repos).map((f) => f.id)).toEqual([c.id, b.id, a.id]);
    m.set(a.id, { at: NOW.toISOString(), tried: "2026-01-10T10:00:00.000Z", pending: { at: NOW.toISOString() } });
    expect(faultsWantingStory([a, b, c], m, repos).map((f) => f.id)).toEqual([c.id, b.id, a.id]);
  });

  it("gives a story the id of its normalized repository and issue, in at most 40 characters", () => {
    expect(storyMadeId("acme/shop", 101)).toBe(storyMadeId("Acme/Shop.git", 101));
    expect(storyMadeId("acme/other", 101)).not.toBe(storyMadeId("acme/shop", 101));
    expect(storyMadeId("acme/shop", 9_007_199_254_740_991).length).toBeLessThanOrEqual(40);
  });
});

describe("the call budget counts the listing's extra page (#1844)", () => {
  it("charges the pages, the extra page, the visibility and the create: a story of six calls uses all but one", async () => {
    write(fault(1));
    const s = memStore();
    await run({}, s);
    // 6 left: 3 are kept back, 1 for the extra page, so 2 pages are read; 2 + 1 + visibility + create = 5 calls
    expect(s.pagesAsked).toEqual([2]);
    expect(s.created).toHaveLength(1);
    expect(left).toBe(1);
  });

  it("starts no candidate with fewer than 5 calls left", async () => {
    write(fault(1));
    const s = memStore();
    left = 4;
    expect(await run({}, s)).toEqual({ made: 0, taken: 0 });
    expect(s.pagesAsked).toEqual([]);
    expect(left).toBe(4);
  });
});
