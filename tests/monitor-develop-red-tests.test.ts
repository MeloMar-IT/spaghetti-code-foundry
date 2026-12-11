import { describe, expect, it } from "vitest";
import type { StepRecord } from "../src/engine/state.js";
import { failingTestKey, redVisitKeys, storiesAlike, summaryTestKeys, type StoryTests } from "../src/monitor/develop-red-tests.js";

const header = (from = "the test log", n = 1) => `| The failing tests (from ${from}), ${n} in all:`;
const keys = (output: string) => [...(summaryTestKeys(output) ?? [])];

describe("failingTestKey", () => {
  it.each([
    ["tests/a.test.ts > merge > needs the fix: AssertionError: x", "tests/a.test.ts"],
    ["tests/seams.test.ts > audit line fails > createUserWithLink: the account exists", "tests/seams.test.ts"],
    ["src/x.spec.js: boom", "src/x.spec.js"],
    ["tests/a.test.ts.first case: boom", "tests/a.test.ts"],
    ["tests/a.test.ts.merge > second case: boom", "tests/a.test.ts"],
    ["tests/test_a.py::test_one: assert 1 == 2", "tests/test_a.py"],
    ["a.B.c: boom RETEST", "a.B.c"],
    ["TestThing", "TestThing"],
    ["   ", undefined],
  ])("reads %s", (item, key) => {
    expect(failingTestKey(item)).toBe(key);
  });
});

describe("summaryTestKeys", () => {
  it("reads the list of the test log and of the JUnit reports, one key per file", () => {
    expect(keys(`${header()}\n|   - a.test.ts > one: AssertionError: expected fixed\n`)).toEqual(["a.test.ts"]);
    expect(keys(`${header("the JUnit reports", 2)}\r\n|   - a.test.ts.one: x\r\n|   - a.test.ts.two: y\r\n`)).toEqual(["a.test.ts"]);
  });

  it("stops at the end of the list", () => {
    expect(keys(`${header()}\n|   - a.test.ts > one: x\ngave up develop: later\n|   - b.test.ts > two: x\nfix attempt 1 of 2\n`)).toEqual(["a.test.ts"]);
  });

  it.each([
    "| No failing test could be named from the JUnit reports or the test log. The last 60 lines of the test log:",
    `| The tests did not finish (the step ran out of time or was stopped). The end of the test log:\n${header()}\n|   - a.test.ts > t`,
    `${header("the test log", 23)}\n|   - a.test.ts > one: x\n|   … and 3 more\n`,
    `${header()}\ngave up develop\n`,
    `${header("the test log", 2)}\n|   - a.test.ts > one: x\n`,
    "RETEST",
    "",
    "| x".repeat(40_000),
  ])("does not know the failing tests of %#", (output) => {
    expect(summaryTestKeys(output)).toBeUndefined();
  });
});

describe("redVisitKeys", () => {
  const rec = (id: string, over: Partial<StepRecord> = {}) => ({ id, output: `${header()}\n|   - a.test.ts > t\n`, ...over }) as StepRecord;

  it("reads only the red_develop record right after the visit", () => {
    expect([...(redVisitKeys([rec("test_develop"), rec("red_develop")], 0) ?? [])]).toEqual(["a.test.ts"]);
    expect(redVisitKeys([rec("test_develop"), rec("merge_develop"), rec("red_develop")], 0)).toBeUndefined();
    expect(redVisitKeys([rec("test_develop"), rec("red_develop", { parent: "sub" })], 0)).toBeUndefined();
    expect(redVisitKeys([rec("test_develop")], 0)).toBeUndefined();
  });
});

describe("storiesAlike", () => {
  const known = (...k: string[]): StoryTests => ({ unknown: false, keys: new Set(k) });
  const unknown: StoryTests = { unknown: true, keys: new Set() };

  it.each([
    [[], 0],
    [[known("x"), known("y")], 1],
    [[known("x"), known("x", "y")], 2],
    [[unknown, known("y")], 2],
    [[unknown, unknown], 2],
  ])("counts %#", (stories, count) => {
    expect(storiesAlike(new Map(stories.map((s, i) => [String(i), s])))).toBe(count);
  });
});
