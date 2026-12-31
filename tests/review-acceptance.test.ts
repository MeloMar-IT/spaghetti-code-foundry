import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCEPTANCE, DROPPABLE_KINDS, MAX_FEEDBACK_OUTCOMES, MAX_FEEDBACK_PEOPLE, PROTECTED_KINDS, REVIEW_KINDS, feedbackLogins, kindFromBody, kindMarker, kindOf, kindRates, observedOutcomes, outcomesOfPeople, parseDropKinds, stripKindMarker,
  threadOutcome, withoutDropped, type ThreadSignals,
} from "../src/review/acceptance.js";
import {
  acceptanceView, applyRunFile, reviewAcceptancePath, checkAcceptanceSettings, foldAcceptanceRun, foldObservedOutcomes, hasPendingFold, readAcceptance, recoverPendingFolds, reviewDropEnv, rowsOf, trimOldest, writeAcceptanceSettings,
  type AcceptanceEntry,
} from "../src/repos/review-acceptance.js";
import { RunStateBusyError, takeRunDriver } from "../src/engine/run-driver.js";

// The real store and locks; `during.hook` runs while the fold holds its locks, to try a resume at exactly that moment.
const during = vi.hoisted((): { hook: (() => void) | undefined } => ({ hook: undefined }));
vi.mock("../src/auth/store.js", async (original) => {
  const real = await original<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    withAuthLock: <T>(fn: () => T) =>
      real.withAuthLock(() => {
        during.hook?.();
        return fn();
      }),
  };
});

const ME = "foundry-owner";
const open = (o: Partial<ThreadSignals> = {}): ThreadSignals => ({ isResolved: false, isOutdated: false, ...o });
const reply = (body: string, author = "alice") => ({ author, body });

describe("kindOf", () => {
  it("keeps an exact kind and maps free text to one", () => {
    for (const k of REVIEW_KINDS) expect(kindOf(k)).toBe(k);
    expect(kindOf("Authorization gap")).toBe("security");
    expect(kindOf("SQL injection")).toBe("security");
    expect(kindOf("dependencies")).toBe("security");
    expect(kindOf("Unit tests")).toBe("tests");
    expect(kindOf("Error Handling")).toBe("error-handling");
    expect(kindOf("nit")).toBe("style");
    expect(kindOf("odd")).toBe("other");
    expect(kindOf("")).toBe("other");
    expect(kindOf("x".repeat(300))).toBe("other");
  });
  it("matches whole words by their start: 'unit' is not a nit", () => {
    expect(kindOf("unit")).toBe("other");
    expect(kindOf("Naming of things")).toBe("style");
  });
});

describe("the kind marker", () => {
  it("round-trips, ignores an unknown kind and strips cleanly", () => {
    const body = `**high** t\n\ndetail\n\n${kindMarker("tests")}`;
    expect(kindFromBody(body)).toBe("tests");
    expect(stripKindMarker(body)).toBe("**high** t\n\ndetail");
    expect(kindFromBody("detail\n\n<!-- claude-factory pr-review kind=bogus -->")).toBeUndefined();
    expect(kindFromBody(`${kindMarker("tests")} and more text`)).toBeUndefined();
    expect(kindFromBody("no marker")).toBeUndefined();
    expect(stripKindMarker("no marker")).toBe("no marker");
  });
});

describe("threadOutcome", () => {
  it("accepts a thread the Foundry resolved", () => {
    expect(threadOutcome(open({ isResolved: true, resolvedBy: ME }), ME)).toBe("accepted");
    expect(threadOutcome(open({ isResolved: true, resolvedBy: ME, isOutdated: true }), ME)).toBe("accepted");
  });
  it("accepts a person's positive reaction, and ignores a bot's or the Foundry's own", () => {
    expect(threadOutcome(open({ up: ["alice"] }), ME)).toBe("accepted");
    expect(threadOutcome(open({ up: ["dependabot[bot]"] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ up: [ME] }), ME)).toBeUndefined();
  });
  it("rejects a 👎 or 😕, a minimized comment and a negative reply; rejection wins over a 👍", () => {
    expect(threadOutcome(open({ down: ["alice"] }), ME)).toBe("rejected");
    expect(threadOutcome(open({ minimized: true }), ME)).toBe("rejected");
    expect(threadOutcome(open({ up: ["alice"], down: ["bob"] }), ME)).toBe("rejected");
    expect(threadOutcome(open({ replies: [reply("Won't fix, it is a false positive")] }), ME)).toBe("rejected");
    expect(threadOutcome(open({ up: ["alice"], replies: [reply("not a bug")] }), ME)).toBe("rejected");
  });
  it("reads replies: /fix and thanks are accepted; negation, quotes, bots and the Foundry's own are not counted", () => {
    expect(threadOutcome(open({ replies: [reply("/fix")] }), ME)).toBe("accepted");
    expect(threadOutcome(open({ replies: [reply("> quoted\n\n/fix please keep the old name")] }), ME)).toBe("accepted");
    expect(threadOutcome(open({ replies: [reply("Good catch, thanks")] }), ME)).toBe("accepted");
    expect(threadOutcome(open({ replies: [reply("not fixed")] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("this was unintentional")] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("Thanks, fixed")] }), ME)).toBe("accepted");
    expect(threadOutcome(open({ replies: [reply("not a good point")] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("> won't fix\n\nok")] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("won't fix", "ci[bot]")] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("won't fix", ME)] }), ME)).toBeUndefined();
    expect(threadOutcome(open({ replies: [reply("/fixme")] }), ME)).toBeUndefined();
  });
  it("rejects a thread a person resolved while its line did not move, and says nothing for an outdated one", () => {
    expect(threadOutcome(open({ isResolved: true, resolvedBy: "alice" }), ME)).toBe("rejected");
    expect(threadOutcome(open({ isResolved: true, resolvedBy: "alice", isOutdated: true }), ME)).toBeUndefined();
    expect(threadOutcome(open({ isResolved: true }), ME)).toBeUndefined();
  });
  it("says nothing for a thread with no signal, or when the login is unknown", () => {
    expect(threadOutcome(open(), ME)).toBeUndefined();
    expect(threadOutcome(open({ isResolved: true, resolvedBy: "" }), "")).toBeUndefined();
  });
});

describe("observedOutcomes", () => {
  const t = (id: string, o: Record<string, unknown> = {}) => ({ id, author: ME, body: `x\n\n${kindMarker("style")}`, reviewId: 1, isResolved: false, isOutdated: false, up: ["alice"], ...o });
  it("counts only the Foundry's marked comments in a trusted review", () => {
    const got = observedOutcomes([t("A"), t("B", { author: "alice" }), t("C", { reviewId: 2 }), t("D", { body: "no marker" })], ME, new Set([1]));
    expect(got).toEqual([{ thread: "A", kind: "style", outcome: "accepted" }]);
    expect(observedOutcomes([t("A")], "", new Set([1]))).toEqual([]);
  });
  it("with no login (a GitHub App) counts the threads GitHub marks as mine, and no other", () => {
    const got = observedOutcomes([t("A", { mine: true, author: "app[bot]", up: ["alice"] }), t("B", { mine: false }), t("C"), t("D", { mine: true, reviewId: 2 })], "", new Set([1]));
    expect(got).toEqual([{ thread: "A", kind: "style", outcome: "accepted" }]);
  });
  it("with no login does not count a resolution, by anybody", () => {
    expect(threadOutcome(open({ isResolved: true, resolvedBy: "alice" }), "")).toBeUndefined();
    expect(threadOutcome(open({ isResolved: true, resolvedBy: "alice", down: ["bob"] }), "")).toBe("rejected");
    expect(observedOutcomes([t("A", { mine: true, up: [], isResolved: true, resolvedBy: "alice" })], "", new Set([1]))).toEqual([]);
  });
});

describe("feedbackLogins", () => {
  const t = (id: string, o: Record<string, unknown> = {}) => ({ id, author: ME, body: `x\n\n${kindMarker("style")}`, reviewId: 1, isResolved: false, isOutdated: false, up: ["alice"], ...o });
  it("with no login leaves out whoever resolved the thread, and keeps reactors and repliers of the threads marked mine", () => {
    const threads = [t("A", { mine: true, up: ["alice"], down: ["bob"], replies: [{ author: "carol", body: "ok" }], resolvedBy: "dave" }), t("B", { up: ["erin"] })];
    expect(feedbackLogins(threads, "", new Set([1])).logins.sort((a, b) => a.localeCompare(b))).toEqual(["alice", "bob", "carol"]);
    expect(feedbackLogins(threads, ME, new Set([1])).logins.sort((a, b) => a.localeCompare(b))).toEqual(["alice", "bob", "carol", "dave", "erin"]);
  });
});

describe("outcomesOfPeople", () => {
  const t = (id: string, o: Record<string, unknown> = {}) => ({ id, author: ME, body: `x\n\n${kindMarker("style")}`, reviewId: 1, isResolved: false, isOutdated: false, up: ["alice"], ...o });
  const level = (m: Record<string, string>) => async (who: string) => m[who] ?? "read";
  it("counts a writer's reaction and not an outsider's", async () => {
    const threads = [t("A"), t("B", { up: ["mallory"] })];
    const got = await outcomesOfPeople(threads, ME, new Set([1]), level({ alice: "write" }), () => true);
    expect(got).toEqual({ outcomes: [{ thread: "A", kind: "style", outcome: "accepted" }], complete: true });
  });
  it("counts nobody and is incomplete when a lookup fails", async () => {
    const got = await outcomesOfPeople([t("A")], ME, new Set([1]), () => Promise.reject(new Error("gh failed")), () => true);
    expect(got).toEqual({ outcomes: [], complete: false });
  });
  it("is incomplete when asked after alive() turned false, and looks nobody up", async () => {
    let calls = 0;
    const got = await outcomesOfPeople([t("A")], ME, new Set([1]), async () => {
      calls++;
      return "write";
    }, () => false);
    expect(got).toEqual({ outcomes: [], complete: false });
    expect(calls).toBe(0);
  });
  it("is incomplete when the answer comes after alive() turned false", async () => {
    let live = true;
    const got = await outcomesOfPeople([t("A")], ME, new Set([1]), async () => {
      live = false;
      return "write";
    }, () => live);
    expect(got.complete).toBe(false);
    expect(got.outcomes).toEqual([]);
  });
  it("looks each login up once, and has nothing to look up without a login", async () => {
    let calls = 0;
    const count = async () => {
      calls++;
      return "admin";
    };
    const got = await outcomesOfPeople([t("A"), t("B"), t("C")], ME, new Set([1]), count, () => true);
    expect(calls).toBe(1);
    expect(got.outcomes).toHaveLength(3);
    expect(await outcomesOfPeople([t("A")], "", new Set([1]), count, () => true)).toEqual({ outcomes: [], complete: true });
  });
  it("is incomplete when more people gave feedback than one read looks up", async () => {
    const up = Array.from({ length: MAX_FEEDBACK_PEOPLE + 1 }, (_, i) => `user${i}`);
    const got = await outcomesOfPeople([t("A", { up })], ME, new Set([1]), level({}), () => true);
    expect(got.complete).toBe(false);
    expect(got.outcomes).toEqual([]);
  });
  it("is incomplete when there are more outcomes than one read keeps", async () => {
    const threads = Array.from({ length: MAX_FEEDBACK_OUTCOMES + 1 }, (_, i) => t(`A${i}`, { up: ["alice"] }));
    const got = await outcomesOfPeople(threads, ME, new Set([1]), level({ alice: "write" }), () => true);
    expect(got.outcomes).toHaveLength(MAX_FEEDBACK_OUTCOMES);
    expect(got.complete).toBe(false);
  });
});

describe("dropping", () => {
  const findings = [{ id: "F1", category: "style" }, { id: "F2", category: "correctness" }, { id: "F3", category: "security" }];
  const answer = { confirmed: [{ finding: "F1", reason: "r" }, { finding: "F2", reason: "r" }, { finding: "F3", reason: "r" }], dropped: [] };
  it("parses only droppable kinds", () => {
    expect([...parseDropKinds("")]).toEqual([]);
    expect([...parseDropKinds("x")]).toEqual([]);
    expect([...parseDropKinds('{"a":1}')]).toEqual([]);
    expect([...parseDropKinds('["security","style","bogus","correctness"]')]).toEqual(["style"]);
    expect([...parseDropKinds(undefined)]).toEqual([]);
  });
  it("leaves out a dropped kind and never a protected one, and says what it left out", () => {
    const r = withoutDropped(findings, answer, parseDropKinds('["style","correctness","security"]'));
    expect(r.answer.confirmed.map((c) => c.finding)).toEqual(["F2", "F3"]);
    expect(r.leftOut).toEqual({ count: 1, kinds: ["style"] });
    expect(withoutDropped(findings, answer, new Set()).leftOut).toEqual({ count: 0, kinds: [] });
  });
  it("has four protected kinds", () => {
    expect([...PROTECTED_KINDS]).toEqual(["security", "correctness", "error-handling", "data-loss"]);
    for (const k of PROTECTED_KINDS) expect(DROPPABLE_KINDS.has(k)).toBe(false);
  });
});

describe("kindRates", () => {
  const row = (counts: Record<string, { posted: number; accepted: number; rejected: number }>, s = DEFAULT_ACCEPTANCE, kind = "style") => kindRates(counts, s).find((r) => r.kind === kind)!;
  it("drops a droppable kind only below the rate and after enough decided comments", () => {
    expect(row({ style: { posted: 30, accepted: 3, rejected: 16 } }).dropped).toBe(false); // 19 decided
    expect(row({ style: { posted: 30, accepted: 3, rejected: 17 } })).toMatchObject({ dropped: true, rate: 15 }); // 20 decided
    expect(row({ style: { posted: 30, accepted: 4, rejected: 16 } })).toMatchObject({ dropped: false, rate: 20 }); // exactly 20 %
  });
  it("never drops a protected kind, and nothing when dropping is off", () => {
    expect(row({ correctness: { posted: 50, accepted: 0, rejected: 50 } }, DEFAULT_ACCEPTANCE, "correctness")).toMatchObject({ dropped: false, protected: true });
    expect(row({ style: { posted: 30, accepted: 0, rejected: 30 } }, { ...DEFAULT_ACCEPTANCE, drop: false }).dropped).toBe(false);
    expect(row({})).toMatchObject({ rate: null, dropped: false, posted: 0 });
  });
});

describe("the data file", () => {
  let home: string;
  let runs: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "review-acceptance-"));
    rmSync(reviewAcceptancePath(), { force: true });
    runs = join(home, "runs");
    mkdirSync(runs);
  });
  afterEach(() => {
    during.hook = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  const runFile = (o: Record<string, unknown> = {}) => ({
    version: 1, pr: 7, head: "a".repeat(40), startedAt: "2026-01-02T00:00:00.000Z", posted: { style: 2 }, folded: false,
    outcomes: [{ thread: "T1", kind: "style", outcome: "accepted" }], ...o,
  });
  const put = (name: string, v: unknown) => {
    const dir = join(runs, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "acceptance.json"), typeof v === "string" ? v : JSON.stringify(v));
    return dir;
  };
  const fold = (dir: string, flow = "pr-review") => foldAcceptanceRun({ flow, githubRepo: "Acme/App", runDir: dir });
  const style = () => rowsOf(readAcceptance("acme/app")).find((r) => r.kind === "style")!;

  it("folds a run file, once: the same run twice gives the same counts, and the file is marked folded", () => {
    const dir = put("r1", runFile());
    expect(fold(dir)).toBe("folded");
    expect(style()).toMatchObject({ posted: 2, accepted: 1, rejected: 0 });
    expect(JSON.parse(readFileSync(join(dir, "acceptance.json"), "utf8")).folded).toBe(true);
    expect(fold(dir)).toBe("skipped");
    writeFileSync(join(dir, "acceptance.json"), JSON.stringify(runFile())); // a replay of the same run
    expect(fold(dir)).toBe("folded");
    expect(style()).toMatchObject({ posted: 2, accepted: 1, rejected: 0 });
  });
  it("keeps the newest observation of a thread: an older run cannot overwrite it, also when replayed", () => {
    expect(fold(put("new", runFile({ startedAt: "2026-02-01T00:00:00.000Z", outcomes: [{ thread: "T1", kind: "style", outcome: "rejected" }] })))).toBe("folded");
    expect(fold(put("old", runFile({ head: "b".repeat(40), startedAt: "2026-01-01T00:00:00.000Z" })))).toBe("folded");
    expect(style()).toMatchObject({ accepted: 0, rejected: 1 });
    expect(fold(put("old-again", runFile({ head: "b".repeat(40), startedAt: "2026-01-01T00:00:00.000Z" })))).toBe("folded");
    expect(style()).toMatchObject({ accepted: 0, rejected: 1 });
  });
  it("changes nothing for another flow, bad JSON, a bad shape, a too large file or a link, and throws nothing", () => {
    expect(fold(put("f", runFile()), "issue-gitflow")).toBe("skipped");
    expect(fold(put("j", "{not json"))).toBe("skipped");
    expect(fold(put("s", runFile({ pr: 0 })))).toBe("skipped");
    expect(fold(put("k", runFile({ outcomes: [{ thread: "x y", kind: "style", outcome: "accepted" }] })))).toBe("skipped");
    expect(fold(put("big", JSON.stringify(runFile({ pad: "x".repeat(1_100_000) }))))).toBe("skipped");
    const linked = join(runs, "link");
    mkdirSync(linked);
    writeFileSync(join(runs, "target.json"), JSON.stringify(runFile()));
    symlinkSync(join(runs, "target.json"), join(linked, "acceptance.json"));
    expect(fold(linked)).toBe("skipped");
    expect(fold(join(runs, "missing"))).toBe("skipped");
    expect(style()).toMatchObject({ posted: 0, accepted: 0, rejected: 0 });
  });
  const ref = (name: string) => ({ flow: "pr-review", dirName: name, runDir: join(runs, name) });
  const load = (name: string) => ({ githubRepo: "acme/app", runDir: join(runs, name) });
  it("leaves a failed fold pending and folds it at the next start", async () => {
    const dir = put("p", runFile());
    writeFileSync(reviewAcceptancePath(), "{broken");
    const log: string[] = [];
    expect(foldAcceptanceRun({ flow: "pr-review", githubRepo: "acme/app", runDir: dir }, (m) => log.push(m))).toBe("pending");
    expect(log.join("\n")).toContain("[review-acceptance]");
    expect(JSON.parse(readFileSync(join(dir, "acceptance.json"), "utf8")).folded).toBe(false);
    rmSync(reviewAcceptancePath());
    expect(await recoverPendingFolds([ref("p")], { load })).toBe(1);
    expect(style()).toMatchObject({ posted: 2, accepted: 1 });
  });
  it("recovers a pending file behind hundreds of newer runs, passes over a run that cannot be read, and lets other work go on", async () => {
    put("broken", runFile());
    put("busy", runFile({ head: "c".repeat(40), outcomes: [] }));
    put("old", runFile({ head: "b".repeat(40), posted: { style: 5 } }));
    const newer = Array.from({ length: 250 }, (_, i) => [{ ...ref(`x${i}`), flow: "issue-gitflow" }, ref(`y${i}`)]).flat();
    const loaded: string[] = [];
    const log: string[] = [];
    let turns = 0;
    let going = true;
    const tick = () => {
      turns++;
      if (going) setImmediate(tick);
    };
    setImmediate(tick);
    const n = await recoverPendingFolds([...newer, ref("broken"), ref("busy"), ref("old")], {
      busy: (id) => id === "busy",
      log: (m) => log.push(m),
      load: (id) => {
        loaded.push(id);
        if (id === "broken") throw new Error("run.json is damaged");
        return load(id);
      },
    });
    going = false;
    expect(n).toBe(1);
    expect(loaded).toEqual(["broken", "old"]); // only runs with a pending file are read in full
    expect(log.join("\n")).toContain("run.json is damaged");
    expect(style().posted).toBe(5);
    expect(turns).toBeGreaterThan(3);
    expect(hasPendingFold(join(runs, "busy"))).toBe(true);
    expect(await recoverPendingFolds([ref("busy")], { load, stopped: () => true })).toBe(0);
  });
  it("keeps a resume out from the read of the run file to its mark, so the resume's accounting is never overwritten", () => {
    const dir = put("race", runFile());
    let refused: unknown;
    during.hook = () => {
      try {
        takeRunDriver(dir, 0).release();
      } catch (e) {
        refused = e;
      }
    };
    expect(fold(dir)).toBe("folded");
    expect(refused).toBeInstanceOf(RunStateBusyError);
    // after the fold the resume goes on, and what it adds is folded too
    during.hook = undefined;
    const driver = takeRunDriver(dir, 0);
    const more = [{ thread: "T1", kind: "style", outcome: "accepted" }, { thread: "T2", kind: "style", outcome: "accepted" }];
    writeFileSync(join(dir, "acceptance.json"), JSON.stringify(runFile({ outcomes: more })));
    expect(fold(dir)).toBe("pending"); // driven: left alone, not marked
    expect(hasPendingFold(dir)).toBe(true);
    driver.release();
    expect(fold(dir)).toBe("folded");
    expect(style()).toMatchObject({ posted: 2, accepted: 2 });
  });
  it("does not follow a link planted at the temporary name when it marks the file folded", () => {
    const dir = put("tmp", runFile());
    const target = join(home, "victim.txt");
    writeFileSync(target, "keep");
    symlinkSync(target, join(dir, "acceptance.json.tmp"));
    expect(fold(dir)).toBe("folded");
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(JSON.parse(readFileSync(join(dir, "acceptance.json"), "utf8")).folded).toBe(true);
  });
  it("takes the changed posted counts of the same run when it is folded again", () => {
    const dir = put("again", runFile({ posted: { style: 1 } }));
    fold(dir);
    writeFileSync(join(dir, "acceptance.json"), JSON.stringify(runFile({ posted: { style: 3 } })));
    fold(dir);
    expect(style().posted).toBe(3);
  });
  it("counts a resumed resolution by its own time, also when another run observed the thread after the first one", () => {
    // run A resolved T1 at 10:00 and failed; run B saw T1 rejected at 11:00 and was folded; A resumed at 12:00 (its start is still 00:00)
    expect(fold(put("resA", runFile({ outcomes: [{ thread: "T1", kind: "style", outcome: "accepted", at: "2026-01-02T10:00:00.000Z" }] })))).toBe("folded");
    expect(fold(put("runB", runFile({ head: "b".repeat(40), startedAt: "2026-01-02T11:00:00.000Z", outcomes: [{ thread: "T1", kind: "style", outcome: "rejected" }] })))).toBe("folded");
    expect(style()).toMatchObject({ accepted: 0, rejected: 1 });
    expect(fold(put("resA2", runFile({ outcomes: [{ thread: "T1", kind: "style", outcome: "accepted", at: "2026-01-02T12:00:00.000Z" }] })))).toBe("folded");
    expect(style()).toMatchObject({ accepted: 1, rejected: 0 });
  });
  it("says which run folders still wait for their fold, and never reads a link", () => {
    const dir = put("hp1", runFile());
    expect(hasPendingFold(dir)).toBe(true);
    fold(dir);
    expect(hasPendingFold(dir)).toBe(false);
    expect(hasPendingFold(join(runs, "nothing-here"))).toBe(false);
    const target = join(runs, "hp-target.json");
    writeFileSync(target, JSON.stringify(runFile()));
    const link = join(runs, "hp-link");
    mkdirSync(link);
    symlinkSync(target, join(link, "acceptance.json"));
    expect(hasPendingFold(link)).toBe(false);
  });
  it("trims the oldest entries and blocks them from coming back with a watermark", () => {
    const r = trimOldest({ a: { t: "2026-01-01" }, b: { t: "2026-01-03" }, c: { t: "2026-01-02" } }, 2, (v) => v.t);
    expect(Object.keys(r.kept).sort((x, y) => (x < y ? -1 : 1))).toEqual(["b", "c"]);
    expect(r.evictedAt).toBe("2026-01-01");
    expect(trimOldest({ a: { t: "x" } }, 2, (v) => v.t)).toEqual({ kept: { a: { t: "x" } } });
    const entry: AcceptanceEntry = { reviews: {}, threads: {}, watermark: "2026-01-05T00:00:00.000Z" };
    const parsed = { ...runFile(), startedAt: "2026-01-04T00:00:00.000Z" } as Parameters<typeof applyRunFile>[1];
    expect(Object.keys(applyRunFile(entry, parsed).threads)).toEqual([]);
  });
  it("does not let a run that posted nothing shadow the run that did", () => {
    expect(fold(put("none", runFile({ posted: {}, outcomes: [] })))).toBe("folded");
    expect(fold(put("some", runFile()))).toBe("folded");
    expect(style().posted).toBe(2);
  });

  describe("receipts rebuild the counts (#2016)", () => {
    const H = "a".repeat(40);
    const receipts = (dir: string, files: Record<string, unknown>) => {
      mkdirSync(dir, { recursive: true });
      for (const [name, v] of Object.entries(files)) writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
      return dir;
    };
    const full = (extra: Record<string, unknown> = {}) => ({
      "pr.json": { number: 7, head: H, base: "main", reviewed: [] },
      "posted.json": { head: H, id: 1, url: "", counts: {}, kinds: { style: 2 } },
      "resolved.json": { head: H, threads: ["T1"], outcomes: [{ thread: "T1", kind: "tests", outcome: "accepted", at: "2026-01-03T00:00:00.000Z" }] },
      ...extra,
    });
    const rows = () => Object.fromEntries(rowsOf(readAcceptance("acme/app")).map((r) => [r.kind, r]));
    const foldWith = (dir: string) => foldAcceptanceRun({ flow: "pr-review", githubRepo: "Acme/App", runDir: dir, startedAt: "2026-01-02T00:00:00.000Z" });

    it("folds a run folder that has only receipts, once", () => {
      const dir = receipts(join(runs, "rc1"), full());
      expect(hasPendingFold(dir)).toBe(true);
      expect(foldWith(dir)).toBe("folded");
      expect(rows().style).toMatchObject({ posted: 2 });
      expect(rows().tests).toMatchObject({ accepted: 1 });
      const written = JSON.parse(readFileSync(join(dir, "acceptance.json"), "utf8"));
      expect(written).toMatchObject({ folded: true, pr: 7, head: H, startedAt: "2026-01-02T00:00:00.000Z", posted: { style: 2 } });
      expect(hasPendingFold(dir)).toBe(false);
      expect(foldWith(dir)).toBe("skipped");
      expect(rows().style).toMatchObject({ posted: 2 });
      expect(rows().tests).toMatchObject({ accepted: 1 });
    });
    it("takes the time of pr.json when the run has no start time", () => {
      const dir = receipts(join(runs, "rc2"), full());
      expect(foldAcceptanceRun({ flow: "pr-review", githubRepo: "acme/app", runDir: dir })).toBe("folded");
      expect(Number.isFinite(Date.parse(JSON.parse(readFileSync(join(dir, "acceptance.json"), "utf8")).startedAt))).toBe(true);
    });
    it("folds a stale run file (folded, nothing posted) once and not twice", () => {
      const dir = receipts(join(runs, "rc3"), full({ "acceptance.json": runFile({ folded: true, posted: {}, outcomes: [] }), "resolved.json": { head: H, outcomes: [] } }));
      expect(hasPendingFold(dir)).toBe(true);
      expect(foldWith(dir)).toBe("folded");
      expect(rows().style).toMatchObject({ posted: 2 });
      expect(foldWith(dir)).toBe("skipped");
      expect(rows().style).toMatchObject({ posted: 2 });
    });
    it("leaves a run file that is not valid alone, byte for byte, with receipts next to it", () => {
      const dir = receipts(join(runs, "rc4"), full({ "acceptance.json": "{not json" }));
      expect(hasPendingFold(dir)).toBe(false);
      expect(foldWith(dir)).toBe("skipped");
      expect(readFileSync(join(dir, "acceptance.json"), "utf8")).toBe("{not json");
      expect(rows().style).toMatchObject({ posted: 0 });
    });
    it("ignores receipts of another head, links, unknown kinds, counts over 1000 and a bad outcome", () => {
      const other = "b".repeat(40);
      expect(hasPendingFold(receipts(join(runs, "o1"), full({ "posted.json": { head: other, kinds: { style: 2 } }, "resolved.json": { head: other, outcomes: [] } })))).toBe(false);
      expect(hasPendingFold(receipts(join(runs, "o2"), full({ "posted.json": { head: H, kinds: { bogus: 1 } }, "resolved.json": "x" })))).toBe(false);
      expect(hasPendingFold(receipts(join(runs, "o3"), full({ "posted.json": { head: H, kinds: { style: 1001 } }, "resolved.json": "x" })))).toBe(false);
      expect(hasPendingFold(receipts(join(runs, "o4"), full({ "posted.json": "x", "resolved.json": { head: H, outcomes: [{ thread: "a b", kind: "style", outcome: "accepted" }] } })))).toBe(false);
      const linked = receipts(join(runs, "o5"), full({ "posted.json": "x", "resolved.json": "x" }));
      writeFileSync(join(runs, "target-posted.json"), JSON.stringify({ head: H, kinds: { style: 2 } }));
      rmSync(join(linked, "posted.json"));
      symlinkSync(join(runs, "target-posted.json"), join(linked, "posted.json"));
      expect(hasPendingFold(linked)).toBe(false);
      // a run file for another head than pr.json keeps its own counts
      const mixed = receipts(join(runs, "o6"), full({ "acceptance.json": runFile({ head: other }) }));
      expect(foldWith(mixed)).toBe("folded");
      expect(rows().style).toMatchObject({ posted: 2 });
      expect(rows().tests).toMatchObject({ accepted: 0 });
    });
    it("has nothing pending without pr.json", () => {
      const dir = receipts(join(runs, "np"), { "posted.json": { head: H, kinds: { style: 2 } } });
      expect(hasPendingFold(dir)).toBe(false);
      expect(foldWith(dir)).toBe("skipped");
    });
    it("recovers a run that has only receipts at start-up", async () => {
      receipts(join(runs, "rec"), full());
      expect(await recoverPendingFolds([ref("rec")], { load: (name) => ({ ...load(name), startedAt: "2026-01-02T00:00:00.000Z" }) })).toBe(1);
      expect(rows().style).toMatchObject({ posted: 2 });
    });
  });

  describe("foldObservedOutcomes", () => {
    const o = (thread: string, outcome: "accepted" | "rejected", at: string) => ({ thread, kind: "style" as const, outcome, at });
    it("folds one outcome, the same call twice gives the same rows, and an older observation does not replace a newer one", () => {
      expect(foldObservedOutcomes("Acme/App", 7, [o("T1", "accepted", "2026-01-02T00:00:00.000Z")], "2026-01-02T00:00:00.000Z")).toBe("folded");
      const once = rowsOf(readAcceptance("acme/app"));
      expect(foldObservedOutcomes("Acme/App", 7, [o("T1", "accepted", "2026-01-02T00:00:00.000Z")], "2026-01-02T00:00:00.000Z")).toBe("folded");
      expect(rowsOf(readAcceptance("acme/app"))).toEqual(once);
      expect(style()).toMatchObject({ accepted: 1, rejected: 0 });
      expect(foldObservedOutcomes("Acme/App", 7, [o("T1", "rejected", "2026-01-01T00:00:00.000Z")], "2026-01-01T00:00:00.000Z")).toBe("folded");
      expect(style()).toMatchObject({ accepted: 1, rejected: 0 });
      expect(foldObservedOutcomes("Acme/App", 7, [o("T1", "rejected", "2026-01-03T00:00:00.000Z")], "2026-01-03T00:00:00.000Z")).toBe("folded");
      expect(style()).toMatchObject({ accepted: 0, rejected: 1 });
    });
    it("skips an empty list and an unknown repository", () => {
      expect(foldObservedOutcomes("Acme/App", 7, [], "2026-01-02T00:00:00.000Z")).toBe("skipped");
      expect(foldObservedOutcomes("not a repo", 7, [o("T1", "accepted", "2026-01-02T00:00:00.000Z")], "2026-01-02T00:00:00.000Z")).toBe("skipped");
      expect(style()).toMatchObject({ accepted: 0 });
    });
    it("says pending, and keeps the earlier file, when the data file cannot be read or written", () => {
      expect(foldObservedOutcomes("Acme/App", 7, [o("T1", "accepted", "2026-01-02T00:00:00.000Z")], "2026-01-02T00:00:00.000Z")).toBe("folded");
      const before = readFileSync(reviewAcceptancePath(), "utf8");
      during.hook = () => {
        throw new Error("the lock failed");
      };
      const log: string[] = [];
      expect(foldObservedOutcomes("Acme/App", 7, [o("T2", "accepted", "2026-01-03T00:00:00.000Z")], "2026-01-03T00:00:00.000Z", (m) => log.push(m))).toBe("pending");
      expect(log.join("\n")).toContain("could not fold");
      during.hook = undefined;
      expect(readFileSync(reviewAcceptancePath(), "utf8")).toBe(before);
    });
  });

  it("gives the drop list of the runner: none by default, the dropped kinds, none when off or broken", () => {
    expect(reviewDropEnv("acme/app")).toBe("");
    fold(put("d", runFile({ posted: { style: 30 }, outcomes: Array.from({ length: 20 }, (_, i) => ({ thread: `T${i}`, kind: "style", outcome: i < 2 ? "accepted" : "rejected" })) })));
    expect(reviewDropEnv("Acme/App")).toBe('["style"]');
    expect(reviewDropEnv("acme/other")).toBe("");
    expect(reviewDropEnv("not a repo")).toBe("");
    writeAcceptanceSettings("acme/app", { ...DEFAULT_ACCEPTANCE, drop: false });
    expect(reviewDropEnv("acme/app")).toBe("");
    expect(acceptanceView("acme/app", readAcceptance("acme/app")).kinds.every((k) => !k.dropped)).toBe(true);
    writeFileSync(reviewAcceptancePath(), "{broken");
    expect(reviewDropEnv("acme/app")).toBe("");
  });
  it("checks the settings body", () => {
    const cur = { drop: true, minRate: 30, minComments: 40 };
    expect(checkAcceptanceSettings({ drop: false }, cur)).toEqual({ drop: false, minRate: 30, minComments: 40 });
    expect(checkAcceptanceSettings({ drop: true, minRate: 10, minComments: 5 }, cur)).toEqual({ drop: true, minRate: 10, minComments: 5 });
    for (const bad of [{ drop: "yes" }, { drop: true, extra: 1 }, { drop: true, minRate: 0 }, { drop: true, minRate: 101 }, { drop: true, minComments: 4 }, { drop: true, minRate: 1.5 }, [], null, "x", {}]) {
      expect(() => checkAcceptanceSettings(bad, cur), JSON.stringify(bad)).toThrow();
    }
  });
});
