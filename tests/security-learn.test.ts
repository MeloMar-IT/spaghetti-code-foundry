import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  candidatesContent, checkData, confirmDeadLock, takeOverDeadLock, checkSecurityLine, claimDue, CANDIDATES_MAX, CLAIM_YOUNG_MS, countFindings, dueRules, emptyStore, foundRules, ingestEntries, ingestRun, isSecurityKey, mergeFoundRules, type RunEntry,
  learnThreshold, parseCandidates, parseFindings, parseSecuritySection, parseStore, pendingBranches, reconcileBranch, recordTries, releaseClaims, repoKey, ruleIdentity,
  ruleKey, readStoreFile, SECURITY_BEGIN, SECURITY_END, SECURITY_HEADING, SECTION_MAX, securityBranch, setDone, setPushed, storeContent, storyKey, STORIES_MAX,
  updateStoreFile, withSecurityRules, writeData, findingsContent, type FoundRule, type SecurityStore,
  branchKeys, finishClaims, findingsRevision, ownClaims, STORE_BYTES_MAX,
} from "../src/security-learn.js";

// The decisions of the learned security rules (#1719): identity keys, counting, the threshold, the claim states and the section.
// Pure functions and one temporary folder for the store file; no git, no process.
const NOW = "2026-12-22T10:00:00.000Z";
const found = (key: string, sample = "bad thing"): FoundRule => ({ key, sample });
const KEY = ruleKey("fk", "fx/r") as string;
const stories = (n: number, key = KEY, repo = "github.com/acme/app", s: SecurityStore = emptyStore()): SecurityStore => {
  let store = s;
  for (let i = 1; i <= n; i++) store = countFindings(store, repo, `issue:${i}`, [found(key)], NOW).store;
  return store;
};
const REPO = "github.com/acme/app";
const NONE = new Set<string>();

describe("identity keys", () => {
  it("keeps rules that differ only in punctuation apart", () => {
    const a = ruleKey("fk", "fx/r");
    const b = ruleKey("fk", "fx-r");
    expect(a).not.toBe(b);
    expect(ruleIdentity("fk", "fx/r")).not.toBe(ruleIdentity("fk", "fx-r"));
  });
  it("cuts a long id for display and keeps the hash, and every key is a valid key", () => {
    const long = ruleKey("tool", "r".repeat(300)) as string;
    const other = ruleKey("tool", `${"r".repeat(299)}x`) as string;
    expect(long.length).toBeLessThanOrEqual(77);
    expect(long).not.toBe(other);
    for (const k of [long, other, KEY, ruleKey("t", "///") as string]) expect(isSecurityKey(k)).toBe(true);
  });
  it("gives no key to a finding without a rule", () => {
    expect(ruleKey("fk", "(no rule)")).toBeUndefined();
    expect(ruleKey("fk", "")).toBeUndefined();
    expect(ruleIdentity("fk", "  ")).toBeUndefined();
  });
  it("hashes the raw pair, so the tool is part of the identity", () => {
    expect(ruleIdentity("a", "b")).not.toBe(ruleIdentity("a b", ""));
    expect(ruleIdentity("a", "b")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("names the repository and the story", () => {
    expect(repoKey("Acme/App.git")).toBe("github.com/acme/app");
    expect(repoKey("local:proj")).toBe("local:proj");
    expect(storyKey("12", "r1")).toBe("issue:12");
    expect(storyKey("", "r1")).toBe("run:r1");
    expect(storyKey("12; rm", "r1")).toBe("run:r1");
  });
});

describe("the threshold setting", () => {
  it.each([["", 3], [undefined, 3], ["abc", 3], ["-1", 3], ["1.5", 3], ["0", 0], ["3", 3], ["7", 7], ["50", 50], ["51", 3], ["1000", 3]])("%j gives %j", (v, want) => {
    expect(learnThreshold(v as string | undefined)).toBe(want);
  });
  it("makes a rule due at the threshold and not below it; 0 turns it off", () => {
    expect(dueRules(stories(2), REPO, 3, NONE)).toEqual([]);
    expect(dueRules(stories(3), REPO, 3, NONE).map((r) => r.key)).toEqual([KEY]);
    expect(dueRules(stories(3), REPO, 0, NONE)).toEqual([]);
  });
});

describe("counting", () => {
  it("counts a story once and two stories as two", () => {
    const once = countFindings(emptyStore(), REPO, "issue:1", [found(KEY)], NOW);
    expect(once.counted).toBe(1);
    const again = countFindings(once.store, REPO, "issue:1", [found(KEY)], NOW);
    expect(again.counted).toBe(0);
    expect(again.store.repos[REPO]?.rules[KEY]?.stories).toEqual(["issue:1"]);
    expect(stories(2).repos[REPO]?.rules[KEY]?.stories).toEqual(["issue:1", "issue:2"]);
  });
  it("counts two repositories apart", () => {
    const s = stories(3, KEY, "github.com/acme/other", stories(1));
    expect(s.repos[REPO]?.rules[KEY]?.stories).toHaveLength(1);
    expect(s.repos["github.com/acme/other"]?.rules[KEY]?.stories).toHaveLength(3);
  });
  it("keeps at most 3 samples and 100 stories, and does not change the input", () => {
    const base = emptyStore();
    let s = base;
    for (let i = 0; i < STORIES_MAX + 5; i++) s = countFindings(s, REPO, `issue:${i}`, [found(KEY, `message ${i}`)], NOW).store;
    expect(s.repos[REPO]?.rules[KEY]?.stories).toHaveLength(STORIES_MAX);
    expect(s.repos[REPO]?.rules[KEY]?.samples).toHaveLength(3);
    expect(base.repos).toEqual({});
  });
  it("hides tokens and cuts the message of a sample", () => {
    const text = `leak ${"x".repeat(400)}`;
    const [r] = foundRules([{ tool: "fk", rule: "r1", level: "error", file: "a.ts", line: 1, message: text }]);
    expect(r?.sample.length).toBeLessThanOrEqual(300);
    expect(foundRules([{ tool: "fk", rule: "(no rule)", level: "error", file: "a.ts", line: 1, message: "m" }])).toEqual([]);
  });
  it("makes one entry per key", () => {
    const f = { tool: "fk", rule: "r1", level: "error" as const, file: "a.ts", line: 1, message: "m" };
    expect(foundRules([f, { ...f, line: 2 }, { ...f, rule: "r2" }])).toHaveLength(2);
  });
});

describe("ingest", () => {
  const file = { run: "r1", repo: REPO, story: "issue:5", rules: [found(KEY)] };
  it("adds a run once; the second ingest adds nothing", () => {
    const first = ingestRun(emptyStore(), "r1", file, NOW);
    expect(first.counted).toBe(1);
    const second = ingestRun(first.store, "r1", file, NOW);
    expect(second.counted).toBe(0);
    expect(second.store).toBe(first.store);
  });
  it("keeps at most 500 ingested ids", () => {
    let s = emptyStore();
    for (let i = 0; i < 510; i++) s = ingestRun(s, `r${i}`, { ...file, story: `issue:${i}` }, NOW).store;
    expect(s.ingested).toHaveLength(500);
    expect(s.ingested.at(-1)).toMatch(/^r509#[0-9a-f]{16}$/);
  });
  const K2 = ruleKey("fk", "fx/r2") as string;
  const entry = (runId: string, rules: FoundRule[], status = "succeeded"): RunEntry => ({ runId, status, findings: findingsContent({ ...file, run: runId, rules }) });
  it("counts a resumed run again when its findings changed: new rules count, counted stories do not, one entry stays", () => {
    const v1 = entry("r1", [found(KEY)]);
    const v2 = entry("r1", [found(KEY), found(K2)]);
    const first = ingestEntries(emptyStore(), [v1], NOW);
    expect(first.counted).toBe(1);
    const second = ingestEntries(first.store, [v2], NOW);
    expect(second.counted).toBe(1);
    expect(second.store.repos[REPO]?.rules[KEY]?.stories).toEqual(["issue:5"]);
    expect(second.store.ingested).toEqual([findingsRevision("r1", v2.findings)]);
    const third = ingestEntries(second.store, [v2], NOW);
    expect(third.counted).toBe(0);
    expect(third.store.ingested).toEqual(second.store.ingested);
  });
  it("reads a run with an entry of an older version (the plain run id) once more, replaces the entry and counts nothing twice", () => {
    const v1 = entry("r1", [found(KEY)]);
    const old = { ...ingestRun(emptyStore(), "r1", file, NOW).store, ingested: ["r0", "r1"] };
    const r = ingestEntries(old, [v1], NOW);
    expect(r.counted).toBe(0);
    expect(r.store.ingested).toEqual(["r0", findingsRevision("r1", v1.findings)]);
    expect(ingestEntries(r.store, [v1], NOW).store).toBe(r.store);
  });
  it("counts the same story and rule of two runs once", () => {
    const r = ingestEntries(emptyStore(), [entry("r1", [found(KEY)]), entry("r2", [found(KEY)])], NOW);
    expect(r.counted).toBe(1);
    expect(r.store.ingested).toHaveLength(2);
  });
  it("keeps an entry of a long run id within 100 characters, so the store is read back", () => {
    const id = `${"x".repeat(200)}`;
    const e = entry(id.slice(0, 100), [found(KEY)]);
    const s = ingestEntries(emptyStore(), [{ ...e, runId: id }], NOW).store;
    expect(s.ingested[0]?.length).toBeLessThanOrEqual(100);
    expect(parseStore(storeContent(s))).not.toBe("broken");
  });
  it("records a findings file that cannot be read by its revision, and counts it once it is fixed", () => {
    const broken: RunEntry = { runId: "r1", status: "succeeded", findings: "{ no" };
    const s = ingestEntries(emptyStore(), [broken], NOW);
    expect(s.counted).toBe(0);
    expect(s.store.ingested).toEqual([findingsRevision("r1", "{ no")]);
    expect(ingestEntries(s.store, [broken], NOW).store).toBe(s.store);
    expect(ingestEntries(s.store, [entry("r1", [found(KEY)])], NOW).counted).toBe(1);
  });
  it("reads a findings file strictly", () => {
    expect(parseFindings(findingsContent(file))).toEqual(file);
    expect(parseFindings("{")).toBeUndefined();
    expect(parseFindings(JSON.stringify({ version: 1, run: "r", repo: REPO, story: "s", rules: [{ key: "bad key", sample: "x" }] }))).toBeUndefined();
    expect(parseFindings(JSON.stringify({ version: 2, run: "r", repo: REPO, story: "s", rules: [] }))).toBeUndefined();
  });
});

describe("the passes of one run and the order of the ingest", () => {
  it("keeps a rule of an earlier pass when a later pass has none, and keeps the earlier message", () => {
    const first = [found(KEY, "first message")];
    expect(mergeFoundRules(first, [])).toEqual(first);
    expect(mergeFoundRules(first, [found(KEY, "later message")])).toEqual(first);
    expect(mergeFoundRules([], [found(KEY)])).toEqual([found(KEY)]);
  });
  it("counts the newest finished run after 5,000 older runs", () => {
    const older: RunEntry[] = Array.from({ length: 5000 }, (_, i) => ({ runId: `20261201-${String(i).padStart(6, "0")}`, status: "succeeded", findings: "" }));
    const newest: RunEntry = {
      runId: "20261222-235959",
      status: "succeeded",
      findings: findingsContent({ run: "20261222-235959", repo: REPO, story: "issue:7", rules: [found(KEY)] }),
    };
    const r = ingestEntries(emptyStore(), [...older, newest], NOW);
    expect(r.counted).toBe(1);
    expect(r.store.repos[REPO]?.rules[KEY]?.stories).toEqual(["issue:7"]);
  });
  it("does not count a run that is still going, and counts a finished run once", () => {
    const findings = findingsContent({ run: "r9", repo: REPO, story: "issue:9", rules: [found(KEY)] });
    const running: RunEntry = { runId: "r9", status: "running", findings };
    expect(ingestEntries(emptyStore(), [running], NOW).counted).toBe(0);
    const done: RunEntry = { ...running, status: "succeeded" };
    const once = ingestEntries(emptyStore(), [done, done], NOW);
    expect(once.counted).toBe(1);
    expect(ingestEntries(once.store, [done], NOW).counted).toBe(0);
  });
});

describe("claims and states", () => {
  it("gives a due rule to one run only", () => {
    const a = claimDue(stories(3), REPO, 3, NONE, "r1", NOW);
    expect(a.claimed.map((r) => r.key)).toEqual([KEY]);
    expect(a.store.repos[REPO]?.rules[KEY]).toMatchObject({ state: "claimed", run: "r1", branch: "security-rules/r1" });
    const b = claimDue(a.store, REPO, 3, NONE, "r2", NOW);
    expect(b.claimed).toEqual([]);
  });
  it("does not offer a rule that is proposed, in the section, tried 3 times or not enough", () => {
    const s = stories(3);
    expect(dueRules(setPushed(claimDue(s, REPO, 3, NONE, "r1", NOW).store, REPO, "r1"), REPO, 3, NONE)).toEqual([]);
    expect(dueRules(setDone(claimDue(s, REPO, 3, NONE, "r1", NOW).store, REPO, "security-rules/r1", "https://example.invalid/pr/1"), REPO, 3, NONE)).toEqual([]);
    expect(dueRules(s, REPO, 3, new Set([KEY]))).toEqual([]);
    let t = s;
    for (let i = 0; i < 3; i++) {
      const c = claimDue(t, REPO, 3, NONE, `r${i}`, NOW);
      expect(c.claimed).toHaveLength(1);
      t = recordTries(c.store, REPO, `r${i}`, [KEY]);
    }
    expect(t.repos[REPO]?.rules[KEY]?.tries).toBe(3);
    expect(dueRules(t, REPO, 3, NONE)).toEqual([]);
  });
  it("offers at most 10 rules, the most stories first, then the key", () => {
    let s = emptyStore();
    const keys = Array.from({ length: 12 }, (_, i) => ruleKey("fk", `r${String(i).padStart(2, "0")}`) as string);
    for (let i = 1; i <= 3; i++) s = countFindings(s, REPO, `issue:${i}`, keys.map((k) => found(k)), NOW).store;
    s = countFindings(s, REPO, "issue:9", [found(keys[11] as string)], NOW).store;
    const due = dueRules(s, REPO, 3, NONE);
    expect(due).toHaveLength(CANDIDATES_MAX);
    expect(due[0]?.key).toBe(keys[11]);
    expect(due.slice(1).map((r) => r.key)).toEqual([...keys.slice(0, 11)].sort((a, b) => (a < b ? -1 : 1)).slice(0, 9));
  });
  it("releases only the claims of one run", () => {
    const two = stories(3, ruleKey("fk", "other") as string, REPO, stories(3));
    const a = claimDue(two, REPO, 3, NONE, "r1", NOW).store;
    expect(releaseClaims(a, REPO, "r2").repos[REPO]?.rules[KEY]?.state).toBe("claimed");
    expect(releaseClaims(a, REPO, "r1").repos[REPO]?.rules[KEY]?.state).toBeUndefined();
    expect(releaseClaims(a, REPO, "r1", [KEY]).repos[REPO]?.rules[KEY]?.state).toBeUndefined();
  });
  it("lists the branches of claimed and pushed rules", () => {
    const a = claimDue(stories(3), REPO, 3, NONE, "r1", NOW).store;
    expect(pendingBranches(a, REPO)).toEqual(["security-rules/r1"]);
    expect(pendingBranches(setDone(a, REPO, "security-rules/r1", "https://example.invalid/pr/1"), REPO)).toEqual([]);
  });
  describe("the final settling of a commit visit", () => {
    const KB = ruleKey("fk", "other") as string;
    const claimed = (run: string) => claimDue(stories(3, KB, REPO, stories(3)), REPO, 3, NONE, run, NOW).store;
    const rules = (s: SecurityStore) => s.repos[REPO]?.rules ?? {};
    it("counts a try for a dropped line and for a refused one when Codex answered, and releases the claim", () => {
      const r = finishClaims(claimed("r1"), REPO, "r1", { dropped: [KEY], refused: [KB], refusedCounts: true, committed: [] });
      expect(r.lost).toEqual([]);
      expect(rules(r.store)[KEY]).toMatchObject({ tries: 1 });
      expect(rules(r.store)[KB]).toMatchObject({ tries: 1 });
      expect(ownClaims(r.store, REPO, "r1")).toEqual([]);
    });
    it("counts no try for a refused line when Codex did not answer, but releases it", () => {
      const r = finishClaims(claimed("r1"), REPO, "r1", { dropped: [], refused: [KEY], refusedCounts: false, committed: [KB] });
      expect(rules(r.store)[KEY]).toMatchObject({ tries: 0 });
      expect(rules(r.store)[KEY]?.state).toBeUndefined();
      expect(ownClaims(r.store, REPO, "r1")).toEqual([KB]);
    });
    it("releases an own claim that is not committed and keeps only the committed keys", () => {
      const r = finishClaims(claimed("r1"), REPO, "r1", { dropped: [], refused: [], refusedCounts: true, committed: [KEY] });
      expect(ownClaims(r.store, REPO, "r1")).toEqual([KEY]);
      expect(rules(r.store)[KB]?.state).toBeUndefined();
    });
    it("reports a committed key that another run claims, releases all own claims and leaves the other run's claim", () => {
      const s = releaseClaims(claimed("r1"), REPO, "r1", [KEY]);
      const other = { ...s, repos: { [REPO]: { rules: { ...rules(s), [KEY]: { ...(rules(s)[KEY] as object), state: "claimed", run: "r2", branch: "security-rules/r2", at: NOW } } } } } as SecurityStore;
      const r = finishClaims(other, REPO, "r1", { dropped: [], refused: [], refusedCounts: true, committed: [KEY, KB] });
      expect(r.lost).toEqual([KEY]);
      expect(ownClaims(r.store, REPO, "r1")).toEqual([]);
      expect(rules(r.store)[KEY]).toMatchObject({ state: "claimed", run: "r2" });
    });
    it("gives the same tries when it runs twice", () => {
      const o = { dropped: [KEY], refused: [], refusedCounts: true, committed: [KB] };
      const once = finishClaims(claimed("r1"), REPO, "r1", o);
      expect(finishClaims(once.store, REPO, "r1", o)).toMatchObject({ lost: [] });
      expect(rules(finishClaims(once.store, REPO, "r1", o).store)[KEY]?.tries).toBe(1);
    });
    it("lists the keys of two branches apart", () => {
      const a = claimDue(stories(3), REPO, 3, NONE, "rA", NOW).store;
      const both = claimDue(stories(3, KB, REPO, a), REPO, 3, NONE, "rB", NOW).store;
      expect(branchKeys(both, REPO, "security-rules/rA")).toEqual([KEY]);
      expect(branchKeys(both, REPO, "security-rules/rB")).toEqual([KB]);
      expect(branchKeys(setDone(both, REPO, "security-rules/rA", "https://example.invalid/pr/1"), REPO, "security-rules/rA")).toEqual([]);
    });
  });
  it("makes only plain branch names", () => {
    expect(securityBranch("r1")).toBe("security-rules/r1");
    expect(securityBranch("../x")).toBeUndefined();
    expect(securityBranch("a b")).toBeUndefined();
    expect(securityBranch("-x")).toBeUndefined();
  });
});

describe("reconcile", () => {
  const old = (at: string) => claimDue(stories(3), REPO, 3, NONE, "r1", at).store;
  const later = Date.parse(NOW) + CLAIM_YOUNG_MS + 1000;
  it("records a pull request as done, also for a young claim", () => {
    const r = reconcileBranch(old(NOW), REPO, "security-rules/r1", { branchExists: true, prUrl: "https://example.invalid/pr/1" }, Date.parse(NOW));
    expect(r.action).toBe("done");
    expect(r.store.repos[REPO]?.rules[KEY]).toMatchObject({ state: "done", pr: "https://example.invalid/pr/1" });
  });
  it("opens the pull request of a branch that has none, without a new branch", () => {
    const r = reconcileBranch(old(NOW), REPO, "security-rules/r1", { branchExists: true }, later);
    expect(r.action).toBe("open-pr");
    expect(r.store.repos[REPO]?.rules[KEY]).toMatchObject({ state: "pushed", branch: "security-rules/r1" });
  });
  it("releases a claim with neither branch nor pull request, and the rule is due again", () => {
    const r = reconcileBranch(old(NOW), REPO, "security-rules/r1", { branchExists: false }, later);
    expect(r.action).toBe("release");
    expect(dueRules(r.store, REPO, 3, NONE)).toHaveLength(1);
  });
  it("keeps a young claim", () => {
    const r = reconcileBranch(old(NOW), REPO, "security-rules/r1", { branchExists: false }, Date.parse(NOW) + 1000);
    expect(r.action).toBe("keep");
    expect(r.store.repos[REPO]?.rules[KEY]?.state).toBe("claimed");
  });
});

describe("the section of the instruction file", () => {
  const line = { key: KEY, text: "Validate the path before you open a file.", stories: 3 };
  const doc = (...lines: string[]) => [SECURITY_BEGIN, SECURITY_HEADING, "", ...lines, SECURITY_END, ""].join("\n");
  it("reads none, ok and broken", () => {
    expect(parseSecuritySection("# P\n")).toEqual({ state: "none" });
    expect(parseSecuritySection(doc())).toMatchObject({ state: "ok", rules: [] });
    expect(parseSecuritySection(doc(`- ${line.text} (scanner rule ${KEY}, seen in 3 stories)`))).toMatchObject({ state: "ok", rules: [line] });
    expect(parseSecuritySection(doc("- a line that cannot be read")).state).toBe("broken");
    expect(parseSecuritySection(`${doc()}${doc()}`).state).toBe("broken");
    expect(parseSecuritySection(`${SECURITY_END}\n${SECURITY_BEGIN}\n`).state).toBe("broken");
    expect(parseSecuritySection(`x ${SECURITY_BEGIN}\n${SECURITY_END}\n`).state).toBe("broken");
  });
  it("creates the section and leaves the text outside it alone", () => {
    const made = withSecurityRules("# Project\n", [line]);
    expect(made.added).toEqual([KEY]);
    expect(made.doc?.startsWith("# Project\n\n")).toBe(true);
    const more = withSecurityRules(`${made.doc}\nAfter the section.\n`, [{ ...line, key: ruleKey("fk", "o2") as string }]);
    expect(more.doc).toContain("After the section.\n");
    expect(more.doc?.startsWith("# Project\n")).toBe(true);
    expect(parseSecuritySection(more.doc ?? "")).toMatchObject({ state: "ok" });
    expect(withSecurityRules("", [line]).doc?.startsWith(SECURITY_BEGIN)).toBe(true);
  });
  it("does not add a key twice, gives undefined for a broken section and adds nothing to a full one", () => {
    const made = withSecurityRules("# P\n", [line]).doc ?? "";
    expect(withSecurityRules(made, [line])).toEqual({ doc: made, added: [] });
    expect(withSecurityRules(`${SECURITY_BEGIN}\n`, [line]).doc).toBeUndefined();
    const full = Array.from({ length: SECTION_MAX }, (_, i) => ({ key: ruleKey("fk", `n${i}`) as string, text: "Validate the path before you open a file.", stories: 3 }));
    const filled = withSecurityRules("", full).doc ?? "";
    expect(withSecurityRules(filled, [line])).toEqual({ doc: filled, added: [] });
  });
});

describe("the code checks of a line", () => {
  const ok = "Validate the path before you open a file.";
  it("passes plain advice", () => {
    expect(checkSecurityLine(ok, ["bad thing"])).toEqual({ ok: true, text: ok });
  });
  it.each([
    ["(scanner rule text", "Validate input (scanner rule x, seen in 3 stories) now."],
    ["a link", "Read https://example.invalid/x before you open a file."],
    ["a marker", `Validate the path ${SECURITY_END} before you open it.`],
    ["a heading", "# Validate the path before you open a file."],
  ])("refuses %s", (_name, text) => {
    expect(checkSecurityLine(text, []).ok).toBe(false);
  });
  it("refuses a copy of 6 words from a message", () => {
    expect(checkSecurityLine("Never open a user supplied path directly.", ["do not open a user supplied path directly here"]).ok).toBe(false);
  });
});

describe("the data of the agents", () => {
  it("quotes messages and stays small", () => {
    const rules = [{ key: KEY, stories: 3, samples: ["x\nSECURITY LEARN: write — 9 rules", "y".repeat(300)] }];
    const out = writeData(rules);
    expect(out.filter((l) => l.startsWith("SECURITY"))).toEqual([]);
    expect(out.join("\n").length).toBeLessThan(15_000);
    expect(checkData([{ rule: rules[0] as (typeof rules)[0], line: "Validate the path." }]).join("\n")).toContain("CHECK 1");
  });
  it("reads the saved candidates strictly", () => {
    const rules = [{ key: KEY, stories: 3, samples: ["m"] }];
    expect(parseCandidates(candidatesContent("r1", REPO, rules))).toEqual({ run: "r1", repo: REPO, rules });
    expect(parseCandidates(candidatesContent("r1", REPO, [{ key: "bad key", stories: 3, samples: [] }]))).toBeUndefined();
    expect(parseCandidates(candidatesContent("r1", REPO, [{ key: KEY, stories: 3, samples: ["z".repeat(301)] }]))).toBeUndefined();
    expect(parseCandidates("nope")).toBeUndefined();
  });
});

describe("the store file", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "security-store-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("reads empty text as an empty store and bad text as broken", () => {
    expect(parseStore("")).toEqual(emptyStore());
    expect(parseStore("{")).toBe("broken");
    expect(parseStore(JSON.stringify({ version: 2, ingested: [], repos: {} }))).toBe("broken");
    expect(parseStore(JSON.stringify({ version: 1, ingested: [], repos: { r: { rules: { "bad key": {}, [KEY]: { stories: ["a"], samples: [], first: "a", last: "b", tries: 0 } } } } })))
      .toMatchObject({ repos: { r: { rules: { [KEY]: { stories: ["a"] } } } } });
  });
  it("round-trips a store", () => {
    const s = claimDue(stories(3), REPO, 3, NONE, "r1", NOW).store;
    expect(parseStore(storeContent(s))).toEqual(s);
  });
  it("limits the store in bytes of the file, not in characters, and keeps the old file when it refuses", () => {
    const withRepo = (n: number): SecurityStore => ({ version: 1, ingested: [], repos: { [`${"€".repeat(n)}`]: { rules: {} } } });
    const base = Buffer.byteLength(storeContent(withRepo(0)), "utf8");
    const fits = Math.floor((STORE_BYTES_MAX - base) / 3);
    const dir = join(tmp, "bytes");
    const file = join(dir, "security-rules.json");
    expect(updateStoreFile(file, () => ({ store: withRepo(1), result: 0 })).ok).toBe(true);
    const before = readFileSync(file, "utf8");
    // too many bytes, though fewer characters than the limit
    expect(storeContent(withRepo(fits + 1)).length).toBeLessThan(STORE_BYTES_MAX);
    expect(updateStoreFile(file, () => ({ store: withRepo(fits + 1), result: 0 }))).toEqual({ ok: false, why: "write" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    // just under the limit: written, and read back whole
    expect(updateStoreFile(file, () => ({ store: withRepo(fits), result: 0 })).ok).toBe(true);
    expect(readStoreFile(file)).toEqual(withRepo(fits));
  });
  it("recovers when a recovery was cut off: a dead lock with a marker whose owner is dead, or an old empty marker", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const [name, marker] of [["w1", "dead owner"], ["w2", "empty"]] as const) {
      const file = join(tmp, name, "security-rules.json");
      const lock = `${file}.lock`;
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, "owner"), JSON.stringify({ token: "dead-owner", pid: dead }));
      mkdirSync(join(`${lock}.recovered`, "owner-dead-owner"), { recursive: true });
      if (marker === "dead owner") {
        // a generation of a recovery whose owner died half way
        mkdirSync(join(`${lock}.recovered`, "owner-dead-owner", "gen-1"));
        writeFileSync(join(`${lock}.recovered`, "owner-dead-owner", "gen-1", "owner"), JSON.stringify({ token: "gone-taker", pid: dead }));
      }
      expect(updateStoreFile(file, (s) => ({ store: s, result: 1 })).ok, name).toBe(true);
      expect(readdirSync(join(tmp, name)).sort((a, b) => (a < b ? -1 : 1))).toEqual(["security-rules.json", "security-rules.json.lock.recovered"]);
    }
  });
  it("a delayed contender with a dead marker cannot move a live writer's new lock", () => {
    const lock = join(tmp, "x1", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "dead-owner", pid: dead }));
    const seen = confirmDeadLock(lock) as NonNullable<ReturnType<typeof confirmDeadLock>>;
    // the recovery was done by a taker that has gone, and a live writer holds a new lock now
    mkdirSync(join(`${lock}.recovered`, seen.key, "gen-1"), { recursive: true });
    writeFileSync(join(`${lock}.recovered`, seen.key, "gen-1", "owner"), JSON.stringify({ token: "gone-taker", pid: dead }));
    const live = JSON.stringify({ token: "live-writer", pid: process.pid });
    writeFileSync(join(lock, "owner"), live);
    expect(takeOverDeadLock(lock, seen, "late-contender")).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(live);
    expect(readdirSync(`${lock}.recovered`)).toEqual([seen.key]);
    // the late contender published the next generation and removed nothing
    expect(readdirSync(join(`${lock}.recovered`, seen.key)).sort((a, b) => (a < b ? -1 : 1))).toEqual(["gen-1", "gen-2"]);
  });
  it("a live recovery of the dead lock is never taken away: a second contender waits and moves nothing", () => {
    const lock = join(tmp, "x5", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const deadOwner = JSON.stringify({ token: "dead-owner", pid: dead });
    writeFileSync(join(lock, "owner"), deadOwner);
    const seen = confirmDeadLock(lock) as NonNullable<ReturnType<typeof confirmDeadLock>>;
    // contender A has published its generation and is at work (its owner is this live process)
    mkdirSync(join(`${lock}.recovered`, seen.key, "gen-1"), { recursive: true });
    writeFileSync(join(`${lock}.recovered`, seen.key, "gen-1", "owner"), JSON.stringify({ token: "a-live", pid: process.pid }));
    expect(takeOverDeadLock(lock, seen, "b-token")).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(deadOwner);
    expect(readdirSync(join(`${lock}.recovered`, seen.key)).sort((a, b) => (a < b ? -1 : 1))).toEqual(["gen-1"]);
  });
  it("a writer that takes the lock between the check and the move is given back, and the recovery moves nothing", () => {
    const lock = join(tmp, "x4", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "dead-owner", pid: dead }));
    const seen = confirmDeadLock(lock) as NonNullable<ReturnType<typeof confirmDeadLock>>;
    const live = JSON.stringify({ token: "live-writer", pid: process.pid });
    // between the check and the rename, the dead lock is replaced by a live writer's lock
    const ok = takeOverDeadLock(lock, seen, "a-token", () => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), live);
    });
    expect(ok).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(live);
    expect(readdirSync(join(tmp, "x4")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["security-rules.json.lock", "security-rules.json.lock.recovered"]);
    expect(readdirSync(join(`${lock}.recovered`, seen.key))).toEqual(["gen-1"]);
  });
  it("does not move a live lock whose key is not the one that was seen dead", () => {
    const lock = join(tmp, "x2", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    const live = JSON.stringify({ token: "live-writer", pid: process.pid });
    writeFileSync(join(lock, "owner"), live);
    expect(takeOverDeadLock(lock, { key: "owner-someone-else" }, "c1")).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(live);
  });
  it("accepts only plain owner tokens, because the token becomes a part of a path", () => {
    const lock = join(tmp, "x3", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "../x", pid: dead }));
    expect(confirmDeadLock(lock)).toBeUndefined();
    expect(takeOverDeadLock(lock, { key: "owner-../x" }, "c1")).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });
  it("treats a missing file as empty and changes nothing in a broken one", () => {
    const file = join(tmp, "a", "security-rules.json");
    expect(readStoreFile(file)).toEqual(emptyStore());
    mkdirSync(join(tmp, "b"));
    const bad = join(tmp, "b", "security-rules.json");
    writeFileSync(bad, "{ not json");
    const r = updateStoreFile(bad, (s) => ({ store: stories(1, KEY, REPO, s), result: 1 }));
    expect(r).toEqual({ ok: false, why: "broken" });
    expect(readStoreFile(bad)).toBe("broken");
  });
  it("lets two updates in turn both land, and the second claim gets nothing", () => {
    const file = join(tmp, "c", "security-rules.json");
    expect(updateStoreFile(file, (s) => ({ store: stories(3, KEY, REPO, s), result: 0 })).ok).toBe(true);
    const claim = (run: string) => updateStoreFile(file, (s) => {
      const c = claimDue(s, REPO, 3, NONE, run, NOW);
      return { store: c.store, result: c.claimed.length };
    });
    expect(claim("r1")).toEqual({ ok: true, result: 1 });
    expect(claim("r2")).toEqual({ ok: true, result: 0 });
    expect(readStoreFile(file)).toMatchObject({ repos: { [REPO]: { rules: { [KEY]: { run: "r1" } } } } });
  });
  it("a writer whose lock was taken over writes nothing and leaves the new owner's lock alone", () => {
    const file = join(tmp, "e", "security-rules.json");
    expect(updateStoreFile(file, (s) => ({ store: stories(1, KEY, REPO, s), result: 0 })).ok).toBe(true);
    const lock = `${file}.lock`;
    const other = JSON.stringify({ token: "another-owner", pid: process.pid });
    const r = updateStoreFile(file, (s) => {
      // the lock of this writer is taken over by another one (as after a long stop), who now holds a fresh lock
      rmSync(lock, { recursive: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), other);
      return { store: stories(3, KEY, REPO, s), result: 1 };
    });
    expect(r).toEqual({ ok: false, why: "locked" });
    expect(readStoreFile(file)).toMatchObject({ repos: { [REPO]: { rules: { [KEY]: { stories: ["issue:1"] } } } } });
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(other);
  });
  it("takes over the lock of an owner that is confirmed dead, and leaves no folder of the old lock behind", () => {
    const file = join(tmp, "f", "security-rules.json");
    const lock = `${file}.lock`;
    mkdirSync(lock, { recursive: true });
    // a process that has ended: its id belongs to nobody now
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone-owner", pid: dead }));
    expect(updateStoreFile(file, (s) => ({ store: s, result: 1 })).ok).toBe(true);
    // the old lock is gone; only the marker of its recovery stays
    expect(readdirSync(join(tmp, "f")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["security-rules.json", "security-rules.json.lock.recovered"]);
  });
  it("a contender that confirmed a dead lock and was stopped cannot move the lock of the live writer that recovered it", () => {
    const file = join(tmp, "h", "security-rules.json");
    const lock = `${file}.lock`;
    mkdirSync(lock, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const ownerOfDead = JSON.stringify({ token: "dead-owner", pid: dead });
    writeFileSync(join(lock, "owner"), ownerOfDead);
    // B looks at the lock: its owner is dead. B is stopped here.
    const seen = confirmDeadLock(lock);
    expect(seen).toBeDefined();
    // C recovers the same lock and now holds its own, live lock; B goes on while C is writing
    let bTookOver: boolean | undefined;
    const c = updateStoreFile(file, (s) => {
      bTookOver = takeOverDeadLock(lock, seen as NonNullable<typeof seen>, "b-token");
      return { store: stories(1, KEY, REPO, s), result: 1 };
    });
    expect(bTookOver).toBe(false);
    // C's lock was not moved: C's write went through
    expect(c).toEqual({ ok: true, result: 1 });
    expect(readStoreFile(file)).toMatchObject({ repos: { [REPO]: { rules: { [KEY]: { stories: ["issue:1"] } } } } });
    // and the dead lock is taken over only once, also later
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "dead-owner", pid: dead }));
    expect(takeOverDeadLock(lock, seen as NonNullable<typeof seen>, "late")).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });
  it("never takes the lock of a live owner, however old it is", async () => {
    // writer A holds the lock and is stopped between its check and its write; B finds a lock older than 30 s
    const file = join(tmp, "g", "security-rules.json");
    mkdirSync(join(tmp, "g"));
    const script = join(tmp, "g", "writer.mjs");
    writeFileSync(
      script,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        "const [mod, file, role, gate, story] = process.argv.slice(2);",
        "const sec = await import(mod);",
        "const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
        'if (role === "b") writeFileSync(`${gate}.b-started`, "");',
        "const r = sec.updateStoreFile(file, (s) => {",
        '  if (role === "a") {',
        '    writeFileSync(`${gate}.ready`, "");',
        "    for (let i = 0; i < 1000 && !existsSync(`${gate}.go`); i++) wait(20);",
        "  }",
        `  return { store: sec.countFindings(s, "${REPO}", story, [{ key: "${KEY}", sample: "m" }], "${NOW}").store, result: 1 };`,
        "});",
        "process.stdout.write(JSON.stringify(r));",
      ].join("\n"),
    );
    const gate = join(tmp, "g", "gate");
    const mod = pathToFileURL(resolve("dist/security-learn.js")).href;
    const start = (role: string, story: string) =>
      new Promise<string>((done, fail) => {
        let out = "";
        const child = spawn(process.execPath, [script, mod, file, role, gate, story]);
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.on("error", fail);
        child.on("close", () => done(out));
      });
    const until = async (path: string) => {
      for (let i = 0; i < 500 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(path), path).toBe(true);
    };
    const a = start("a", "issue:A");
    await until(`${gate}.ready`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    const b = start("b", "issue:B");
    await until(`${gate}.b-started`);
    // B has looked at the old lock by now (its first try is at once); it must wait for A, not take the lock
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(`${gate}.go`, "");
    const [outA, outB] = await Promise.all([a, b]);
    expect(JSON.parse(outA)).toEqual({ ok: true, result: 1 });
    expect(JSON.parse(outB)).toEqual({ ok: true, result: 1 });
    expect(readStoreFile(file)).toMatchObject({ repos: { [REPO]: { rules: { [KEY]: { stories: ["issue:A", "issue:B"] } } } } });
  });
  it("an empty lock folder is no lock of ours: the rename of a lock with its owner file replaces it", () => {
    const file = join(tmp, "d", "security-rules.json");
    mkdirSync(`${file}.lock`, { recursive: true });
    expect(updateStoreFile(file, (s) => ({ store: s, result: 1 })).ok).toBe(true);
  });
  it("code never takes a lock folder without a readable owner file, however old it is", () => {
    // a writer that made its folder and was stopped before it wrote its owner would be in this state, if the folder could exist like that
    const lock = join(tmp, "i", "security-rules.json.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "stray"), "x");
    const old = new Date(Date.now() - 600_000);
    utimesSync(lock, old, old);
    expect(confirmDeadLock(lock)).toBeUndefined();
    writeFileSync(join(lock, "owner"), "not json");
    expect(confirmDeadLock(lock)).toBeUndefined();
    // a live owner is not dead either, and a dead one is
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "t", pid: process.pid }));
    expect(confirmDeadLock(lock)).toBeUndefined();
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "t", pid: spawnSync(process.execPath, ["-e", ""]).pid }));
    expect(confirmDeadLock(lock)).toEqual({ key: "owner-t" });
  });
  it("a held lock always has its owner file: it is published in one rename", () => {
    const file = join(tmp, "j", "security-rules.json");
    let owner = "";
    let leftovers: string[] = [];
    expect(
      updateStoreFile(file, (s) => {
        owner = readFileSync(`${file}.lock/owner`, "utf8");
        leftovers = readdirSync(join(tmp, "j")).filter((n) => n.includes(".new-"));
        return { store: s, result: 1 };
      }).ok,
    ).toBe(true);
    expect(JSON.parse(owner)).toMatchObject({ pid: process.pid });
    expect(leftovers).toEqual([]);
    expect(readdirSync(join(tmp, "j")).filter((n) => n.includes(".new-"))).toEqual([]);
  });
});
