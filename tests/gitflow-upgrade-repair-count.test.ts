import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { REPAIR_COUNT_GITFLOW_DIGEST, upgradeGitflowSteps } from "../src/engine/gitflow-upgrade.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";

// A run saved with the 0.16.0 finish_back (counts every failure in back-unresolved) gets the current script on resume (#2028); only `run` changes.
const current = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const before: { steps: string[] } = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-before-repair-count.json"), "utf8"));

const shell = (f: Flow, id: string): ShellStep => {
  const s = f.steps.find((x) => x.id === id);
  if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
  return s;
};

describe("a run saved with the 0.16.0 finish_back", () => {
  it("the fingerprint is the one of the shipped script, which uses back-unresolved", () => {
    expect(createHash("sha256").update(JSON.stringify(before.steps)).digest("hex")).toBe(REPAIR_COUNT_GITFLOW_DIGEST);
    expect(before.steps[0]).toContain("back-unresolved");
  });

  it("gets the current script and keeps every other field", () => {
    const saved = structuredClone(current);
    const fb = shell(saved, "finish_back");
    fb.run = before.steps[0]!;
    fb.on_success = "custom_validation";
    fb.pass_if = "^OK";
    fb.routes = [...(fb.routes ?? []), { if: "^EXTRA", goto: "fail" }];
    const kept = { on_success: fb.on_success, pass_if: fb.pass_if, on_failure: fb.on_failure, routes: structuredClone(fb.routes) };
    expect(upgradeGitflowSteps(saved)).toBe(true);
    const after = shell(saved, "finish_back");
    expect(after.run).toBe(shell(current, "finish_back").run);
    expect(after.run).not.toContain("back-unresolved");
    expect({ on_success: after.on_success, pass_if: after.pass_if, on_failure: after.on_failure, routes: after.routes }).toEqual(kept);
    expect(upgradeGitflowSteps(saved)).toBe(false);
  });

  it("leaves a changed copy of the script as it is", () => {
    const saved = structuredClone(current);
    const fb = shell(saved, "finish_back");
    fb.run = `${before.steps[0]}\n# mine`;
    expect(upgradeGitflowSteps(saved)).toBe(false);
    expect(shell(saved, "finish_back").run).toBe(`${before.steps[0]}\n# mine`);
  });

  it("does not change the current flow", () => {
    expect(upgradeGitflowSteps(structuredClone(current))).toBe(false);
  });
});
