import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Names } from "../src/monitor/clean.js";
import type { Verdict } from "../src/monitor/guard.js";
import { appendStoryLine, countStoriesMade, recordStoryMade, storyCounted } from "../src/monitor/story-ledger.js";
import { mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import { faultAccountId, owedFileOf, owedStoryNotes, readOwed, updateOwed } from "../src/product-faults/story-accounting.js";
import {
  FAULT_PROBLEM_CREATE, faultHeldNote, faultLimitNote, faultMarker, faultsWantingStory, fileFaultStories, type FaultStoryDeps,
} from "../src/product-faults/stories.js";
import { listProductFaults, readFaultStories, saveFaultStory, storiesFile, type FaultStory } from "../src/product-faults/story-files.js";

// The bug stories of product faults and their accounting (#1844), in process: the store is an in-memory fake, so no `gh` runs and no
// repository is built. The fake `gh` and the six-call pagination are in product-fault-stories.test.ts.

const REPO = "acme/shop";
const NOW = new Date("2026-01-10T12:00:00.000Z");
const TODAY = new Date("2026-01-10T00:00:00.000Z");
const NAMES: Names = { target: REPO, users: ["Zed Quinn"], emails: ["zed@example.invalid"], repos: [], watchers: [], complete: true };
const CLEAN = { scan: async (t: string) => t };
const SHA = "a".repeat(40);
const INV: FaultInvestigation = {
  at: "2026-01-09T00:00:00.000Z", base: SHA, verdict: "bug", commit: SHA, cause: "The parser drops the last line.",
  evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"],
};
const GO: Verdict = { go: true };

interface Issue {
  number: number;
  body: string;
  title: string;
  state: string;
  state_reason: null;
  labels: { name: string }[];
  html_url: string;
  created_at: string;
  closed_at: null;
}
/** An in-process store: its listing and its creates are the ones of GitHub as the flow reads them. */
function memory(seed: Issue[] = [], failTitle?: string) {
  const s = { issues: [...seed], created: [] as { title: string; body: string; labels: string[] }[], listed: 0 };
  const store = {
    listAll: async (): Promise<{ issues: Issue[]; cut: boolean }> => {
      s.listed++;
      return { issues: s.issues.slice(), cut: false };
    },
    create: async (o: { title: string; body: string; labels: string[] }): Promise<Issue> => {
      if (failTitle !== undefined && o.title.includes(failTitle)) throw new Error("GitHub did not answer");
      const number = 101 + s.issues.length;
      const issue: Issue = { number, body: o.body, title: o.title, state: "open", state_reason: null, labels: [], html_url: `https://github.com/${REPO}/issues/${number}`, created_at: "2026-01-10T00:00:00Z", closed_at: null };
      s.issues.push(issue);
      s.created.push(o);
      return issue;
    },
    setLabels: async (): Promise<void> => undefined,
    stateAndLabels: async () => ({ state: "OPEN", labels: [] as { name: string }[] }),
  };
  return { s, store: () => store as never };
}
type Memory = ReturnType<typeof memory>;

/** An open issue of the repository that holds the marker of the fault, as GitHub would list it. */
const markedIssue = (f: ProductFault, n: number): Issue => ({
  number: n, body: `x\n\n${faultMarker(REPO, f.id)}`, title: "t", state: "open", state_reason: null, labels: [],
  html_url: `https://github.com/${REPO}/issues/${n}`, created_at: "2026-01-10T00:00:00Z", closed_at: null,
});

const fault = (n: number, over: Partial<ProductFault> = {}): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom in the parser ${n}\nat f (app.js:${n}:2)` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  investigation: { ...INV, at: `2026-01-0${n + 1}T00:00:00.000Z` },
  ...over,
});

let tmp: string;
let file: string;
let left: number;
let logs: string[];
let mem: Memory;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "product-fault-accounting-"));
  file = join(tmp, "product-faults.json");
  left = 6;
  logs = [];
  mem = memory();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ledger = (): string => join(tmp, "monitor-stories.jsonl");
const log = (): string => join(tmp, "monitor-log.jsonl");
const write = (...faults: ProductFault[]): void => writeFileSync(file, JSON.stringify({ version: 1, faults }));
const stories = () => readFaultStories(file).map;
const problemOf = (f: ProductFault) => listProductFaults(REPO, file).faults.find((x) => x.id === f.id)?.problem;
const cfg = (limits: { per_day?: number; per_check?: number } = {}): Config =>
  ConfigSchema.parse({ monitor: { report_limits: { per_day: 5, per_check: 3, ...limits } }, product_signals: { repositories: { [REPO]: {} } } });
const ONE_A_DAY = { config: () => cfg({ per_day: 1, per_check: 3 }) };
const holdLock = (): void => {
  mkdirSync(join(tmp, "monitor-stories.lock"));
  writeFileSync(join(tmp, "monitor-stories.lock", "pid"), String(process.pid));
};
const releaseLock = (): void => rmSync(join(tmp, "monitor-stories.lock"), { recursive: true, force: true });
const ledgerLines = (): string[] => readFileSync(ledger(), "utf8").trim().split("\n");

/** The deps of a check: the in-process store, the real counts (the ledger and the logs), and no sign-in or GitHub call. */
const deps = (over: Partial<FaultStoryDeps> = {}): FaultStoryDeps => ({
  config: () => cfg(), names: () => NAMES, guard: () => GO, policy: () => ({ buildLabel: "build", allowed: true }),
  signIn: (_r, fn) => fn(), act: () => undefined, log: (m) => logs.push(m),
  record: (e, at) => recordStoryMade(e, { ledger: ledger(), logFile: log(), at: at ?? NOW, waitMs: 0 }),
  budget: { left: () => left, spend: (n) => { left -= n; } },
  file, lock: (fn) => fn(), clean: CLEAN, store: mem.store, visibility: async () => "private", search: async () => [],
  ledger: ledger(), logFiles: [log()], ledgerWaitMs: 0,
  ...over,
});
const run = (over: Partial<FaultStoryDeps> = {}) => fileFaultStories(NOW, deps(over));

describe("the call budget and the order of the candidates", () => {
  it("starts a candidate only with 5 calls left: a listing page, its extra page and the reserve", async () => {
    write(fault(1));
    left = 4;
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(mem.s.listed).toBe(0);
  });

  it("lets a fault whose create keeps failing give way: the next check makes the story of the other one", async () => {
    mem = memory([], "TypeError 1");
    write(fault(1), fault(2));
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(problemOf(fault(1))).toBe(FAULT_PROBLEM_CREATE);
    left = 6;
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(mem.s.created.map((c) => c.title)).toEqual(["Product fault: TypeError 2"]);
  });

  it("orders faults never tried first, then the one tried longest ago, then by verdict age", () => {
    const [a, b, c] = [fault(1), fault(2), fault(3)] as [ProductFault, ProductFault, ProductFault];
    const map = new Map<string, FaultStory>([
      [a.id, { at: NOW.toISOString(), tried: "2026-01-10T11:00:00.000Z" }],
      [b.id, { at: NOW.toISOString(), tried: "2026-01-10T10:00:00.000Z" }],
    ]);
    expect(faultsWantingStory([a, b, c], map, new Set([REPO])).map((f) => f.id)).toEqual([c.id, b.id, a.id]);
  });
});

describe("the accounting of a story", () => {
  it("keeps a story owed while its ledger line is not written, counts it, and writes the line later with its own time", async () => {
    const [a, b] = [fault(1), fault(2)] as [ProductFault, ProductFault];
    write(a, b);
    holdLock();
    left = 20; // room for both candidates: the create of the first and the listing of the second
    expect(await run(ONE_A_DAY)).toEqual({ made: 1, taken: 0 });
    expect(stories().get(a.id)?.issue).toBe(101);
    expect(stories().get(a.id)?.pending).toBeUndefined();
    expect(readOwed(file)?.get(a.id)).toEqual({ repo: REPO, issue: 101, at: NOW.toISOString() });
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
    // the log goes (rotation): the owed story still counts, from the owed file
    rmSync(log());
    expect(countStoriesMade(TODAY, { ledger: ledger(), files: [log()], extra: owedStoryNotes(file) })).toBe(1);
    expect(countStoriesMade(TODAY, { ledger: ledger(), files: [log()] })).toBe(0);
    // the lock is free: the next check writes the line with the time the story was made, and the owed entry is gone
    releaseLock();
    left = 6;
    expect(await run(ONE_A_DAY)).toEqual({ made: 0, taken: 0 });
    expect(ledgerLines()).toHaveLength(1);
    expect(JSON.parse(ledgerLines()[0]!)).toMatchObject({ at: NOW.toISOString(), issue: 101, rk: REPO });
    expect(readOwed(file)?.size).toBe(0);
    expect(mem.s.created).toHaveLength(1);
  });

  it("keeps the story when both the ledger and the log fail: the owed file holds it, and the next check writes it", async () => {
    const [a, b] = [fault(1), fault(2)] as [ProductFault, ProductFault];
    write(a, b);
    const blocker = join(tmp, "blocker");
    writeFileSync(blocker, "x"); // the ledger and the log sit under a regular file: neither write works
    const badLedger = join(blocker, "monitor-stories.jsonl");
    const badLog = join(blocker, "monitor-log.jsonl");
    left = 20;
    expect(await run({ ...ONE_A_DAY, ledger: badLedger, logFiles: [badLog], record: (e, at) => recordStoryMade(e, { ledger: badLedger, logFile: badLog, at: at ?? NOW, waitMs: 0 }) }))
      .toEqual({ made: 1, taken: 0 });
    // the pending mark goes only after the owed entry is saved
    expect(stories().get(a.id)).toMatchObject({ issue: 101 });
    expect(stories().get(a.id)?.pending).toBeUndefined();
    expect(readOwed(file)?.get(a.id)).toEqual({ repo: REPO, issue: 101, at: NOW.toISOString() });
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
    left = 20;
    await run(ONE_A_DAY);
    expect(ledgerLines()).toHaveLength(1);
    expect(readOwed(file)?.size).toBe(0);
    expect(mem.s.created).toHaveLength(1);
  });

  it("keeps the owed story when an older version rewrites the stories file, and still writes its line", async () => {
    const a = fault(1);
    write(a);
    holdLock();
    expect(await run(ONE_A_DAY)).toEqual({ made: 1, taken: 0 });
    // an older version rewrites the stories file with the fields it knows (it drops `pending` and `tried`)
    const old = JSON.parse(readFileSync(storiesFile(file), "utf8")) as { stories: Record<string, { at: string; issue?: number; url?: string }> };
    writeFileSync(storiesFile(file), JSON.stringify({ version: 1, stories: Object.fromEntries(Object.entries(old.stories).map(([id, e]) => [id, { at: e.at, issue: e.issue, url: e.url }])) }));
    expect(readOwed(file)?.get(a.id)).toEqual({ repo: REPO, issue: 101, at: NOW.toISOString() });
    releaseLock();
    left = 6;
    await run(ONE_A_DAY);
    expect(ledgerLines()).toHaveLength(1);
    expect(readOwed(file)?.size).toBe(0);
  });

  it("keeps every owed entry while the ledger lock is held, and settles them all in one batch when it is free", async () => {
    const [a, b] = [fault(1), fault(2)] as [ProductFault, ProductFault];
    write(a, b);
    updateOwed(file, (m) => {
      m.set(a.id, { repo: REPO, issue: 101, at: NOW.toISOString() });
      m.set(b.id, { repo: REPO, issue: 102, at: NOW.toISOString() });
    });
    holdLock();
    await run();
    expect(readOwed(file)?.size).toBe(2);
    releaseLock();
    await run();
    expect(readOwed(file)?.size).toBe(0);
    expect(ledgerLines()).toHaveLength(2);
  });

  it("recovers a story whose create answer got lost before any new story, even when that fault was tried earlier", async () => {
    const [a, b] = [fault(1), fault(2)] as [ProductFault, ProductFault];
    write(a, b);
    mem = memory([markedIssue(a, 77)]);
    saveFaultStory(a.id, () => ({ at: NOW.toISOString(), pending: { at: NOW.toISOString() }, tried: NOW.toISOString() }), NOW, file);
    left = 20;
    expect(await run(ONE_A_DAY)).toEqual({ made: 1, taken: 1 });
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
    expect(mem.s.created).toHaveLength(0);
  });

  it("does not take the issue number of another repository for this fault's story", async () => {
    const f = fault(1);
    write(f);
    mem = memory([markedIssue(f, 77)]);
    saveFaultStory(f.id, () => ({ at: NOW.toISOString(), pending: { at: NOW.toISOString() } }), NOW, file);
    appendStoryLine({ event: "story-made", detector: "product-fault", repo: "acme/other", issue: 77, id: "pf-77" }, NOW, { ledger: ledger() });
    expect(await run()).toEqual({ made: 1, taken: 1 });
    expect(ledgerLines().join("\n")).toContain(faultAccountId(REPO, f.id));
  });

  it("writes no second line for a story the ledger has, an older line of the same repository in any letter case included", async () => {
    const f = fault(1);
    write(f);
    mem = memory([markedIssue(f, 77)]);
    saveFaultStory(f.id, () => ({ at: NOW.toISOString(), pending: { at: NOW.toISOString() } }), NOW, file);
    appendStoryLine({ event: "story-made", detector: "product-fault", repo: "Acme/Shop", issue: 77, id: "pf-77" }, NOW, { ledger: ledger() });
    expect(await run()).toEqual({ made: 0, taken: 1 });
    expect(ledgerLines()).toHaveLength(1);
    expect(storyCounted({ repo: REPO, issue: 77, id: faultAccountId(REPO, f.id) }, { ledger: ledger() })).toBe(true);
  });
});

describe("the files that cannot be read", () => {
  it("holds every story when the owed file cannot be read, and says why", async () => {
    const a = fault(1);
    write(a);
    writeFileSync(owedFileOf(file), "not json");
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(mem.s.listed).toBe(0);
    expect(problemOf(a)).toBe(faultHeldNote("the owed story file cannot be read"));
  });

  it("makes no story and says why when the story count file cannot be read", async () => {
    const a = fault(1);
    write(a);
    mkdirSync(ledger());
    expect(await run({ madeToday: undefined, madeSince: undefined })).toEqual({ made: 0, taken: 0 });
    expect(mem.s.listed).toBe(0);
    expect(problemOf(a)).toBe(faultHeldNote("the story count file monitor-stories.jsonl cannot be read"));
  });
});
