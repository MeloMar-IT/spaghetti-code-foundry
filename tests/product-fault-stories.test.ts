import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { withAuthLock } from "../src/auth/store.js";
import { addCredential, removeCredentialsLocked } from "../src/credentials/store.js";
import type { Names } from "../src/monitor/clean.js";
import type { LogEntry, Verdict } from "../src/monitor/guard.js";
import { countStoriesMade, recordStoryMade } from "../src/monitor/story-ledger.js";
import { faultAccountId } from "../src/product-faults/story-accounting.js";
import { mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import {
  FAULT_HOTFIX_LABEL, FAULT_NO_STORY_AUTONOMY, FAULT_NO_WATCHER, FAULT_PROBLEM_CREATE, FAULT_PROBLEM_PENDING, FAULT_PROBLEM_SEARCH, FAULT_PROBLEM_TEXT, faultFullText, faultHeldNote, faultLimitNote, faultMarker,
  faultHash, faultStory, faultsWantingStory, fileFaultStories, issueWithMarker, type FaultStoryDeps, type FaultStoryInput,
} from "../src/product-faults/stories.js";
import { listProductFaults, readFaultStories, readHotfixFile, readProductFault, recordIntake, saveFaultStory, storiesFile, type FaultStory } from "../src/product-faults/story-files.js";
import type { RestIssue } from "../src/github.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// The bug story of a product fault (#1804): the fake `gh` makes the issues, the guard, the policy and the cleaning scan are injected.

const REPO = "acme/shop";
const NOW = new Date("2026-01-10T12:00:00.000Z");
const NAMES: Names = { target: REPO, users: ["Zed Quinn"], emails: ["zed@example.invalid"], repos: [], watchers: [], complete: true };
const CLEAN = { scan: async (t: string) => t };
const SHA = "a".repeat(40);
const INV: FaultInvestigation = {
  at: "2026-01-09T00:00:00.000Z", base: SHA, verdict: "bug", commit: SHA, cause: "The parser drops the last line.",
  evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"],
};
const GO: Verdict = { go: true };
const BREAKER: Verdict = { go: false, reason: "breaker", note: "the circuit breaker is open" };

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let tmp: string;
let file: string;
let records: LogEntry[];
let acts: string[];
let logs: string[];
let left: number;

beforeEach(() => {
  kc = fakeKeychain();
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "product-fault-stories-"));
  file = join(tmp, "product-faults.json");
  Object.assign(process.env, { FAKE_GH_STORIES: "1", FAKE_GH_REPO_VISIBILITY: "private" });
  records = [];
  acts = [];
  logs = [];
  left = 6;
});
afterEach(() => {
  gh.restore();
  kc.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const cfg = (limits: { per_day?: number; per_check?: number } = {}, extra: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({ monitor: { report_limits: { per_day: 5, per_check: 3, ...limits } }, product_signals: { repositories: { [REPO]: {} } }, ...extra });

const fault = (n: number, over: Partial<ProductFault> = {}, inv: Partial<FaultInvestigation> | null = {}): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom in the parser ${n}\nat f (app.js:${n}:2)` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  ...(inv === null ? {} : { investigation: { ...INV, at: `2026-01-0${n + 1}T00:00:00.000Z`, ...inv } }),
  ...over,
});
const write = (...faults: ProductFault[]) => writeFileSync(file, JSON.stringify({ version: 1, faults }));
const stories = () => readFaultStories(file).map;
const problemOf = (f: ProductFault) => listProductFaults(REPO, file).faults.find((x) => x.id === f.id)?.problem;

const deps = (over: Partial<FaultStoryDeps> = {}): FaultStoryDeps => ({
  config: () => cfg(), names: () => NAMES, guard: () => GO, policy: () => ({ buildLabel: "build", allowed: true }),
  signIn: (_r, fn) => fn(), act: (m) => acts.push(m), log: (m) => logs.push(m), record: (e) => { records.push(e); return true; },
  budget: { left: () => left, spend: (n) => { left -= n; } },
  file, lock: (fn) => fn(), clean: CLEAN, madeToday: () => 0, madeSince: () => 0, ledger: ledger(), logFiles: [join(tmp, "monitor-log.jsonl")], ...over,
});
const ledger = (): string => join(tmp, "monitor-stories.jsonl");
const run = (over: Partial<FaultStoryDeps> = {}) => fileFaultStories(NOW, deps(over));
const bodyOf = (n = 0) => gh.createdBodies()[n]!.body;
/** An open issue of the repository that holds the marker of the fault, as GitHub would list it. */
const markedIssue = (f: ProductFault, n: number): FakeIssue => ({
  number: n, state: "open", state_reason: null, title: "t", body: `x\n\n${faultMarker(REPO, f.id)}`, labels: [], html_url: `https://github.com/${REPO}/issues/${n}`,
  created_at: "2026-01-10T00:00:00Z", closed_at: null,
});

describe("a story for a bug in a private repository", () => {
  it("makes one story with the build label, the marker last, the cause, the evidence, the files and the fenced text", async () => {
    const f = fault(1);
    write(f);
    expect(await run()).toEqual({ made: 1, taken: 0 });
    const made = gh.createdBodies();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: "Product fault: TypeError 1", labels: ["build"] });
    const body = bodyOf();
    expect(body.trimEnd().endsWith(faultMarker(REPO, f.id))).toBe(true);
    expect(body).toContain("Cause: The parser drops the last line.");
    expect(body).toContain("Evidence (observed): The fault names the parser.");
    expect(body).toContain("`src/app.js`");
    expect(body).toContain(`\`${SHA}\``);
    expect(body).toContain("Seen 1 time");
    expect(body).toContain("```text\nboom in the parser 1\nat f (app.js:1:2)\n```");
    expect(body).toContain("First frame: `at f (app.js:1:2)`");
    expect(stories().get(f.id)).toMatchObject({ issue: 101, url: `https://github.com/${REPO}/issues/101` });
    expect(stories().get(f.id)).not.toHaveProperty("pending");
    expect(records).toEqual([{ event: "story-made", detector: "product-fault", fingerprint: f.id, repo: REPO, issue: 101, id: faultAccountId(REPO, f.id) }]);
    expect(listProductFaults(REPO, file).faults[0]).toMatchObject({ verdict: "bug", story: { issue: 101 } });
  });

  it("makes no second story at the next check, and takes the story up again when its record is gone", async () => {
    const f = fault(1);
    write(f);
    await run();
    expect(await run()).toEqual({ made: 0, taken: 0 });
    rmSync(storiesFile(file));
    left = 6; // a check has its own budget
    expect(await run()).toEqual({ made: 0, taken: 1 });
    expect(gh.createdBodies()).toHaveLength(1);
    expect(stories().get(f.id)?.issue).toBe(101);
    expect(records).toHaveLength(1);
  });

  it("takes up a closed story with the marker, and ignores a pull request that holds it", async () => {
    const f = fault(1);
    write(f);
    const marked = (n: number, over: Partial<FakeIssue>): FakeIssue => ({
      number: n, state: "closed", state_reason: "completed", title: "t", body: `x\n\n${faultMarker(REPO, f.id)}`, labels: [{ name: "build" }],
      html_url: `https://github.com/${REPO}/issues/${n}`, created_at: "2026-01-01T00:00:00Z", closed_at: "2026-01-02T00:00:00Z", ...over,
    });
    gh.setBugIssues([marked(7, { pull_request: {} }), marked(9, {})]);
    expect(await run()).toEqual({ made: 0, taken: 1 });
    expect(stories().get(f.id)?.issue).toBe(9);
    expect(gh.createdBodies()).toHaveLength(0);
  });

  it("takes up the story that the search finds when the listing is cut short, and creates none", async () => {
    const f = fault(1);
    write(f);
    const asked: string[] = [];
    const store = () => ({
      listAll: async () => ({ issues: [], cut: true }),
      create: async () => { throw new Error("no create expected"); },
      setLabels: async () => undefined,
      stateAndLabels: async () => ({ state: "OPEN", labels: [] }),
    });
    const search = async (_repo: string, needle: string) => {
      asked.push(needle);
      return [markedIssue(f, 77)] as never;
    };
    expect(await run({ store, search })).toEqual({ made: 0, taken: 1 });
    expect(asked).toEqual([faultHash(REPO, f.id)]);
    expect(stories().get(f.id)?.issue).toBe(77);
  });

  it("makes the story when neither the cut listing nor the search has the marker, so a repository past the listing cap is not blocked", async () => {
    process.env.FAKE_GH_PAGES_FULL = "1";
    const f = fault(1);
    write(f);
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(gh.ghLog()).toContain("search/issues?");
    expect(gh.createdBodies()).toHaveLength(1);
    expect(problemOf(f)).toBeUndefined();
  });

  it("never makes a second story from a search miss while a tried create is pending, however old, and keeps the pending mark", async () => {
    process.env.FAKE_GH_PAGES_FULL = "1";
    const f = fault(1);
    write(f);
    for (const ageMs of [60_000, 2 * 3600_000, 30 * 24 * 3600_000]) {
      saveFaultStory(f.id, () => ({ at: NOW.toISOString(), pending: { at: new Date(NOW.getTime() - ageMs).toISOString() } }), NOW, file);
      left = 6;
      expect(await run()).toEqual({ made: 0, taken: 0 });
      expect(gh.createdBodies()).toHaveLength(0);
      expect(problemOf(f)).toBe(FAULT_PROBLEM_PENDING);
      expect(stories().get(f.id)?.pending).toBeDefined();
    }
  });

  it("reads the search with a fixed hash, and gives up with a reason when the search fails", async () => {
    process.env.FAKE_GH_PAGES_FULL = "1";
    process.env.FAKE_GH_FAIL_ON = "search/issues";
    try {
      const f = fault(1);
      write(f);
      expect(await run()).toEqual({ made: 0, taken: 0 });
      expect(gh.createdBodies()).toHaveLength(0);
      expect(problemOf(f)).toBe(FAULT_PROBLEM_SEARCH);
    } finally {
      delete process.env.FAKE_GH_FAIL_ON;
    }
  });

  it("charges every listing page, the visibility, the search and the create against the one budget", async () => {
    const f = fault(1);
    write(f);
    const spent: number[] = [];
    const listed: number[] = [];
    const store = () => ({
      listAll: async (o: { pages: number }) => {
        listed.push(o.pages);
        return { issues: [], cut: o.pages === 2 };
      },
      create: async () => ({ number: 9, html_url: "https://github.com/acme/shop/issues/9" }) as never,
      setLabels: async () => undefined,
      stateAndLabels: async () => ({ state: "OPEN", labels: [] }),
    });
    let calls = 6;
    const r = await run({
      store, visibility: async () => "private", search: async () => [],
      budget: { left: () => calls, spend: (n) => { spent.push(n); calls -= n; } },
    });
    expect(r).toEqual({ made: 1, taken: 0 });
    expect(listed).toEqual([2]); // six calls: two pages, the extra page, the visibility, the search (the listing was cut) and the create
    expect(spent.reduce((a, b) => a + b, 0)).toBe(6);
    expect(calls).toBe(0);
  });

  it("does not start a candidate that has too few calls left for a listing page and its reserve", async () => {
    const f = fault(1);
    write(f);
    let listedCalls = 0;
    const store = () => ({ listAll: async () => { listedCalls++; return { issues: [], cut: false }; }, create: async () => ({ number: 9, html_url: "" }) as never, setLabels: async () => undefined, stateAndLabels: async () => ({ state: "OPEN", labels: [] }) });
    const r = await run({ store, budget: { left: () => 3, spend: () => undefined } });
    expect(r).toEqual({ made: 0, taken: 0 });
    expect(listedCalls).toBe(0);
  });

  it("keeps the pending record and a reason when the create fails, and takes the story up later when it exists", async () => {
    process.env.FAKE_GH_FAIL_API = "create";
    const f = fault(1);
    write(f);
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(problemOf(f)).toBe(FAULT_PROBLEM_CREATE);
    expect(stories().get(f.id)?.pending).toBeDefined();
    expect(records).toEqual([]);
    delete process.env.FAKE_GH_FAIL_API;
    // The answer of a create that got lost: the story is there. It is taken up even when the day limit is used up.
    gh.setBugIssues([{ number: 55, state: "open", state_reason: null, title: "t", body: faultMarker(REPO, f.id), labels: [], html_url: `https://github.com/${REPO}/issues/55`, created_at: "2026-01-10T00:00:00Z", closed_at: null }]);
    left = 6;
    // The story is taken up and its missing accounting line is written, so it counts as made in this check.
    expect(await run({ madeToday: () => 5 })).toEqual({ made: 1, taken: 1 });
    expect(records.filter((e) => e.issue === 55)).toHaveLength(1);
    expect(stories().get(f.id)).toMatchObject({ issue: 55 });
    expect(stories().get(f.id)).not.toHaveProperty("pending");
    expect(stories().get(f.id)).not.toHaveProperty("problem");
  });

  it("finds the story again by its marker when it was made but the save failed, and the day count still holds it", async () => {
    const f = fault(1);
    write(f);
    const log = join(tmp, "monitor-log.jsonl");
    let locks = 0;
    const first = await run({
      record: (e) => recordStoryMade(e, { ledger: ledger(), logFile: log, at: NOW }),
      lock: (fn) => {
        locks += 1;
        // lock 1 is applyIntake at the start of the check, lock 2 the turn of the fault, lock 3 the pending save, lock 4 the story after the create
        if (locks === 4) throw new Error("disk full");
        return fn();
      },
    });
    expect(first.made).toBe(1);
    expect(logs.join("\n")).toContain("was made but not saved");
    expect(stories().get(f.id)?.issue).toBeUndefined();
    const today = new Date("2026-01-10T00:00:00.000Z");
    expect(countStoriesMade(today, { files: [log], ledger: ledger() })).toBe(1);
    // The next check finds the story by its marker: it is taken up, and its line is not written a second time.
    left = 6;
    expect(await run({ record: (e, at) => recordStoryMade(e, { ledger: ledger(), logFile: log, at: at ?? NOW }), logFiles: [log], madeToday: () => countStoriesMade(today, { files: [log], ledger: ledger() }) })).toEqual({ made: 0, taken: 1 });
    expect(gh.createdBodies()).toHaveLength(1);
    expect(stories().get(f.id)?.issue).toBe(101);
    expect(stories().get(f.id)).not.toHaveProperty("pending");
    expect(countStoriesMade(today, { files: [log], ledger: ledger() })).toBe(1);
    expect(readFileSync(ledger(), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("writes the missing accounting line of a story whose create answer got lost, with the time it was created, and that line holds the day limit", async () => {
    const a = fault(1);
    const b = fault(2);
    write(a, b);
    // The create of `a` ran on GitHub, but its answer was lost: the story is there and the record is still pending.
    const PENDING_AT = "2026-01-10T11:00:00.000Z";
    saveFaultStory(a.id, () => ({ at: NOW.toISOString(), pending: { at: PENDING_AT } }), NOW, file);
    gh.setBugIssues([markedIssue(a, 77)]);
    const log = join(tmp, "monitor-log.jsonl");
    const timesOfRecords: (Date | undefined)[] = [];
    left = 20; // room for both candidates in one check
    const r = await run({
      config: () => cfg({ per_day: 1, per_check: 3 }),
      record: (e, at) => { records.push(e); timesOfRecords.push(at); return recordStoryMade(e, { ledger: ledger(), logFile: log, at: at ?? NOW }); },
      logFiles: [log],
      madeToday: () => countStoriesMade(new Date("2026-01-10T00:00:00.000Z"), { files: [log], ledger: ledger() }),
    });
    expect(r).toEqual({ made: 1, taken: 1 });
    expect(records).toEqual([{ event: "story-made", detector: "product-fault", fingerprint: a.id, repo: REPO, issue: 77, id: faultAccountId(REPO, a.id) }]);
    // the second candidate is reached only with the budget it has left after the listing (a recovered story spends one listing page)
    expect(timesOfRecords[0]).toEqual(new Date(PENDING_AT));
    // Fault b waits: the day limit is used up by the recovered story, and nothing is created.
    expect(gh.createdBodies()).toHaveLength(0);
    expect(problemOf(b)).toBe(faultLimitNote(1, 3));
    expect(countStoriesMade(new Date("2026-01-10T00:00:00.000Z"), { files: [log], ledger: ledger() })).toBe(1);
  });
});

describe("the call budget, the turn of a fault and the accounting of its story (#1844)", () => {
  it("makes a story with at most 6 gh calls when every listing page is full, the extra page included, and spends the whole budget", async () => {
    process.env.FAKE_GH_PAGES_FULL = "1";
    write(fault(1));
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(gh.ghLog().match(/^gh /gm)).toHaveLength(6); // two pages, the extra page, the search, the visibility and the create
    expect(left).toBe(0);
  });

});

describe("a repository that is public or unreadable", () => {
  const f = () => fault(1);
  const noText = (body: string) => {
    expect(body).not.toContain("boom in the parser");
    expect(body).not.toContain("at f (app.js");
    expect(body).not.toContain("```");
    expect(body).toContain("The full text stays in the Foundry");
    expect(body.trimEnd().endsWith(faultMarker(REPO, f().id))).toBe(true);
  };

  it("gets only the summary, with no alert text and no first frame, and no link without a public address", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "public";
    write(f());
    await run();
    noText(bodyOf());
    expect(bodyOf()).toContain(`product fault ${f().id.slice(0, 12)}`);
    expect(bodyOf()).toContain("Cause: The parser drops the last line.");
  });

  it("links to the page of the fault in the Foundry when server.public_url is set", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "public";
    write(f());
    await run({ config: () => cfg({}, { server: { public_url: "https://foundry.example.invalid/" } }) });
    noText(bodyOf());
    expect(bodyOf()).toContain(`https://foundry.example.invalid/#/product-faults/${f().id}`);
  });

  it("takes the configured patterns out of the summary as well, not only out of the private text", async () => {
    process.env.FAKE_GH_REPO_VISIBILITY = "public";
    write(fault(1, { title: "codename-falcon crashed" }, { cause: "codename-falcon parser drops the line" }));
    await run({ guardOptions: { patterns: ["codename-[a-z]+"] } });
    expect(gh.createdBodies()).toHaveLength(1);
    expect(bodyOf()).not.toContain("codename-falcon");
    expect(gh.createdBodies()[0]!.title).not.toContain("codename-falcon");
    expect(bodyOf()).toContain("parser drops the line");
  });

  it("is treated as public when the visibility cannot be read", async () => {
    delete process.env.FAKE_GH_REPO_VISIBILITY;
    write(f());
    await run();
    noText(bodyOf());
  });

  it("is treated as public when the visibility call is rejected or throws", async () => {
    write(f());
    await run({ visibility: async () => "unknown" });
    noText(bodyOf());
  });
});

describe("the guard, the limits and the autonomy level", () => {
  it.each([
    ["the circuit breaker is open", BREAKER, "circuit breaker"],
    ["bug stories are switched off", { go: false, reason: "off", note: "bug stories are switched off" } as Verdict, "switched off"],
    ["quiet time after a restart", { go: false, reason: "cooldown", note: "quiet time after the restart" } as Verdict, "quiet time"],
    ["an unreadable state", { go: false, reason: "unreadable", note: "the state file monitor-guard.json cannot be read" } as Verdict, "cannot be read"],
  ])("makes no call to GitHub when %s, and keeps the reason", async (_n, verdict, word) => {
    const f = fault(1);
    write(f);
    expect(await run({ guard: () => verdict })).toEqual({ made: 0, taken: 0 });
    expect(gh.ghLog()).toBe("");
    expect(problemOf(f)).toBe(faultHeldNote(verdict.go ? "" : verdict.note));
    expect(problemOf(f)).toContain(word);
    expect(acts).toHaveLength(1);
    // The same reason again is not written or announced again.
    await run({ guard: () => verdict });
    expect(acts).toHaveLength(1);
  });

  it("makes no story when the guard changes while the text is cleaned", async () => {
    let guard: Verdict = GO;
    const f = fault(1);
    write(f);
    await run({ guard: () => guard, clean: { scan: async (t) => { guard = BREAKER; return t; } } });
    expect(gh.createdBodies()).toHaveLength(0);
    expect(problemOf(f)).toContain("circuit breaker");
  });

  it("makes no story when the autonomy level refuses a push, also when it changes during the work", async () => {
    const f = fault(1);
    write(f);
    await run({ policy: () => ({ buildLabel: "build", allowed: false }) });
    expect(gh.ghLog()).toBe("");
    expect(problemOf(f)).toBe(FAULT_NO_STORY_AUTONOMY);
    let asked = 0;
    await run({ policy: () => ({ buildLabel: "build", allowed: asked++ === 0 }) });
    expect(gh.createdBodies()).toHaveLength(0);
    expect(problemOf(f)).toBe(FAULT_NO_STORY_AUTONOMY);
  });

  it("makes no story for a repository without an issues watcher", async () => {
    const f = fault(1);
    write(f);
    await run({ policy: () => ({ allowed: true }) });
    expect(gh.ghLog()).toBe("");
    expect(problemOf(f)).toBe(FAULT_NO_WATCHER);
  });

  it("makes no story for a one-off, a person or a fault not yet judged, and shows `forPerson`", async () => {
    write(fault(1, {}, { verdict: "one-off" }), fault(2, {}, { verdict: "person", todo: "Renew the sign-in." }), fault(3, {}, { verdict: "template", why: "failed" }), fault(4, {}, null));
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(gh.ghLog()).toBe("");
    const list = listProductFaults(REPO, file).faults;
    expect(list.find((x) => x.title === "TypeError 2")).toMatchObject({ verdict: "person", forPerson: true });
    expect(list.find((x) => x.title === "TypeError 1")).toMatchObject({ verdict: "one-off" });
    expect(list.find((x) => x.title === "TypeError 1")).not.toHaveProperty("forPerson");
    expect(list.find((x) => x.title === "TypeError 3")).not.toHaveProperty("verdict");
  });

  it("makes no story when the day limit is used up, by anyone, and says why", async () => {
    const f = fault(1);
    write(f);
    await run({ config: () => cfg({ per_day: 2 }), madeToday: () => 2 });
    expect(gh.ghLog()).toBe("");
    expect(problemOf(f)).toBe(faultLimitNote(2, 3));
  });

  it("makes one story of two bugs with per_check 1, and none when this check made one already", async () => {
    write(fault(1), fault(2));
    left = 20; // room for both candidates in one check
    expect(await run({ config: () => cfg({ per_check: 1 }) })).toEqual({ made: 1, taken: 0 });
    expect(gh.createdBodies()).toHaveLength(1);
    expect(listProductFaults(REPO, file).faults.filter((x) => x.problem)).toHaveLength(1);
    left = 20;
    expect(await run({ config: () => cfg({ per_check: 1 }), madeSince: () => 1 })).toEqual({ made: 0, taken: 0 });
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("stops after 3 candidates, counting the failed ones, and when the call budget is spent", async () => {
    process.env.FAKE_GH_FAIL_API = "list";
    write(fault(1), fault(2), fault(3), fault(4));
    left = 100;
    await run({ config: () => cfg({ per_check: 3, per_day: 9 }) });
    expect(listProductFaults(REPO, file).faults.filter((x) => x.problem === FAULT_PROBLEM_SEARCH)).toHaveLength(3);
    delete process.env.FAKE_GH_FAIL_API;
    const before = gh.ghLog();
    left = 2;
    await run();
    expect(gh.ghLog()).toBe(before);
  });
});

describe("what the story may hold", () => {
  const userId = randomUUID();
  // The credential record is in the data folder of the whole file: it goes when the test is over, so the next test has a keychain that matches it.
  afterEach(() => {
    withAuthLock(() => removeCredentialsLocked(userId));
  });

  it("leaves out names, e-mail addresses, stored secrets and configured patterns, in the story and in the text", async () => {
    addCredential({ userId, type: "token", name: "t-one", secret: "placeholder-token-one-not-real-0001" }, { ownerOk: () => true });
    const f = fault(1, {
      title: "Zed Quinn hit TypeError", frame: "at f (zed@example.invalid)",
      text: "Zed Quinn wrote from zed@example.invalid\ntoken placeholder-token-one-not-real-0001 seen\nsee codename-falcon here\nalso /Users/someone/app/index.js:3",
    }, { cause: "Zed Quinn: depends on #5 is wrong", evidence: [{ kind: "observed", text: "Mail to zed@example.invalid failed." }] });
    write(f);
    await run({ guardOptions: { patterns: ["codename-[a-z]+"] } });
    const made = gh.createdBodies()[0]!;
    for (const part of [made.title, made.body]) {
      for (const bad of ["Zed", "zed@", "example.invalid", "placeholder-token-one", "codename-falcon", "/Users/someone", "depends on #5"]) expect(part.toLowerCase()).not.toContain(bad.toLowerCase());
    }
    expect(made.body).toContain("depends_on");
  });

  it("makes no story when the names of this install are not complete, and keeps the reason", async () => {
    const f = fault(1);
    write(f);
    await run({ names: () => ({ ...NAMES, complete: false }) });
    expect(gh.createdBodies()).toHaveLength(0);
    expect(problemOf(f)).toBe(FAULT_PROBLEM_TEXT);
  });

  it("makes no story when the cleaning scan fails, and none when the text of a private repository cannot be cleaned", async () => {
    const f = fault(1);
    write(f);
    await run({ clean: { scan: async () => { throw new Error("no scanner"); } } });
    expect(gh.createdBodies()).toHaveLength(0);
    expect(problemOf(f)).toBe(FAULT_PROBLEM_TEXT);
  });
});

describe("the pure parts", () => {
  it("builds a marker that is stable, in lower case of the repository, and 24 hex digits", () => {
    const m = faultMarker("Acme/Shop", "f".repeat(64));
    expect(m).toMatch(/^<!-- claude-factory product-fault=[0-9a-f]{24} -->$/);
    expect(faultMarker("acme/shop", "f".repeat(64))).toBe(m);
    expect(faultMarker("acme/shop", "e".repeat(64))).not.toBe(m);
  });

  it("finds the lowest numbered issue that has the marker and is no pull request", () => {
    const issue = (number: number, body: string | null, extra: object = {}) => ({ number, body, state: "open", ...extra }) as unknown as RestIssue;
    const m = faultMarker(REPO, "f".repeat(64));
    expect(issueWithMarker([issue(9, m), issue(3, m, { pull_request: {} }), issue(5, `x ${m}`), issue(1, null), issue(2, "other")], m)?.number).toBe(5);
    expect(issueWithMarker([], m)).toBeUndefined();
  });

  it("lists only bugs of configured repositories without a story, the oldest verdict first", () => {
    const a = fault(2);
    const b = fault(1);
    const other = { ...fault(3), repo: "x/y" };
    const done = fault(4);
    const list = faultsWantingStory([a, b, other, done, fault(5, {}, { verdict: "person" })], new Map([[done.id, { at: NOW.toISOString(), issue: 3 }]]), new Set([REPO]));
    expect(list.map((x) => x.id)).toEqual([b.id, a.id]);
  });

  it("cuts a long title, falls back to the fault id without one, and never gives a frame to a public repository", () => {
    const f = fault(1);
    const input = (over: Partial<FaultStoryInput> = {}): FaultStoryInput => ({ visibility: "private", texts: { evidence: [], files: [], title: "x".repeat(300), frame: "at g" }, ...over });
    expect([...faultStory(f, input()).title]).toHaveLength(120);
    expect(faultStory(f, input({ texts: { evidence: [], files: [] } })).title).toBe(`Product fault ${f.id.slice(0, 12)}`);
    expect(faultStory(f, input()).body).toContain("First frame: `at g`");
    expect(faultStory(f, input({ visibility: "public" })).body).not.toContain("at g");
    expect(faultStory(f, input({ fullText: "a ```fence``` b" })).body.match(/```/g)).toHaveLength(2);
  });

  it("gives no text when the guard throws or something that looks private is left", async () => {
    expect(await faultFullText("a plain line", NAMES, { clean: CLEAN })).toBe("a plain line");
    expect(await faultFullText("x".repeat(300_000), NAMES, { clean: CLEAN })).toBeUndefined();
    expect(await faultFullText("", NAMES, { clean: CLEAN })).toBeUndefined();
    expect(await faultFullText("a line", { ...NAMES, complete: false }, { clean: CLEAN })).toBeUndefined();
    // A line that cannot be cleaned with certainty is left out, not published.
    expect(await faultFullText("fine\n" + "y".repeat(250), NAMES, { clean: CLEAN })).toBe("fine\n[line left out]");
  });
});

describe("the story record", () => {
  it("keeps a damaged file under a new name, and drops the entries of faults that are gone", () => {
    const f = fault(1);
    write(f);
    writeFileSync(storiesFile(file), "not json");
    const before = readFileSync(file, "utf8");
    expect(readFaultStories(file).broken).toBe(true);
    expect(saveFaultStory(f.id, () => ({ at: NOW.toISOString(), issue: 4 }), NOW, file)).toBe(true);
    expect(readFaultStories(file).map.get(f.id)?.issue).toBe(4);
    // The damaged file was kept under a new name, and the fault record (which an older version reads) is as it was.
    expect(readdirSync(tmp).filter((n) => /^product-faults\.stories\.broken-\d+-[0-9a-f]+\.json$/.test(n))).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(`${file.replace(/\.json$/, "")}.investigations.json`)).toBe(false);
    write(fault(2));
    expect(saveFaultStory(fault(2).id, () => ({ at: NOW.toISOString(), problem: "x" }), NOW, file)).toBe(true);
    expect([...readFaultStories(file).map.keys()]).toEqual([fault(2).id]);
    expect(saveFaultStory("0".repeat(64), () => ({ at: NOW.toISOString() }), NOW, file)).toBe(false);
  });

  it("leaves out a malformed entry and tells that the file was partly damaged", () => {
    const f = fault(1);
    write(f);
    writeFileSync(storiesFile(file), JSON.stringify({ version: 1, stories: { [f.id]: { at: NOW.toISOString(), issue: 0 }, ["b".repeat(64)]: { at: NOW.toISOString(), url: "http://elsewhere" } } }));
    const r = readFaultStories(file);
    expect(r.map.size).toBe(0);
    expect(r.partial).toBe(true);
    expect(readFileSync(file, "utf8")).toContain(f.id); // the fault record is not touched
  });
});

describe("the labels of a new story of an urgent fault (#1805)", () => {
  const at = NOW.toISOString();
  const mark = (f: ProductFault, extra: Partial<FaultStory>) => saveFaultStory(f.id, () => ({ at, ...extra }), NOW, file);

  it("makes a story without labels for a fault that waits for a decision, and keeps the urgent mark and the held mark", async () => {
    const f = fault(1);
    write(f);
    mark(f, { urgent: { at, by: "alert" } });
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(gh.createdBodies()[0]).toMatchObject({ title: "Product fault: TypeError 1", labels: [] });
    expect(bodyOf()).toContain("Cause: The parser drops the last line."); // the story still has the cause and the evidence
    expect(bodyOf()).toContain("Evidence (observed): The fault names the parser.");
    expect(stories().get(f.id)).toMatchObject({ issue: 101, urgent: { by: "alert" }, held: true });
    expect(stories().get(f.id)).not.toHaveProperty("labelled");
    expect(stories().get(f.id)).not.toHaveProperty("pending");
  });

  it("makes the story with the hotfix label and the build label when a person approved before the create, and marks it labelled", async () => {
    const f = fault(1);
    write(f);
    mark(f, { urgent: { at, by: "alert" }, hotfix: { decision: "approve", at, by: randomUUID(), label: "bug" } });
    await run();
    expect(gh.createdBodies()[0]!.labels).toEqual(["bug", "build"]);
    expect(stories().get(f.id)?.labelled).toBeDefined();
  });

  it("gives a declined story only the build label", async () => {
    const f = fault(1);
    write(f);
    mark(f, { urgent: { at, by: "alert" }, hotfix: { decision: "decline", at, by: randomUUID() } });
    await run();
    expect(gh.createdBodies()[0]!.labels).toEqual(["build"]);
    expect(stories().get(f.id)?.labelled).toBeDefined();
  });

  it("builds an urgent fault as a normal bug when the hotfix path was off at the mark, and a fault that is not urgent as before", async () => {
    const f = fault(1);
    const g = fault(2);
    write(f, g);
    mark(f, { urgent: { at, by: "alert", normal: "Hotfixes to main are switched off." } });
    left = 30; // calls for both faults
    await run();
    expect(gh.createdBodies().map((b) => b.labels)).toEqual([["build"], ["build"]]);
    expect(stories().get(f.id)).not.toHaveProperty("held");
  });

  it("sees an urgent mark that was written after the check read the faults: the labels come from the entry of the pending save", async () => {
    const f = fault(1);
    write(f);
    // the mark is written while the check waits for the visibility, after it read the record and before the create
    await run({
      visibility: async () => {
        mark(f, { urgent: { at, by: "alert" } });
        return "private";
      },
    });
    expect(gh.createdBodies()[0]!.labels).toEqual([]);
    expect(stories().get(f.id)).toMatchObject({ held: true });
  });

  it("keeps a decision that was made after the create, and labels the story at the next check", async () => {
    const f = fault(1);
    write(f);
    mark(f, { urgent: { at, by: "alert" } });
    await run();
    saveFaultStory(f.id, (cur) => (cur ? { ...cur, hotfix: { decision: "approve", at: "2026-01-10T12:01:00.000Z", by: randomUUID(), label: "bug" } } : undefined), NOW, file);
    left = 6;
    const calls: string[] = [];
    await run({
      store: () => ({
        listAll: () => Promise.reject(new Error("no listing expected")),
        create: () => Promise.reject(new Error("no create expected")),
        stateAndLabels: async () => ({ state: "OPEN", labels: [] }),
        setLabels: (n, add) => {
          calls.push(`${n}:${add}`);
          return Promise.resolve();
        },
      }),
    });
    expect(calls).toEqual(["101:bug", "101:build"]);
    expect(stories().get(f.id)).toMatchObject({ issue: 101, labelled: expect.any(String), held: true });
  });

  it("with the real store: labels a story nobody took, and adds no label to a story a run took and a person parked", async () => {
    const f = fault(1);
    const g = fault(2);
    write(f, g);
    mark(f, { urgent: { at, by: "alert" } });
    mark(g, { urgent: { at, by: "alert" } });
    left = 30;
    await run();
    expect(gh.createdBodies().map((b) => b.labels)).toEqual([[], []]);
    const decide = (x: ProductFault) => saveFaultStory(x.id, (cur) => (cur ? { ...cur, hotfix: { decision: "approve", at, by: randomUUID(), label: "bug" } } : undefined), NOW, file);
    decide(f);
    decide(g);
    // the second story was taken by the watcher and parked by a person: it wears a status label, and the build label is gone
    const [first, second] = gh.bugIssues();
    gh.setBugIssues([first!, { ...second!, labels: [{ name: "Factory_waiting" }] }]);
    left = 30;
    process.env.FAKE_GH_JQ = "1"; // the fake answers "issue view <n> --json state,labels" from the stored issues
    try {
      await run({ policy: () => ({ buildLabel: "build", allowed: true, status: ["Factory_working", "Factory_waiting"] }) });
    } finally {
      delete process.env.FAKE_GH_JQ;
    }
    const labelsOf = (n: number) => gh.bugIssues().find((i) => i.number === n)?.labels.map((l) => (typeof l === "string" ? l : l.name));
    expect(labelsOf(first!.number)).toEqual(["bug", "build"]);
    expect(labelsOf(second!.number)).toEqual(["Factory_waiting"]); // not restored to the build label
    expect(stories().get(f.id)?.labelled).toBeDefined();
    expect(stories().get(g.id)?.labelled).toBeDefined();
  });
});

describe("the urgent state survives a restart and an older writer (#1805)", () => {
  const at = NOW.toISOString();

  it("applies an intake whose fault is recorded but not marked: a story without labels, and the intake is gone", async () => {
    const f = fault(1);
    write(f);
    // the restart came between the intake and the mark: only the intake is on disk
    recordIntake(f.id, { at }, NOW, file);
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(gh.createdBodies()[0]!.labels).toEqual([]);
    expect(stories().get(f.id)).toMatchObject({ issue: 101, urgent: { by: "alert" }, held: true });
    expect(readHotfixFile(file).intake.has(f.id)).toBe(false);
  });

  it("keeps an intake whose fault is not recorded yet: no story is made for it, and the next check makes the held story", async () => {
    const f = fault(1);
    write();
    recordIntake(f.id, { at }, NOW, file);
    expect(await run()).toEqual({ made: 0, taken: 0 });
    expect(gh.createdBodies()).toEqual([]);
    expect(readHotfixFile(file).intake.has(f.id)).toBe(true);
    write(f);
    expect(await run()).toEqual({ made: 1, taken: 0 });
    expect(gh.createdBodies()[0]!.labels).toEqual([]);
    expect(stories().get(f.id)).toMatchObject({ urgent: { by: "alert" }, held: true });
  });

  it("an older writer that rewrites the stories file with its own fields keeps the urgent state and the decision", () => {
    const f = fault(1);
    write(f);
    saveFaultStory(f.id, () => ({ at, urgent: { at, by: "alert" }, hotfix: { decision: "approve", at, by: randomUUID(), label: "bug" } }), NOW, file);
    // an older version reads only the story fields of the stories file and writes them back, with the fields it knows
    writeFileSync(storiesFile(file), JSON.stringify({ version: 1, stories: { [f.id]: { at, issue: 7 } } }));
    const r = readFaultStories(file);
    expect(r.partial).toBe(false);
    expect(r.map.get(f.id)).toMatchObject({ issue: 7, urgent: { by: "alert" }, hotfix: { decision: "approve", label: "bug" } });
    expect(readProductFault(f.id, file)!.item).toMatchObject({ urgent: { by: "alert" }, hotfix: "approved" });
  });

  it("makes no story when the build label is a hotfix label of the flow, in any letter case, and says why", async () => {
    const f = fault(1);
    write(f);
    expect(await run({ policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["BUILD"] }) })).toEqual({ made: 0, taken: 0 });
    expect(gh.createdBodies()).toEqual([]); // no create, so no label of a story can go on a hotfix path
    expect(problemOf(f)).toBe(FAULT_HOTFIX_LABEL);
    expect(stories().get(f.id)?.issue).toBeUndefined();
  });
});
