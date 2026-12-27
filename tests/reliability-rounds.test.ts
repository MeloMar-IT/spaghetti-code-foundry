// The fix rounds of the reliability review and the rounds question (#1896): the pure parts of tools/reliability-rounds.mjs, with no
// process, no repository and injected input/output. The steps that use them are in reliability-rounds-steps.test.ts.
import { describe, expect, it } from "vitest";
import {
  applyChoice, AUTO_DEFAULTS_MARK, AUTO_MAX, cleanFixRounds, countRound, fixRoundsOf, followUpIssue, followUpStoryMarker, grantAfterDispute, makeFollowUpStory, mayWrite, passOver, placeOf,
  readChoice, roundsComment, roundsQuestion, roundsUsedUp,
} from "../tools/reliability-rounds.mjs";
import type { RoundsIo } from "../tools/reliability-rounds.mjs";
import { questionKinds } from "../src/queue/owner-action.js";
import { nextStepEnv } from "../src/next-step.js";

type State = { rounds: unknown[]; fixRounds?: ReturnType<typeof fixRoundsOf> };
const fresh = (): State => ({ rounds: [] });
const finding = (id: string, severity = "high", text = `[${severity}] [changed] src/a.ts:3 problem ${id}`) => ({ id, severity, text, blocking: severity === "high" });
const SAFE = (t: string) => t.replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
const yes = () => true;

describe("counting the fix rounds", () => {
  it("counts a review once, however often the step runs, and keeps chain rounds apart", () => {
    const s = fresh();
    expect(countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "4", FACTORY_RAN_RISKY_CHECK: "3" })).toBe(true);
    expect(countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "4", FACTORY_RAN_RISKY_CHECK: "3" })).toBe(false);
    expect(fixRoundsOf(s).used).toBe(1);
    expect(countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "4", FACTORY_RAN_RISKY_CHECK: "9" })).toBe(true);
    expect(fixRoundsOf(s)).toMatchObject({ used: 2, keys: ["r4", "c9"] });
  });

  it("starts with two rounds, none used; used up at 2 of 2", () => {
    const s = fresh();
    expect(fixRoundsOf(s)).toMatchObject({ used: 0, granted: 2 });
    expect(roundsUsedUp(s)).toBe(false);
    countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "2", FACTORY_RAN_RISKY_CHECK: "1" });
    countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "5", FACTORY_RAN_RISKY_CHECK: "4" });
    expect(roundsUsedUp(s)).toBe(true);
  });

  it("an answer to a disputed finding grants used + 2, so the loop has two fresh rounds", () => {
    const s = fresh();
    countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "2", FACTORY_RAN_RISKY_CHECK: "1" });
    grantAfterDispute(s);
    expect(fixRoundsOf(s)).toMatchObject({ used: 1, granted: 3 });
  });

  it("a new round ends the replay of the last answer", () => {
    const s = fresh();
    applyChoice(s, { review: 5, findings: [] }, { choice: "C", by: "owner" });
    expect(fixRoundsOf(s).replay).toEqual({ choice: "C", next: "stop_story", review: 5 });
    countRound(s, { FACTORY_RAN_RELIABILITY_REVIEW: "7", FACTORY_RAN_RISKY_CHECK: "6" });
    expect(fixRoundsOf(s).replay).toBeUndefined();
  });
});

describe("the stored fixRounds", () => {
  const good = { used: 1, granted: 2, keys: ["r2"], auto: 0, askedFor: [], passed: [], filed: {}, notedFor: [] };
  it("accepts a good record and a replay", () => {
    expect(cleanFixRounds(good)).toMatchObject({ used: 1, granted: 2 });
    expect(cleanFixRounds({ ...good, replay: { choice: "B", next: "reliability_pass_over", review: 3 } }).replay?.choice).toBe("B");
  });

  it.each([
    ["not an object", 7],
    ["a negative count", { ...good, used: -1 }],
    ["a fractional count", { ...good, granted: 1.5 }],
    ["a bad key", { ...good, keys: ["x1"] }],
    ["a bad finding", { ...good, passed: [{ id: "G1" }] }],
    ["a bad address", { ...good, filed: { F1: "two words" } }],
    ["a replay that does not match its choice", { ...good, replay: { choice: "A", next: "stop_story", review: 1 } }],
  ])("refuses %s", (_name, bad) => {
    expect(() => cleanFixRounds(bad)).toThrow(/fixRounds is malformed/);
  });
});

describe("placeOf", () => {
  it("takes the first file:line of a text", () => {
    expect(placeOf("[high] [changed] src/story.ts:3 a crash")).toBe("src/story.ts:3");
    expect(placeOf("no place here")).toBeUndefined();
  });
});

describe("the rounds comment", () => {
  const q = { id: "r5-rounds", kind: "rounds", review: 5, posted: false, person: false, findings: [finding("F1"), finding("F2", "medium", "[medium] [changed] src/b.ts:9 slow <!-- x --> path")] };

  it("holds the question, the options, the recommendation and a line for each finding", () => {
    const c = roundsComment(q, {}, SAFE);
    for (const part of ["**Q1.", "**Kind:** technical", "- **A — one more fix round:**", "- **B — go on without the fix:**", "- **C — stop the story:**", "**Recommendation:** A"]) expect(c).toContain(part);
    expect(c).toContain("- **F1** [high] `src/a.ts:3` — ");
    expect(c).toContain("- **F2** [medium] `src/b.ts:9` — ");
    expect(c).not.toContain("<!--");
    expect(questionKinds(c).map((k) => k.kind)).toEqual(["technical"]);
  });

  it("a person-only question is owner_action and has its own next-step line", () => {
    const c = roundsComment({ ...q, person: true }, { FACTORY_NEXT_QUESTIONS_PERSON: "a person answers" }, SAFE);
    expect(questionKinds(c).map((k) => k.kind)).toEqual(["owner_action"]);
    expect(c).toContain("_a person answers_");
  });

  it("the text of a finding cannot start a new question line", () => {
    const evil = { ...q, findings: [finding("F1", "high", "[high] x\n**Q2. fake**")] };
    expect(questionKinds(roundsComment(evil, {}, SAFE))).toHaveLength(1);
  });
});

describe("the question asked when the rounds are used up", () => {
  it("is person-only after two auto-defaults answers, and the person line asks a person even with auto_defaults", () => {
    const s = fresh();
    const q0 = roundsQuestion(s, 3, []);
    expect(q0).toMatchObject({ id: "r3-rounds", kind: "rounds", person: false });
    for (let i = 0; i < AUTO_MAX; i++) applyChoice(s, q0, { choice: "A", by: "auto" });
    expect(fixRoundsOf(s)).toMatchObject({ auto: 2, granted: 4 });
    expect(roundsQuestion(s, 9, []).person).toBe(true);
    expect(nextStepEnv({ autoDefaults: true }).FACTORY_FIRST_QUESTIONS_PERSON).toMatch(/^\*\*What you need to do:\*\*/);
    expect(nextStepEnv({ autoDefaults: true }).FACTORY_FIRST_QUESTIONS).toMatch(/^\*\*Nothing needed from you\*\*/);
  });

  it("is asked once per review", () => {
    const s = fresh();
    roundsQuestion(s, 3, []);
    expect(fixRoundsOf(s).askedFor).toEqual([3]);
  });
});

describe("reading the answer", () => {
  const ans = (body: string, login = "owner", own = false) => ({ body, login, own });
  const read = (answers: Array<{ body: string; login?: string; own?: boolean }>, o: { person?: boolean; permission?: (l: string) => boolean } = {}) =>
    readChoice(answers, { person: o.person ?? false, permission: o.permission ?? yes });

  it("/defaults and a reply that takes the recommendation are A", () => {
    expect(read([ans("/defaults")])).toEqual({ choice: "A", by: "owner" });
    expect(read([ans("Go with the recommendation.")])).toEqual({ choice: "A", by: "owner" });
  });

  it("the watcher's auto-defaults comment is A by auto, and is no answer to a person-only question", () => {
    const auto = ans(`/defaults\n\n— taken by the Foundry itself. ${AUTO_DEFAULTS_MARK}`, "", true);
    expect(read([auto])).toEqual({ choice: "A", by: "auto" });
    expect(read([auto], { person: true })).toBeUndefined();
  });

  it("a copy of the auto-defaults mark from another account is no answer", () => {
    expect(read([ans(`/defaults\n${AUTO_DEFAULTS_MARK}`, "stranger")])).toBeUndefined();
    expect(read([ans(`/defaults\n${AUTO_DEFAULTS_MARK}`, "")])).toBeUndefined();
  });

  it.each([["B"], ["B."], ["**B**"], ["Q1. B"], ["**Q1.** B"], ["Q1: b — go on"], ["B — go on without the fix"]])("reads %s as B from a writer", (text) => {
    expect(read([ans(text, "owner")])).toEqual({ choice: "B", by: "owner" });
  });

  it("every choice (A, /defaults, B, C) needs a login that may write", () => {
    const no = () => false;
    expect(read([ans("B", "reader")], { permission: no })).toBeUndefined();
    expect(read([ans("C", "reader")], { permission: no })).toBeUndefined();
    expect(read([ans("A", "reader")], { permission: no })).toBeUndefined();
    expect(read([ans("/defaults", "reader")], { permission: no })).toBeUndefined();
    expect(read([ans("Go with the recommendation.", "reader")], { permission: no })).toBeUndefined();
    expect(read([ans("B", "")])).toBeUndefined();
    expect(read([ans("A", "")])).toBeUndefined();
    expect(read([ans("A", "writer")])).toEqual({ choice: "A", by: "owner" });
    expect(read([ans("C", "writer")])).toEqual({ choice: "C", by: "owner" });
  });

  it("B or C inside an auto-defaults comment does not count", () => {
    expect(read([ans(`B\n${AUTO_DEFAULTS_MARK}`, "owner", true)])).toEqual({ choice: "A", by: "auto" });
    expect(read([ans(`B\n${AUTO_DEFAULTS_MARK}`, "owner", true)], { person: true })).toBeUndefined();
  });

  it("an unclear answer leaves the question open, and the newest clear answer wins", () => {
    expect(read([ans("I will think about it", "owner"), ans("Banana", "owner"), ans("A lot to say", "owner")])).toBeUndefined();
    expect(read([ans("A", "owner"), ans("C", "owner"), ans("thanks", "owner")])).toEqual({ choice: "C", by: "owner" });
  });

  it("a failed permission lookup is not swallowed", () => {
    expect(() => read([ans("B", "owner")], { permission: () => { throw new Error("502"); } })).toThrow("502");
  });

  it("mayWrite takes write, maintain and admin", () => {
    expect([" write\n", "maintain", "ADMIN"].map(mayWrite)).toEqual([true, true, true]);
    expect(["read", "triage", "", undefined].map(mayWrite)).toEqual([false, false, false, false]);
  });
});

describe("applying the choice", () => {
  const q = { review: 4, findings: [finding("F1"), finding("F2", "low", "[low] x")] };
  it("A grants one more round; B keeps the snapshot to pass over; C changes nothing but the replay", () => {
    const a = fresh();
    applyChoice(a, q, { choice: "A", by: "owner" });
    expect(fixRoundsOf(a)).toMatchObject({ granted: 3, auto: 0, replay: { next: "risky_round" } });
    const b = fresh();
    applyChoice(b, q, { choice: "B", by: "owner" });
    expect(fixRoundsOf(b).passed.map((f: { id: string }) => f.id)).toEqual(["F1", "F2"]);
    expect(fixRoundsOf(b).replay?.next).toBe("reliability_pass_over");
    const c = fresh();
    applyChoice(c, q, { choice: "C", by: "owner" });
    expect(fixRoundsOf(c)).toMatchObject({ granted: 2, passed: [], replay: { next: "stop_story" } });
  });
});

describe("the follow-up issue of a finding", () => {
  it("has a title, a body that ends with its marker, and the text escaped", () => {
    const f = finding("F3", "medium", "[medium] [changed] src/a.ts:3 bad --> text");
    const i = followUpIssue(f, { issue: "12", runId: "run-1" }, SAFE);
    expect(i.title).toBe("Follow-up of #12: reliability finding F3 (medium): src/a.ts:3 bad --> text");
    expect(i.marker).toBe("<!-- claude-factory run=run-1 reliability-followup=F3 -->");
    expect(i.body.split("\n").at(-1)).toBe(i.marker);
    expect(i.body.split("\n").filter((l) => l.includes("-->"))).toHaveLength(1);
  });
});

/** A fake of the story tool and its issue list. */
type Issue = { url: string; body: string; state: string; author?: string };
function fakeIo(o: { login?: string; issues?: Issue[]; complete?: boolean; failCreate?: number; comments?: Array<{ body: string; viewerDidAuthor?: boolean }> } = {}) {
  const made: Array<{ title: string; body: string }> = [];
  const notes: string[] = [];
  const issues = o.issues ?? [];
  let saves = 0;
  let creates = 0;
  const io: RoundsIo = {
    login: () => o.login ?? "foundry",
    list: () => ({ issues: [...issues, ...made.map((m, i): Issue => ({ url: `https://example.invalid/new/${i + 1}`, body: m.body, state: "OPEN", author: o.login ?? "foundry" }))], complete: o.complete ?? true }),
    create: (a: { title: string; body: string }) => {
      creates++;
      if (o.failCreate === creates) throw new Error("gh failed");
      made.push(a);
      return `https://example.invalid/new/${made.length}\n`;
    },
    comments: () => o.comments ?? notes.map((body) => ({ body, viewerDidAuthor: true })),
    note: (t: string) => { notes.push(t); },
    save: () => { saves++; },
  };
  return { io, made, notes, saves: () => saves };
}
const passedState = (...f: ReturnType<typeof finding>[]): State => {
  const s = fresh();
  applyChoice(s, { review: 4, findings: f }, { choice: "B", by: "owner" });
  return s;
};
const ctx = { issue: "12", runId: "run-1", safeText: SAFE };

describe("passing findings over", () => {
  it("files one issue per finding, saves after each, and posts one note naming them", () => {
    const s = passedState(finding("F1"), finding("F2", "low", "[low] x"));
    const f = fakeIo();
    const { lines } = passOver(s, f.io, ctx);
    expect(f.made).toHaveLength(2);
    expect(lines).toEqual(["FOLLOW_UP_ISSUE: F1 https://example.invalid/new/1", "FOLLOW_UP_ISSUE: F2 https://example.invalid/new/2"]);
    expect(f.notes).toHaveLength(1);
    expect(f.notes[0]).toContain("https://example.invalid/new/2");
    expect(f.notes[0]?.split("\n").at(-1)).toBe("<!-- claude-factory run=run-1 reliability-passed-over=r4 -->");
    expect(f.saves()).toBeGreaterThanOrEqual(3);
  });

  it("a second run creates nothing and posts no second note", () => {
    const s = passedState(finding("F1"), finding("F2", "low", "[low] x"));
    const f = fakeIo();
    passOver(s, f.io, ctx);
    const again = passOver(s, f.io, ctx);
    expect(f.made).toHaveLength(2);
    expect(f.notes).toHaveLength(1);
    expect(again.lines).toHaveLength(2);
  });

  it("a create that fails keeps the earlier ones and throws; the rerun makes only the missing one", () => {
    const s = passedState(finding("F1"), finding("F2", "medium", "[medium] x"));
    const f = fakeIo({ failCreate: 2 });
    expect(() => passOver(s, f.io, ctx)).toThrow("gh failed");
    expect(Object.keys(fixRoundsOf(s).filed)).toEqual(["F1"]);
    expect(f.notes).toEqual([]);
    passOver(s, f.io, ctx);
    expect(f.made).toHaveLength(2);
    expect(f.notes).toHaveLength(1);
  });

  it("adopts an issue with its marker by the right author, also a closed one, and does not create it", () => {
    const s = passedState(finding("F1"), finding("F2"));
    const marker = (id: string) => `text\n\n<!-- claude-factory run=run-1 reliability-followup=${id} -->\n`;
    const f = fakeIo({ issues: [
      { url: "https://example.invalid/old/1", body: marker("F1"), state: "OPEN", author: "foundry" },
      { url: "https://example.invalid/old/2", body: marker("F2"), state: "CLOSED", author: "foundry" },
    ] });
    passOver(s, f.io, ctx);
    expect(f.made).toEqual([]);
    expect(fixRoundsOf(s).filed).toEqual({ F1: "https://example.invalid/old/1", F2: "https://example.invalid/old/2" });
  });

  it("does not adopt a copied marker of another author, or one that is not the last line", () => {
    const s = passedState(finding("F1"));
    const mark = "<!-- claude-factory run=run-1 reliability-followup=F1 -->";
    const f = fakeIo({ issues: [
      { url: "https://example.invalid/evil/1", body: `x\n${mark}`, state: "OPEN", author: "stranger" },
      { url: "https://example.invalid/evil/2", body: `${mark}\nmore text`, state: "OPEN", author: "foundry" },
    ] });
    passOver(s, f.io, ctx);
    expect(f.made).toHaveLength(1);
  });

  it("a repository with more than 1000 issues: the follow-up made earlier is found on a late page and not created again", () => {
    const s = passedState(finding("F1"));
    const marker = "<!-- claude-factory run=run-1 reliability-followup=F1 -->";
    const many = Array.from({ length: 1234 }, (_, i) => ({ url: `https://example.invalid/many/${i + 1}`, body: `issue ${i + 1}`, state: i % 2 ? "CLOSED" : "OPEN", author: "foundry" }));
    many[1099] = { url: "https://example.invalid/many/1100", body: `filed earlier\n${marker}`, state: "CLOSED", author: "foundry" };
    const f = fakeIo({ issues: many });
    const { lines } = passOver(s, f.io, ctx);
    expect(f.made).toEqual([]);
    expect(lines).toEqual(["FOLLOW_UP_ISSUE: F1 https://example.invalid/many/1100"]);
  });

  it("an incomplete lookup refuses to create anything", () => {
    const s = passedState(finding("F1"));
    const f = fakeIo({ complete: false });
    expect(() => passOver(s, f.io, ctx)).toThrow(/listed completely/);
    expect(f.made).toEqual([]);
    expect(f.notes).toEqual([]);
  });

  it("a note by someone else with the marker does not stop the note; the own note is found again", () => {
    const mark = "<!-- claude-factory run=run-1 reliability-passed-over=r4 -->";
    const forged = fakeIo({ comments: [{ body: `copy\n${mark}`, viewerDidAuthor: false }] });
    passOver(passedState(finding("F1")), forged.io, ctx);
    expect(forged.notes).toHaveLength(1);
    const own = fakeIo({ comments: [{ body: `the note\n${mark}`, viewerDidAuthor: true }] });
    passOver(passedState(finding("F1")), own.io, ctx);
    expect(own.notes).toEqual([]);
  });

  it("a failed note throws, and the next run posts it", () => {
    const s = passedState(finding("F1"));
    const f = fakeIo();
    const note = f.io.note;
    f.io.note = () => { throw new Error("no comment"); };
    expect(() => passOver(s, f.io, ctx)).toThrow("no comment");
    f.io.note = note;
    passOver(s, f.io, ctx);
    expect(f.notes).toHaveLength(1);
    expect(f.made).toHaveLength(1);
  });
});

describe("the run's follow-up story (#1898)", () => {
  const pending = { title: "Follow-up: findings", body: "- a point\n" };
  const io = (f: ReturnType<typeof fakeIo>, calls = { n: 0 }) => ({
    login: () => { calls.n++; return f.io.login(); },
    list: () => { calls.n++; return f.io.list(); },
    create: f.io.create,
    save: f.io.save,
  });

  it("creates once, ends the body with the run's marker, records the address and saves", () => {
    const f = fakeIo();
    const s: { followup?: unknown } = {};
    const url = makeFollowUpStory(s, pending, io(f), { runId: "run-1" });
    expect(url).toBe("https://example.invalid/new/1");
    expect(f.made).toHaveLength(1);
    expect(f.made[0]!.title).toBe(pending.title);
    expect(f.made[0]!.body.trim().split("\n").at(-1)).toBe(followUpStoryMarker("run-1"));
    expect(s.followup).toBe(url);
    expect(f.saves()).toBe(1);
  });

  it("a second call returns the same address without listing or creating", () => {
    const f = fakeIo();
    const calls = { n: 0 };
    const s: { followup?: unknown } = {};
    const url = makeFollowUpStory(s, pending, io(f, calls), { runId: "run-1" });
    const before = calls.n;
    expect(makeFollowUpStory(s, pending, io(f, calls), { runId: "run-1" })).toBe(url);
    expect(calls.n).toBe(before);
    expect(f.made).toHaveLength(1);
  });

  it("finds the story of an earlier try (also a closed one) and makes none", () => {
    const marker = followUpStoryMarker("run-1");
    const f = fakeIo({ issues: [{ url: "https://example.invalid/old/9", body: `text\n\n${marker}\n`, state: "CLOSED", author: "foundry" }] });
    const s: { followup?: unknown } = {};
    expect(makeFollowUpStory(s, pending, io(f), { runId: "run-1" })).toBe("https://example.invalid/old/9");
    expect(f.made).toEqual([]);
    expect(s.followup).toBe("https://example.invalid/old/9");
  });

  it("does not use a copied marker of another author, or one that is not the last line", () => {
    const marker = followUpStoryMarker("run-1");
    const f = fakeIo({
      issues: [
        { url: "https://example.invalid/old/1", body: `x\n${marker}`, state: "OPEN", author: "someone-else" },
        { url: "https://example.invalid/old/2", body: `${marker}\nmore text`, state: "OPEN", author: "foundry" },
      ],
    });
    makeFollowUpStory({}, pending, io(f), { runId: "run-1" });
    expect(f.made).toHaveLength(1);
  });

  it("an incomplete issue list makes nothing and records nothing", () => {
    const f = fakeIo({ complete: false });
    const s: { followup?: unknown } = {};
    expect(() => makeFollowUpStory(s, pending, io(f), { runId: "run-1" })).toThrow(/listed completely/);
    expect(f.made).toEqual([]);
    expect(s.followup).toBeUndefined();
  });

  it("a failing create records nothing, and a retry makes one story", () => {
    const f = fakeIo({ failCreate: 1 });
    const s: { followup?: unknown } = {};
    expect(() => makeFollowUpStory(s, pending, io(f), { runId: "run-1" })).toThrow(/gh failed/);
    expect(s.followup).toBeUndefined();
    makeFollowUpStory(s, pending, io(f), { runId: "run-1" });
    expect(f.made).toHaveLength(1);
  });

  it("a failing save forgets the address in memory, and a retry finds the story again", () => {
    const f = fakeIo();
    let fail = true;
    const failing = { ...io(f), save: () => { if (fail) throw new Error("disk full"); } };
    const s: { followup?: unknown } = {};
    expect(() => makeFollowUpStory(s, pending, failing, { runId: "run-1" })).toThrow(/disk full/);
    expect(s.followup).toBeUndefined();
    fail = false;
    const url = makeFollowUpStory(s, pending, failing, { runId: "run-1" });
    expect(f.made).toHaveLength(1);
    expect(s.followup).toBe(url);
  });

  it("a bad run id throws before anything is asked", () => {
    const f = fakeIo();
    const calls = { n: 0 };
    for (const runId of ["", "a b", undefined as unknown as string]) {
      expect(() => makeFollowUpStory({}, pending, io(f, calls), { runId })).toThrow(/FACTORY_RUN_ID/);
    }
    expect(calls.n).toBe(0);
  });

  it("a create without an address throws", () => {
    const f = fakeIo();
    const blank = { ...io(f), create: () => "  " };
    const s: { followup?: unknown } = {};
    expect(() => makeFollowUpStory(s, pending, blank, { runId: "run-1" })).toThrow(/no address/);
    expect(s.followup).toBeUndefined();
  });
});
