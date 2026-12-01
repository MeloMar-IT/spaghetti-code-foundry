// A suite of its own for tests/keychain-check.test.ts: one case file, with the real setup files and the real check at the end.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: resolve(import.meta.dirname, "../../.."),
  test: {
    include: ["tests/fixtures/keychain-check/run.case.ts"],
    setupFiles: ["tests/setup.ts", "tests/setup-keychain.ts"],
    sequence: { setupFiles: "list" },
    globalSetup: ["tests/global-setup.ts"],
    retry: 0,
  },
});
