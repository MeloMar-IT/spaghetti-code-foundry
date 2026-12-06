import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

// tests/large/ holds the slow end-to-end tests. `npm test` does not run them; `npm run test:large` does.
describe("large lane", () => {
  it("runs in the large lane with the shared setup", ({ task }) => {
    expect(task.file.projectName).toBe("large");
    // Set by tests/setup.ts, a root setup file.
    expect(process.env.FACTORY_HOME?.startsWith(tmpdir())).toBe(true);
  });
});
