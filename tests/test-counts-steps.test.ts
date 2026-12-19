import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { SloInputCache } from "../src/monitor/slo-input.js";

// What the test steps of the flows and the engine record about test runs, run for real with a fake `vitest`.
const TOOLS = resolve("tools");
const gitflow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const block = parse(readFileSync(resolve("blocks/run-tests.yaml"), "utf8")) as { steps: { run: string }[] };
const script = (id: string): string => String((gitflow.steps.find((s) => s.id === id) as { run?: string }).run);

let tmp: string, work: string, bin: string, runDir: string, records: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-counts-steps-"));
  work = join(tmp, "work"); bin = join(tmp, "bin"); runDir = join(tmp, "runs", "r1"); records = join(tmp, "records");
  for (const d of [work, bin, runDir, records]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "vitest"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the test steps of the flows", () => {
  const env = (extra: Record<string, string>) => ({
    ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FACTORY_TOOLS: TOOLS, FACTORY_RUN_ID: "r1", FACTORY_IN_TEST_SLOT: "",
    FACTORY_TEST_SLOT_KIND: "", FACTORY_TEST_SLOT_TRACK_FILE: "", FACTORY_TEST_SLOT_WAIT_DIR: records, FACTORY_VAR_TEST_CMD: "vitest run",
    FACTORY_VAR_QUICK_TEST_CMD: "", FACTORY_VAR_STATIC_CHECK_CMD: "", FACTORY_VAR_TEST_SLOTS: "0", FACTORY_VAR_REUSE_TEST_RESULTS: "no",
    FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_ENV_STOP_FILE: join(tmp, "env-stop"), FACTORY_RED_BASE: "",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
  });
  const sh = (text: string, extra: Record<string, string> = {}) => {
    const r = spawnSync("sh", ["-c", text.replaceAll("{{run.dir}}", runDir)], { cwd: work, encoding: "utf8", env: env(extra) });
    expect(r.status, r.stdout + r.stderr).toBe(0);    const file = join(records, "test-runs");
    const lines = existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
    rmSync(file, { force: true });
    return lines;
  };
  const repo = () => {
    writeFileSync(join(work, "a.txt"), "a\n");
    for (const args of [["init", "-q", "-b", "develop"], ["add", "."], ["commit", "-qm", "start"], ["update-ref", "refs/remotes/origin/develop", "HEAD"]]) spawnSync("git", args, { cwd: work, env: env({}) });
  };

  it("records the full suite, quick tests, and a quick command that cannot run", () => {
    repo();
    expect(sh(script("run_tests"))).toEqual(["full"]);
    expect(sh(script("run_tests"), { FACTORY_VAR_QUICK_TEST_CMD: "vitest run --changed" })).toEqual(["below"]);
    expect(sh(script("run_tests"), { FACTORY_VAR_QUICK_TEST_CMD: "no-such-cmd-xyz" })).toEqual(["below", "full"]);
  });

  it("records a reused pass", () => {
    repo();
    const reuse = { FACTORY_VAR_REUSE_TEST_RESULTS: "yes" };
    expect(sh(script("baseline_tests"), reuse)).toEqual(["full"]);
    expect(readdirSync(join(tmp, "tested-v2"))).toHaveLength(1);
    expect(sh(script("baseline_tests"), reuse)).toEqual(["reused"]);
  });

  it("records the tests that failed last time as below the full suite", () => {
    repo();
    writeFileSync(join(work, "a.test.ts"), "");
    writeFileSync(join(runDir, "failed-tests.txt"), "a.test.ts\tworks\n");
    expect(sh(script("run_tests"))).toEqual(["below", "full"]);
  });

  it.each([["with the tools", TOOLS], ["without node or tools", "/no-tools"]])("the run-tests block records its full suite %s", (_name, tools) => {
    expect(sh(block.steps[0]!.run, { FACTORY_TOOLS: tools })).toEqual(["full"]);
  });

  it("a step without a record folder still passes", () => {
    repo();
    expect(sh(script("run_tests"), { FACTORY_TEST_SLOT_WAIT_DIR: "" })).toEqual([]);
  });
});

describe("the step records", () => {
  const shell = (id: string, run: string, more = "") => `  - { id: ${id}, type: shell, run: ${JSON.stringify(run)}${more} }\n`;
  const run = (steps: string, config: object = {}, more: { vars?: Record<string, string>; signal?: AbortSignal } = {}) =>
    runFlow(parseFlow(`name: t\nworkspace: empty\nsteps:\n${steps}`), { task: "t", repo: work, runsDir: join(tmp, "engine-runs"), config: ConfigSchema.parse({ protected_branches: [], ...config }), ...more });

  beforeEach(() => vi.stubEnv("FACTORY_IN_TEST_SLOT", undefined));

  it("hold what each step ran, {} for none, and say when it cannot be told", { timeout: 30_000 }, async () => {
    const s = await run(
      shell("tests", `FACTORY_TEST_SLOT_KIND=full FACTORY_VAR_TEST_SLOTS=0 "${join(TOOLS, "test-slot")}" "${join(tmp, "slots")}" true`) +
        shell("plain", "true") +
        shell("broken", 'mkdir "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs"'),
    );
    expect(s.testRecording).toBe(1);
    expect(s.elseRecording).toBe(1);
    expect(s.history.map((h) => [h.testRuns, h.testRunsMissing])).toEqual([[{ full: 1 }, undefined], [{}, undefined], [undefined, true]]);
    for (const d of readdirSync(join(s.runDir, "slot-waits")).slice(0, 2)) expect(existsSync(join(s.runDir, "slot-waits", d, "test-runs"))).toBe(false);
  });

  it("of a step in a Docker container: the record folder is mounted", { timeout: 30_000 }, async () => {
    // a fake docker: keeps its arguments and writes what a test step in the container would
    writeFileSync(join(bin, "docker"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(tmp, "docker-args")}"\necho full >> "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    const s = await run(shell("box", "true", ", sandbox: true"), { sandbox: { docker_image: "img" } });
    expect(s.history[0]).toMatchObject({ ok: true, testRuns: { full: 1 } });
    const args = readFileSync(join(tmp, "docker-args"), "utf8");
    expect(args).toMatch(/slot-waits\/[^\n:]+:[^\n]+slot-waits\/[^\n:]+:rw/);
    expect(args).toContain("FACTORY_TEST_SLOT_WAIT_DIR");
  });

  describe("from the test slot to the monitor's verdict (#1476)", () => {
    const MIN = 60_000, HOUR = 3_600_000;
    const slot = (cmd: string, env = "") => `FACTORY_TEST_SLOT_KIND=full FACTORY_VAR_TEST_SLOTS=0 ${env} "${join(TOOLS, "test-slot")}" "${join(tmp, "slots")}" ${cmd}`;
    // The signal stops a hung flow before the test's own timeout, so nothing still runs when the folders are removed.
    const runInRepo = (steps: string) => run(steps, {}, { vars: { github_repo: "acme/app" }, signal: AbortSignal.timeout(20_000) });
    const saved = (s: RunSummary): RunSummary => {
      const r = loadRun(join(tmp, "engine-runs"), s.runId);
      if (!r) throw new Error(`run ${s.runId} was not saved`);
      return r;
    };
    // Real steps take milliseconds: only the clock is stretched; the counts and outcomes are the engine's.
    const stretch = (r: RunSummary, minutes: number): RunSummary => ({ ...r, history: r.history.map((h) => ({ ...h, durationMs: minutes * MIN })) });
    // What the monitor does: measure the saved run, then run the detector on the measures.
    const verdict = async (r: RunSummary) => {
      const now = new Date(Date.now() + 3 * HOUR); // the stretched visits have ended by then
      const config = ConfigSchema.parse({ monitor: { step_latency_p95: { min_visits: 1 } } }).monitor;
      const { measures } = await new SloInputCache().build([r], new Map(), now, config);
      const detector = SLO_DETECTORS.find((d) => d.name === "step-latency-p95");
      if (!detector) throw new Error("no step-latency-p95 detector");
      const input: DetectorInput = { now, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", measures };
      const minutes = (step: string) => measures.flatMap((m) => m.visits).filter((v) => v.step === step).map((v) => Math.round((v.durationMs ?? Number.NaN) / MIN));
      return { minutes, findings: detector.run(input) };
    };

    it("judges a visit with three passing full runs per run, saved by the engine", { timeout: 30_000 }, async () => {
      const s = await runInRepo(
        shell("run_tests", `${slot("true")} && ${slot("true")} && ${slot("true")}`) +
          shell("single", slot("true")),
      );
      expect(s.status).toBe("succeeded");
      const r = saved(s);
      expect(r.history.map((h) => [h.id, h.ok, h.testRuns, h.testRunsMissing])).toEqual([["run_tests", true, { full: 3 }, undefined], ["single", true, { full: 1 }, undefined]]);

      const v = await verdict(stretch(r, 120));
      expect([v.minutes("run_tests"), v.minutes("single")]).toEqual([[40], [120]]);
      expect(v.findings.map((f) => f.fingerprint)).toEqual(["step-latency-p95|acme/app|t|single"]);
    });

    it("keeps the whole time of a failed visit and of a rerun cut short by its limit", { timeout: 30_000 }, async () => {
      // visit 1: a pass, then a failure; visit 2: a pass, then a run that hits test-slot's time limit
      const s = await runInRepo(
        shell(
          "run_tests",
          `if [ ! -f "${join(tmp, "once")}" ]; then touch "${join(tmp, "once")}"; ${slot("true")} && ${slot("false")}; else ${slot("true")} && ${slot("sleep 30", "FACTORY_TEST_SLOT_LIMIT_SEC=1")}; fi`,
          ", max_visits: 2, on_failure: run_tests",
        ),
      );
      expect(s.status).toBe("failed");
      const r = saved(s);
      expect(r.history.map((h) => [h.ok, h.testRuns, h.testRunsMissing, h.exitCode])).toEqual([[false, { full: 2 }, undefined, 1], [false, { full: 2 }, undefined, 124]]);

      const v = await verdict(stretch(r, 120));
      expect(v.minutes("run_tests")).toEqual([120, 120]);
      expect(v.findings.map((f) => f.fingerprint)).toEqual(["step-latency-p95|acme/app|t|run_tests"]);
      expect(v.findings[0]?.evidence.counts).toEqual({ visits: 2, slow_visits: 2, p95_minutes: 120, slowest_minutes: 120 });
    });
  });
});
