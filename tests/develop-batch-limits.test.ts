import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error a tool without types
import { counts, held, MAX_TESTS, redLimit, tooLong } from "../tools/develop-batch.mjs";

// The limits of the batch search (#1864), as plain functions with a fake clock: no git, no shell, no process.
const MIN = 60_000;
const T0 = 1_000_000_000_000;

afterEach(() => {
  delete process.env.FACTORY_BATCH_RED_LIMIT_SEC;
  delete process.env.FACTORY_BATCH_DEADLINE_SEC;
});

describe("batch search: the limits", () => {
  it("stops 30 min after the first red result, and not before", () => {
    const s = { id: "r1", started: T0, redAt: T0 + 10 * MIN, tests: 2 };
    expect(tooLong(s, T0 + 39 * MIN)).toBe("");
    expect(tooLong(s, T0 + 41 * MIN + 1)).toContain("more than 30 min after the first red test run");
  });

  it("with no red result, only the deadline and the run count stop it", () => {
    const s = { id: "r1", started: T0, tests: 1 };
    expect(tooLong(s, T0 + 120 * MIN)).toBe("");
    expect(tooLong(s, T0 + 4 * 60 * MIN + 1)).toBe("the batch took too long");
  });

  it("FACTORY_BATCH_RED_LIMIT_SEC and FACTORY_BATCH_DEADLINE_SEC change the limits; a bad value keeps the default", () => {
    process.env.FACTORY_BATCH_RED_LIMIT_SEC = "60";
    expect(redLimit()).toBe(60_000);
    expect(tooLong({ started: T0, redAt: T0 }, T0 + 61_000)).toContain("more than 1 min");
    process.env.FACTORY_BATCH_RED_LIMIT_SEC = "soon";
    expect(redLimit()).toBe(30 * MIN);
    process.env.FACTORY_BATCH_DEADLINE_SEC = "600";
    expect(tooLong({ started: T0 }, T0 + 11 * MIN)).toBe("the batch took too long");
  });

  it(`stops at ${MAX_TESTS} test runs, and a state without a count is not stopped`, () => {
    expect(MAX_TESTS).toBe(12);
    expect(tooLong({ started: T0, tests: MAX_TESTS }, T0)).toBe(`the search needed ${MAX_TESTS} test runs`);
    expect(tooLong({ started: T0 }, T0)).toBe("");
  });
});

describe("batch search: the held line", () => {
  it("a state saved by an older version has no counts: the line says zero", () => {
    expect(counts({ id: "r1" })).toMatchObject({ tests: 0, runs: { github: 0, here: 0, reused: 0 } });
    expect(held({ id: "r1", started: T0 }, T0 + 5 * MIN)).toBe(
      "batch r1: develop held for 5 min by the batch search, 0 test runs (0 on GitHub, 0 on this computer)",
    );
  });

  it("counts the runs on GitHub, on this computer and the reused answers", () => {
    const s = { id: "r2", started: T0, runs: { github: 2, here: 1, reused: 1 }, tests: 3 };
    expect(held(s, T0 + 3 * MIN)).toBe(
      "batch r2: develop held for 3 min by the batch search, 3 test runs (2 on GitHub, 1 on this computer, 1 answer reused)",
    );
  });
});
