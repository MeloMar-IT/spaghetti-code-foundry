import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("repository hygiene", () => {
  // A tracked .DS_Store is rewritten by macOS, and a checkout with local changes is not updated.
  it("ignores .DS_Store files", () => {
    const lines = readFileSync(new URL("../.gitignore", import.meta.url), "utf8").split("\n");
    expect(lines).toContain(".DS_Store");
  });
});
