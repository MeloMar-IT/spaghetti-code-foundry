// A reliability target out of budget is an incident (#1134): unit tests of the detector, the merge and the check. No server, no git.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkIncidents } from "../src/monitor/incident-check.js";
import { budgetIncidents, detectIncidents, mergeIncidents, readIncidents, type Incident, type IncidentInput } from "../src/monitor/incidents.js";
import { spentText } from "../src/reliability/budget.js";
import { readBudgetFile, settleBudget } from "../src/reliability/budget-record.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const HOUR = 3_600_000;
const at = (h: number) => new Date(NOW.getTime() + h * HOUR);
const dir = () => mkdtempSync(join(tmpdir(), "budget-inc-"));
const target = { id: "branches_green" as const, label: "develop and main not red", used: 240, allowed: 100.8, over: 139.2, counts: "minutes" as const };
const input = (over: Partial<IncidentInput> = {}): IncidentInput => ({ now: NOW, briefs: [], findings: [], baseReds: [], ciReds: [], repairs: [], ...over });
const step = (cur: Incident[], over: Partial<IncidentInput>, now = NOW) => mergeIncidents(cur, detectIncidents(input({ ...over, now })), now);
const spent = (since: Date) => [{ repo: "acme/app", since: since.toISOString(), spent: [spentText(target)] }];

describe("budget incidents", () => {
  it("a target out of budget makes one incident with the target and its budget in the evidence", () => {
    const { incidents, fresh } = step([], { budgets: spent(NOW) });
    expect(fresh).toHaveLength(1);
    expect(incidents).toMatchObject([{ kind: "budget", repo: "acme/app", start: NOW.toISOString() }]);
    expect(incidents[0]!.evidence.targets).toEqual(["develop and main not red: 240 bad minutes in 7 days, 100.8 allowed, 139.2 over"]);
    expect(incidents[0]!.summary).toContain("acme/app");
  });

  it("a budget that is not spent makes no record", () => {
    expect(step([], { budgets: [] }).incidents).toEqual([]);
    expect(step([], {}).incidents).toEqual([]); // not known
    expect(budgetIncidents(undefined)).toBeUndefined();
  });

  it("running out again in the same budget period makes no second record, also after the first ended", () => {
    const first = step([], { budgets: spent(NOW) }).incidents;
    const again = step(first, { budgets: spent(NOW) }, at(1));
    expect(again.incidents).toHaveLength(1);
    expect(again.fresh).toEqual([]);
    // the budget record shows nothing for a moment, then the same period comes back: still one record
    const gone = step(again.incidents, { budgets: [] }, at(2));
    expect(gone.incidents[0]!.end).toBeDefined();
    const back = step(gone.incidents, { budgets: spent(NOW) }, at(3));
    expect(back.incidents).toHaveLength(1);
    expect(back.fresh).toEqual([]);
  });

  it("the incident ends when the budget is back, and a new period is a new incident", () => {
    const first = step([], { budgets: spent(NOW) }).incidents;
    const ended = step(first, { budgets: [] }, at(5));
    expect(ended.ended).toHaveLength(1);
    expect(ended.incidents[0]!.end).toBe(at(5).toISOString());
    const next = step(ended.incidents, { budgets: spent(at(30)) }, at(30));
    expect(next.incidents).toHaveLength(2);
    expect(next.fresh).toHaveLength(1);
  });
});

describe("from the budget record to the incident record", () => {
  it("the record keeps the words of the target as first seen, so evidence does not change over the period", () => {
    const file = join(dir(), "reliability-budget.json");
    settleBudget(file, "acme/app", [target], NOW);
    settleBudget(file, "acme/app", [{ ...target, used: 300, over: 199.2 }], at(1));
    expect(readBudgetFile(file).repos["acme/app"]!.spent).toEqual([spentText(target)]);
    settleBudget(file, "acme/app", [], at(2));
    expect(readBudgetFile(file).repos).toEqual({});
  });

  it("the check records the incident once and ends it when the budget is back", async () => {
    const d = dir();
    const budget = join(d, "reliability-budget.json");
    const file = join(d, "monitor-incidents.json");
    const acts: string[] = [];
    const run = (now: Date) => checkIncidents({ now, briefs: [], load: () => undefined, findings: [], sources: { file, budgetFile: budget, repairsFile: join(d, "repairs.json") }, log: () => {}, act: (m) => acts.push(m) });
    settleBudget(budget, "acme/app", [target], NOW);
    await run(NOW);
    await run(at(1));
    const stored = readIncidents(file).file.incidents;
    expect(stored).toMatchObject([{ kind: "budget", repo: "acme/app", evidence: { targets: [spentText(target)] } }]);
    expect(acts.filter((a) => a.startsWith("incident recorded (budget)"))).toHaveLength(1);
    settleBudget(budget, "acme/app", [], at(2));
    await run(at(2));
    expect(readIncidents(file).file.incidents[0]!.end).toBe(at(2).toISOString());
  });
});
