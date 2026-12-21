import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { budgetFallback, budgetFallbackLine, copilotCostNoter } from "../src/engine/budget-fallback.js";
import type { RunSummary } from "../src/engine/state.js";
import { limitsSet } from "../src/ops/cli.js";
import { copilotSteps, forecast, limitsReport } from "../src/ops/limits.js";
import { installFakeDom, type FakeElement } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let dash: any;
let models: any;
beforeAll(async () => {
  restore = installFakeDom();
  dash = await import("../ui/dashboard.js" as string);
  models = await import("../ui/models.js" as string);
});
afterAll(() => restore());

const config = (router: Record<string, unknown>) => ConfigSchema.parse({ router });

describe("budget fallback (#1697)", () => {
  it("picks GitHub Copilot when it is the first free fallback", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["budget"] }), false)?.agent).toBe("copilot");
  });
  it("skips Copilot in a boxed run, where only a local model is free", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["budget"] }), true)?.label).toContain("ollama");
  });
  it("picks nothing when the budget fallback is off", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["rate_limit"] }), false)).toBeUndefined();
  });
  it("adds the note only for Copilot; the line for others is unchanged", () => {
    expect(budgetFallbackLine("daily", { agent: "copilot", label: "copilot" })).toContain("usage is not reported");
    const other = { agent: "claude" as const, label: "ollama:x" };
    expect(budgetFallbackLine("owner", other)).toBe("⚠ the owner's daily budget reached — agent steps continue on ollama:x");
    expect(budgetFallbackLine("run", other)).toBe("⚠ run budget reached — agent steps continue on ollama:x");
    expect(budgetFallbackLine("daily", other)).toBe("⚠ daily budget reached — agent steps continue on ollama:x");
  });
});

describe("the Copilot cost note (#1697)", () => {
  it("is given once per step, however many tries it takes", () => {
    const note = copilotCostNoter(true);
    const first = note();
    expect(first).toBe("GitHub Copilot reports no cost: this step is not counted in budgets");
    expect(note()).toBeUndefined();
    expect(note()).toBeUndefined();
  });
  it("is never given with cost limits off", () => {
    const note = copilotCostNoter(false);
    expect(note()).toBeUndefined();
    expect(note()).toBeUndefined();
  });
});

describe("the UI (#1697)", () => {
  it("names GitHub Copilot in the budget checkbox", () => {
    expect(models.BUDGET_FALLBACK_LABEL).toContain("GitHub Copilot");
    expect(models.BUDGET_FALLBACK_LABEL).toContain("not reported");
  });
  it("shows the dashboard note with a warning pill, plural and singular", () => {
    const note = dash.unreportedNote({ runs: 2, steps: 3 });
    expect(note.textContent).toContain("GitHub Copilot: 3 steps, cost not reported (not in these totals)");
    expect(note.all("span").some((x: FakeElement) => x.classList.contains("sem-warning"))).toBe(true);
    expect(dash.unreportedNote({ runs: 1, steps: 1 }).textContent).toContain("1 step,");
  });
  it("shows nothing without Copilot steps or without the field", () => {
    expect(dash.unreportedNote({ runs: 0, steps: 0 })).toBeNull();
    expect(dash.unreportedNote(undefined)).toBeNull();
  });
});

describe("limits and GitHub Copilot (#1697)", () => {
  const NOW = new Date("2026-10-12T12:00:00Z");
  const step = (hoursAgo: number, agent: string) => ({ runId: `r${hoursAgo}${agent}`, history: [{ id: "s", agent, startedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString() }] }) as unknown as RunSummary;
  const fs = [forecast([], "claude", undefined, NOW, 6), forecast([], "codex", undefined, NOW, 6)];

  it("keeps the report for runs without Copilot exactly as it was", () => {
    expect(limitsReport(fs, false)).toBe([
      "# Usage limits", "",
      "## Claude", "",
      "- Pace: 0k tokens per hour over the last 24 hours.",
      "- no reading yet: scf limits set claude <percent used> <next reset>", "",
      "## Codex", "",
      "- Pace: 0k tokens per hour over the last 24 hours.",
      "- no reading yet: scf limits set codex <percent used> <next reset>", "",
      "Slowing down is off (`scf limits auto on`): this is a forecast only.", "",
    ].join("\n"));
  });

  it("adds a Copilot section only when its steps ran", () => {
    const text = limitsReport(fs, false, undefined, 2);
    expect(text).toContain("## GitHub Copilot");
    expect(text).toContain("its 2 steps of the last 24 hours are not in these forecasts");
    expect(limitsReport(fs, false, undefined, 1)).toContain("its 1 step of the last 24 hours is not");
    expect(limitsReport(fs, false, undefined, 0)).not.toContain("Copilot");
  });

  it("counts Copilot steps inside the window only, and leaves the forecasts alone", () => {
    const runs = [step(2, "copilot:github"), step(3, "copilot:github:gpt-5"), step(30, "copilot:github"), step(1, "claude:anthropic:x")];
    expect(copilotSteps(runs, NOW.getTime() - 86_400_000, NOW.getTime())).toBe(2);
    expect(forecast(runs, "claude", undefined, NOW, 6)).toEqual(forecast([step(1, "claude:anthropic:x")], "claude", undefined, NOW, 6));
  });

  it("refuses `limits set copilot` with a reason and writes nothing", () => {
    const said: string[] = [];
    expect(() => limitsSet(["copilot", "40", "2026-10-14"], (l) => said.push(l), NOW)).toThrow(/reports no token counts/);
    expect(said).toEqual([]);
    expect(() => limitsSet(["claude", "40", "2026-10-12T11:00"], (l) => said.push(l), NOW)).toThrow(/usage:/);
  });
});
