// The chain behind develop-turn-held (#1882, follow-up of the review of #1870): a real area-lock holder, three runs that fail at the
// real wait_develop (wait cut to a fraction of a second) and are saved by the real scheduler, and a real Monitor.tick().
// The holder is a repair-story run, so the filtered run lists leave it out and only the `holders` input of the monitor can name it.
// test-budget: this is the one real chain case for the holder: real scheduler runs, real area-lock processes and real waits. Measured
// alone at about 70 s, mostly TypeScript transform; the case itself must stay in one file so the chain is driven end to end.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { lockRoot } from "../src/engine/running.js";
import type { RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { isStoryRun, storyKeys } from "../src/monitor/breaker.js";
import { failure } from "../src/monitor/detectors.js";
import { loadFindings, saveFindings, type Finding } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import { Scheduler } from "../src/queue/scheduler.js";

const REPO = "acme/app";
const SHORT_WAIT_SEC = "0.2";
const GITFLOW = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

/** The real wait_develop, with its one --wait-sec made short. Throws when the step no longer has exactly one. */
function waitStep(sec: string): ShellStep {
  const step = GITFLOW.steps.find((x) => x.id === "wait_develop");
  if (step?.type !== "shell") throw new Error('issue-gitflow has no shell step "wait_develop"');
  // The step passes the time left of its 8 hours ("$left", #2171); only that argument is made short, the record of the start stays real.
  if ((step.run.match(/--wait-sec "\$left"/g) ?? []).length !== 1) throw new Error('wait_develop must have exactly one --wait-sec "$left"');
  return { ...step, run: step.run.replace('--wait-sec "$left"', `--wait-sec ${sec}`), jump_only: false, on_success: "merged" };
}

// The holder lives far longer than the whole case (30 s); the case releases it, and afterEach cancels it.
const HOLD_FLOW: Flow = parseFlow(
  JSON.stringify({
    name: "develop-holder",
    workspace: "empty",
    steps: [
      { id: "take", type: "shell", run: '"$FACTORY_TOOLS/area-lock" acquire "$FACTORY_RUN_ID" "{{run.dir}}" @develop --wait-sec 5' },
      { id: "hold", type: "shell", run: 'i=0; while [ ! -f "$FACTORY_VAR_RELEASE" ] && [ $i -lt 4000 ]; do sleep 0.05; i=$((i+1)); done; [ -f "$FACTORY_VAR_RELEASE" ]' },
    ],
  }),
);
const DEVELOP_FLOW: Flow = parseFlow(
  JSON.stringify({ name: "chain-develop-turn", workspace: "empty", steps: [waitStep(SHORT_WAIT_SEC), { id: "merged", type: "shell", run: "echo merged" }] }),
);
// A waiter that waits long enough to be still waiting when the monitor looks, and gets the turn once the holder lets go.
const LONG_DEVELOP_FLOW: Flow = parseFlow(
  JSON.stringify({ name: "chain-develop-turn-long", workspace: "empty", steps: [waitStep("20"), { id: "merged", type: "shell", run: "echo merged" }] }),
);

const lock = (...args: string[]) =>
  spawnSync(resolve("tools/area-lock"), args, {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, FACTORY_LOCK_DIR: lockRoot(), FACTORY_VAR_GITHUB_REPO: REPO },
  });

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits for a run to end, for at most `ms`. */
async function waitRun(s: Scheduler, id: string, ms = 20_000): Promise<RunSummary> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`run ${id} did not end in time`)), ms);
  });
  try {
    return need(await Promise.race([s.wait(id), limit]), `the run ${id}`);
  } finally {
    clearTimeout(timer);
  }
}

describe("develop-turn-held and same-step-failing with a real holder and real failed runs", { timeout: 30_000 }, () => {
  let scheduler: Scheduler | undefined;
  let holderId: string | undefined;
  // Every run this case submits, so teardown can cancel and await each one, also after a failed case.
  const ids: string[] = [];

  afterEach(async () => {
    const s = scheduler;
    scheduler = undefined;
    const holder = holderId;
    holderId = undefined;
    const submitted = ids.splice(0);
    const failures: string[] = [];
    try {
      for (const id of submitted) s?.cancel(id);
      s?.close();
      for (const id of submitted) {
        // A run that does not end in time is reported; the others are still awaited.
        await waitRun(s as Scheduler, id).catch((e: unknown) => {
          failures.push(e instanceof Error ? e.message : String(e));
        });
      }
    } finally {
      try {
        if (holder) expect(lock("release", holder).status, "the holder let go of the merge turn").toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    if (failures.length > 0) throw new Error(`teardown: ${failures.join("; ")}`);
  });

  it("names a holder that is a repair-story run, and does not count the timeouts as same-step-failing", async () => {
    vi.stubEnv("AREA_LOCK_POLL_MS", "50");
    const data = mkdtempSync(join(tmpdir(), "develop-turn-chain-"));
    const release = join(data, "release");
    const file = join(data, "monitor-findings.json");
    const config = ConfigSchema.parse({ protected_branches: [], concurrency: 4 });
    const s = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
    scheduler = s;

    // The holder (issue 7) is a repair-story run of the monitor: a finding has a story for it.
    const now = new Date().toISOString();
    const story: Finding = {
      detector: "restart-loop", fingerprint: "restart-loop|seed", severity: "critical", summary: "seed", about: "foundry", evidence: {},
      firstSeen: now, lastSeen: now, count: 3, gone: false,
      report: { repo: REPO, issue: 7, url: "https://example.invalid/acme/app/issues/7", at: now, seen: 1 },
    };
    const seed = () => saveFindings([story], file);
    seed();
    expect(isStoryRun({ githubRepo: REPO, issue: "7" }, storyKeys(loadFindings(file).findings)), "premise: the holder is a story run").toBe(true);

    holderId = s.submit({ kind: "run", flow: HOLD_FLOW, task: "t", repo: data, vars: { github_repo: REPO, issue: "7", release } });
    ids.push(holderId);
    const holder = holderId;
    await vi.waitFor(
      () => {
        expect(lock("list").stdout, "the holder has the merge turn").toContain(holder);
        expect(s.get(holder)?.state?.next, "the holder is at its hold step").toBe("hold");
      },
      { timeout: 10_000, interval: 50 },
    );

    const waiting = ["3", "4", "5"].map((issue) => {
      const id = s.submit({ kind: "run", flow: DEVELOP_FLOW, task: "t", repo: data, vars: { github_repo: REPO, issue } });
      ids.push(id);
      return id;
    });
    const results = await Promise.all(waiting.map((id) => waitRun(s, id)));
    for (const r of results) {
      expect(r.status, `run ${r.runId} failed`).toBe("failed");
      expect(failure(r).step, "it failed at wait_develop").toBe("wait_develop");
      const rec = need(r.history.find((h) => h.id === "wait_develop"), "the wait_develop record");
      expect(rec.output, "the line of area-lock").toContain(`TIMEOUT: waiting for run ${holder} (@develop)`);
    }

    const acts: string[] = [];
    const detectors = ALL_DETECTORS.filter((d) => d.name === "same-step-failing" || d.name === "develop-turn-held");
    expect(detectors, "both detectors exist").toHaveLength(2);
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: s, watchers: () => [], thresholds: () => config.monitor, log: (l) => acts.push(l), file, now: () => new Date(), detectors,
    });
    const check = async () => {
      await monitor.tick(true);
      expect(monitor.status.lastError, "the monitor check ran").toBeUndefined();
      return loadFindings(file).findings;
    };

    // check 1: the holder still runs
    const first = await check();
    const held = need(first.find((f) => f.fingerprint === `develop-turn-held|${REPO}`), "the develop-turn-held finding");
    const counts = held.evidence.counts as { issues?: number } | undefined;
    expect(counts?.issues, "three stories failed").toBe(3);
    const line = String((held.evidence.lines as string[] | undefined)?.[0]);
    expect(line).toContain("#7");
    expect(line).toContain("flow develop-holder");
    expect(line).toContain("at step hold");
    expect(line).toContain("still running");
    expect(JSON.stringify(held), "no run id in the finding").not.toContain(holder);
    expect(first.filter((f) => f.detector === "same-step-failing"), "no same-step-failing finding").toEqual([]);

    // check 2: the holder has ended
    writeFileSync(release, "go");
    expect((await waitRun(s, holder)).status, "the holder succeeded").toBe("succeeded");
    seed();
    const second = await check();
    const ended = need(second.find((f) => f.fingerprint === `develop-turn-held|${REPO}`), "the finding after the holder ended");
    expect(String((ended.evidence.lines as string[] | undefined)?.[0])).toContain("its run ended (succeeded)");
    expect(String((ended.evidence.lines as string[] | undefined)?.[0])).toContain("#7");
    expect(second.filter((f) => f.detector === "same-step-failing"), "still no same-step-failing finding").toEqual([]);
  });

  it("reports develop-turn-long for a real holder with a real waiter, and closes it when the turn is free", async () => {
    vi.stubEnv("AREA_LOCK_POLL_MS", "50");
    const data = mkdtempSync(join(tmpdir(), "develop-turn-long-"));
    const release = join(data, "release");
    const file = join(data, "monitor-findings.json");
    const config = ConfigSchema.parse({ protected_branches: [], concurrency: 4 });
    const s = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
    scheduler = s;

    holderId = s.submit({ kind: "run", flow: HOLD_FLOW, task: "t", repo: data, vars: { github_repo: REPO, issue: "8", release } });
    ids.push(holderId);
    const holder = holderId;
    await vi.waitFor(
      () => {
        expect(lock("list").stdout, "the holder has the merge turn").toContain(holder);
        expect(s.get(holder)?.state?.next, "the holder is at its hold step").toBe("hold");
      },
      { timeout: 10_000, interval: 50 },
    );
    const waiter = s.submit({ kind: "run", flow: LONG_DEVELOP_FLOW, task: "t", repo: data, vars: { github_repo: REPO, issue: "9" } });
    ids.push(waiter);
    await vi.waitFor(
      () => {
        expect(s.get(waiter)?.state?.next, "the waiter is at wait_develop").toBe("wait_develop");
        expect(lock("waiting", holder, "@develop").stdout, "the waiter is in the queue for the turn").toContain(waiter);
      },
      { timeout: 10_000, interval: 50 },
    );

    let offset = 0;
    const detectors = ALL_DETECTORS.filter((d) => d.name === "develop-turn-long");
    expect(detectors, "the detector exists").toHaveLength(1);
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: s, watchers: () => [], thresholds: () => config.monitor, log: () => {}, file, now: () => new Date(Date.now() + offset), detectors,
    });
    const check = async () => {
      await monitor.tick(true);
      expect(monitor.status.lastError, "the monitor check ran").toBeUndefined();
      return loadFindings(file).findings;
    };
    const fingerprint = `develop-turn-long|${REPO}`;

    offset = 115 * 60_000;
    expect((await check()).find((f) => f.fingerprint === fingerprint), "115 minutes is not long enough").toBeUndefined();

    offset = 125 * 60_000;
    const found = need((await check()).find((f) => f.fingerprint === fingerprint), "the develop-turn-long finding");
    const lines = (found.evidence.lines as string[] | undefined) ?? [];
    expect(lines.join("\n")).toContain("#8");
    expect(lines.join("\n")).toContain("flow develop-holder");
    expect(lines.join("\n")).toContain("at step hold");
    expect(found.summary).toContain("#9");
    expect(JSON.stringify(found), "no run id in the finding").not.toMatch(new RegExp(`${holder}|${waiter}`));

    writeFileSync(release, "go");
    expect((await waitRun(s, holder)).status, "the holder succeeded").toBe("succeeded");
    expect((await waitRun(s, waiter)).status, "the waiter got the turn").toBe("succeeded");
    const after = need((await check()).find((f) => f.fingerprint === fingerprint), "the finding after the turn was free");
    expect(after.gone, "the finding closed").toBe(true);
  });
});
