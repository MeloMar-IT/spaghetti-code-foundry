import { describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import type { OutcomeFacts } from "../src/outcome-facts.js";
import { computeOutcomes, evidenceCompleteness } from "../src/outcomes.js";

const run = (runId: string) => ({ runId, flow: "f", status: "succeeded", startedAt: "2026-01-02T00:00:00Z", finishedAt: "2026-01-02T01:00:00Z", vars: {}, history: [] }) as unknown as RunSummary;
const facts = (stream: boolean, manifest: boolean, incomplete = false) =>
  ({ evidence: { stream, read: true, manifest, incomplete }, models: [], policies: [], policyBadAt: [], approvals: { decided: 0, totalMs: 0 } }) as unknown as OutcomeFacts;

describe("evidenceCompleteness", () => {
  const runs = ["whole", "no-manifest", "incomplete", "no-stream", "unknown"].map(run);
  const known = new Map([["whole", facts(true, true)], ["no-manifest", facts(true, false)], ["incomplete", facts(true, true, true)], ["no-stream", facts(false, false)]]);

  it("counts the runs with an evidence stream, and of those the complete ones", () => {
    expect(evidenceCompleteness(runs, known)).toEqual({ value: 0.3333, complete: 1, counted: 3 });
    expect(evidenceCompleteness([], known)).toEqual({ value: null, complete: 0, counted: 0 });
  });

  it("is the same number as the measure of computeOutcomes", () => {
    const window = { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-01-03T00:00:00Z"), previousFrom: new Date("2025-12-30T00:00:00Z") };
    expect(computeOutcomes(runs, known, window).measures.find((m) => m.id === "evidence_completeness")).toMatchObject({ value: 0.3333, detail: { complete: 1 }, counted: 3, excluded: 2 });
  });
});
