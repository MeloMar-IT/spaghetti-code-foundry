import { describe, it, expect } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";

const FLOWS = ["issue-gitflow", "issue-code-daily"];
const STEPS = ["fix_tests", "fix_tests_1", "fix_tests_2", "address_review_1", "address_review_2"];
const WITHOUT = ["review_1", "review_2", "docs", "implement"];
const HEAD = "Rules for tests (for every test runner):";

const prompt = (flow: string, id: string): string => {
  const step = loadFlow(flow, process.cwd()).flow.steps.find((s) => s.id === id) as ClaudeStep | undefined;
  expect(step?.type, `${flow}: ${id}`).toBe("claude");
  return step!.prompt;
};
/** From the heading to the next blank line. */
const section = (text: string): string => text.slice(text.indexOf(HEAD)).split("\n\n")[0]!;

describe("the testing rules in the fix prompts", () => {
  for (const flow of FLOWS) {
    it(`${flow}: every fix prompt has the section once, and stays small`, () => {
      for (const id of STEPS) {
        const text = prompt(flow, id);
        expect(text.split(HEAD).length, id).toBe(2);
        expect(section(text).length, id).toBeLessThanOrEqual(1200);
        expect(text.length, id).toBeLessThanOrEqual(4000);
      }
    });

    it(`${flow}: the reviewers, docs and implement do not have it`, () => {
      for (const id of WITHOUT) expect(prompt(flow, id), id).not.toContain(HEAD);
    });
  }

  it("is the same text in every step of both flows", () => {
    const all = FLOWS.flatMap((flow) => STEPS.map((id) => section(prompt(flow, id))));
    expect(new Set(all).size).toBe(1);
  });

  it("has all five rules, for several runners, with a fallback that does nothing and says so", () => {
    const text = section(prompt("issue-gitflow", "fix_tests")).replace(/\s+/g, " ");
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
      "vitest", "jest", "pytest", "gradlew", "mvn",
    ]) expect(text).toContain(phrase);
  });

  it("never stops a step: no marker or template text", () => {
    const text = section(prompt("issue-gitflow", "fix_tests"));
    expect(text).not.toMatch(/REFUSED_COMMAND|VERDICT:|STATUS|ERROR|\{\{|^(WRITE|RUN|SAY) /m);
  });
});
