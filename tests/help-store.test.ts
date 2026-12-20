import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { createUser, deleteUser, listUsers, usersPath } from "../src/auth/users.js";
import type { Check } from "../src/help/actions.js";
import { ReplySchema, checkReply, type Reply } from "../src/help/contract.js";
import { jsonFiles } from "../src/home-migrate.js";
import {
  CANCELLED_WORDS,
  CONVERSATION_LIMIT,
  DELETED_KEEP_MS,
  FAILURE_CODES,
  FAILURE_WORDS,
  HelpError,
  KEEP_MS,
  MESSAGE_LIMIT,
  QUESTION_MAX,
  addOutcome,
  addHandoff,
  addCheck,
  addQuestion,
  archiveConversation,
  revisionOf,
  cancelTurn,
  checkContext,
  checkFeedback,
  checkQuestion,
  rateReply,
  completeConversation,
  deleteConversation,
  failTurn,
  finishTurn,
  getConversation,
  helpPath,
  listConversations,
  restoreConversation,
  retryTurn,
  addUsage,
  holdSpend,
  readHolds,
  removeHelpLocked,
  readUsage,
  settleInterrupted,
  settleSpend,
  sweepHelp,
  isFiled,
  releaseFiling,
  reserveFiling,
  type Turn,
} from "../src/help/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// test-budget: run alone on a loaded machine (load average 30-70) the file takes about 37 s, of which about 20 s are the tests
// (each test writes and locks real files in a temporary folder) and the rest is transforming the imports. Splitting it would
// repeat the same setup in each part, so the file keeps its size and the budget is exceeded.

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
let home: string;
let saved: string | undefined;
let t: number;
const now = () => new Date(t);
const at = { now };
const DAY = 86_400_000;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-store-"));
  process.env.FACTORY_HOME = home;
  t = Date.parse("2026-03-01T10:00:00.000Z");
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof HelpError ? e.code : `other: ${(e as Error).message}`;
  }
  return undefined;
};
const reply = (summary = "A run is one start of a flow."): Reply => checkReply({ summary, drafts: [{ title: "Comment", text: "secret plan" }] }, { role: "user" })!.reply;
const ref = (turn: Turn) => ({ message: turn.reply.id, tries: turn.reply.tries! });
const ask = (owner = ANN, conversation?: string, question = "What is a run?") => addQuestion(owner, { conversation, question, context: { page: "#/runs/r1", kind: "run", id: "r1" } }, at);
const raw = () => readFileSync(helpPath(), "utf8");

describe("filed drafts", () => {
  const done = () => {
    const turn = ask();
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    return { c: turn.conversation.id, m: turn.reply.id };
  };

  it("reserves a draft once, releases it, keeps it through other writes and drops it with its conversation", () => {
    const { c, m } = done();
    expect(JSON.parse(raw())).not.toHaveProperty("filed");
    expect(code(() => reserveFiling(BOB, c, m, 0, at))).toBe("not-found");
    expect(reserveFiling(ANN, c, m, 0, at)).toBe(true);
    expect(reserveFiling(ANN, c, m, 0, at)).toBe(false);
    expect(isFiled(ANN, c, m, 0, at)).toBe(true);
    expect(isFiled(ANN, c, m, 1, at)).toBe(false);
    releaseFiling(ANN, c, m, 0, at);
    expect(isFiled(ANN, c, m, 0, at)).toBe(false);
    expect(JSON.parse(raw())).not.toHaveProperty("filed");
    reserveFiling(ANN, c, m, 0, at);
    ask(BOB);
    deleteConversation(ANN, c, at);
    expect(JSON.parse(raw()).filed).toHaveLength(1);
    expect(code(() => reserveFiling(ANN, c, m, 1, at))).toBe("deleted");
    t += DELETED_KEEP_MS + 1;
    sweepHelp(at);
    expect(JSON.parse(raw())).not.toHaveProperty("filed");
  });
});

describe("a conversation and its messages", () => {
  it("stores a question and the reply that is waited for, with stable ids, times and the page context", () => {
    const turn = ask();
    expect(turn.conversation).toMatchObject({ owner: ANN, title: "What is a run?", state: "active", created: "2026-03-01T10:00:00.000Z" });
    expect(turn.question).toMatchObject({ role: "user", status: "done", text: "What is a run?", context: { page: "#/runs/r1", kind: "run", id: "r1" } });
    expect(turn.reply).toMatchObject({ role: "assistant", status: "pending", text: "", replyTo: turn.question.id, tries: 1 });
    t += 1000;
    const done = finishTurn(turn.conversation.id, ref(turn), reply(), at)!;
    expect(done.messages.map((m) => m.id)).toEqual([turn.question.id, turn.reply.id]);
    expect(done.messages[1]).toMatchObject({ status: "done", updated: "2026-03-01T10:00:01.000Z" });
    expect(getConversation(ANN, done.id, at)).toEqual(done);
    expect(statSync(helpPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("stores a plan with the reply, and a reply without a plan has no plan key", () => {
    const withPlan = checkReply({ summary: "Steps.", plan: [{ kind: "check", title: "Look at the log", to: "#/runs", evidence: [] }] }, { role: "user" })!.reply;
    const turn = ask();
    finishTurn(turn.conversation.id, ref(turn), withPlan, at);
    const stored = getConversation(ANN, turn.conversation.id, at).messages[1]!;
    expect(stored.reply!.plan).toEqual([{ kind: "check", title: "Look at the log", to: "#/runs", evidence: [] }]);
    expect(stored.text).toContain("1. [Read-only check] Look at the log");
    const plain = ask(BOB);
    finishTurn(plain.conversation.id, ref(plain), reply(), at);
    expect(raw()).not.toContain('"plan":[]');
    expect("plan" in getConversation(BOB, plain.conversation.id, at).messages[1]!.reply!).toBe(false);
  });

  it("keeps the structured reply apart from the text a person reads, and writes that text itself", () => {
    const turn = ask();
    const r = reply();
    const m = finishTurn(turn.conversation.id, ref(turn), r, at)!.messages[1]!;
    expect(m.reply).toEqual(r);
    expect(m.reply!.evidence).toEqual([]);
    expect(m.reply!.actions).toEqual([]);
    expect(m.text).toContain("A run is one start of a flow.");
    expect(m.text).toContain("Draft (not sent): Comment");
    expect(m.text).toContain("could not check");
    // a reply that did not pass the contract's check is not stored
    expect(() => finishTurn(turn.conversation.id, ref(turn), { ...r, actions: [{ id: "x" }] } as unknown as Reply, at)).toThrow();
    expect(() => finishTurn(turn.conversation.id, ref(turn), { ...r, evidence: [{ id: "S1", kind: "state", title: "t", ref: "r" }] } as unknown as Reply, at)).toThrow();
  });

  it("goes on in the same conversation, and not while a reply is waited for", () => {
    const first = ask();
    expect(code(() => ask(ANN, first.conversation.id, "And a flow?"))).toBe("busy");
    finishTurn(first.conversation.id, ref(first), reply(), at);
    const second = ask(ANN, first.conversation.id, "And a flow?");
    expect(second.conversation.messages).toHaveLength(4);
    expect(second.conversation.title).toBe("What is a run?");
    expect(listConversations(ANN, at)).toHaveLength(1);
  });

  it("checks the question and the page context", () => {
    expect(checkQuestion("  hi\r\nthere  ")).toBe("hi\nthere");
    for (const bad of [undefined, 5, "", "   ", "a\u0000b", "x".repeat(QUESTION_MAX + 1)]) expect(code(() => checkQuestion(bad)), JSON.stringify(bad)?.slice(0, 20)).toBe("bad-question");
    expect(checkContext(undefined)).toBeUndefined();
    expect(checkContext({ page: "#/repos" })).toEqual({ page: "#/repos" });
    for (const bad of ["#/runs", { page: "https://example.com" }, { page: "#/runs?q=secret" }, { page: "#/runs", kind: "run" }, { page: "#/runs", kind: "user", id: "1" }, { page: "#/runs", html: "<b>" }, { page: "#/runs", kind: "run", id: "a\nb" }]) {
      expect(code(() => checkContext(bad)), JSON.stringify(bad)).toBe("bad-context");
    }
    expect(existsSync(helpPath())).toBe(false);
  });

  it("stops at the limits", () => {
    for (let i = 0; i < CONVERSATION_LIMIT; i++) ask(ANN, undefined, `q${i}`);
    expect(code(() => ask())).toBe("limit");
    expect(ask(BOB).conversation.owner).toBe(BOB);
    const c = listConversations(ANN, at)[0]!;
    deleteConversation(ANN, c.id, at);
    let turn = ask();
    for (let i = 2; i < MESSAGE_LIMIT; i += 2) {
      finishTurn(turn.conversation.id, ref(turn), reply(), at);
      turn = ask(ANN, turn.conversation.id);
    }
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    expect(getConversation(ANN, turn.conversation.id, at).messages).toHaveLength(MESSAGE_LIMIT);
    expect(code(() => ask(ANN, turn.conversation.id))).toBe("limit");
  });
});

describe("whose conversation it is", () => {
  it("gives an account only its own: another account's id is like an unknown one, for every call", () => {
    const turn = ask(ANN);
    const id = turn.conversation.id;
    finishTurn(id, ref(turn), reply(), at);
    expect(listConversations(BOB, at)).toEqual([]);
    const before = raw();
    const calls: [string, () => unknown][] = [
      ["get", () => getConversation(BOB, id, at)],
      ["ask", () => ask(BOB, id)],
      ["retry", () => retryTurn(BOB, id, at)],
      ["cancel", () => cancelTurn(BOB, id, at)],
      ["complete", () => completeConversation(BOB, id, at)],
      ["archive", () => archiveConversation(BOB, id, at)],
      ["restore", () => restoreConversation(BOB, id, at)],
      ["delete", () => deleteConversation(BOB, id, at)],
    ];
    for (const [name, fn] of calls) {
      expect(code(fn), name).toBe("not-found");
      expect(code(() => (name === "get" ? getConversation(BOB, UNKNOWN, at) : fn())), name).toBe("not-found");
    }
    expect(raw()).toBe(before);
    expect(getConversation(ANN, id, at).messages).toHaveLength(2);
  });

  it("removes every conversation of a deleted account, and leaves the others", async () => {
    const kc: FakeKeychain = fakeKeychain();
    try {
      await createUser({ name: "Root", email: "root@example.com", password: "test-password-12345", role: "admin" });
      const ann = await createUser({ name: "Ann", email: "ann@example.com", password: "test-password-12345" });
      const bob = await createUser({ name: "Bob", email: "bob@example.com", password: "test-password-12345" });
      // an install that never used Ask Foundry: deleting an account makes no help file
      const cy = await createUser({ name: "Cy", email: "cy@example.com", password: "test-password-12345" });
      deleteUser(cy.id);
      expect(existsSync(helpPath())).toBe(false);
      ask(ann.id);
      deleteConversation(ann.id, ask(ann.id).conversation.id, at);
      const kept = ask(bob.id).conversation.id;
      // a help file that cannot be read stops the delete before anything changes
      const good = raw();
      const users = readFileSync(usersPath());
      writeFileSync(helpPath(), "not json");
      expect(() => deleteUser(ann.id)).toThrow(StoreError);
      expect(readFileSync(usersPath())).toEqual(users);
      writeFileSync(helpPath(), good);
      deleteUser(ann.id);
      expect(raw()).not.toContain(ann.id);
      expect(JSON.parse(raw()).conversations.map((c: { id: string }) => c.id)).toEqual([kept]);
      expect(listUsers().map((u) => u.id)).not.toContain(ann.id);
    } finally {
      kc.remove();
    }
  });
});

describe("a turn that fails or is interrupted", () => {
  it("is tried again in the same two messages: nothing is added", () => {
    const turn = ask();
    const id = turn.conversation.id;
    t += 1000;
    const failed = failTurn(id, ref(turn), { code: "timeout", retry: true }, at)!;
    expect(failed.state).toBe("failed");
    expect(failed.messages[1]).toMatchObject({ status: "failed", failure: { code: "timeout", retry: true }, text: FAILURE_WORDS.timeout });
    t += 1000;
    const again = retryTurn(ANN, id, at);
    expect(again.conversation.state).toBe("active");
    expect(again.conversation.messages.map((m) => m.id)).toEqual([turn.question.id, turn.reply.id]);
    expect(again.question).toEqual(turn.question);
    expect(again.reply).toMatchObject({ id: turn.reply.id, status: "pending", text: "", tries: 2 });
    expect(again.reply.failure).toBeUndefined();
    expect(code(() => retryTurn(ANN, id, at))).toBe("busy");
    const done = finishTurn(id, ref(again), reply(), at)!;
    expect(done.messages).toHaveLength(2);
    expect(done.messages[1]).toMatchObject({ status: "done", tries: 2 });
    expect(code(() => retryTurn(ANN, id, at))).toBe("bad-state");
  });

  it("never stores the result of an earlier try, of a stopped turn or of a turn that is gone", () => {
    const turn = ask();
    const id = turn.conversation.id;
    const stopped = cancelTurn(ANN, id, at);
    expect(stopped.message).toBe(turn.reply.id);
    expect(stopped.conversation.state).toBe("cancelled");
    expect(stopped.conversation.messages[1]).toMatchObject({ status: "cancelled", text: CANCELLED_WORDS });
    expect(code(() => cancelTurn(ANN, id, at))).toBe("bad-state");
    let before = raw();
    expect(finishTurn(id, ref(turn), reply("late"), at)).toBeUndefined();
    expect(failTurn(id, ref(turn), { code: "provider", retry: true }, at)).toBeUndefined();
    expect(raw()).toBe(before);
    const again = retryTurn(ANN, id, at);
    before = raw();
    // the first try ends only now: its result is for try 1, and try 2 is the one that is waited for
    expect(finishTurn(id, ref(turn), reply("late"), at)).toBeUndefined();
    expect(raw()).toBe(before);
    expect(finishTurn(id, ref(again), reply("in time"), at)!.messages[1]!.text).toContain("in time");
    expect(finishTurn(UNKNOWN, ref(again), reply(), at)).toBeUndefined();
  });

  it("marks what a stopped server left unfinished as interrupted, and that can be tried again", () => {
    const one = ask(ANN, undefined, "one");
    const two = ask(BOB, undefined, "two");
    const three = ask(ANN, undefined, "three");
    finishTurn(three.conversation.id, ref(three), reply(), at);
    expect(settleInterrupted(new Set([two.reply.id]), at)).toBe(1);
    expect(getConversation(ANN, one.conversation.id, at)).toMatchObject({ state: "failed", messages: [{}, { status: "failed", failure: { code: "interrupted", retry: true }, text: FAILURE_WORDS.interrupted }] });
    expect(getConversation(BOB, two.conversation.id, at).messages[1]!.status).toBe("pending");
    expect(getConversation(ANN, three.conversation.id, at).state).toBe("active");
    const before = raw();
    expect(settleInterrupted(new Set([two.reply.id]), at)).toBe(0);
    expect(raw()).toBe(before);
    expect(settleInterrupted(new Set(), at)).toBe(1);
    expect(retryTurn(ANN, one.conversation.id, at).conversation.messages).toHaveLength(2);
  });

  const LEFT = "33333333-3333-4333-8333-333333333333";
  const LIVE = "44444444-4444-4444-8444-444444444444";

  it("charges a hold left behind on the last day its call could run, and keeps a live one", () => {
    const made = Date.parse("2026-02-26T23:50:00.000Z"); // recovered more than two days later
    holdSpend(ANN, LEFT, 0.5, { now: () => new Date(made), timeoutMs: 120_000 });
    holdSpend(BOB, LIVE, 0.25, at);
    expect(readHolds()).toMatchObject([{ until: "2026-02-26T23:53:00.000Z" }, { owner: BOB }]);
    expect(settleInterrupted(new Set([LIVE]), at)).toBe(0);
    expect(readUsage()).toMatchObject([{ day: "2026-02-26", owner: ANN, costUsd: 0.5 }]);
    expect(readHolds()).toMatchObject([{ owner: BOB, message: LIVE, usd: 0.25 }]);
  });

  it("charges a deadline past midnight on the next day, and a hold without one on the day of the recovery", () => {
    holdSpend(ANN, LEFT, 0.5, { now: () => new Date("2026-02-26T23:59:00.000Z"), timeoutMs: 120_000 });
    holdSpend(BOB, LIVE, 0.25, { now: () => new Date("2026-02-20T10:00:00.000Z") });
    settleInterrupted(new Set(), at);
    expect(readUsage().map((u) => [u.day, u.owner, u.costUsd])).toEqual([["2026-02-27", ANN, 0.5], ["2026-03-01", BOB, 0.25]]);
    expect(readHolds()).toEqual([]);
  });

  const holdsFile = () => join(home, "help-holds.json");
  const helpKeys = () => Object.keys(JSON.parse(raw()) as object).filter((k) => !["version", "conversations", "usage", "filed"].includes(k));

  it("writes no field into help.json that an older build does not know", () => {
    ask();
    const one = holdSpend(ANN, LEFT, 0.5, { ...at, timeoutMs: 1000 });
    holdSpend(BOB, LIVE, 0.25, at);
    settleSpend(one, ANN, { costUsd: 0.2 }, at);
    settleInterrupted(new Set(), at);
    expect(helpKeys()).toEqual([]);
    expect(readUsage().map((u) => u.costUsd)).toEqual([0.2, 0.25]);
  });

  it.each([
    ["a write of help.json", () => addUsage(ANN, { turns: 1 }, at), 0, 1],
    ["the next start", () => settleInterrupted(new Set(), at), 0.5, 0],
  ])("reads the holds an earlier build left in help.json, and moves them at %s", (_name, write, cost, turns) => {
    const old = { id: "55555555-5555-4555-8555-555555555555", owner: ANN, message: LEFT, usd: 0.5, at: "2026-02-26T10:00:00.000Z" };
    writeFileSync(helpPath(), JSON.stringify({ version: 1, conversations: [], usage: [], held: [old] }));
    expect(readHolds()).toEqual([old]);
    write();
    expect(helpKeys()).toEqual([]);
    expect(readUsage().reduce((n, u) => n + u.costUsd, 0)).toBe(cost);
    expect(readUsage().reduce((n, u) => n + u.turns, 0)).toBe(turns);
    expect(readHolds()).toEqual(cost ? [] : [old]);
  });

  it("adds a settlement once when the write of help.json fails, also after a restart", () => {
    const hold = holdSpend(ANN, LEFT, 0.5, at);
    mkdirSync(`${helpPath()}.tmp`);
    expect(() => settleSpend(hold, ANN, { costUsd: 0.2 }, at)).toThrow();
    expect(() => settleInterrupted(new Set(), at)).toThrow();
    rmSync(`${helpPath()}.tmp`, { recursive: true });
    // the real cost, not the reservation, and on the day of the call
    t += 3 * DAY;
    settleInterrupted(new Set(), at);
    settleInterrupted(new Set(), at);
    settleSpend(hold, ANN, { costUsd: 0.2 }, at);
    expect(readUsage()).toMatchObject([{ day: "2026-03-01", costUsd: 0.2 }]);
    expect(readHolds()).toEqual([]);
  });

  it("adds a settlement once when the hold could not be removed after its usage was written", () => {
    const hold = holdSpend(ANN, LEFT, 0.5, at);
    mkdirSync(`${helpPath()}.tmp`);
    expect(() => settleSpend(hold, ANN, { costUsd: 0.2 }, at)).toThrow();
    // the usage is not stored, and the hold waits for it
    expect(readUsage()).toEqual([]);
    expect(readHolds()).toMatchObject([{ id: hold }]);
    const journaled = readFileSync(holdsFile(), "utf8");
    rmSync(`${helpPath()}.tmp`, { recursive: true });
    // the retry writes help.json with the usage and then removes the hold
    settleSpend(hold, ANN, { costUsd: 0.2 }, at);
    expect(readHolds()).toEqual([]);
    // as if the last write of the holds file had not happened: the hold is in help.json already
    writeFileSync(holdsFile(), journaled);
    expect(readHolds()).toEqual([]);
    addUsage(BOB, { turns: 1 }, at);
    settleSpend(hold, ANN, { costUsd: 0.2 }, at);
    settleInterrupted(new Set(), at);
    expect(readUsage().find((u) => u.owner === ANN)?.costUsd).toBe(0.2);
    expect(readFileSync(holdsFile(), "utf8")).not.toContain(hold);
  });

  it("adds a settlement after a stop, and a rewrite of help.json by another build, once", () => {
    const hold = holdSpend(ANN, LEFT, 0.5, at);
    mkdirSync(`${helpPath()}.tmp`);
    expect(() => settleSpend(hold, ANN, { costUsd: 0.2 }, at)).toThrow();
    rmSync(`${helpPath()}.tmp`, { recursive: true });
    // the process stops here; an older build rewrites help.json before this one starts again
    writeFileSync(helpPath(), JSON.stringify({ version: 1, conversations: [], usage: [] }, null, 4));
    expect(readHolds()).toMatchObject([{ id: hold }]);
    settleInterrupted(new Set(), at);
    expect(readUsage()).toMatchObject([{ day: "2026-03-01", owner: ANN, costUsd: 0.2 }]);
    expect(readHolds()).toEqual([]);
  });

  it("changes nothing when the hold cannot be journaled", () => {
    const hold = holdSpend(ANN, LEFT, 0.5, at);
    mkdirSync(`${holdsFile()}.tmp`);
    expect(() => settleSpend(hold, ANN, { costUsd: 0.2 }, at)).toThrow();
    rmSync(`${holdsFile()}.tmp`, { recursive: true });
    expect(readUsage()).toEqual([]);
    expect(readHolds()).toMatchObject([{ id: hold, usd: 0.5 }]);
  });

  it("removes the holds of a deleted account, also one with usage that waits", () => {
    const hold = holdSpend(ANN, LEFT, 0.5, at);
    holdSpend(BOB, LIVE, 0.25, at);
    mkdirSync(`${helpPath()}.tmp`);
    expect(() => settleSpend(hold, ANN, { costUsd: 0.2 }, at)).toThrow();
    rmSync(`${helpPath()}.tmp`, { recursive: true });
    withAuthLock(() => removeHelpLocked(ANN));
    expect(readUsage()).toEqual([]);
    expect(readHolds()).toMatchObject([{ owner: BOB }]);
  });

  it("adds the usage of a hold once, also when it is settled again", () => {
    const hold = holdSpend(ANN, "33333333-3333-4333-8333-333333333333", 0.5, at);
    settleSpend(hold, ANN, { costUsd: 0.2, inputTokens: 7 }, at);
    settleSpend(hold, ANN, { costUsd: 0.2, inputTokens: 7 }, at);
    expect(readUsage()).toMatchObject([{ costUsd: 0.2, inputTokens: 7 }]);
    expect(readHolds()).toEqual([]);
  });

  it("goes on with a new question after a failure, and has a plain sentence for every reason", () => {
    const turn = ask();
    failTurn(turn.conversation.id, ref(turn), { code: "quota", retry: false }, at);
    const next = ask(ANN, turn.conversation.id, "Another one");
    expect(next.conversation.state).toBe("active");
    expect(next.conversation.messages.map((m) => m.status)).toEqual(["done", "failed", "done", "pending"]);
    for (const c of FAILURE_CODES) {
      expect(FAILURE_WORDS[c], c).toMatch(/^[A-Z].*\.$/);
      expect(FAILURE_WORDS[c], c).not.toMatch(/claude|codex|anthropic|openai|model|\$|token|429|5\d\d/i);
    }
  });
});

describe("the states of a conversation", () => {
  it("completes, archives and restores, and takes no question while completed or archived", () => {
    const turn = ask();
    const id = turn.conversation.id;
    expect(code(() => completeConversation(ANN, id, at))).toBe("busy");
    expect(code(() => archiveConversation(ANN, id, at))).toBe("busy");
    finishTurn(id, ref(turn), reply(), at);
    expect(completeConversation(ANN, id, at).state).toBe("completed");
    expect(completeConversation(ANN, id, at).state).toBe("completed");
    expect(code(() => ask(ANN, id))).toBe("bad-state");
    expect(code(() => restoreConversation(ANN, id, at))).toBe("bad-state");
    expect(archiveConversation(ANN, id, at)).toMatchObject({ state: "archived", stateBefore: "completed" });
    expect(listConversations(ANN, at)).toEqual([]);
    expect(listConversations(ANN, { ...at, archived: true }).map((c) => c.id)).toEqual([id]);
    expect(code(() => ask(ANN, id))).toBe("bad-state");
    expect(code(() => completeConversation(ANN, id, at))).toBe("bad-state");
    const back = restoreConversation(ANN, id, at);
    expect(back.state).toBe("completed");
    expect(back.stateBefore).toBeUndefined();
    expect(back.messages).toHaveLength(2);
  });

  it("keeps a failed turn through the archive, so it can still be tried again", () => {
    const turn = ask();
    const id = turn.conversation.id;
    failTurn(id, ref(turn), { code: "provider", retry: true }, at);
    expect(archiveConversation(ANN, id, at).stateBefore).toBe("failed");
    expect(code(() => retryTurn(ANN, id, at))).toBe("bad-state");
    expect(restoreConversation(ANN, id, at).state).toBe("failed");
    expect(retryTurn(ANN, id, at).reply.tries).toBe(2);
  });
});

describe("deleting and expiring", () => {
  it("removes the title, the messages and their context at once, and keeps only an empty record", () => {
    const turn = ask(ANN, undefined, "Why did my run r1 for the client fail?");
    const id = turn.conversation.id;
    finishTurn(id, ref(turn), reply("It failed at the tests."), at);
    const other = addQuestion(BOB, { question: "Bob's question", context: { page: "#/repos" } }, at).conversation.id;
    t += 1000;
    const gone = deleteConversation(ANN, id, at);
    expect(gone.pending).toBeUndefined();
    expect(gone.conversation).toEqual({ id, owner: ANN, title: "", state: "deleted", deletedAt: "2026-03-01T10:00:01.000Z", deletedBy: "owner", messages: [], created: "2026-03-01T10:00:00.000Z", updated: "2026-03-01T10:00:01.000Z" });
    for (const word of ["client", "It failed", "secret plan", "#/runs/r1", turn.question.id]) expect(raw(), word).not.toContain(word);
    expect(raw()).toContain("Bob's question");
    expect(listConversations(ANN, at)).toEqual([]);
    expect(listConversations(ANN, { ...at, archived: true })).toEqual([]);
    expect(getConversation(ANN, id, at).state).toBe("deleted");
    for (const fn of [() => ask(ANN, id), () => retryTurn(ANN, id, at), () => restoreConversation(ANN, id, at), () => archiveConversation(ANN, id, at), () => deleteConversation(ANN, id, at)]) expect(code(fn)).toBe("deleted");
    expect(code(() => getConversation(BOB, id, at))).toBe("not-found");
    expect(getConversation(BOB, other, at).messages).toHaveLength(2);
  });

  it("stops the turn of a deleted conversation: its late reply is not stored", () => {
    const turn = ask();
    const id = turn.conversation.id;
    expect(deleteConversation(ANN, id, at).pending).toBe(turn.reply.id);
    const before = raw();
    expect(finishTurn(id, ref(turn), reply("late and private"), at)).toBeUndefined();
    expect(failTurn(id, ref(turn), { code: "timeout", retry: true }, at)).toBeUndefined();
    expect(raw()).toBe(before);
  });

  it("removes the empty record after 30 days", () => {
    const id = ask().conversation.id;
    deleteConversation(ANN, id, at);
    t += DELETED_KEEP_MS - 1;
    expect(sweepHelp(at)).toEqual({ expired: 0, removed: 0 });
    expect(getConversation(ANN, id, at).state).toBe("deleted");
    t += 1;
    expect(code(() => getConversation(ANN, id, at))).toBe("not-found");
    expect(sweepHelp(at)).toEqual({ expired: 0, removed: 1 });
    expect(JSON.parse(raw()).conversations).toEqual([]);
  });

  it("expires a conversation that was not changed for 90 days, also before the sweep ran", () => {
    const turn = ask(ANN, undefined, "An old question");
    const id = turn.conversation.id;
    finishTurn(id, ref(turn), reply(), at);
    archiveConversation(ANN, id, at);
    const fresh = ask(BOB, undefined, "A new one");
    t += KEEP_MS - 1;
    expect(getConversation(ANN, id, at).state).toBe("archived");
    finishTurn(fresh.conversation.id, ref(fresh), reply(), at);
    t += 1;
    // read: already gone, though the file still holds it
    expect(raw()).toContain("An old question");
    expect(getConversation(ANN, id, at)).toMatchObject({ state: "deleted", deletedBy: "expired", title: "", messages: [] });
    expect(listConversations(ANN, { ...at, archived: true })).toEqual([]);
    expect(code(() => restoreConversation(ANN, id, at))).toBe("deleted");
    expect(sweepHelp(at)).toEqual({ expired: 1, removed: 0 });
    expect(raw()).not.toContain("An old question");
    expect(raw()).toContain("A new one");
    expect(sweepHelp(at)).toEqual({ expired: 0, removed: 0 });
    t += DELETED_KEEP_MS;
    expect(sweepHelp(at).removed).toBe(1);
    expect(getConversation(BOB, fresh.conversation.id, at).state).toBe("active");
  });

  it("wipes what expired on any write, so no old text rides along", () => {
    ask(ANN, undefined, "An old question");
    t += KEEP_MS + DAY;
    ask(BOB, undefined, "A new one");
    expect(raw()).not.toContain("An old question");
  });
});

describe("the file, older installs and newer versions", () => {
  // What the first version of the store wrote: the fields it had, and nothing more.
  const FIRST = {
    version: 1,
    conversations: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        owner: ANN,
        title: "What is a run?",
        state: "failed",
        messages: [
          { id: "44444444-4444-4444-8444-444444444444", role: "user", at: "2026-02-28T09:00:00.000Z", status: "done", text: "What is a run?" },
          { id: "55555555-5555-4555-8555-555555555555", role: "assistant", at: "2026-02-28T09:00:00.000Z", status: "failed", text: FAILURE_WORDS.timeout, replyTo: "44444444-4444-4444-8444-444444444444", failure: { code: "timeout", retry: true }, tries: 1 },
        ],
        created: "2026-02-28T09:00:00.000Z",
        updated: "2026-02-28T09:00:05.000Z",
      },
    ],
  };

  it("reads nothing, and writes nothing, on an install that has no help file", () => {
    expect(listConversations(ANN, at)).toEqual([]);
    expect(code(() => getConversation(ANN, UNKNOWN, at))).toBe("not-found");
    expect(sweepHelp(at)).toEqual({ expired: 0, removed: 0 });
    expect(settleInterrupted(new Set(), at)).toBe(0);
    expect(existsSync(helpPath())).toBe(false);
  });

  it("reads a file of the first version and goes on with it", () => {
    writeFileSync(helpPath(), JSON.stringify(FIRST));
    const c = getConversation(ANN, FIRST.conversations[0]!.id, at);
    expect(c.messages).toHaveLength(2);
    const again = retryTurn(ANN, c.id, at);
    expect(again.reply.tries).toBe(2);
    expect(JSON.parse(raw()).version).toBe(1);
    expect(finishTurn(c.id, ref(again), reply(), at)!.state).toBe("active");
  });

  it("refuses a file of a newer version, a broken one and one with unknown fields, and leaves each as it is", () => {
    const cases = [JSON.stringify({ ...FIRST, version: 2 }), "not json", JSON.stringify({ version: 1, conversations: [{ ...FIRST.conversations[0], secretNote: "x" }] }), JSON.stringify({ version: 1 })];
    for (const text of cases) {
      writeFileSync(helpPath(), text);
      for (const fn of [() => listConversations(ANN, at), () => ask(), () => sweepHelp(at), () => deleteConversation(ANN, FIRST.conversations[0]!.id, at), () => finishTurn(UNKNOWN, { message: UNKNOWN, tries: 1 }, reply(), at)]) {
        expect(fn).toThrow(StoreError);
      }
      expect(raw()).toBe(text);
    }
  });

  it("refuses a record that breaks a rule of the store", () => {
    const c = FIRST.conversations[0]!;
    const broken = [
      { ...c, state: "deleted" }, // deleted, but with content and no time
      { ...c, state: "archived" }, // archived without the state before
      { ...c, messages: [c.messages[1], c.messages[0]] }, // a reply before its question
      { ...c, messages: [c.messages[0], { ...c.messages[1], status: "done" }] }, // answered without a reply
      { ...c, messages: [c.messages[0], { ...c.messages[1], status: "pending", failure: undefined }, { ...c.messages[0], id: UNKNOWN }] }, // a waited-for reply that is not the last
    ];
    for (const conv of broken) {
      writeFileSync(helpPath(), JSON.stringify({ version: 1, conversations: [conv] }));
      expect(() => listConversations(ANN, at), JSON.stringify(conv).slice(0, 80)).toThrow(StoreError);
    }
  });

  it("touches no other file of the data folder, and the data-folder move copies it unchanged", () => {
    mkdirSync(join(home, "runs", "old"), { recursive: true });
    writeFileSync(join(home, "runs", "old", "run.json"), '{"id":"old"}');
    writeFileSync(join(home, "refinements.json"), '{"version":1,"sessions":[]}');
    const turn = ask();
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    deleteConversation(ANN, turn.conversation.id, at);
    expect(readFileSync(join(home, "runs", "old", "run.json"), "utf8")).toBe('{"id":"old"}');
    expect(readFileSync(join(home, "refinements.json"), "utf8")).toBe('{"version":1,"sessions":[]}');
    expect(readdirSync(home).sort()).toEqual(["help.json", "refinements.json", "runs"]);
    // a question may hold text that looks like a path: the move must not rewrite it
    expect(jsonFiles(home)).toEqual([join(home, "runs", "old", "run.json")]);
  });
});

describe("rating an answer", () => {
  const answered = (owner = ANN) => {
    const turn = ask(owner);
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    return { id: turn.conversation.id, message: turn.reply.id, question: turn.question.id };
  };
  const rate = (a: { id: string; message: string }, vote: "helpful" | "not-helpful" | null, reasons: string[] = [], owner = ANN) =>
    rateReply(owner, a.id, checkFeedback({ message: a.message, vote, reasons }), at);

  it("stores a vote on the finished reply, and the same vote again saves nothing", () => {
    const a = answered();
    t += 1000;
    const first = rate(a, "helpful");
    expect(first.before).toBeUndefined();
    expect(first.after).toEqual({ vote: "helpful", reasons: [], at: "2026-03-01T10:00:01.000Z" });
    expect(getConversation(ANN, a.id, at).messages[1]!.feedback).toEqual(first.after);
    const file = raw();
    t += 1000;
    const again = rate(a, "helpful");
    expect(again.before).toEqual(again.after);
    expect(raw()).toBe(file);
  });

  it("changes and clears a vote, and keeps the time of a vote when only its reasons change", () => {
    const a = answered();
    rate(a, "not-helpful");
    t += 1000;
    const reasons = rate(a, "not-helpful", ["incorrect", "outdated"]);
    expect(reasons.before!.at).toBe(reasons.after!.at);
    expect(reasons.after!.reasons).toEqual(["incorrect", "outdated"]);
    t += 1000;
    const flipped = rate(a, "helpful");
    expect(flipped.before!.vote).toBe("not-helpful");
    expect(flipped.after).toMatchObject({ vote: "helpful", reasons: [], at: "2026-03-01T10:00:02.000Z" });
    const cleared = rate(a, null);
    expect(cleared.after).toBeUndefined();
    expect(getConversation(ANN, a.id, at).messages[1]!.feedback).toBeUndefined();
  });

  it("refuses free text, unknown or repeated reasons, and reasons with a helpful vote", () => {
    const bad = (body: unknown) => code(() => checkFeedback(body));
    expect(bad({ message: "m", vote: "helpful", reasons: ["incorrect"] })).toBe("bad-feedback");
    expect(bad({ message: "m", vote: "not-helpful", reasons: ["because I say so"] })).toBe("bad-feedback");
    expect(bad({ message: "m", vote: "not-helpful", reasons: ["unclear", "unclear"] })).toBe("bad-feedback");
    expect(bad({ message: "m", vote: "not-helpful", comment: "free text" })).toBe("bad-feedback");
    expect(bad({ message: "m", vote: "great" })).toBe("bad-feedback");
    expect(bad({ vote: "helpful" })).toBe("bad-feedback");
    expect(bad("helpful")).toBe("bad-feedback");
    expect(bad(null)).toBe("bad-feedback");
    expect(checkFeedback({ message: "m", vote: "none" })).toEqual({ message: "m", vote: null, reasons: [] });
    expect(checkFeedback({ message: "m", vote: "not-helpful" })).toEqual({ message: "m", vote: "not-helpful", reasons: [] });
  });

  it("is for the owner's finished replies only", () => {
    const a = answered();
    expect(code(() => rate(a, "helpful", [], BOB))).toBe("not-found");
    expect(code(() => rate({ id: UNKNOWN, message: a.message }, "helpful"))).toBe("not-found");
    expect(code(() => rate({ id: a.id, message: a.question }, "helpful"))).toBe("bad-state");
    expect(code(() => rate({ id: a.id, message: UNKNOWN }, "helpful"))).toBe("bad-state");
    const waiting = ask(ANN, a.id, "And?");
    expect(code(() => rate({ id: a.id, message: waiting.reply.id }, "helpful"))).toBe("bad-state");
    failTurn(a.id, ref(waiting), { code: "provider", retry: true }, at);
    expect(code(() => rate({ id: a.id, message: waiting.reply.id }, "helpful"))).toBe("bad-state");
    deleteConversation(ANN, a.id, at);
    expect(code(() => rate(a, "helpful"))).toBe("deleted");
  });

  it("is dropped with a retry, and a file with a rating on an unfinished reply is refused", () => {
    const a = answered();
    rate(a, "not-helpful", ["unclear"]);
    expect(raw()).toContain("not-helpful");
    const second = ask(ANN, a.id, "And?");
    failTurn(a.id, ref(second), { code: "provider", retry: true }, at);
    const retried = retryTurn(ANN, a.id, at);
    expect(retried.reply.feedback).toBeUndefined();
    const file = JSON.parse(raw());
    file.conversations[0].messages[3].feedback = { vote: "helpful", reasons: [], at: "2026-03-01T10:00:00.000Z" };
    writeFileSync(helpPath(), JSON.stringify(file));
    expect(() => listConversations(ANN, at)).toThrow(StoreError);
    delete file.conversations[0].messages[3].feedback;
    delete file.conversations[0].messages[1].feedback;
    writeFileSync(helpPath(), JSON.stringify(file));
    expect(listConversations(ANN, at)[0]!.messages[1]!.feedback).toBeUndefined();
  });
});

describe("outcomes of approved actions", () => {
  const outcome = (n: number) => ({
    action: "cancel-run",
    about: { kind: "run" as const, id: "r1" },
    result: "done" as const,
    words: `Outcome ${n}`,
    recovery: "Open the run.",
    seen: "cancelled" as const,
    at: "2026-03-01T10:00:00.000Z",
  });
  const finished = () => {
    const turn = ask();
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    return { id: turn.conversation.id, message: turn.reply.id, question: turn.question.id };
  };

  it("keeps the newest 10 on a finished reply, and reads them back", () => {
    const c = finished();
    for (let n = 1; n <= 12; n++) addOutcome(ANN, c.id, c.message, outcome(n), at);
    const kept = getConversation(ANN, c.id, at).messages[1]!.outcomes!;
    expect(kept.map((o) => o.words)).toEqual(Array.from({ length: 10 }, (_, i) => `Outcome ${i + 3}`));
    expect(listConversations(ANN, at)[0]!.messages[1]!.outcomes).toHaveLength(10);
  });

  it("refuses a pending or failed reply, a user message, another account and an extra key", () => {
    const turn = ask();
    expect(code(() => addOutcome(ANN, turn.conversation.id, turn.reply.id, outcome(1), at))).toBe("bad-state");
    failTurn(turn.conversation.id, ref(turn), { code: "provider", retry: true }, at);
    expect(code(() => addOutcome(ANN, turn.conversation.id, turn.reply.id, outcome(1), at))).toBe("bad-state");
    const c = finished();
    expect(code(() => addOutcome(ANN, c.id, c.question, outcome(1), at))).toBe("bad-state");
    expect(code(() => addOutcome(BOB, c.id, c.message, outcome(1), at))).toBe("not-found");
    expect(() => addOutcome(ANN, c.id, c.message, { ...outcome(1), extra: "x" } as never, at)).toThrow();
    expect(getConversation(ANN, c.id, at).messages[1]!.outcomes).toBeUndefined();
  });

  it("a file with an outcome on an unfinished reply is refused", () => {
    const c = finished();
    addOutcome(ANN, c.id, c.message, outcome(1), at);
    const file = JSON.parse(raw());
    file.conversations[0].messages[1].status = "cancelled";
    delete file.conversations[0].messages[1].reply;
    writeFileSync(helpPath(), JSON.stringify(file));
    expect(() => listConversations(ANN, at)).toThrow(StoreError);
  });
});

describe("hand-offs", () => {
  const rec = (message: string, page = "#/refinement") => ({ message, where: "refinement" as const, page, copied: ["title" as const, "text" as const, "link" as const] });
  const finished = () => {
    const turn = ask();
    finishTurn(turn.conversation.id, ref(turn), reply(), at);
    return { id: turn.conversation.id, question: turn.question.id, message: turn.reply.id };
  };

  it("appends a record and changes `updated` but not `state`", () => {
    const a = finished();
    t += 5000;
    const done = addHandoff(ANN, a.id, rec(a.message), at);
    expect(done.state).toBe("active");
    expect(done.updated).toBe("2026-03-01T10:00:05.000Z");
    expect(done.handoffs).toEqual([{ ...rec(a.message), at: "2026-03-01T10:00:05.000Z" }]);
    expect(getConversation(ANN, a.id, at).handoffs).toHaveLength(1);
  });

  it("is refused for another owner, a deleted and an archived conversation", () => {
    const a = finished();
    expect(code(() => addHandoff(BOB, a.id, rec(a.message), at))).toBe("not-found");
    archiveConversation(ANN, a.id, at);
    expect(code(() => addHandoff(ANN, a.id, rec(a.message), at))).toBe("bad-state");
    restoreConversation(ANN, a.id, at);
    deleteConversation(ANN, a.id, at);
    expect(code(() => addHandoff(ANN, a.id, rec(a.message), at))).toBe("deleted");
  });

  it("is refused for a question, and for a reply that is pending or failed", () => {
    const a = finished();
    expect(code(() => addHandoff(ANN, a.id, rec(a.question), at))).toBe("bad-state");
    const pending = ask(ANN, a.id, "And then?");
    expect(code(() => addHandoff(ANN, a.id, rec(pending.reply.id), at))).toBe("bad-state");
    failTurn(a.id, ref(pending), { code: "provider", retry: true }, at);
    expect(code(() => addHandoff(ANN, a.id, rec(pending.reply.id), at))).toBe("bad-state");
    expect(code(() => addHandoff(ANN, a.id, rec(UNKNOWN), at))).toBe("bad-state");
  });

  it("keeps only the last 50 records", () => {
    const a = finished();
    for (let i = 0; i < 55; i++) {
      t += 1000;
      addHandoff(ANN, a.id, rec(a.message, `#/runs/r${i}`), at);
    }
    const list = getConversation(ANN, a.id, at).handoffs!;
    expect(list).toHaveLength(50);
    expect(list[0]!.page).toBe("#/runs/r5");
    expect(list[49]!.page).toBe("#/runs/r54");
  });

  it("loads a file without `handoffs`, and removes the records with the conversation", () => {
    const a = finished();
    expect(getConversation(ANN, a.id, at).handoffs).toBeUndefined();
    expect(raw()).not.toContain("handoffs");
    addHandoff(ANN, a.id, rec(a.message), at);
    expect(raw()).toContain("handoffs");
    deleteConversation(ANN, a.id, at);
    expect(raw()).not.toContain("handoffs");
    expect(getConversation(ANN, a.id, at).handoffs).toBeUndefined();
  });

  it("refuses a file whose record names an unknown message", () => {
    const a = finished();
    addHandoff(ANN, a.id, rec(a.message), at);
    const file = JSON.parse(raw());
    file.conversations[0].handoffs[0].message = UNKNOWN;
    writeFileSync(helpPath(), JSON.stringify(file));
    expect(() => listConversations(ANN, at)).toThrow(StoreError);
  });
});

describe("storing a check", () => {
  const OFFER = { type: "refresh-evidence" as const, title: "Read it again", evidence: "state-x", subject: { kind: "run" as const, id: "run-1" } };
  const withOffer = (): { id: string; message: string } => {
    const a = ask();
    const r = ReplySchema.parse({ type: "status", summary: "It waits.", explanation: "", certainty: "unverified", evidence: [], recommendations: [], links: [], drafts: [], actions: [], offers: [OFFER] });
    finishTurn(a.conversation.id, ref(a), r, at);
    return { id: a.conversation.id, message: a.reply.id };
  };
  const check = (over: Partial<Check> = {}): Check => ({ type: "refresh-evidence", offer: 0, subject: OFFER.subject, scope: "user", title: "A run", outcome: "read", lines: ["status: failed"], observedAt: "2026-03-01T10:00:00.000Z", ...over });
  const rev = (id: string) => revisionOf(getConversation(ANN, id, at));
  const tick = () => {
    t += 1000;
  };

  it("appends a check message and keeps the conversation active", () => {
    const c = withOffer();
    tick();
    const next = addCheck(ANN, c.id, c.message, check(), rev(c.id), at);
    expect(next.state).toBe("active");
    const last = next.messages[next.messages.length - 1]!;
    expect(last).toMatchObject({ role: "check", status: "done", replyTo: c.message });
    expect(last.check?.title).toBe("A run");
    for (const k of ["context", "reply", "failure", "tries", "updated"] as const) expect(last[k]).toBeUndefined();
    expect(getConversation(ANN, c.id, at).messages.length).toBe(next.messages.length);
  });

  it("refuses while a reply is pending and in a conversation that is not active", () => {
    const pending = ask();
    expect(code(() => addCheck(ANN, pending.conversation.id, pending.reply.id, check(), "x", at))).toBe("busy");
    for (const [name, make] of [["completed", completeConversation], ["archived", archiveConversation]] as const) {
      const c = withOffer();
      make(ANN, c.id, at);
      expect(code(() => addCheck(ANN, c.id, c.message, check(), rev(c.id), at)), name).toBe("bad-state");
    }
    const failed = ask(ANN, undefined, "Another?");
    failTurn(failed.conversation.id, ref(failed), { code: "timeout", retry: true }, at);
    expect(code(() => addCheck(ANN, failed.conversation.id, failed.reply.id, check(), rev(failed.conversation.id), at))).toBe("bad-state");
    const stopped = ask(ANN, undefined, "Again?");
    cancelTurn(ANN, stopped.conversation.id, at);
    expect(code(() => addCheck(ANN, stopped.conversation.id, stopped.reply.id, check(), rev(stopped.conversation.id), at))).toBe("bad-state");
  });

  it("refuses with changed after a question that was asked and finished, and after archive and restore, but not after a rating", () => {
    const c = withOffer();
    tick();
    const before = rev(c.id);
    rateReply(ANN, c.id, { message: c.message, vote: "helpful", reasons: [] }, at);
    expect(rev(c.id)).toBe(before);

    const q = ask(ANN, c.id, "And now?");
    finishTurn(c.id, ref(q), reply(), at);
    expect(code(() => addCheck(ANN, c.id, c.message, check(), before, at))).toBe("changed");

    const d = withOffer();
    const start = rev(d.id);
    tick();
    archiveConversation(ANN, d.id, at);
    tick();
    restoreConversation(ANN, d.id, at);
    expect(code(() => addCheck(ANN, d.id, d.message, check(), start, at))).toBe("changed");
  });

  it("refuses with not-found for an unknown message, a question, a wrong offer index, and a type or subject that does not match", () => {
    const c = withOffer();
    const expect_ = rev(c.id);
    const question = getConversation(ANN, c.id, at).messages[0]!.id;
    expect(code(() => addCheck(ANN, c.id, UNKNOWN, check(), expect_, at))).toBe("not-found");
    expect(code(() => addCheck(ANN, c.id, question, check(), expect_, at))).toBe("not-found");
    expect(code(() => addCheck(ANN, c.id, c.message, check({ offer: 1 }), expect_, at))).toBe("not-found");
    expect(code(() => addCheck(ANN, c.id, c.message, check({ type: "test-repository" }), expect_, at))).toBe("not-found");
    expect(code(() => addCheck(ANN, c.id, c.message, check({ subject: { kind: "run", id: "run-2" } }), expect_, at))).toBe("not-found");
    expect(code(() => addCheck(BOB, c.id, c.message, check(), expect_, at))).toBe("not-found");
  });

  it("refuses at the message limit and after a delete", () => {
    const c = withOffer();
    const file = JSON.parse(raw());
    const conv = file.conversations.find((x: { id: string }) => x.id === c.id);
    const filler = conv.messages.slice(0, 2);
    while (conv.messages.length < MESSAGE_LIMIT) {
      const [u, a] = structuredClone(filler);
      u.id = crypto.randomUUID();
      a.id = crypto.randomUUID();
      a.replyTo = u.id;
      conv.messages.push(...(conv.messages.length + 2 <= MESSAGE_LIMIT ? [u, a] : [u]));
    }
    writeFileSync(helpPath(), JSON.stringify(file));
    const full = getConversation(ANN, c.id, at);
    expect(full.messages.length).toBe(MESSAGE_LIMIT);
    expect(code(() => addCheck(ANN, c.id, c.message, check(), revisionOf(full), at))).toBe("limit");
    deleteConversation(ANN, c.id, at);
    expect(code(() => addCheck(ANN, c.id, c.message, check(), "x", at))).toBe("deleted");
  });

  it("survives a write and read, and an older file without checks loads", () => {
    const c = withOffer();
    addCheck(ANN, c.id, c.message, check(), rev(c.id), at);
    expect(listConversations(ANN, at)[0]!.messages.some((m) => m.role === "check")).toBe(true);
    expect(JSON.parse(raw()).version).toBe(1);
    const old = JSON.parse(raw());
    old.conversations[0].messages = old.conversations[0].messages.filter((m: { role: string }) => m.role !== "check");
    writeFileSync(helpPath(), JSON.stringify(old));
    expect(listConversations(ANN, at)[0]!.messages.every((m) => m.role !== "check")).toBe(true);
  });

  it("refuses a file with a malformed check message", () => {
    const c = withOffer();
    addCheck(ANN, c.id, c.message, check(), rev(c.id), at);
    const patch = (fn: (m: Record<string, unknown>, conv: { messages: Record<string, unknown>[] }) => void) => {
      const file = JSON.parse(raw());
      const conv = file.conversations[0];
      fn(conv.messages[conv.messages.length - 1], conv);
      writeFileSync(helpPath(), JSON.stringify(file));
    };
    const original = raw();
    const bads: ((m: Record<string, unknown>, conv: { messages: Record<string, unknown>[] }) => void)[] = [
      (m) => (m.reply = {}),
      (m) => (m.tries = 1),
      (m) => (m.updated = "2026-03-01T10:00:00.000Z"),
      (m) => (m.failure = { code: "timeout", retry: true }),
      (m) => (m.context = { page: "#/runs" }),
      (m) => (m.status = "pending"),
      (m) => delete m.check,
      (m, conv) => (m.replyTo = conv.messages[0]!.id),
      (m) => (m.replyTo = m.id),
    ];
    for (const [i, bad] of bads.entries()) {
      writeFileSync(helpPath(), original);
      patch(bad);
      expect(() => listConversations(ANN, at), `case ${i}`).toThrow(StoreError);
    }
    writeFileSync(helpPath(), original);
    patch((_m, conv) => (conv.messages[1]!.check = check()));
    expect(() => listConversations(ANN, at)).toThrow(StoreError);
  });

  it("keeps retryTurn's rule after an answer and a check", () => {
    const c = withOffer();
    addCheck(ANN, c.id, c.message, check(), rev(c.id), at);
    expect(code(() => retryTurn(ANN, c.id, at))).toBe("bad-state");
  });
});
