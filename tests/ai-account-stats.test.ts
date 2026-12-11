import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { accountUsage } from "../src/server/usage-view.js";
import { accountCosts, computeStats } from "../src/stats.js";
import { mainAiAccount, runEndEvents, stepFinishedEvent, UsageEventSchema } from "../src/usage/events.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-09-30T12:00:00Z");
const TODAY = "2026-09-30T10:00:00Z";
const EARLIER = "2026-09-29T10:00:00Z";

const step = (over: Partial<StepRecord> = {}): StepRecord =>
  ({ id: "s", type: "claude", visit: 1, ok: true, output: "", startedAt: EARLIER, durationMs: 10, logFile: "/x/s.log", agent: "claude", ...over }) as StepRecord;
const run = (runId: string, startedAt: string, totalCostUsd: number, history: StepRecord[] = [], extra: Partial<RunSummary> = {}): RunSummary =>
  ({ runId, status: "succeeded", startedAt, finishedAt: startedAt, flow: "f", vars: {}, history, totalCostUsd, workspace: "default", ...extra }) as unknown as RunSummary;
const units = (xs: { costUsd: number }[]) => Math.round(xs.reduce((a, l) => a + l.costUsd * 1e4, 0));

describe("accountCosts", () => {
  it("splits by step account, with earlier tries; the rest and other-provider steps go to the owner's setup", () => {
    const m = accountCosts({ totalCostUsd: 1, history: [step({ aiAccount: A, costUsd: 0.25, earlierCostUsd: 0.125 }), step({ aiAccount: B, costUsd: 0.25 }), step({ costUsd: 0.25 })] });
    expect([...m]).toEqual([[A, 0.375], [B, 0.25], ["", 0.375]]);
  });

  it("puts an old run, or a run with no cost, on the owner's setup", () => {
    expect([...accountCosts({ totalCostUsd: 0.5, history: [step()] })]).toEqual([["", 0.5]]);
    expect([...accountCosts({ totalCostUsd: 0, history: [] })]).toEqual([["", 0]]);
  });

  it("keeps the lines at the total when stored step costs are too high, and ignores NaN and negatives", () => {
    const m = accountCosts({ totalCostUsd: 1, history: [step({ aiAccount: A, costUsd: 2 }), step({ aiAccount: B, costUsd: 2 })] });
    expect(m.get(A)).toBeCloseTo(0.5, 9);
    expect(m.get(B)).toBeCloseTo(0.5, 9);
    expect(m.has("")).toBe(false);
    const bad = accountCosts({ totalCostUsd: 1, history: [step({ aiAccount: A, costUsd: Number.NaN, earlierCostUsd: -3 })] });
    expect([...bad]).toEqual([[A, 0], ["", 1]]);
  });
});

describe("computeStats byAccount", () => {
  it("counts a run once per line, adds up to the totals and sorts by cost", () => {
    const s = computeStats([
      run("r1", TODAY, 1, [step({ aiAccount: A, costUsd: 0.5 }), step({ aiAccount: B, costUsd: 0.25 })]),
      run("r2", EARLIER, 0.5, [step({ aiAccount: A, costUsd: 0.5 })]),
      run("r3", EARLIER, 0.125),
    ], 30, NOW);
    expect(s.byAccount).toEqual([
      { account: A, runs: 2, costUsd: 1, today: { runs: 1, costUsd: 0.5 } },
      { account: "", runs: 2, costUsd: 0.375, today: { runs: 1, costUsd: 0.25 } },
      { account: B, runs: 1, costUsd: 0.25, today: { runs: 1, costUsd: 0.25 } },
    ]);
    expect(units(s.byAccount)).toBe(Math.round(s.totals.costUsd * 1e4));
    expect(units(s.byAccount.map((l) => ({ costUsd: l.today.costUsd })))).toBe(10000);
  });

  it("conserves the total when a stored total is lower than its steps", () => {
    const s = computeStats([run("r1", EARLIER, 1, [step({ aiAccount: A, costUsd: 2 }), step({ aiAccount: B, costUsd: 2 })])], 30, NOW);
    expect(units(s.byAccount)).toBe(10000);
  });
});

describe("usage events", () => {
  const cfg = ConfigSchema.parse({ protected_branches: [] });
  const parse = (e: unknown) => UsageEventSchema.safeParse(e).success;

  it("carries the account on step.finished and run.finished, and both are valid", () => {
    const history = [step({ aiAccount: A, costUsd: 0.1 }), step({ aiAccount: B, costUsd: 0.2 })];
    const r = run("20261104-100000-ab12", EARLIER, 0.3, history);
    const e = stepFinishedEvent(r, history[0]!, 0, cfg);
    expect(e).toMatchObject({ name: "step.finished", aiAccount: A });
    expect(parse(e)).toBe(true);
    const fin = runEndEvents(r)[0]!;
    expect(fin).toMatchObject({ name: "run.finished", aiAccount: B });
    expect(parse(fin)).toBe(true);
  });

  it("leaves the field out without an account or for a value that is not an id; old events still parse", () => {
    const r = run("20261104-100000-ab12", EARLIER, 0.3, [step({ aiAccount: "unreadable" })]);
    expect(stepFinishedEvent(r, r.history[0]!, 0, cfg)).not.toHaveProperty("aiAccount");
    expect(runEndEvents(r)[0]).not.toHaveProperty("aiAccount");
    expect(mainAiAccount({ history: undefined } as unknown as RunSummary)).toBeUndefined();
    const old = { id: "x", time: EARLIER, runId: "r", workspace: "default", name: "run.finished", status: "succeeded", reason: "none", durationMs: 1, costUsd: 0 };
    expect(parse(old)).toBe(true);
    expect(parse({ id: "x", time: EARLIER, runId: "r", workspace: "default", name: "run.started", aiAccount: A })).toBe(false);
  });

  it("picks the first account on a tie", () => {
    expect(mainAiAccount(run("r", EARLIER, 0, [step({ aiAccount: B, costUsd: 0 }), step({ aiAccount: A, costUsd: 0 })]))).toBe(B);
    expect(mainAiAccount(run("r", EARLIER, 0.3, [step({ aiAccount: B, costUsd: 0.1 }), step({ aiAccount: A, costUsd: 0.2 })]))).toBe(A);
  });

  it("gives a fallback's earlier tries to the account that spent them (#1379 review)", () => {
    // A spent 1 before the fallback to B (2): A gets 1, B gets 2; an unassigned provider's earlier cost goes to the owner's setup
    const m = accountCosts({ totalCostUsd: 3, history: [step({ aiAccount: B, costUsd: 2, earlierCostUsd: 1, earlierCostByAccount: { [A]: 1 } })] });
    expect(m.get(A)).toBeCloseTo(1, 9);
    expect(m.get(B)).toBeCloseTo(2, 9);
    expect(m.has("")).toBe(false);
    const owner = accountCosts({ totalCostUsd: 3, history: [step({ aiAccount: B, costUsd: 2, earlierCostUsd: 1, earlierCostByAccount: { "": 1 } })] });
    expect(owner.get("")).toBeCloseTo(1, 9);
    expect(owner.get(B)).toBeCloseTo(2, 9);
  });

  it("reads an older run's account from its saved snapshot, and not when the snapshot is unreadable", () => {
    const legacy = step({ costUsd: 0.5 });
    expect([...accountCosts({ totalCostUsd: 0.5, history: [legacy], aiAccounts: { claude: A } })]).toEqual([[A, 0.5]]);
    expect([...accountCosts({ totalCostUsd: 0.5, history: [legacy], aiAccounts: { unreadable: true } })]).toEqual([["", 0.5]]);
    const e = stepFinishedEvent({ runId: "r", vars: {}, workspace: "default", aiAccounts: { claude: A } }, legacy, 0, ConfigSchema.parse({ protected_branches: [] }));
    expect(e).toMatchObject({ aiAccount: A });
  });
});

describe("accountUsage", () => {
  const line = (account: string) => ({ account, runs: 1, costUsd: 1, today: { runs: 0, costUsd: 0 } });
  it("names the lines and keeps their order", () => {
    const out = accountUsage([line(A), line(""), line(B)], new Map([[A, "Team"]]));
    expect(out.map((l) => l.name)).toEqual(["Team", "Owner's setup", "removed account"]);
    expect(accountUsage([line(A)], undefined)[0]!.name).toBe(A);
  });
});

describe("byAccountCard", () => {
  let restore: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  beforeAll(async () => {
    restore = installFakeDom();
    ui = await import("../ui/dashboard.js" as string);
  });
  afterAll(() => restore());

  it("shows the five columns and one row per line", () => {
    const card = ui.byAccountCard([
      { account: A, name: "Team", runs: 2, costUsd: 1.5, today: { runs: 1, costUsd: 0.5 } },
      { account: "", name: "Owner's setup", runs: 1, costUsd: 0.25 },
    ]) as FakeElement;
    expect(card.all("h3")[0]!.textContent).toBe("By AI account");
    expect(card.all("th").map((x) => x.textContent)).toEqual(["AI account", "Runs", "Cost", "Runs today", "Cost today"]);
    expect(card.all("tr").slice(1).map((r) => r.all("td").map((x) => x.textContent))).toEqual([["Team", "2", "$1.50", "1", "$0.50"], ["Owner's setup", "1", "$0.25", "0", "$0.00"]]);
  });

  it("is hidden without lines or when only the owner's setup is there", () => {
    expect(ui.byAccountCard([])).toBeNull();
    expect(ui.byAccountCard(undefined)).toBeNull();
    expect(ui.byAccountCard([{ account: "", name: "Owner's setup", runs: 1, costUsd: 0 }])).toBeNull();
  });
});
