import { describe, expect, it } from "vitest";
import { githubHelperStep, githubTestsBefore, type Engine, type Scope } from "../src/engine/execute.js";
import { loadFlow } from "../src/flow/load.js";
import type { Step } from "../src/flow/schema.js";
// @ts-expect-error a tool without types
import { BUDGET_SEC, CLEANUP_SEC, HELPER_LIFE_SEC } from "../tools/github-ci.mjs";

// Before a test step with github_tests, the engine asks GitHub through a trusted helper step, only when that step can sign in.
// Without a sign-in (and for github_tests: no, or a quick test command) nothing is asked, nothing fails, and the tests run here.
const step = (github_tests: boolean | "unless_quick") => ({ id: "run_tests", type: "shell", run: "true", github_tests }) as Step;
const scope = (vars: Record<string, string>) => ({ depth: 0, flow: { name: "issue-gitflow" }, ctx: { vars }, visits: {}, prefix: "" }) as unknown as Scope;
const engine = () => {
  const lines: string[] = [];
  return { e: { log: (l: string) => lines.push(l), summary: { owner: undefined, source: "watcher", runDir: "/x" }, accessFailed: false } as unknown as Engine, lines };
};

describe("githubHelperStep", () => {
  it.each([
    ["release-daily", "verify", true],
    ["issue-gitflow", "baseline_tests", false],
  ])("%s %s: --handoff is %s", (flow, id, handoff) => {
    const s = loadFlow(flow, process.cwd()).flow.steps.find((x) => x.id === id)!;
    const helper = githubHelperStep(s);
    expect(helper).toMatchObject({ id: `${id}__github`, repo_access: true });
    expect(helper.type === "shell" && helper.run.endsWith(" --handoff")).toBe(handoff);
  });

  it("waits for the whole budget of the tool and its clean-up, and ends inside the life of the App token", () => {
    const timeout = githubHelperStep(step(true)).timeout_sec as number;
    expect(timeout).toBeGreaterThanOrEqual(BUDGET_SEC + CLEANUP_SEC + 120);
    expect(timeout).toBeLessThan(3600);
    // the engine stops the step at this time, so no record older than it belongs to a running helper
    expect(timeout).toBe(HELPER_LIFE_SEC);
  });
});

describe("githubTestsBefore", () => {
  it("does not ask GitHub for a run without a sign-in for the repository, and does not fail the run", async () => {
    const { e, lines } = engine();
    await githubTestsBefore(step(true), scope({ github_repo: "acme/app" }), e, "/x/001-run_tests.log");
    expect(lines.join("\n")).toContain("no sign-in for the repository");
    expect(e.accessFailed).toBe(false);
  });

  it.each([
    ["github_tests: no", step(true), { github_repo: "acme/app", github_tests: "no" }],
    ["no repository", step(true), {}],
    ["a quick test command", step("unless_quick"), { github_repo: "acme/app", quick_test_cmd: "auto" }],
  ])("asks nothing for %s", async (_n, s, vars) => {
    const { e, lines } = engine();
    await githubTestsBefore(s, scope(vars), e, "/x/001-run_tests.log");
    expect(lines).toEqual([]);
  });

  it("asks (and finds no sign-in here) for unless_quick when no quick command is set", async () => {
    const { e, lines } = engine();
    await githubTestsBefore(step("unless_quick"), scope({ github_repo: "acme/app", quick_test_cmd: "off" }), e, "/x/001-run_tests.log");
    expect(lines.join("\n")).toContain("no sign-in");
  });
});
