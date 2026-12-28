import { describe, it, expect } from "vitest";
import { render } from "../src/engine/template.js";
import { loadFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";

const FLOWS = ["issue-gitflow", "issue-code-daily"];
// issue-gitflow has one fix step for all findings (#1755); the daily flow keeps the fix of each check
const FIXES = ["fix_tests", "fix_tests_1", "fix_tests_2", "fix_tests_3", "fix_chain", "address_reliability", "address_review_1", "address_review_2"];
const GITFLOW_FIXES = ["fix_tests_3", "fix_chain", "address_reliability", "fix_findings"];
const WRITERS = ["implement", "review_1", "review_2"];
const MERGE_FIXES = ["fix_develop", "fix_develop_extra", "fix_back"];
const stepsOf = (flow: string) => [...(flow === "issue-gitflow" ? GITFLOW_FIXES : FIXES), ...WRITERS, ...(flow === "issue-gitflow" ? MERGE_FIXES : [])];
const HEAD = "Rules for tests (for every test runner):";

const prompt = (flow: string, id: string): string => {
  const step = loadFlow(flow, process.cwd()).flow.steps.find((s) => s.id === id) as ClaudeStep | undefined;
  expect(step?.type, `${flow}: ${id}`).toBe("claude");
  return step!.prompt;
};
/** From the heading to the next blank line. */
const section = (text: string): string => text.slice(text.indexOf(HEAD)).split("\n\n")[0]!;

describe("the testing rules in the prompts", () => {
  for (const flow of FLOWS) {
    it(`${flow}: every prompt that writes, reviews or fixes tests has the section once, and stays small`, () => {
      for (const id of stepsOf(flow)) {
        const text = prompt(flow, id);
        expect(text.split(HEAD).length, id).toBe(2);
        expect(section(text).length, id).toBeLessThanOrEqual(2200);
        // fix_findings holds the whole list's rules next to the testing rules
        expect(text.length, id).toBeLessThanOrEqual(WRITERS.includes(id) || id === "fix_findings" ? 6000 : 4500);
      }
    });

    it(`${flow}: docs does not have it`, () => {
      expect(prompt(flow, "docs")).not.toContain(HEAD);
    });

    it(`${flow}: each review follows its budget step, which never fails the run`, () => {
      const { steps, vars, var_info } = loadFlow(flow, process.cwd()).flow;
      const ids = steps.map((x) => x.id);
      for (const n of [1, 2]) {
        expect(prompt(flow, `review_${n}`)).toContain(`{{steps.test_budget_${n}.output}}`);
        expect(ids[ids.indexOf(`review_${n}`) - 1]).toBe(`test_budget_${n}`);
        const step = steps[ids.indexOf(`test_budget_${n}`)] as { run: string; on_failure?: string };
        expect(step.on_failure).toBe(`review_${n}`);
        expect(step.run.trimEnd().endsWith("exit 0")).toBe(true);
      }
      // the confirm pass of issue-gitflow: the tests, then the budget, then the review (no review_gate any more)
      if (flow === "issue-gitflow") expect(ids[ids.indexOf("test_budget_2") - 1]).toBe("run_tests_1");
      expect(vars).toMatchObject({ test_rules: "yes", test_file_budget_sec: "20", propose_testing_doc: "yes" });
      expect(var_info).toMatchObject({ test_rules: { kind: "yes_no" }, test_file_budget_sec: { kind: "number", min: 0 }, propose_testing_doc: { kind: "yes_no" } });
      expect((steps[ids.indexOf("report")] as { run: string }).run).toContain("testing-note.md");
    });
  }

  it("is the same text in every step of both flows", () => {
    const all = FLOWS.flatMap((flow) => stepsOf(flow).map((id) => section(prompt(flow, id))));
    expect(new Set(all).size).toBe(1);
  });

  it("follows the settings: test_rules off, and a budget of 0", () => {
    const text = section(prompt("issue-gitflow", "implement"));
    const shown = (vars: Record<string, string>) => render(text, { vars });
    expect(shown({ test_rules: "no", test_file_budget_sec: "20" })).toContain("test_rules is `no`: when it is `no`, ignore every rule below except the time budget");
    expect(shown({ test_rules: "yes", test_file_budget_sec: "0" })).toContain("test_file_budget_sec: `0` seconds; `0` means no budget, ignore this rule");
  });

  it("has all the rules, for several runners, with a fallback that does nothing and says so", () => {
    const text = section(prompt("issue-gitflow", "fix_findings")).replace(/\s+/g, " ");
    for (const phrase of [
      "Before you raise a timeout, run the failing test file alone",
      "If it passes alone, it is load, not code: say so and don't change the timeout.",
      "If you cannot run one file alone, skip this check, say why, don't raise the timeout, and go on with the fix.",
      "in-process fake",
      "real Keychain, home folder or user settings",
      "temporary home folder and fakes",
      "afterEach",
      "afterAll",
      "also when it fails",
      "generous limit or a fake clock",
      "small unit tests", "end-to-end tests few", "fake clock", "once per file", "docs/TESTING.md", "test-budget:", "test_file_budget_sec",
      "vitest", "jest", "pytest", "gradlew", "mvn",
    ]) expect(text).toContain(phrase);
  });

  it("never stops a step: no marker or other template text", () => {
    const text = section(prompt("issue-gitflow", "fix_findings")).replace(/\{\{vars\.(test_rules|test_file_budget_sec)\}\}/g, "");
    expect(text).not.toMatch(/REFUSED_COMMAND|VERDICT:|STATUS|ERROR|\{\{|^(WRITE|RUN|SAY) /m);
  });
});
