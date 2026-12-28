import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyFailure, failureSummary, SCAN_STOP_WHY } from "../src/failure.js";
import { parseFlow } from "../src/flow/load.js";
import { testValuesRepair } from "../src/monitor/repair-log.js";
import { fit } from "../src/notify.js";
import { nextStep } from "../src/next-step.js";
import { needsUser } from "../src/your-turn.js";

// Unit tests: the digest entry, the stop sentence and the prompt rule. No git, no child process.

const record = (type: "shell" | "claude", id = "push_feature") => ({ id, type, visit: 1, ok: false, output: "PUSH_SCAN_STOP: the secret scan blocked the push", error: "exit 1", startedAt: "2026-12-01T10:00:00Z", durationMs: 1, logFile: "x" });
const run = (type: "shell" | "claude" = "shell") => ({ runId: "r1", flow: "issue-gitflow", status: "failed" as const, reason: 'step "push_feature" failed: exit 1', history: [record(type)], vars: {} });

describe("the stop of a blocked push", () => {
  it.each([false, true])("has the fixed sentence (for a user: %s), and a model's note does not replace it", (forUser) => {
    for (const kind of ["code", "environment"] as const) {
      const r = { ...run(), failureNote: { kind, why: "something else" } } as never;
      expect(classifyFailure(r)).toMatchObject({ cause: "code", scanStop: true });
      expect(failureSummary(r, { forUser })).toMatchObject({ why: `${SCAN_STOP_WHY}.`, scanStop: true });
    }
    const failure = failureSummary(run() as never, { forUser });
    const next = nextStep("failed", { runId: "r1" }, { reason: run().reason, cause: "code", failure, forUser });
    expect(next.text).toContain(SCAN_STOP_WHY);
  });

  it("is a Your-turn item for the owner, and its notice names the secret scan without a value", () => {
    const summary = failureSummary(run() as never, { forUser: false });
    const next = nextStep("failed", { runId: "r1", issue: 1 }, { reason: run().reason, cause: "code", failure: summary });
    expect(needsUser(next)).toBe(true);
    const text = fit("#1 Some work", next);
    expect(text).toContain("secret scan");
    expect(text).not.toContain("hooks.slack");
  });

  it("is not taken from an agent that quotes the line, or from another step", () => {
    expect(classifyFailure(run("claude") as never).scanStop).toBeUndefined();
    expect(classifyFailure({ ...run(), history: [record("shell", "run_tests")] } as never).scanStop).toBeUndefined();
  });
});

describe("testValuesRepair", () => {
  it("makes done, failed or nothing from the state file", () => {
    const runDir = mkdtempSync(join(tmpdir(), "test-values-"));
    try {
      const base = { stepId: "push_feature", ok: true, output: "", history: [], runDir, runId: "r1", vars: { issue: "7", github_repo: "acme/app" } };
      expect(testValuesRepair(base)).toBeUndefined();
      writeFileSync(join(runDir, "push-scan-fix.json"), "{broken");
      expect(testValuesRepair(base)).toBeUndefined();
      writeFileSync(join(runDir, "push-scan-fix.json"), JSON.stringify({ values: 2, files: 1 }));
      expect(testValuesRepair(base)).toMatchObject({ repair: "test-values-faked", result: "done", where: "acme/app", what: "fake values put in 1 test file(s) of #7 after the push scan blocked it (2 value(s))" });
      const stop = "PUSH_SCAN_STOP: again";
      expect(testValuesRepair({ ...base, ok: false, output: stop })).toMatchObject({ result: "failed" });
      // the rewrite is done, the push after it failed for another reason: still one done line
      expect(testValuesRepair({ ...base, ok: false, output: "network" })).toMatchObject({ result: "done" });
      rmSync(join(runDir, "push-scan-fix.json"));
      expect(testValuesRepair({ ...base, ok: false, output: "network" })).toBeUndefined();
      expect(testValuesRepair({ ...base, stepId: "push_develop" })).toBeUndefined();
      expect(testValuesRepair({ ...base, history: [{ id: "push_feature", ok: false, output: stop }] })).toBeUndefined();
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("the fixture rule", () => {
  const RULE = /never uses values shaped like secrets/;
  const prompt = (file: string, id: string) => String((parseFlow(readFileSync(resolve(file), "utf8")).steps.find((s) => s.id === id) as { prompt?: string }).prompt);

  it.each(["implement", "fix_guard", "fix_findings", "fix_fixed_tests", "fix_develop", "fix_develop_extra", "fix_back"])("is in the %s prompt", (id) => {
    expect(prompt("flows/issue-gitflow.yaml", id)).toMatch(RULE);
  });

  // issue-gitflow has one fix step (#1755); the daily flow keeps the loops of the checks
  it.each(["fix_tests", "address_review_1", "address_review_2"])("is in the %s prompt of issue-code-daily", (id) => {
    expect(prompt("flows/issue-code-daily.yaml", id)).toMatch(RULE);
  });

  it.each(["code", "write-tests", "run-tests"])("is in the block %s", (name) => {
    expect(readFileSync(resolve(`blocks/${name}.yaml`), "utf8").replace(/\s+/g, " ")).toMatch(RULE);
  });
});
