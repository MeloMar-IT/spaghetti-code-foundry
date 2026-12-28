import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { disposeAccessDecider, supplyAccessDecider } from "../src/auth/access-decider.js";
import { setStatus } from "../src/auth/users.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { addQuestion, deleteConversation, finishTurn, getConversation, listWatches } from "../src/help/store.js";
import { HelpTurns, REFUSAL_WORDS, TurnRefused, type Asker } from "../src/help/turn.js";
import { WATCH_MS } from "../src/help/watch.js";
import type { Notice } from "../src/notify.js";
import type { RaisedNotice } from "../src/notices.js";
import { ActionRefused } from "../src/server/help-actions.js";
import { confirmWatch, prepareWatch, RunWatches, type WatchDeps } from "../src/server/help-watch.js";
import { helpAllowed } from "../src/server/api-help.js";
import { makeEnv, makeUsers, plantConversation, plantRun, type Env, type Users } from "./helpers/help-actions.js";

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;
let now: Date;
let asked: { asker: Asker; conversation?: string; question: unknown; context?: unknown }[];
let refuse: Error | undefined;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-watch-home-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  env = makeEnv(users, {}, { concurrency: 0 });
  now = new Date();
  asked = [];
  refuse = undefined;
});
afterEach(async () => {
  // every test leaves no watch behind: the next one would look at it
  for (const w of listWatches()) deleteConversation(w.owner, w.conversation);
  env.close();
  await setStatus(users.ann.id, "active").catch(() => undefined);
});

let n = 0;
const watches = (over: Partial<WatchDeps> = {}) =>
  new RunWatches(env.ctx, {
    turns: () => ({
      ask: (asker, input) => {
        if (refuse) throw refuse;
        asked.push({ asker, conversation: input.conversation, question: input.question, context: input.context });
        return { reply: { id: "turn" } } as never;
      },
    }),
    now: () => now,
    ...over,
  });

const save = (runId: string, over: Partial<RunSummary>) => saveRun({ ...loadRun(env.runsDir, runId)!, ...over });

/** A run that waits for approval (not ended) of `owner`, with a reply that proposes to watch it. */
function setup(owner = users.ann) {
  const runId = `w-${++n}`;
  plantRun(env, runId, { status: "waiting", owner: owner.id });
  return { runId, owner, ...plantConversation(owner.id, runId, "watch-run") };
}
async function watch(s = setup()) {
  const deps = env.deps();
  const body = { message: s.message, index: 0 };
  const { token } = prepareWatch(env.ctx, s.owner, s.conversation, body, deps);
  const done = await confirmWatch(env.ctx, s.owner, s.conversation, async () => ({ token, ...body }), deps);
  return { ...s, done };
}
const read = (s: { owner: { id: string }; conversation: string }) => getConversation(s.owner.id, s.conversation);
const results = (s: { owner: { id: string }; conversation: string }) => read(s).messages.filter((m) => m.role === "watch");

describe("watch-run", () => {
  it("starts a watch, and says so in the outcome and the audit line", async () => {
    const s = await watch();
    expect(s.done.outcome).toMatchObject({ action: "watch-run", result: "done", seen: "waiting" });
    expect(read(s).watches).toMatchObject([{ run: s.runId, message: s.message }]);
    expect(env.audit.at(-1)?.e).toMatchObject({ result: "ok", detail: `watch-run; run ${s.runId}; done` });
    watches().check();
    expect(results(s)).toEqual([]);
  });

  it.each([
    ["succeeded", /succeeded\.$/],
    ["failed", /failed at step "a"\.$/],
    ["stopped", /stopped at step "a" and waits for you\.$/],
    ["cancelled", /was cancelled\.$/],
  ] as const)("tells the conversation that the run %s, and ends the watch", async (status, words) => {
    const s = await watch();
    save(s.runId, { status, reason: "token ghp_SECRETSECRETSECRETSECRETSECRET123456" });
    const w = watches();
    w.check();
    w.check();
    const [message, ...more] = results(s);
    expect(more).toEqual([]);
    expect(message?.text).toMatch(words);
    expect(message?.watched).toMatchObject({ run: s.runId, result: status });
    expect(JSON.stringify(read(s))).not.toContain("SECRET1");
    expect(read(s).watches).toBeUndefined();
    // only a failure is looked into
    expect(asked).toEqual(
      status === "failed"
        ? [{ asker: { id: users.ann.id, role: "user" }, conversation: s.conversation, question: expect.stringContaining(s.runId), context: { page: `#/runs/${s.runId}`, kind: "run", id: s.runId } }]
        : [],
    );
  });

  it("watches two runs at once and ends each with its own run", async () => {
    const one = await watch();
    const two = setup();
    // the second watch goes into the same conversation, through its own reply
    const turn = addQuestion(users.ann.id, { conversation: one.conversation, question: "Watch the other one too." });
    const action = getConversation(users.ann.id, two.conversation).messages[1]!.reply!;
    finishTurn(one.conversation, { message: turn.reply.id, tries: 1 }, action);
    await watch({ ...two, conversation: one.conversation, message: turn.reply.id });
    expect(read(one).watches?.map((w) => w.run)).toEqual([one.runId, two.runId]);
    save(two.runId, { status: "succeeded" });
    watches().check();
    expect(results(one).map((m) => m.watched?.run)).toEqual([two.runId]);
    expect(read(one).watches?.map((w) => w.run)).toEqual([one.runId]);
    save(one.runId, { status: "cancelled" });
    watches().check();
    expect(results(one).map((m) => m.watched?.run)).toEqual([two.runId, one.runId]);
    expect(read(one).watches).toBeUndefined();
  });

  it("ends a watch after 24 hours when the run has not ended", async () => {
    const s = await watch();
    const since = Date.parse(read(s).watches![0]!.since);
    now = new Date(since + WATCH_MS - 1000);
    watches().check();
    expect(results(s)).toEqual([]);
    now = new Date(since + WATCH_MS);
    watches().check();
    expect(results(s)[0]?.watched).toEqual({ run: s.runId, result: "expired" });
    expect(read(s).watches).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("waits while a reply is being written", async () => {
    const s = await watch();
    addQuestion(users.ann.id, { conversation: s.conversation, question: "And now?" });
    save(s.runId, { status: "succeeded" });
    watches().check();
    expect(results(s)).toEqual([]);
    expect(read(s).watches).toHaveLength(1);
  });

  it("tries the investigation again while Ask Foundry is busy, without a second result", async () => {
    const s = await watch();
    save(s.runId, { status: "failed" });
    refuse = new TurnRefused("busy", REFUSAL_WORDS.busy);
    const w = watches();
    w.check();
    expect(results(s)).toHaveLength(1);
    expect(read(s).watches).toMatchObject([{ report: true }]);
    refuse = undefined;
    w.check();
    expect(asked).toHaveLength(1);
    expect(results(s)).toHaveLength(1);
    expect(read(s).watches).toBeUndefined();
  });

  it("says why a failed run is not looked into when a limit refuses the question", async () => {
    const s = await watch();
    save(s.runId, { status: "failed" });
    refuse = new TurnRefused("limit", REFUSAL_WORDS.limit);
    watches().check();
    expect(results(s).map((m) => m.watched?.result)).toEqual(["failed", "no-investigation"]);
    expect(results(s)[1]?.text).toContain(REFUSAL_WORDS.limit);
    expect(read(s).watches).toBeUndefined();
  });

  it("starts a real turn within the limits of a question", async () => {
    const s = await watch();
    save(s.runId, { status: "failed" });
    const turns = new HelpTurns({
      config: () => env.config,
      allow: (a) => helpAllowed(env.ctx, a),
      run: async () => ({ ok: true, output: JSON.stringify({ type: "troubleshooting", summary: "The step failed.", certainty: "unverified" }), costUsd: 0 }),
    });
    watches({ turns: () => turns }).check();
    await turns.idle();
    expect(read(s).messages.slice(-3).map((m) => [m.role, m.status])).toEqual([["watch", "done"], ["user", "done"], ["assistant", "done"]]);
  });

  it("follows only a run of the asker, an administrator too", () => {
    const s = setup();
    for (const who of [users.bob, users.admin]) {
      const other = plantConversation(who.id, s.runId, "watch-run");
      expect(() => prepareWatch(env.ctx, who, other.conversation, { message: other.message, index: 0 }, env.deps())).toThrowError(expect.objectContaining({ status: 404 }));
    }
  });

  it("does not watch a run that has ended", () => {
    const s = setup();
    save(s.runId, { status: "succeeded" });
    expect(() => prepareWatch(env.ctx, s.owner, s.conversation, { message: s.message, index: 0 }, env.deps())).toThrowError(ActionRefused);
  });

  it("drops a watch without a word when the run is no longer the account's, or the account is blocked", async () => {
    const moved = await watch();
    save(moved.runId, { status: "failed", owner: users.bob.id });
    watches().check();
    expect(results(moved)).toEqual([]);
    expect(read(moved).watches).toBeUndefined();

    const blocked = await watch();
    await setStatus(users.ann.id, "blocked");
    save(blocked.runId, { status: "failed" });
    watches().check();
    expect(results(blocked)).toEqual([]);
    expect(read(blocked).watches).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("with an access decider: an allow tells the result, no answer keeps the watch for later, a deny drops it without a word", async () => {
    const kept = await watch();
    let answer: () => { decision: "allow" | "deny" } = () => { throw new Error("no answer"); };
    supplyAccessDecider({ owner: "t", plugin: "p", decider: { decide: () => answer() }, report: () => undefined });
    try {
      save(kept.runId, { status: "succeeded" });
      const w = watches();
      await w.checkAsking();
      expect(results(kept)).toEqual([]);
      expect(read(kept).watches).toHaveLength(1);
      answer = () => ({ decision: "allow" });
      await w.checkAsking();
      expect(results(kept)).toHaveLength(1);
      disposeAccessDecider("t");
      const denied = await watch();
      supplyAccessDecider({ owner: "t", plugin: "p", decider: { decide: () => ({ decision: "deny" }) }, report: () => undefined });
      save(denied.runId, { status: "succeeded" });
      await w.checkAsking();
      expect(results(denied)).toEqual([]);
      expect(read(denied).watches).toBeUndefined();
    } finally {
      disposeAccessDecider("t");
    }
  });

  it("says that a run is gone", async () => {
    const s = await watch();
    rmSync(join(env.runsDir, s.runId), { recursive: true, force: true });
    watches().check();
    expect(results(s)[0]?.watched?.result).toBe("missing");
  });

  it("pushes the result of an administrator's watch, after the quiet hours, and nothing for a user", async () => {
    const sent: Notice[] = [];
    const recorded: RaisedNotice[] = [];
    env.ctx.notices = { record: (r: RaisedNotice[]) => recorded.push(...r) > 0 } as never;
    const w = watches({ push: true, baseUrl: "http://localhost:1", send: async (x) => void sent.push(x) });

    const mine = await watch();
    save(mine.runId, { status: "succeeded" });
    w.check();
    expect(sent).toEqual([]);

    const theirs = await watch(setup(users.admin));
    const hh = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    env.setConfig({}, { concurrency: 0, notify: { quiet_hours: { from: hh(new Date(now.getTime() - 3_600_000)), to: hh(new Date(now.getTime() + 3_600_000)) } } });
    save(theirs.runId, { status: "succeeded" });
    w.check();
    expect(results(theirs)).toHaveLength(1);
    expect(sent).toEqual([]);
    env.setConfig({}, { concurrency: 0 });
    w.check();
    expect(sent).toEqual([{ title: "Foundry · watched run", message: results(theirs)[0]!.text, url: `http://localhost:1/#/runs/${theirs.runId}` }]);
    expect(recorded).toMatchObject([{ kind: "watch", runId: theirs.runId }]);
  });
});

describe("the drawer", () => {
  it("shows a watch result and reads again while a run is watched", async () => {
    const ui = await import("../ui/ask-model.js" as string);
    const conversation = { state: "active", messages: [{ id: "a", role: "assistant", status: "done", text: "x" }] };
    expect(ui.pollDelay({ open: true, conversation })).toBeNull();
    expect(ui.pollDelay({ open: true, conversation: { ...conversation, watches: [{ run: "r" }] } })).toBe(ui.WATCH_POLL_MS);
    expect(ui.pollDelay({ open: false, conversation: { ...conversation, watches: [{ run: "r" }] } })).toBeNull();
    const result = { id: "w", role: "watch", status: "done", text: "The watched run r succeeded." };
    expect(ui.entryOf(result)).toMatchObject({ kind: "watch", text: result.text });
    const after = { ...conversation, messages: [...conversation.messages, result] };
    expect(ui.announce(conversation, after)).toBe(result.text);
    expect(ui.solveOffered(after)).toBe(true);
  });
});
