import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { makeRedactor } from "../src/credentials/redact.js";
import type { Names } from "../src/monitor/clean.js";
import { evidenceLines } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Reporter } from "../src/monitor/report.js";
import { SELF_TEST_DETECTORS } from "../src/monitor/self-test-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { markLoadSensitive, recordTestRun, type RunRecord } from "../src/self-tests.js";
import { fakeGithub } from "./helpers/fake-github.js";

// Ordinary monitor checks turn a slow run and a load-sensitive test into one bug story each, with the fake gh.
const T0 = new Date(2026, 9, 1, 12, 0, 0);
const NAMES: Names = { target: "acme/app", users: ["Jane Doe"], emails: ["jane@acme.example"], repos: [], watchers: [], complete: true };
const A = "tests/a.test.ts";

describe("the stories about the Foundry's own tests", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let savedHome: string | undefined;
  let home: string;
  let clock: number;
  beforeEach(() => {
    gh = fakeGithub();
    savedHome = process.env.FACTORY_HOME;
    home = join(gh.tmp, "home");
    process.env.FACTORY_HOME = home;
    clock = 0;
  });
  afterEach(() => {
    process.env.FACTORY_HOME = savedHome;
    gh.restore();
  });

  const at = (min: number) => new Date(T0.getTime() + min * 60_000);
  const monitor = () => {
    const reporter = new Reporter({
      config: () => ConfigSchema.parse({ monitor: { report_to: "acme/app", report_limits: { per_day: 10, per_check: 3 } } }).monitor,
      buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), guard: () => ({ go: true }), mutes: () => [], record: () => {}, rateLimit: () => undefined, log: () => {},
      clean: { redactor: () => makeRedactor([]), scan: async (t: string) => t },
    });
    return new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({}) }), watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor,
      log: () => {}, file: join(gh.tmp, "monitor-findings.json"), now: () => at(clock), reporter, detectors: SELF_TEST_DETECTORS, guard: {},
    });
  };
  const check = async (m: Monitor) => {
    clock += 6;
    await m.tick();
  };
  const run = (minute: number, minutes: number, over: Partial<RunRecord> = {}) =>
    recordTestRun(home, { at: at(minute).toISOString(), commit: "a".repeat(40), cmd: "npm test", ms: minutes * 60_000, ok: true, slowest: [{ file: "tests/slow.test.ts", ms: 421_000 }, { file: A, ms: 9000 }], ...over });

  it("makes one story for a slow run, also when a normal run follows at once", async () => {
    for (let i = 0; i < 6; i++) run(-100 + i, 10);
    run(-2, 25);
    run(-1, 10);
    const m = monitor();
    await check(m);
    expect(gh.createdBodies()).toHaveLength(0);
    for (let i = 0; i < 4; i++) await check(m);
    expect(gh.createdBodies()).toHaveLength(1);
    const { body } = gh.createdBodies()[0]!;
    expect(body).toContain("tests/slow.test.ts (421 s)");
    expect(body).toContain(`${A} (9 s)`);
    expect(body).toContain("minutes: 25");
    expect(body).toContain("median minutes: 10");
    expect(body).toContain("Commit: `aaaaaaa`");
  });

  it("makes one story per load-sensitive file, with the test name and without private text", async () => {
    const mark = (minute: number) =>
      markLoadSensitive(home, { file: A, tests: [`${A} > adds numbers`, `${A} > jane@acme.example sees /Users/jane/x`], lines: ["AssertionError: expected 1"], commit: "b".repeat(40), at: at(minute).toISOString() });
    mark(0);
    const m = monitor();
    for (let i = 0; i < 3; i++) await check(m);
    mark(clock);
    for (let i = 0; i < 3; i++) await check(m);
    expect(gh.createdBodies()).toHaveLength(1);
    const { body } = gh.createdBodies()[0]!;
    expect(body).toContain(`${A} > adds numbers`);
    for (const bad of ["jane", "acme.example", "/Users"]) expect(body).not.toContain(bad);
  });

  it("makes no finding at twice the median, with too few runs, or for an old mark", () => {
    const [slow, load] = SELF_TEST_DETECTORS;
    const record = (minute: number, minutes: number): RunRecord => ({ at: at(minute).toISOString(), commit: "", cmd: "npm test", ms: minutes * 60_000, ok: true, slowest: [] });
    const runs = (n: number, last: number) => [...Array.from({ length: n }, (_, i) => record(i - 100, 10)), record(-1, last)];
    const input = (selfTests: unknown, now = T0) => ({ now, selfTests }) as never;
    expect(slow!.run(input({ runs: runs(5, 20), marks: [] }))).toEqual([]);
    expect(slow!.run(input({ runs: runs(4, 25), marks: [] }))).toEqual([]);
    expect(slow!.run(input({ runs: runs(5, 25), marks: [] }))).toMatchObject([{ fingerprint: "test-suite-slow|foundry", severity: "major" }]);
    const marks = [{ file: A, tests: [], lines: [], commit: "", first: T0.toISOString(), last: T0.toISOString(), times: 1 }];
    expect(load!.run(input({ runs: [], marks }))).toMatchObject([{ fingerprint: `load-sensitive-test|${A}`, severity: "major", evidence: { tests: [A] } }]);
    expect(load!.run(input({ runs: [], marks }, new Date(T0.getTime() + 8 * 86_400_000)))).toEqual([]);
  });

  it("shows the slow files to the admin", () => {
    expect(evidenceLines({ slowest: [{ file: A, seconds: 9 }] })).toEqual([`Slowest test files: ${A} (9 s)`]);
  });
});
