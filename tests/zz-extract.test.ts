import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// leftover of the fixture extraction (#2028): delete this file and tests/zz-digest.txt
it("the saved digest file holds a sha256", () => {
  expect(readFileSync(resolve("tests/zz-digest.txt"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
});
