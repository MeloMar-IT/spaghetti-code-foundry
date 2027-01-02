import { afterEach, describe, expect, it, vi } from "vitest";
import { workSourceContract } from "../src/index.js";
import { githubWorkSource } from "../src/work-sources/github.js";
import { fakeGhState, type FakeGh } from "./helpers/fake-gh-state.js";

// The published contract suite against the real GitHub source. Only the transport is faked: ghTimed is the one place where the
// code starts gh, and here it answers from an in-memory state that keeps labels, comments and their ids, so every round trip runs.
// Process wiring (the real gh, its arguments and exit codes) stays covered by tests/work-source-github.test.ts.
let current: FakeGh | undefined;
vi.mock("../src/gh-timed.js", async (orig) => ({
  ...(await orig()),
  ghTimed: async (_bin: string, args: string[], _env: NodeJS.ProcessEnv, _timeoutMs: number, input?: string) => {
    if (!current) throw new Error("the test has not made a subject");
    return current.run(args, input);
  },
}));

const R = "acme/app";
afterEach(() => {
  current = undefined;
});

// The name is changed because "github" is reserved for the built-in source; the functions are closures, so the copy works the same.
const subject = () => {
  current = fakeGhState(R, {
    issues: [
      { number: 1, title: "Do it", body: "text", state: "OPEN", labels: ["ready"], createdAt: "2026-01-01T00:00:00Z" },
      { number: 2, title: "Done already", body: "", state: "CLOSED", labels: [], createdAt: "2026-01-01T00:00:00Z" },
    ],
    comments: { 1: [{ author: "bob", body: "hi", createdAt: "2026-01-02T00:00:00Z", viewer: false }] },
  });
  return { source: { ...githubWorkSource(R), name: "github-contract" }, open: { id: 1, status: "ready" }, missing: 99, closed: 2 };
};

describe("githubWorkSource keeps the work source contract", () => {
  const cases = workSourceContract(subject, { timeoutMs: 20_000 });
  it("has all sixteen cases", () => {
    expect(cases).toHaveLength(16);
  });
  for (const c of cases) {
    it(`github: ${c.name}`, async () => {
      await expect(c.run()).resolves.toBeUndefined();
    });
  }
});
