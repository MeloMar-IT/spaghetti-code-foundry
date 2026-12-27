import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BATCH_ROLLBACK_GITFLOW_DIGEST, upgradeGitflowSteps } from "../src/engine/gitflow-upgrade.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";

// A run saved before the batch rollback was checked (#1910) has a merge_develop that ignores exit 3 of `plan`. On resume it gets the current steps.
const current = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
// The scripts of the shipped develop steps before #1910 (from git HEAD of that change).
const before: { develop: string[] } = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-batch-rollback.json"), "utf8"));

const shell = (f: Flow, id: string): ShellStep => {
  const s = f.steps.find((x) => x.id === id);
  if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
  return s;
};

describe("a run saved before the batch rollback check", () => {
  it("the fingerprint is the one of the shipped develop steps before the change", () => {
    expect(createHash("sha256").update(JSON.stringify(before.develop)).digest("hex")).toBe(BATCH_ROLLBACK_GITFLOW_DIGEST);
  });

  it("gets the current develop steps, and the new merge_develop checks the exit status 3 of plan", () => {
    const saved = structuredClone(current);
    ["merge_develop", "test_develop", "push_develop"].forEach((id, i) => {
      shell(saved, id).run = before.develop[i]!;
    });
    expect(shell(saved, "merge_develop").run).not.toContain("own_merge");
    expect(upgradeGitflowSteps(saved)).toBe(true);
    expect(shell(saved, "merge_develop").run).toContain('"$bc" -ne 3');
    expect(shell(saved, "merge_develop")).toEqual(shell(current, "merge_develop"));
    expect(upgradeGitflowSteps(saved)).toBe(false);
  });
});
