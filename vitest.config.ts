import { availableParallelism } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig, type TestProjectInlineConfiguration } from "vitest/config";
import { JsonReporter, type Reporter, type Vitest } from "vitest/node";
import { CappedSequencer } from "./tests/helpers/quick-cap.js";

// Vitest's JSON reporter, but the run looks the same with it: it prints no "JSON report written" line, and a report
// that cannot be written does not fail the run.
export class QuietJsonReporter extends JsonReporter {
  override onInit(ctx: Vitest): void {
    super.onInit({
      get config() { return ctx.config; },
      get snapshot() { return ctx.snapshot; },
      logger: { log: () => {}, warn: (message: string) => ctx.logger.warn(message) },
    } as unknown as Vitest);
  }

  override async onTestRunEnd(...args: Parameters<JsonReporter["onTestRunEnd"]>): Promise<void> {
    try {
      await super.onTestRunEnd(...args);
    } catch {
      // The report is an extra (tools/test-times.mjs reads it); the tests decide the result.
    }
  }
}

// A Foundry test step sets FACTORY_TEST_REPORT_DIR to its run folder: the JSON report with the time of each test
// file goes there, next to the usual reporters. Without it nothing changes.
export function reportOptions(env: NodeJS.ProcessEnv = process.env): { reporters?: (string | Reporter)[] } {
  const dir = env.FACTORY_TEST_REPORT_DIR;
  if (!dir) return {};
  // configDefaults.reporters is what runs without this setting (it differs under an agent and in GitHub Actions).
  return { reporters: [...(configDefaults.reporters as string[]), new QuietJsonReporter({ outputFile: join(dir, "test-report.json") })] };
}

// Slow end-to-end tests: their own lane, outside `npm test`.
export const LARGE_TESTS = "tests/large/**/*.test.ts";

// Uses the real macOS `security` tool on a throw-away keychain: it runs in the large lane only, never in `npm test`.
export const REAL_KEYCHAIN_TEST = "tests/keychain-real.test.ts";

// Every groupOrder must be set and not 0 (vitest runs an order-0 group last when it has one worker). The large lane
// is gated here because `vitest run` without `--project` runs every project that is defined.
export function testProjects(env: NodeJS.ProcessEnv = process.env): TestProjectInlineConfiguration[] {
  const projects: TestProjectInlineConfiguration[] = [
    {
      extends: true,
      test: {
        name: "main",
        include: ["tests/**/*.test.ts"],
        exclude: [...configDefaults.exclude, "tests/index-scale.test.ts", LARGE_TESTS, REAL_KEYCHAIN_TEST],
        sequence: { groupOrder: 1 },
      },
    },
    { extends: true, test: { name: "alone", include: ["tests/index-scale.test.ts"], sequence: { groupOrder: 2 } } },
  ];
  if (env.SCF_TEST_LARGE === "1") {
    projects.push({ extends: true, test: { name: "large", include: [LARGE_TESTS, REAL_KEYCHAIN_TEST], sequence: { groupOrder: 3 }, testTimeout: 600_000 } });
  }
  return projects;
}

export default defineConfig({
  // The browser loads the YAML library from the server (/vendor/yaml); tests use the installed package.
  resolve: { alias: { "/vendor/yaml/index.js": "yaml" } },
  test: {
    ...reportOptions(),
    // tests/index-scale.test.ts measures CPU time: it runs alone, after every other file (#1019). The slow lane is
    // defined only with SCF_TEST_LARGE=1 (`npm run test:large`), so `npm test` and `--changed` runs never see it.
    projects: testProjects(),
    setupFiles: ["tests/setup.ts", "tests/setup-keychain.ts", "tests/setup-data-catalogue.ts"],
    // setup-keychain.ts reads what setup.ts sets. The sequencer caps `--changed` runs (tests/helpers/quick-cap.ts).
    sequence: { setupFiles: "list", sequencer: CappedSequencer },
    // Fails the run when a process the tests started is still alive at the end.
    globalSetup: ["tests/global-setup.ts"],
    // End-to-end flow tests spawn many processes; keep parallelism modest so they stay fast.
    testTimeout: 60_000,
    // Several stories run this suite at the same time on one machine, and some tests depend on timing.
    // A test that fails is tried again (twice) before it counts: one slow moment must not stop every story.
    retry: 2,
    // Setup and cleanup hooks start servers and call the API many times; on a busy machine 10 s is too short.
    hookTimeout: 60_000,
    // Only a few test runs work on one machine at a time (tools/test-slot), so one run may use half the cores.
    maxWorkers: Number(process.env.SCF_TEST_WORKERS) || Math.max(4, Math.floor(availableParallelism() / 2)),
    // `vitest run --changed` (the quick tests inside a story) picks the tests that import a changed file. A change
    // to one of these is read by many tests without being imported, so it runs all of them.
    forceRerunTriggers: ["**/package.json/**", "**/vitest.config.*/**", "**/flows/**", "**/blocks/**", "**/tools/**", "**/scripts/**", "**/tests/fixtures/**", "**/tests/helpers/**", "**/tests/setup.ts", "**/tests/setup-keychain.ts", "**/tests/setup-data-catalogue.ts", "**/tests/data-catalogue-fixtures.ts", "**/tests/global-setup.ts"],
  },
});
