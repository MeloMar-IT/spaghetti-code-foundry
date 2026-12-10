import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeRun, readTestRuns } from "../src/self-tests.js";

// The git calls are replaced by in-process fakes: no repository, no child process.
vi.mock("../src/self-update-state.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  headOf: async () => "a".repeat(40),
  isClean: async () => true,
}));

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "self-tests-observe-"));
  mkdirSync(join(dir, "data", "test-slots"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("observeRun with coloured vitest output", () => {
  it("keeps the file times of a coloured run", async () => {
    const output = ` ✓  main  ${A} (4 tests) 12ms\n ✓  main  ${B} (3 tests) 1500ms\n\n Test Files  2 passed (2)\n`;
    const ran: string[] = [];
    await observeRun({
      watched: { slotsDir: join(dir, "data", "test-slots"), cmd: "npm test" }, cwd: join(dir, "repo"), output, ms: 1234, code: 0, diagnose: true,
      stopped: () => false, run: async (f) => (ran.push(f), { ok: true }),
    });
    const runs = readTestRuns(join(dir, "data"));
    expect(ran).toEqual([]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.slowest).toEqual([{ file: B, ms: 1500 }, { file: A, ms: 12 }]);
  });
});
