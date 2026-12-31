import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { liveLogFile, loadRun, runUpdatedAt, type RunSummary } from "../src/engine/state.js";
import { perRunWorkMs, workMs } from "../src/estimate.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { EVIDENCE_EVENT_VERSION } from "../src/evidence/version.js";
import { parseFlow } from "../src/flow/load.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { SloInputCache } from "../src/monitor/slo-input.js";

// read when the module is loaded: the retry after a brief outage must not wait minutes here
vi.hoisted(() => void (process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10"));

const tool = resolve("tools/test-slot");
/** A test command that leaves a `sleep 60` behind. */
const LEAVES = "sleep 60 >/dev/null 2>&1 & sleep 0.3";
let tmp: string;
let repo: string;
let runsDir: string;
const saved: Record<string, string | undefined> = {};
const SET = { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_POLL_MS: "50", FACTORY_TEST_NICE: "0" };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "slot-wait-flow-"));
  repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  mkdirSync(repo);
  for (const [k, v] of Object.entries(SET)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  vi.stubEnv("FACTORY_TEST_SLOT_TRACK_FILE", undefined); // the engine must set its own
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const config = () => ConfigSchema.parse({ protected_branches: [] });
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 800 && !ready(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ready()).toBe(true);
};

/** The wait files of the one run in runsDir (all steps). */
function waitFiles(): { dir: string; name: string }[] {
  const out: { dir: string; name: string }[] = [];
  try {
    for (const run of readdirSync(runsDir)) {
      const root = join(runsDir, run, "slot-waits");
      if (!existsSync(root)) continue;
      for (const step of readdirSync(root)) for (const name of readdirSync(join(root, step))) out.push({ dir: join(root, step), name });
    }
  } catch {
    // not there yet
  }
  return out;
}

/** The run as it was saved, read again from disk, with its first step record. */
function reload(runId: string) {
  const run = loadRun(runsDir, runId);
  const record = run?.history[0];
  if (!run || !record) throw new Error(`no saved step record for run ${runId}`);
  return { savedRun: run, record };
}

/** The monitor's measures of one saved run. */
async function measures(run: RunSummary, monitor = config().monitor) {
  const updated = new Map([[run.runDir, runUpdatedAt(run.runDir) ?? ""]]);
  return (await new SloInputCache().build([run], updated, new Date(), monitor)).measures;
}

/** What `step-latency-p95` finds in one saved run with this limit (a fraction of a minute, so a run of seconds can be judged). */
async function latencyFindings(run: RunSummary, limitMs: number) {
  const monitor = { ...config().monitor, step_latency_p95: { minutes: limitMs / 60_000, min_visits: 1, within_hours: 24 } };
  const detector = SLO_DETECTORS.find((d) => d.name === "step-latency-p95");
  if (!detector) throw new Error("no step-latency-p95 detector");
  const input: DetectorInput = { now: new Date(), asleep: false, config: monitor, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", measures: await measures(run, monitor) };
  return detector.run(input);
}

describe("the time limit and the wait for a test slot", () => {
  it("a shell step that waits for a slot past its limit still passes, and records the wait", { timeout: 30_000 }, async () => {
    const slots = join(tmp, "slots");
    mkdirSync(join(slots, "slot-1"), { recursive: true });
    writeFileSync(join(slots, "slot-1", "pid"), String(process.pid)); // held by this process
    // the limit also covers the look for processes the tests left behind, after the command: it needs room on a busy machine
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: tests, type: shell, run: "${tool} ${slots} sh -c 'echo ran'", timeout_sec: 3 }\n`);
    const done = runFlow(flow, { task: "t", repo, runsDir, config: config() });
    // the limit (3 s) has passed while the step is still waiting
    await until(() => waitFiles().some((f) => f.name.endsWith(".wait") && Date.now() - Number(f.name.split("-")[0]) > 3500));
    rmSync(join(slots, "slot-1"), { recursive: true });
    const s = await done;
    const rec = s.history[0]!;
    expect(rec).toMatchObject({ id: "tests", ok: true });
    expect(rec.slotWaitMs).toBeGreaterThan(1000);
    expect(rec.output).toContain("ran");
    expect(readFileSync(rec.logFile, "utf8")).toMatch(/waited \d+ s for a test slot/);

    // the saved run, not the one in memory: the monitor judges the step without its wait
    const { savedRun, record } = reload(s.runId);
    expect(record.slotWaitMs).toBeGreaterThan(1000);
    expect(record.testRunsMissing).toBeUndefined();
    const work = Math.round(perRunWorkMs(record));
    expect(work).toBeLessThan(record.durationMs - 1000);
    expect((await measures(savedRun))[0]?.visits[0]?.durationMs).toBe(work);
    const limit = (work + record.durationMs) / 2;
    expect(await latencyFindings(savedRun, limit)).toEqual([]);
    const { slotWaitMs: _wait, ...noWait } = record;
    const slow = await latencyFindings({ ...savedRun, history: [noWait] }, limit);
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({ fingerprint: "step-latency-p95||t|tests", evidence: { counts: { slow_visits: 1 } } });
  });

  it("a shell step that is stopped on its limit after a wait says so in its error", { timeout: 30_000 }, async () => {
    const slots = join(tmp, "slots");
    mkdirSync(join(slots, "slot-1"), { recursive: true });
    writeFileSync(join(slots, "slot-1", "pid"), String(process.pid));
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: tests, type: shell, run: "${tool} ${slots} sh -c 'echo ran'; sleep 30", timeout_sec: 1 }\n`);
    const done = runFlow(flow, { task: "t", repo, runsDir, config: config() });
    await until(() => waitFiles().some((f) => f.name.endsWith(".wait") && Date.now() - Number(f.name.split("-")[0]) > 1500));
    rmSync(join(slots, "slot-1"), { recursive: true });
    const s = await done;
    expect(s.history[0]).toMatchObject({ ok: false });
    expect(s.history[0]!.error).toMatch(/^timed out \(waited \d+ s for a test slot, which did not count\)$/);
  });

  it("a shell step that was paused records the pause, not a slot wait", { timeout: 30_000 }, async () => {
    const run = `f="$FACTORY_TEST_SLOT_WAIT_DIR/$(date +%s)000-$$-pause"; touch "$f.wait"; sleep 0.5; touch "$f.wait"; mv "$f.wait" "$f.done"; echo ran`;
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: tests, type: shell, run: ${JSON.stringify(run)} }\n`);
    const s = await runFlow(flow, { task: "t", repo, runsDir, config: config() });
    const rec = s.history[0]!;
    expect(rec).toMatchObject({ id: "tests", ok: true });
    expect(rec.pausedMs).toBeGreaterThan(300);
    expect(rec.slotWaitMs).toBeUndefined();

    const { savedRun, record } = reload(s.runId);
    expect(record.pausedMs).toBeGreaterThan(300);
    expect(record.testRunsMissing).toBeUndefined();
    const work = Math.round(perRunWorkMs(record));
    expect(work).toBeLessThan(record.durationMs - 300);
    expect((await measures(savedRun))[0]?.visits[0]?.durationMs).toBe(work);
    const limit = (work + record.durationMs) / 2;
    expect(await latencyFindings(savedRun, limit)).toEqual([]);
    const { pausedMs: _pause, ...noPause } = record;
    const slow = await latencyFindings({ ...savedRun, history: [noPause] }, limit);
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({ fingerprint: "step-latency-p95||t|tests", evidence: { counts: { slow_visits: 1 } } });
  });

  it("an agent step gets the folder for its wait records", { timeout: 30_000 }, async () => {
    const bin = join(tmp, "claude-env");
    writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on("end", () => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "dir=" + process.env.FACTORY_TEST_SLOT_WAIT_DIR, session_id: "s", total_cost_usd: 0 })));\n`);
    chmodSync(bin, 0o755);
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: agent, type: claude, prompt: hi }\n`);
    const s = await runFlow(flow, { task: "t", repo, runsDir, claudeBin: bin, config: config() });
    expect([s.status, s.reason]).toEqual(["succeeded", undefined]);
    const dir = /dir=(.+)$/.exec(s.history[0]!.output)?.[1];
    expect(dir).toBeTruthy();
    expect(dir).toContain(join(s.runDir, "slot-waits"));
    expect(existsSync(dir!)).toBe(true);
    expect(s.history[0]!.slotWaitMs).toBeUndefined();
  });
});

describe("the wait for a lock of another run (#1499)", () => {
  const areaLock = resolve("tools/area-lock");
  const shellFlow = (...runs: string[]) =>
    parseFlow("name: t\nworkspace: empty\nsteps:\n" + runs.map((r, i) => "  - { id: s" + i + ", type: shell, run: " + JSON.stringify(r) + " }\n").join(""));
  const lockFiles = () => waitFiles().filter((f) => f.name.endsWith(".lockwait"));

  it("a step that waits for a held @develop lock records the wait apart from its work", { timeout: 30_000 }, async () => {
    const locks = join(tmp, "locks");
    const holderDir = join(tmp, "holder");
    mkdirSync(holderDir, { recursive: true });
    writeFileSync(join(holderDir, "run.json"), JSON.stringify({ status: "running" }));
    const env = { ...process.env, FACTORY_LOCK_DIR: locks, FACTORY_VAR_GITHUB_REPO: "acme/app" };
    execFileSync("node", [areaLock, "acquire", "holder", holderDir, "@develop", "--wait-sec", "0"], { env });
    const run = `FACTORY_LOCK_DIR=${locks} FACTORY_VAR_GITHUB_REPO=acme/app AREA_LOCK_POLL_MS=50 node ${areaLock} acquire "$FACTORY_RUN_ID" "{{run.dir}}" @develop --wait-sec 0.5 || echo waited`;
    const s = await runFlow(shellFlow(run), { task: "t", repo, runsDir, config: config() });
    const rec = s.history[0]!;
    expect(rec.ok).toBe(true);
    expect(rec.lockWaitMs).toBeGreaterThanOrEqual(400);
    expect(rec.lockWaitMs).toBeLessThanOrEqual(rec.durationMs);
    expect(rec.slotWaitMs).toBeUndefined();
    expect(workMs(rec)).toBe(rec.durationMs - rec.lockWaitMs!);
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toMatch(/waited \d+ s for a lock/);
    expect(lockFiles()).toEqual([]);
  });

});

// macOS only for now: on Linux these race the process table and sometimes miss a process (#1242).
describe.skipIf(process.platform === "linux")("processes the tests leave behind (#994)", () => {
  const expected = { stopped: 1, kept: 0, programs: ["sleep"] };
  const stepEnd = (runDir: string) =>
    readFileSync(join(runDir, "evidence.jsonl"), "utf8").trim().split("\n").map(parseEvidenceEventLine).find((e) => e.type === "step.completed");

  it("a shell step's tests: the engine sets the track file, and the record and the evidence hold the result", { timeout: 30_000 }, async () => {
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: tests, type: shell, run: "${tool} ${join(tmp, "slots")} sh -c '${LEAVES}'" }\n`);
    const s = await runFlow(flow, { task: "t", repo, runsDir, config: config() });
    const rec = s.history[0]!;
    expect(rec.ok).toBe(true);
    expect(rec.output).toMatch(/test-slot: stopped a process the tests left behind: sleep 60 \(running \d+ s\)/);
    expect(rec.leftovers).toMatchObject(expected);
    expect(readFileSync(join(s.runDir, "live.log"), "utf8")).toContain("the tests left 1 process(es) behind — stopped (sleep)");
    expect(stepEnd(s.runDir)).toMatchObject({ version: EVIDENCE_EVENT_VERSION, leftovers: { stopped: 1, programs: ["sleep"] } });
  });

  it("an agent's own test run is tracked, and a retry of the step does not lose what an earlier try stopped", { timeout: 30_000 }, async () => {
    const bin = join(tmp, "claude-leaves");
    const mark = join(tmp, "tried");
    // try 1 runs tests that leave a process behind and ends with a brief outage; try 2 runs clean tests
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require("fs"), { execFileSync } = require("child_process");
process.stdin.resume();
process.stdin.on("end", () => {
  const first = !fs.existsSync(${JSON.stringify(mark)});
  fs.writeFileSync(${JSON.stringify(mark)}, "");
  const track = process.env.FACTORY_TEST_SLOT_TRACK_FILE || "";
  execFileSync(${JSON.stringify(tool)}, [${JSON.stringify(join(tmp, "slots"))}, "sh", "-c", first ? ${JSON.stringify(LEAVES)} : "true"], { stdio: "ignore" });
  console.log(JSON.stringify({ type: "result", subtype: first ? "error_during_execution" : "success", is_error: first, result: first ? "API Error: 529 Overloaded" : "track=" + track, session_id: "s", total_cost_usd: 0 }));
});
`,
    );
    chmodSync(bin, 0o755);
    const flow = parseFlow(`name: t\nworkspace: empty\nsteps:\n  - { id: agent, type: claude, prompt: hi }\n`);
    const s = await runFlow(flow, { task: "t", repo, runsDir, claudeBin: bin, config: config() });
    const rec = s.history[0]!;
    expect([s.status, rec.retried]).toEqual(["succeeded", { blips: 1, models: 0 }]);
    expect(rec.output).toMatch(/^track=.*slot-waits.*tests\.procs$/);
    expect(rec.leftovers).toMatchObject(expected);
    expect(stepEnd(s.runDir)).toMatchObject({ leftovers: { stopped: 1, programs: ["sleep"] } });
  });
});
