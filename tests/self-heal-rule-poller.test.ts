import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import "../src/help/store.js"; // loads before the guard: the store, the guard and the credentials import each other
import { parseFlow } from "../src/flow/load.js";
import { claimHeal, healKey, healPath, healSpendPath, readStore, setSince, type HealEntry, type HealLimits } from "../src/help/self-heal.js";
import { actsPath } from "../src/help/self-heal-acts.js";
import type { ToolRunner } from "../src/help/tools.js";
import { needsUser } from "../src/your-turn.js";
import { SelfHeal, type SelfHealDeps } from "../src/server/help-self-heal.js";
import { nextFor } from "../src/server/next.js";
import type { ClaudeRunOptions, ClaudeRunResult } from "../src/steps/claude.js";
import { makeEnv, makeUsers, plantRun, type Env, type Users } from "./helpers/help-actions.js";

const FLOW = parseFlow(`name: issue-gitflow
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const NOW = new Date("2026-03-01T10:00:00.000Z");
const LIMITS: HealLimits = { perRunUsd: 2, perDayUsd: 10 };
const ANSWER = { cause: "The setting is missing.", confirmed: true, change: { where: "config.yaml", text: "  retries: 3" } };
const NOTHING: ToolRunner = async () => ({ note: "read", sources: [] });
const ON = { act_alone: true, self_heal: { enabled: true } };

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-heal-rule-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  env = makeEnv(users, { self_heal: { enabled: true } }, { concurrency: 0 });
});
afterEach(() => {
  for (const file of [healPath(), healSpendPath(), actsPath(), join(home, "help.json"), join(home, "help-holds.json")]) rmSync(file, { recursive: true, force: true });
  env.close();
});

const entries = (): HealEntry[] => readStore().entries;
const VARS = { github_repo: "acme/app", issue: "7" };
const failAt = (error: string) => ({ id: "a", type: "shell", visit: 1, ok: false, error, output: "" });

/** A failed story run, with this history (default: the step `a` failed twice with `exit code 1`). */
function story(id: string, over: Partial<RunSummary> = {}, flowDef = FLOW): RunSummary {
  return plantRun(env, id, {
    status: "failed",
    flowDef,
    extra: { flow: "issue-gitflow", vars: VARS, finishedAt: NOW.toISOString(), history: [failAt("exit code 1"), failAt("exit code 1")], ...over } as Partial<RunSummary>,
  });
}

function healer(over: SelfHealDeps = {}) {
  const run = vi.fn<(o: ClaudeRunOptions) => Promise<ClaudeRunResult>>(async () => ({ ok: true, output: JSON.stringify(ANSWER), costUsd: 0.5 }) as ClaudeRunResult);
  const heal = new SelfHeal(env.ctx, { now: () => NOW, flows: () => true, tools: NOTHING, audit: () => undefined, auditLocked: () => undefined, ...over, run });
  return { heal, run };
}

describe("the record of a rule failure", () => {
  it("keeps the two kinds apart, and writes no new field", () => {
    expect(claimHeal({ run: "r1", step: "a", fingerprint: "f", kind: "rule" }, LIMITS, NOW)).toBe("go");
    expect(entries()[0]?.key).toBe("r1|a|rule");
    expect(claimHeal({ run: "r1", step: "a", fingerprint: "g" }, LIMITS, NOW)).toBe("go");
    expect(claimHeal({ run: "r1", step: "a", fingerprint: "h", kind: "rule" }, LIMITS, NOW)).toBe("done");
    const stored = (JSON.parse(readFileSync(healPath(), "utf8")) as { entries: object[] }).entries;
    expect(Object.keys(stored[0]!).sort((a, b) => a.localeCompare(b))).toEqual(Object.keys(stored[1]!).sort((a, b) => a.localeCompare(b)));
  });

  it("looks into the same failure once in 30 days, and stops at the daily limit", () => {
    expect(claimHeal({ run: "r1", step: "a", fingerprint: "same", kind: "rule" }, LIMITS, NOW)).toBe("go");
    expect(claimHeal({ run: "r2", step: "a", fingerprint: "same", kind: "rule" }, LIMITS, NOW)).toBe("looked-into-before");
    expect(claimHeal({ run: "r3", step: "a", fingerprint: "other", kind: "rule" }, { perRunUsd: 2, perDayUsd: 2 }, NOW)).toBe("daily-limit");
  });
});

describe("the poller and a failure a rule explains", () => {
  it("looks into a step that failed twice with acting alone on, and names the rule in the question", async () => {
    env.setConfig(ON);
    story("p1");
    const h = healer();
    await h.heal.check();
    expect(entries().map((e) => e.key)).toEqual(["p1|a|rule"]);
    const prompt = h.run.mock.calls[0]![0].prompt;
    expect(prompt).toContain("a fixed rule of the Foundry explains");
    expect(prompt).toContain("its command ended with an error");
    expect(prompt).toContain("earlier in this run");
  });

  it("does nothing with acting alone off", async () => {
    story("p2");
    const h = healer();
    await h.heal.check();
    expect(entries()).toEqual([]);
    expect(h.run).not.toHaveBeenCalled();
  });

  it("looks into a run examined with acting alone off once acting alone is on", async () => {
    story("p3");
    const h = healer();
    await h.heal.check();
    expect(entries()).toEqual([]);
    env.setConfig(ON);
    await h.heal.check();
    expect(entries().map((e) => e.key)).toEqual(["p3|a|rule"]);
  });

  it("takes a failure the story's previous run had, and not one of another story", async () => {
    env.setConfig(ON);
    story("q0", { startedAt: "2026-03-01T07:00:00.000Z", vars: { github_repo: "acme/app", issue: "8" }, history: [failAt("exit code 1")] });
    story("q1", { startedAt: "2026-03-01T08:00:00.000Z", history: [failAt("exit code 1")] });
    story("q2", { startedAt: "2026-03-01T09:00:00.000Z", history: [failAt("exit code 1")] });
    const h = healer();
    await h.heal.check();
    // q0 (another story) and q1 (no earlier run of its story) are not looked into; q2 has q1 before it
    expect(entries().map((e) => e.key)).toEqual(["q2|a|rule"]);
    expect(h.run.mock.calls[0]![0].prompt).toContain("previous run q1");
  });

  it("never looks into a repeated failure only a person can fix", async () => {
    env.setConfig(ON);
    story("s1", { history: [failAt("set a token for this repository under My repositories"), failAt("set a token for this repository under My repositories")] });
    const h = healer();
    await h.heal.check();
    expect(entries()).toEqual([]);
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("the hold-back of a rule failure", () => {
  const SHIPPED = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
  const recordOf = (id: string) => nextFor(env.ctx)(env.scheduler.get(id)!);

  it("holds back a repeated rule failure with acting alone on, and not with it off", () => {
    setSince(new Date(NOW.getTime() - 3_600_000).toISOString());
    env.setConfig(ON);
    story("w1", {}, SHIPPED);
    expect(recordOf("w1")).toMatchObject({ who: "Foundry", healing: true });
    env.setConfig({ self_heal: { enabled: true } });
    const off = recordOf("w1");
    expect(off).not.toHaveProperty("healing");
    expect(needsUser(off)).toBe(true);
    expect(healKey("w1", "a", "rule")).toBe("w1|a|rule");
  });
});
