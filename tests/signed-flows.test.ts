import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";

// The signing rules of the built-in flows (#1820), read from the generated files. Parse only: no step runs, so this file
// stays fast (the step tests are in gitflow-steps.test.ts).
const FLOWS = ["issue-gitflow", "issue-code-daily", "release-daily", "skill-write"];
const flows = Object.fromEntries(FLOWS.map((name) => [name, parseFlow(readFileSync(resolve(`flows/${name}.yaml`), "utf8"))]));
const gitflow = flows["issue-gitflow"]!;
const shellSteps = FLOWS.flatMap((name) => flows[name]!.steps.flatMap((s) => (s.type === "shell" ? [{ flow: name, step: s }] : [])));
const MAKES_HISTORY = /git commit\b|git merge (?!--abort|-base)|git commit-tree|git tag -a|git rebase (?!--abort)|git pull\b[^\n]*--rebase/;

describe("built-in flows: steps that commit, merge or tag sign", () => {
  it("every step that makes a commit, merge, tag or commit-tree has sign: true, except pretest_merge", () => {
    const missing = shellSteps.filter(({ step }) => MAKES_HISTORY.test(step.run) && step.id !== "pretest_merge" && step.sign !== true).map(({ flow, step }) => `${flow}/${step.id}`);
    expect(missing).toEqual([]);
    const trial = shellSteps.filter(({ step }) => step.id === "pretest_merge");
    expect(trial.length).toBeGreaterThan(0);
    expect(trial.every(({ step }) => step.sign !== true)).toBe(true);
  });

  it("the daily push signs its rebase, aborts a failed one and checks the signatures before it pushes (#1910)", () => {
    const push = flows["issue-code-daily"]!.steps.find((s) => s.id === "push");
    expect(push?.type === "shell" && push.sign === true).toBe(true);
    const run = push?.type === "shell" ? push.run : "";
    expect(run).toContain("git rebase --abort");
    expect(run).toContain("UNSIGNED:");
    expect(run).not.toContain("git pull");
    expect(run.indexOf("UNSIGNED:")).toBeLessThan(run.indexOf("git push"));
  });

  it("no step that signs runs the tests", () => {
    const bad = shellSteps.filter(({ step }) => step.sign === true && /test-slot|test-lanes/.test(step.run)).map(({ flow, step }) => `${flow}/${step.id}`);
    expect(bad).toEqual([]);
  });

  it("every git commit-tree is written with the signing switch", () => {
    const lines = shellSteps.flatMap(({ step }) => step.run.split("\n").filter((l) => l.includes("git commit-tree")));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) expect(l).toContain("git commit-tree ${FACTORY_SIGNING:+-S} ");
  });

  it("sign_rebuild signs, is jump-only, has no repo_access and leads back to test_develop; test_develop routes to it", () => {
    const rebuild = gitflow.steps.find((s) => s.id === "sign_rebuild");
    expect(rebuild?.type === "shell" && rebuild.sign === true && rebuild.jump_only === true && !rebuild.repo_access).toBe(true);
    expect(rebuild?.on_success).toBe("test_develop");
    const test = gitflow.steps.find((s) => s.id === "test_develop");
    const routes = test?.routes ?? [];
    expect(routes.find((r) => r.if.includes("SIGN_REBUILD"))?.goto).toBe("sign_rebuild");
    expect(routes.find((r) => r.if.includes("SIGN_STOP"))?.goto).toBe("fail");
  });

  it("merge_develop and merge_main hold the signature gate", () => {
    for (const id of ["merge_develop", "merge_main"]) {
      const s = gitflow.steps.find((x) => x.id === id);
      expect(s?.type === "shell" && s.run.includes("UNSIGNED:") && s.run.includes("Nothing was merged")).toBe(true);
    }
  });
});
