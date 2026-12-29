import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { buildHistory } from "../src/estimate.js";
import { parseFlow } from "../src/flow/load.js";
import { WORK_DETECTORS } from "../src/monitor/work-detectors.js";

// The generated budget step, run by the engine with a fake `vitest`: test-budget.mjs → test-slot → the saved step
// record → the monitor's slow-step check.
const MIN = 60_000;
const gitflow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = String((gitflow.steps.find((s) => s.id === "test_budget_1") as { run?: string }).run);
const FAKE_VITEST = `#!/bin/sh
echo "{\\"testResults\\":[{\\"name\\":\\"$PWD/$2\\",\\"startTime\\":1000,\\"endTime\\":31000,\\"assertionResults\\":[]}]}" > "$FACTORY_TEST_REPORT_DIR/test-report.json"
`;

describe("the time budget step from test-slot to the slow-step verdict (#1660)", () => {
  let tmp: string, work: string;
  let one: RunSummary, five: RunSummary, cut: RunSummary;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });

  /** Runs the budget step over `files` new test files and returns the run as the engine saved it. */
  const budget = async (files: number, before = "", seconds = "60"): Promise<RunSummary> => {
    mkdirSync(join(work, "tests"), { recursive: true });
    for (let i = 0; i < files; i++) writeFileSync(join(work, "tests", `f${i}.test.ts`), "a\n");
    const flow = parseFlow(`name: t\nworkspace: inplace\nsteps:\n  - { id: test_budget_1, type: shell, run: ${JSON.stringify(before + script)} }\n`);
    const s = await runFlow(flow, {
      task: "t", repo: work, runsDir: join(tmp, "engine-runs"), config: ConfigSchema.parse({ protected_branches: [] }),
      vars: { github_repo: "acme/app", develop_branch: "develop", test_cmd: "vitest run", test_slots: "0", test_file_budget_sec: seconds, propose_testing_doc: "no" },
      signal: AbortSignal.timeout(20_000),
    });
    git("clean", "-qfd");
    const saved = loadRun(join(tmp, "engine-runs"), s.runId);
    if (!saved) throw new Error(`run ${s.runId} was not saved`);
    return saved;
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "test-budget-chain-"));
    work = join(tmp, "work");
    const bin = join(tmp, "bin");
    for (const d of [work, bin]) mkdirSync(d);
    writeFileSync(join(bin, "vitest"), FAKE_VITEST, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    vi.stubEnv("HOME", tmp);
    // Inside a test-slot nothing is recorded, and this suite may run in one.
    vi.stubEnv("FACTORY_IN_TEST_SLOT", undefined);
    vi.stubEnv("FACTORY_TEST_SLOT_KIND", undefined);
    writeFileSync(join(work, "a.txt"), "a\n");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("add", ".");
    git("commit", "-qm", "start");
    one = await budget(1);
    five = await budget(5);
    cut = await budget(2, ': > "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs.pending"; ');
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  const records = (r: RunSummary) => r.history.map((h) => [h.id, h.ok, h.testRuns, h.testRunsMissing]);
  // The saved run again with a stretched clock: only the run id, duration and start differ from what the engine wrote.
  const copies = (r: RunSummary, count: number, minutes: number, endedMinAgo: number): RunSummary[] =>
    Array.from({ length: count }, (_, i) => ({
      ...r,
      runId: `${r.runId}-${i}`,
      history: r.history.map((h) => ({ ...h, durationMs: minutes * MIN, startedAt: new Date(Date.now() - (endedMinAgo + i * 10 + minutes) * MIN).toISOString() })),
    }));
  const slowStep = (runs: RunSummary[], usual: RunSummary[]) => {
    const detector = WORK_DETECTORS.find((d) => d.name === "slow-step");
    if (!detector) throw new Error("no slow-step detector");
    const config = ConfigSchema.parse({}).monitor;
    return detector.run({ now: new Date(), asleep: false, config, runs, watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", history: buildHistory(usual) });
  };
  // 10 earlier visits of one file at 4 minutes.
  const usual = () => copies(one, 10, 4, 48 * 60);

  it("saves one `alone` run per test file", () => {
    expect(one.status).toBe("succeeded");
    expect(records(one)).toEqual([["test_budget_1", true, { alone: 1 }, undefined]]);
    expect(records(five)).toEqual([["test_budget_1", true, { alone: 5 }, undefined]]);
  });

  it("does not report more files at the same time per file", () => {
    expect(slowStep(copies(five, 3, 20, 10), usual())).toEqual([]);
  });

  it("reports a file that got much slower", () => {
    const findings = slowStep(copies(one, 3, 20, 10), usual());
    expect(findings.map((f) => f.fingerprint)).toEqual(["slow-step|acme/app|t|test_budget_1"]);
    expect(findings[0]?.evidence.counts).toMatchObject({ slow_visits: 3, visits: 3, usual_minutes: 4, slowest_minutes: 20 });
  });

  it("neither judges nor learns from a visit with an earlier pending record", () => {
    expect(records(cut)).toEqual([["test_budget_1", true, undefined, true]]);
    expect(slowStep(copies(cut, 3, 100, 10), usual())).toEqual([]);
    const learned = [...buildHistory(copies(cut, 10, 4, 48 * 60)).values()];
    expect(learned.map((h) => [h.totals.length, h.alone["test_budget_1#1"], h.work["test_budget_1#1"]])).toEqual([[10, undefined, undefined]]);
  });
});
