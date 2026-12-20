import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { getConversation, holdSpend, readHolds,readUsage, usageToday, type SpendHold } from "../src/help/store.js";
import { CALL_NOT_STARTED, HelpTurns, callCost, questionCostInFlight, retryQuestionUsage, type HelpDeps } from "../src/help/turn.js";
import type { ClaudeRunOptions, ClaudeRunResult } from "../src/steps/claude.js";

const ANN = { id: "11111111-1111-4111-8111-111111111111", role: "user" as const };
const BOB = { id: "22222222-2222-4222-8222-222222222222", role: "user" as const };
const QUESTION = { question: "What happened?" };
const DAY1 = new Date("2026-03-01T23:59:30.000Z");

let home: string;
let saved: string | undefined;
let t: number;
let config: Config;
const now = () => new Date(t);
const cfg = (help: Record<string, unknown> = {}): Config => ConfigSchema.parse({ default_model: "sonnet", help: { enabled: true, ...help } });

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-spend-"));
  process.env.FACTORY_HOME = home;
  t = DAY1.getTime();
  config = cfg();
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const svc = (run: NonNullable<HelpDeps["run"]>, extra: Partial<HelpDeps> = {}) => new HelpTurns({ config: () => config, run, guard: () => ({}), now, ...extra });
const done = (costUsd: number): ClaudeRunResult => ({ ok: true, output: "{}", costUsd });
const noCost = (error: string): ClaudeRunResult => ({ ok: false, output: "", error });

/** A model whose calls wait until the test answers them. */
function waiting() {
  const calls: { options: ClaudeRunOptions; answer: (r: ClaudeRunResult) => void }[] = [];
  const run = (options: ClaudeRunOptions) => new Promise<ClaudeRunResult>((answer) => void calls.push({ options, answer }));
  return { calls, run };
}

/** A folder where the store writes its temporary file: the next writes fail, reads do not. */
const breakStore = () => mkdirSync(join(home, "help.json.tmp"));
const mendStore = () => rmSync(join(home, "help.json.tmp"), { recursive: true });

describe("what a call counts as", () => {
  it.each([
    ["a known cost", { costUsd: 0.2 }, 0.2],
    ["a negative cost", { costUsd: -1 }, 0],
    ["a timeout", { error: "timed out" }, 2],
    ["a stop", { error: "cancelled" }, 2],
    ["a cost that is no number", { costUsd: Number.NaN, error: "timed out" }, 2],
    ["a call that did not start", { error: CALL_NOT_STARTED }, 0],
    ["a missing CLI", { error: "claude CLI not found" }, 0],
  ])("%s", (_name, result, want) => {
    expect(callCost(result, 2)).toBe(want);
  });
});

describe("the spending of a question", () => {
  it("is held in the file while the call runs, and replaced by the cost after it", async () => {
    let held: SpendHold[] = [];
    let offered: number | undefined;
    let inFlight = 0;
    const s = svc(async (o) => {
      held = readHolds();
      offered = o.maxBudgetUsd;
      inFlight = questionCostInFlight(now());
      return done(0.1);
    });
    const turn = s.ask(ANN, QUESTION);
    await s.idle();
    // the time limit of the call plus the grace to stop it
    const until = new Date(DAY1.getTime() + config.help.timeout_seconds * 1000 + 60_000).toISOString();
    expect(held).toMatchObject([{ owner: ANN.id, message: turn.reply.id, usd: offered, until }]);
    expect(inFlight).toBe(offered);
    expect(readHolds()).toEqual([]);
    expect(usageToday(ANN.id, { now }).costUsd).toBe(0.1);
  });

  it("no longer counts a hold whose call could only run on an earlier day", () => {
    holdSpend(ANN.id, BOB.id, 0.5, { now, timeoutMs: 1000 }); // until 00:00:31 of the next day
    expect(questionCostInFlight(new Date("2026-03-02T12:00:00.000Z"))).toBe(0.5);
    expect(questionCostInFlight(new Date("2026-03-03T00:00:00.000Z"))).toBe(0);
  });

  it("is the whole hold when a call times out without a cost", async () => {
    let offered = 0;
    const s = svc(async (o) => ((offered = o.maxBudgetUsd!), noCost("timed out")));
    s.ask(ANN, QUESTION);
    await s.idle();
    expect(offered).toBeGreaterThan(0);
    expect(usageToday(ANN.id, { now }).costUsd).toBe(offered);
    expect(readHolds()).toEqual([]);
  });

  it("is the whole hold when the owner stops the question", async () => {
    const model = waiting();
    const s = svc(model.run);
    const turn = s.ask(ANN, QUESTION);
    s.cancel(ANN, turn.conversation.id);
    model.calls[0]!.answer(noCost("cancelled"));
    await s.idle();
    expect(usageToday(ANN.id, { now }).costUsd).toBe(model.calls[0]!.options.maxBudgetUsd);
    expect(readHolds()).toEqual([]);
  });

  it("makes no call when the hold cannot be stored", async () => {
    let calls = 0;
    const holds = join(home, "help-holds.json.tmp");
    // both files: the hold cannot be written, and the failure of the turn cannot either
    const s = svc(async () => (calls++, done(0.1)), { evidence: () => (breakStore(), mkdirSync(holds), []) });
    const turn = s.ask(ANN, QUESTION);
    await s.idle();
    mendStore();
    rmSync(holds, { recursive: true });
    expect(calls).toBe(0);
    // the failure could not be stored either: the start of the server marks the turn
    expect(getConversation(ANN.id, turn.conversation.id, { now }).messages[1]!.status).toBe("pending");
    expect(readHolds()).toEqual([]);
  });

  it("counts a cost that could not be stored on its own day only, and stores it there later", async () => {
    const s = svc(async () => (breakStore(), done(0.3)));
    s.ask(ANN, QUESTION);
    await s.idle();
    const next = new Date("2026-03-02T00:00:10.000Z");
    expect(questionCostInFlight(DAY1)).toBeCloseTo(0.3);
    expect(questionCostInFlight(next)).toBe(0);
    expect(s.live().size).toBe(1);

    mendStore();
    t = next.getTime();
    retryQuestionUsage();
    expect(readUsage()).toMatchObject([{ day: "2026-03-01", owner: ANN.id, costUsd: 0.3 }]);
    expect(readHolds()).toEqual([]);
    expect(questionCostInFlight(DAY1)).toBe(0);
    expect(s.live().size).toBe(0);
  });

  it("is not offered twice to questions that run at the same time", async () => {
    config = cfg({ max_parallel: 2, daily_budget_usd: 3, max_cost_usd_per_turn: 2 });
    const model = waiting();
    const s = svc(model.run);
    s.ask(ANN, QUESTION);
    s.ask(BOB, QUESTION);
    expect(model.calls.map((c) => c.options.maxBudgetUsd)).toEqual([2, 1]);
    for (const c of model.calls) c.answer(done(0.1));
    await s.idle();
    expect(readHolds()).toEqual([]);
  });
});
