import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appendAuditLocked, auditPath, snapshotAudit, tailAuditLocked, writeAudit, MONITOR_ACTOR, SnapshotIncomplete, type AuditRecord } from "../src/auth/audit.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import type { RunSummary } from "../src/engine/state.js";
import "../src/help/store.js"; // loads before the guard: the store, the guard and the credentials import each other
import { parseFlow } from "../src/flow/load.js";
import { claimHeal, finishHeal, healAttemptId, healCostToday, healKey, healPath, healSpendPath, healSpentToday,noteHealSpend, readStore, settleRunning, type HealEntry } from "../src/help/self-heal.js";
import { addUsage, readUsage } from "../src/help/store.js";
import type { ToolRunner } from "../src/help/tools.js";
import { HelpTurns, callCap, questionCostInFlight, retryQuestionUsage } from "../src/help/turn.js";
import { SelfHeal, type SelfHealDeps } from "../src/server/help-self-heal.js";
import type { ClaudeRunOptions, ClaudeRunResult } from "../src/steps/claude.js";
import { makeEnv, makeUsers, plantRun, waitFor, type Env, type Users } from "./helpers/help-actions.js";

const FLOW = parseFlow(`name: issue-gitflow
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const NOW = new Date("2026-03-01T10:00:00.000Z");
const ANSWER = { cause: "The setting is missing.", confirmed: true, change: { where: "config.yaml", text: "retries: 3" } };

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;
let clock: { t: number };

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-heal-rel-"));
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
  clock = { t: NOW.getTime() };
});
afterEach(() => {
  for (const file of [healPath(), `${healPath()}.tmp`, healSpendPath(), `${healSpendPath()}.tmp`, auditPath(), join(home, "help.json"), join(home, "help-holds.json")]) rmSync(file, { recursive: true, force: true });
  env.close();
});

const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const entries = (): HealEntry[] => readStore().entries;
const runs = () => entries().map((e) => e.run);

function failed(id: string, finishedAt = NOW.toISOString()): RunSummary {
  return plantRun(env, id, {
    status: "failed",
    flowDef: FLOW,
    extra: { flow: "issue-gitflow", finishedAt, history: [{ id: "a", type: "shell", visit: 1, ok: false, error: `zorp ${id} broke`, output: "" }] } as unknown as Partial<RunSummary>,
  });
}

const answered = (costUsd = 0.5, output: unknown = ANSWER): ClaudeRunResult => ({ ok: true, output: JSON.stringify(output), costUsd }) as ClaudeRunResult;
const NOTHING: ToolRunner = async () => ({ note: "read", sources: [] });

function healer(over: SelfHealDeps = {}) {
  const run = over.run ?? (async () => answered());
  return new SelfHeal(env.ctx, { now: () => new Date(clock.t), flows: () => true, tools: NOTHING, audit: () => {}, ...over, run });
}

/** The help-ask lines of a run, as their details. */
const lines = (run: string): string[] =>
  readFileSync(auditPath(), "utf8")
    .split("\n")
    .filter((l) => l.includes(`"target":"run ${run}"`))
    .map((l) => (JSON.parse(l) as { detail: string }).detail);

/** A directory where the store writes its temporary file: the next writes of the record fail, the lock does not. */
const breakStore = () => mkdirSync(`${healPath()}.tmp`);
const mendStore = () => rmSync(`${healPath()}.tmp`, { recursive: true });

describe("the audit line is written once", () => {
  /** Writes the line, then makes the write of the mark fail. */
  const interrupted: SelfHealDeps = {
    auditLocked: (by, e) => {
      appendAuditLocked(by, e);
      breakStore();
    },
  };

  it.each(["the same process", "a restart"])("after the mark failed, with %s", async (who) => {
    failed("once-1");
    const first = healer(interrupted);
    await first.check();
    expect(entries()[0]?.audited).toBeUndefined();
    expect(lines("once-1")).toHaveLength(1);
    mendStore();
    const next = who === "a restart" ? healer() : first;
    await next.check();
    await next.check();
    expect(lines("once-1")).toEqual([`self-heal; asked the owner; cost $0.500; attempt ${healAttemptId(entries()[0]!)}`]);
    expect(entries()[0]?.audited).toBe(true);
  });

  it("is written after a restart when it was never written", async () => {
    failed("never-1");
    await healer({ auditLocked: () => { throw new Error("disk full"); } }).check();
    await healer().check();
    expect(lines("never-1")).toEqual([expect.stringMatching(new RegExp(`; attempt ${healAttemptId(entries()[0]!)}$`))]);
  });

  it.each(["the same process", "a restart"])("when the append failed after a whole record without a newline, with %s", async (who) => {
    failed("torn-1");
    let torn = true;
    const first = healer({
      auditLocked: (by, e) => {
        if (!torn) return appendAuditLocked(by, e);
        torn = false;
        appendFileSync(auditPath(), JSON.stringify({ time: new Date().toISOString(), by, ...e }));
        throw new Error("ENOSPC");
      },
    });
    await first.check();
    await (who === "a restart" ? healer() : first).check();
    expect(lines("torn-1")).toHaveLength(1);
    expect(entries()[0]?.audited).toBe(true);
  });

  it("only marks an entry whose line an older version wrote without an id", async () => {
    failed("old-1");
    await healer({ auditLocked: () => { throw new Error("stopped"); } }).check();
    writeAudit(MONITOR_ACTOR, { action: "help-ask", result: "ok", target: "run old-1", detail: "self-heal; asked the owner; cost $0.500" });
    await healer().check();
    expect(lines("old-1")).toHaveLength(1);
    expect(entries()[0]?.audited).toBe(true);
  });

  it("appends nothing while the audit log cannot be searched", async () => {
    failed("search-1");
    symlinkSync(join(home, "nowhere", "file"), auditPath());
    const heal = healer();
    await heal.check();
    await heal.check();
    expect(entries()[0]?.audited).toBeUndefined();
    expect(env.logs.filter((l) => l.includes("audit.jsonl not written"))).toHaveLength(1);
    rmSync(auditPath());
    await heal.check();
    expect(lines("search-1")).toHaveLength(1);
  });

  const keepX = (r: AuditRecord) => r.target === "run x";
  const recordX = JSON.stringify({ time: NOW.toISOString(), by: MONITOR_ACTOR, action: "help-ask", result: "ok", target: "run x" });

  it("reads only whole lines in the snapshot, and the rest under the lock", async () => {
    expect(() => tailAuditLocked({ ino: 0, at: 0, records: [] }, keepX)).toThrow("inside withAuthLock");
    expect(await snapshotAudit(keepX)).toEqual({ ino: 0, at: 0, records: [] });
    expect(withAuthLock(() => tailAuditLocked({ ino: 0, at: 0, records: [] }, keepX))).toEqual([]);
    // an oversized line that ends like a record is skipped as a whole; the last line has no newline
    writeFileSync(auditPath(), `{nope\n{"time":"x"}\n${"z".repeat(70_000)}${recordX}\n${recordX.replace("run x", "run y")}\n${recordX}`);
    for (const chunk of [97, 70_000, 64 * 1024]) {
      const snap = await snapshotAudit(keepX, chunk);
      expect(snap.records, String(chunk)).toHaveLength(0);
      expect(withAuthLock(() => tailAuditLocked(snap, keepX, chunk)), String(chunk)).toHaveLength(1);
    }
  });

  it("counts a line appended after the snapshot, once", async () => {
    writeAudit(MONITOR_ACTOR, { action: "help-ask", result: "ok", target: "run before", detail: "d" });
    const snap = await snapshotAudit(() => true);
    expect(snap.records.map((r) => r.target)).toEqual(["run before"]);
    writeAudit(MONITOR_ACTOR, { action: "help-ask", result: "ok", target: "run late", detail: "d" });
    expect(withAuthLock(() => tailAuditLocked(snap, () => true))?.map((r) => r.target)).toEqual(["run late"]);
  });

  it("gives up a snapshot whose file was replaced after it", async () => {
    writeFileSync(auditPath(), `${recordX}\n`);
    const snap = await snapshotAudit(() => true);
    // a new file under the name: another inode, as a clean-up makes; staged outside the data folder
    const stage = mkdtempSync(join(tmpdir(), "audit-stage-"));
    try {
      writeFileSync(join(stage, "audit.jsonl"), `${recordX}\n`);
      renameSync(join(stage, "audit.jsonl"), auditPath());
      expect(withAuthLock(() => tailAuditLocked(snap, () => true))).toBeUndefined();
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  it("does not hold the event loop while a large log is read", async () => {
    const line = `${JSON.stringify({ time: NOW.toISOString(), by: MONITOR_ACTOR, action: "help-ask", result: "ok", target: "run big", detail: "x".repeat(150) })}\n`;
    writeFileSync(auditPath(), line.repeat(20_000));
    let ticks = 0;
    let stop = false;
    const spin = () => {
      ticks++;
      if (!stop) setImmediate(spin);
    };
    setImmediate(spin);
    try {
      const snap = await snapshotAudit(() => true);
      expect(snap.records).toHaveLength(20_000);
    } finally {
      stop = true;
    }
    expect(ticks).toBeGreaterThan(1);
  });

  describe("limits", () => {
    const many = (): void => {
      writeFileSync(auditPath(), Array.from({ length: 60 }, (_, i) => `${recordX.replace("run x", `run x${i}`)}\n`).join(""));
    };
    const reasonOf = async (p: Promise<unknown>): Promise<unknown> => {
      const e = await p.then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(e).toBeInstanceOf(SnapshotIncomplete);
      return (e as SnapshotIncomplete).reason;
    };

    it("an aborted signal stops the look before it reads, also of a missing log", async () => {
      expect(await reasonOf(snapshotAudit(() => true, 256, { signal: AbortSignal.abort() }))).toBe("deadline");
      many();
      expect(await reasonOf(snapshotAudit(() => true, 256, { signal: AbortSignal.abort() }))).toBe("deadline");
    });

    it("an abort during the read, also before the first answer of the file system, stops it", async () => {
      many();
      const c = new AbortController();
      let seen = 0;
      const keep = () => {
        if (++seen === 1) c.abort();
        return true;
      };
      expect(await reasonOf(snapshotAudit(keep, 256, { signal: c.signal }))).toBe("deadline");
      expect(seen).toBeLessThan(60);
      const early = new AbortController();
      const p = snapshotAudit(() => true, 256, { signal: early.signal });
      early.abort(); // the metadata call is still pending
      expect(await reasonOf(p)).toBe("deadline");
    });

    it("a read past maxBytes is incomplete (bytes); a hit before it still resolves", async () => {
      many();
      expect(await reasonOf(snapshotAudit(() => true, 256, { maxBytes: 1024 }))).toBe("bytes");
      writeFileSync(auditPath(), `${recordX}\n${"z\n".repeat(2000)}`);
      expect((await snapshotAudit(keepX, 256, { maxBytes: 1024, done: () => true })).records).toHaveLength(1);
    });

    it("a log that cannot be read (a dangling link) is unreadable, not incomplete", async () => {
      symlinkSync(join(home, "nowhere", "file"), auditPath());
      const e = await snapshotAudit(() => true, 256, { signal: new AbortController().signal }).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(e).toBeInstanceOf(StoreError);
      expect(e).not.toBeInstanceOf(SnapshotIncomplete);
    });
  });
});

describe("the shared daily budget", () => {
  const budget = (usd: number, selfHeal: Record<string, unknown> = {}) => env.setConfig({ daily_budget_usd: usd, max_cost_usd_per_turn: 5, self_heal: { enabled: true, ...selfHeal } });
  const cap = (heal?: number) => callCap(env.config, { free: false }, { unrecorded: 0, ...(heal !== undefined ? { heal } : {}) }, { now: () => NOW });
  const claim = (run: string, when = NOW) => claimHeal({ run, step: "a", fingerprint: run }, { perRunUsd: 2, perDayUsd: 10 }, when);

  it("counts today's finished investigations for a question, and no other day's", () => {
    budget(3);
    claim("yesterday", new Date(NOW.getTime() - 86_400_000));
    finishHeal(healKey("yesterday", "a"), { result: "asked", costUsd: 1 });
    expect(cap()).toBe(3);
    claim("today");
    finishHeal(healKey("today", "a"), { result: "asked", costUsd: 1.5 });
    expect(cap()).toBe(1.5);
    expect(cap(0)).toBe(3);
  });

  it("counts a running investigation's cost, not its unused reservation", () => {
    budget(3);
    claim("running");
    expect(cap()).toBe(3);
    const today = "2026-03-01";
    noteHealSpend(healKey("running", "a"), [{ day: today, usd: 0.5 }], 0.2);
    expect(cap()).toBeCloseTo(2.3);
    expect(healSpentToday(entries(), NOW)).toBe(2); // 0.5 spent and the rest of the reservation
    noteHealSpend(healKey("running", "a"), [{ day: today, usd: 0.5 }, { day: today, usd: Number.NaN }], 2);
    expect(healSpentToday(entries(), NOW)).toBe(2.5);
    settleRunning();
    expect(entries()[0]).toMatchObject({ result: "failed", costUsd: 2.5 });
  });

  it("does not take an unreadable record as no spending", () => {
    budget(3);
    writeFileSync(healPath(), "{nope");
    expect(() => cap()).toThrow("not valid JSON");
    writeFileSync(healPath(), JSON.stringify({ version: 1, entries: [], done: [] }));
    expect(cap()).toBe(3);
  });

  it("stores what a call may cost while it runs, then the real cost, and counts no one's question", async () => {
    budget(3);
    failed("spend-1");
    const during: number[] = [];
    const offered: number[] = [];
    const results = [answered(0.4, { tool: "github_status" }), answered(0.4)];
    await healer({
      run: async (o: ClaudeRunOptions) => {
        during.push(healCostToday(entries(), NOW));
        offered.push(o.maxBudgetUsd!);
        return results.shift()!;
      },
    }).check();
    expect(during).toEqual([offered[0], 0.4 + offered[1]!]);
    expect(entries()[0]?.costUsd).toBe(0.8);
    expect(readUsage()).toEqual([]);
  });

  it("makes no call whose cost cannot be stored", async () => {
    failed("nostore-1");
    let calls = 0;
    await healer({ tools: async () => (mkdirSync(`${healSpendPath()}.tmp`, { recursive: true }), { note: "read", sources: [] }), run: async () => (calls++, answered()) }).check();
    expect(calls).toBe(0);
  });

  it("stops the investigation when questions use up the budget (questions go first)", async () => {
    budget(2.2);
    failed("first-1");
    let calls = 0;
    await healer({
      run: async () => {
        calls++;
        addUsage(env.ann.id, { costUsd: 2.15 }, { now: () => NOW });
        return answered(0.1, { tool: "github_status" });
      },
    }).check();
    expect(calls).toBe(1);
  });

  it("overlaps with a question: each sees what the other's running call may cost", async () => {
    budget(3);
    failed("overlap-1");
    const baseline = questionCostInFlight(NOW);
    const offered: number[] = [];
    let release!: (r: ClaudeRunResult) => void;
    const turns = new HelpTurns({
      config: () => env.config,
      now: () => NOW,
      guard: () => ({}),
      run: (o) => (offered.push(o.maxBudgetUsd!), new Promise<ClaudeRunResult>((done) => (release = done))),
    });
    let healCalls = 0;
    let committed = 0;
    await healer({
      run: async () => {
        healCalls++;
        committed = healCostToday(entries(), NOW);
        // asked while the investigation's call runs: its committed cost is not offered again
        turns.ask({ id: env.ann.id, role: "user" }, { question: "What happened?" });
        await waitFor(() => offered.length === 1);
        return answered();
      },
    }).check();
    expect(committed).toBeGreaterThan(0);
    expect(offered[0]).toBeCloseTo(3 - committed);
    expect(questionCostInFlight(NOW) - baseline).toBeCloseTo(offered[0]!);
    // the running question holds the rest: a new failure waits, unclaimed
    budget(0.5 + offered[0]!, { per_run_usd: 0.1 });
    failed("overlap-2", at(1));
    await healer({ run: async () => (healCalls++, answered()) }).check();
    expect([healCalls, runs()]).toEqual([1, ["overlap-1"]]);
    release(answered(0));
    await waitFor(() => Math.abs(questionCostInFlight(NOW) - baseline) < 1e-9);
  });

  it("keeps a question's real cost counted when its usage cannot be stored", async () => {
    budget(3);
    const baseline = questionCostInFlight(NOW);
    const usageStore = join(home, "help.json.tmp");
    const turns = new HelpTurns({
      config: () => env.config,
      now: () => NOW,
      guard: () => ({}),
      // the usage write fails after the call: its cost must still count for self-healing
      run: async () => {
        mkdirSync(usageStore);
        return { ok: true, output: "{}", costUsd: 0.3 } as ClaudeRunResult;
      },
    });
    turns.ask({ id: env.ann.id, role: "user" }, { question: "What happened?" });
    await waitFor(() => Math.abs(questionCostInFlight(NOW) - baseline - 0.3) < 1e-9);
    rmSync(usageStore, { recursive: true, force: true });
    expect(questionCostInFlight(NOW) - baseline).toBeCloseTo(0.3);
    retryQuestionUsage();
    expect(readUsage()[0]?.costUsd).toBeCloseTo(0.3);
    expect(questionCostInFlight(NOW)).toBe(baseline);
  });

  const late = new Date("2026-03-01T23:59:00.000Z");
  const next = new Date("2026-03-02T00:01:00.000Z");
  const capAt = (now: Date) => callCap(env.config, { free: false }, { unrecorded: 0 }, { now: () => now });

  const DAY_LATE = "2026-03-01";
  const DAY_NEXT = "2026-03-02";

  it("charges each day only what was spent on it, over two calls across midnight", async () => {
    budget(20);
    clock.t = late.getTime() - 60_000;
    failed("two-1", late.toISOString());
    const during: number[][] = [];
    const offered: number[] = [];
    const results = [answered(1, { tool: "github_status" }), answered(0.1)];
    await healer({
      run: async (o: ClaudeRunOptions) => {
        offered.push(o.maxBudgetUsd!);
        if (offered.length === 1) clock.t = late.getTime();
        else {
          during.push([healCostToday(entries(), late), healCostToday(entries(), next)]);
          clock.t = next.getTime();
        }
        return results.shift()!;
      },
    }).check();
    // while the second call runs: the first on its day, and what the second may cost
    expect(during[0]![0]).toBeCloseTo(1 + offered[1]!);
    expect([healCostToday(entries(), late), healCostToday(entries(), next)]).toEqual([1, 0.1]);
    expect(healSpentToday(entries(), next)).toBe(0.1);
  });

  it("offers a call after midnight the shared budget of the new day", async () => {
    budget(3, { per_run_usd: 3 });
    clock.t = late.getTime();
    failed("offer-1", late.toISOString());
    const offered: number[] = [];
    const results = [answered(1, { tool: "github_status" }), answered(0.05)];
    await healer({
      // midnight passes between the two calls, while the look-up runs
      tools: async (_asker, call) => {
        if (call.tool === "github_status") {
          clock.t = next.getTime();
          addUsage(env.ann.id, { costUsd: 1.5 }, { now: () => next });
        }
        return { note: "read", sources: [] };
      },
      run: async (o: ClaudeRunOptions) => (offered.push(o.maxBudgetUsd!), results.shift()!),
    }).check();
    // 3 of the new day, less the questions of that day; the 1 of the old day is not taken off again
    expect(offered[1]).toBeCloseTo(1.5);
  });

  it("holds the rest of a running reservation on each day, and what was spent on its own", () => {
    claim("night", late);
    noteHealSpend(healKey("night", "a"), [{ day: DAY_LATE, usd: 1.5 }], 0.2);
    expect(healSpentToday(entries(), late)).toBe(1.5 + 0.5);
    expect(healSpentToday(entries(), next)).toBe(0.5);
    expect(healCostToday(entries(), next)).toBe(0.2);
  });

  it("charges only the unknown rest after a restart, on the latest day it can be of", () => {
    claim("cut", late);
    noteHealSpend(healKey("cut", "a"), [{ day: DAY_LATE, usd: 0.5 }], 0.3);
    settleRunning(new Date("2026-03-05T12:00:00.000Z"), 600_000);
    expect(entries()[0]).toMatchObject({ result: "failed", costUsd: 2, days: [{ day: DAY_LATE, usd: 0.5 }, { day: DAY_NEXT, usd: 1.5 }] });
    expect(healCostToday(entries(), new Date("2026-03-05T12:00:00.000Z"))).toBe(0);
  });

  it("does not move an old cut-off investigation to the day of a late restart", () => {
    claim("old", new Date("2026-02-20T10:00:00.000Z"));
    settleRunning(next, 600_000);
    expect(healCostToday(entries(), next)).toBe(0);
    expect(entries()[0]?.days).toEqual([{ day: "2026-02-20", usd: 2 }]);
  });

  it.each([
    ["finished", () => finishHeal(healKey("twice", "a"), { result: "asked", costUsd: 1, days: [{ day: DAY_LATE, usd: 1 }] }), 1],
    ["settled", () => settleRunning(next), 2],
  ])("adds nothing twice when it is %s again after a failed write", (_name, end, cost) => {
    claim("twice", late);
    noteHealSpend(healKey("twice", "a"), [{ day: DAY_LATE, usd: 1 }], 0.5);
    breakStore();
    expect(end).toThrow();
    // the spending is stored although the result is not
    expect(healCostToday(entries(), late)).toBeGreaterThanOrEqual(1);
    mendStore();
    end();
    end();
    expect(entries()[0]).toMatchObject({ costUsd: cost });
    expect((entries()[0]?.days ?? []).reduce((n, d) => n + d.usd, 0)).toBe(cost);
  });

  it("charges the rest of the reservation on the day a call of unknown cost ended", async () => {
    clock.t = late.getTime();
    failed("unknown-1", late.toISOString());
    await healer({ run: async () => ({ ok: true, output: JSON.stringify(ANSWER) }) as ClaudeRunResult }).check();
    expect(entries()[0]).toMatchObject({ costUsd: 2, days: [{ day: DAY_LATE, usd: 2 }] });
  });

  it("dates an investigation whose call ends after midnight", async () => {
    clock.t = late.getTime();
    failed("midnight-1", late.toISOString());
    await healer({
      run: async () => {
        clock.t = next.getTime();
        return answered();
      },
    }).check();
    expect(entries()[0]).toMatchObject({ costUsd: 0.5, days: [{ day: DAY_NEXT, usd: 0.5 }] });
    expect(healCostToday(entries(), next)).toBe(0.5);
  });
});

describe("where the watch starts", () => {
  it.each([
    ["delayed", 600_000],
    ["early", 30_000],
  ])("takes what ended after the start, at a %s first look", async (_name, later) => {
    failed("after-start", at(10_000));
    failed("before-start", at(-30_000));
    const heal = healer();
    heal.start(3_600_000);
    try {
      clock.t += later;
      await heal.check();
      await heal.check();
      expect(runs()).toEqual(["after-start"]);
    } finally {
      heal.stop();
    }
  });

  it("takes what ended after the switch was last seen off", async () => {
    env.setConfig({ self_heal: { enabled: false } });
    const heal = healer();
    await heal.check();
    env.setConfig({ self_heal: { enabled: true } });
    failed("after-off", at(10_000));
    failed("before-off", at(-30_000));
    clock.t += 600_000;
    await heal.check();
    await heal.check();
    expect(runs()).toEqual(["after-off"]);
  });
});
