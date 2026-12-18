import { renameSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { configDefaults, defineConfig, type TestProjectInlineConfiguration } from "vitest/config";
import { JsonReporter, JUnitReporter, type Reporter, type Vitest } from "vitest/node";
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

// The readers of the Foundry (tools/baseline-tests, test-summary, failed-first, test-lanes) look for junit*.xml files
// in the work folder, so the JUnit report goes there. The folder is ignored by git (.gitignore).
export const JUNIT_FILE = ".test-reports/junit.xml";

// The JUnit reporter writes as the run goes, so it writes here; the file is renamed to JUNIT_FILE only when the run is
// complete. Its name matches no reader, so a run killed halfway leaves no partial report for them.
const JUNIT_TEMP = ".test-reports/.junit.tmp";

// The JUnit reporter reads more of vitest's context than the JSON one (config, formatError, getProjectByName): the
// real context, but its logger prints nothing.
function quietContext(ctx: Vitest): Vitest {
  const forward = (target: object, key: string | symbol): unknown => {
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const logger = new Proxy(ctx.logger, {
    get: (target, key) => (key === "log" ? () => {} : forward(target, key)),
  });
  return new Proxy(ctx, {
    get: (target, key) => (key === "logger" ? logger : forward(target, key)),
  });
}

function isClosable(value: unknown): value is { close(): Promise<void> } {
  return typeof value === "object" && value !== null && "close" in value && typeof value.close === "function";
}

// Vitest's JUnit reporter, quiet like QuietJsonReporter: no "JUNIT report written" line, and a report that cannot be
// written does not fail the run. A report that fails halfway is removed, so a reader never sees half an XML file.
export class QuietJunitReporter extends JUnitReporter {
  private root = "";

  override async onInit(ctx: Vitest): Promise<void> {
    try {
      this.root = ctx.config.root;
      await super.onInit(quietContext(ctx));
    } catch {
      // The report is an extra; the tests decide the result.
    }
  }

  override async onTestRunEnd(...args: Parameters<JUnitReporter["onTestRunEnd"]>): Promise<void> {
    try {
      await super.onTestRunEnd(...args);
      // The reporter has closed the temporary file: publish it in one step.
      renameSync(resolve(this.root, JUNIT_TEMP), resolve(this.root, JUNIT_FILE));
    } catch {
      try {
        // The reporter closes its file only when the run ends: a failed run would leave the handle open.
        const handle: unknown = Reflect.get(this, "fileFd");
        if (isClosable(handle)) await handle.close();
      } catch {
        // The handle is closed by the garbage collector at worst.
      }
      try {
        rmSync(resolve(this.root, JUNIT_TEMP), { force: true });
        rmSync(resolve(this.root, JUNIT_FILE), { force: true });
      } catch {
        // Nothing more can be done.
      }
    }
  }
}

// A Foundry test step sets FACTORY_TEST_REPORT_DIR to its run folder: the JSON report with the time of each test
// file goes there, next to the usual reporters. The JUnit report goes to the work folder (JUNIT_FILE). Without it
// nothing changes.
export function reportOptions(env: NodeJS.ProcessEnv = process.env): { reporters?: (string | Reporter)[] } {
  const dir = env.FACTORY_TEST_REPORT_DIR;
  if (!dir) return {};
  // configDefaults.reporters is what runs without this setting (it differs under an agent and in GitHub Actions).
  return { reporters: [...(configDefaults.reporters as string[]), new QuietJsonReporter({ outputFile: join(dir, "test-report.json") }), new QuietJunitReporter({ outputFile: JUNIT_TEMP, includeConsoleOutput: false })] };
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
