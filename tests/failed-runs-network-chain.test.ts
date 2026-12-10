// The whole chain after runs failed in a row because the network was cut (#1332, from postmortem #1331): a watcher starts three
// stories, their first step cannot reach GitHub → the monitor records one "failed-runs" incident → the watcher restarts the same
// runs by itself → they succeed and the incident ends → the postmortem and its gap stories. Real modules in one process, fake gh.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { isEnvironmentFailure } from "../src/failure.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { readIncidents, type Incident } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { POSTMORTEM_LABEL, postmortemTitle } from "../src/monitor/postmortem.js";
import { ENV_BACKOFF_MS } from "../src/queue/env-restart.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const MIN = 60_000;
const ISSUES = [8, 9, 10];
const CUT = "fatal: unable to access https://example.invalid/acme/app.git/: Failed to connect to example.invalid port 443";
const flowText = (name: string, fail: string) =>
  `name: ${name}\nworkspace: inplace\nsteps:\n  - id: fetch\n    type: shell\n    run: '[ -f "$FACTORY_VAR_NET_UP" ] || { ${fail}; }'\n`;

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits until the scheduler has no job left, for at most `ms`. */
async function settle(s: Scheduler, ms = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the runs did not stop in time")), ms);
  });
  try {
    await Promise.race([s.idle(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until `cond` holds, checking every 20 ms, for at most `ms`. */
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const limit = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > limit) throw new Error(`the wait for ${what} timed out`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("the chain after a cut network, from the watcher to the gap stories", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let acts: string[];
  let fresh: Incident[];
  let clock: number;
  let current: { scheduler: Scheduler; watcher: Watcher } | undefined;

  beforeEach(() => {
    gh = fakeGithub();
    process.env.FACTORY_TRANSIENT_RETRY_MS = "0,0"; // a "Failed to connect" is not waited for inside the step
    gh.setBugIssues([]);
    acts = [];
    fresh = [];
    clock = Date.now();
  });
  afterEach(async () => {
    // Stop the watcher first, then cancel what still runs, wait for it, and only then remove the fake.
    const c = current;
    current = undefined;
    try {
      if (c) {
        c.watcher.stop();
        for (const s of c.scheduler.list()) c.scheduler.cancel(s.runId);
        c.scheduler.close();
        await settle(c.scheduler);
      }
    } finally {
      gh.restore();
    }
  });

  const issues = (status?: string) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(
      ISSUES.map((number) => ({ number, title: `issue ${number}`, labels: [{ name: "claude-factory" }, ...(status ? [{ name: status }] : [])] })),
    );
  };

  const world = (flow: "netflow" | "codeflow") => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "netflow.yaml"), flowText("netflow", `echo "${CUT}"; exit 128`));
    writeFileSync(join(dir, "codeflow.yaml"), flowText("codeflow", `echo "the build broke"; exit 1`));
    const data = mkdtempSync(join(gh.tmp, "chain-"));
    const netUp = join(data, "network-up");
    const config = ConfigSchema.parse({ protected_branches: [], concurrency: 1, monitor: { report_to: REPO } });
    const scheduler = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
    const watcher = new Watcher(
      WatcherSchema.parse({ id: "w", github_repo: REPO, flow, max_per_tick: 3, vars: { net_up: netUp } }),
      { scheduler, runsDir: join(data, "runs"), repo: gh.tmp, log: (l) => acts.push(l), now: () => clock, envBackoffMs: ENV_BACKOFF_MS, reachable: async () => true },
    );
    current = { scheduler, watcher };
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => config.monitor, log: (l) => acts.push(l),
      file: join(data, "monitor-findings.json"), now: () => new Date(clock), detectors: [],
      incidents: {
        file: join(data, "monitor-incidents.json"), postmortemsDir: join(data, "postmortems"), repairsFile: join(data, "monitor-repairs.jsonl"),
        names: () => ({ ...NO_NAMES, repos: [REPO] }), clean: { scan: async (x: string) => x },
        gapPolicy: () => gapPolicyFor("delivery-handoff", "build"), fresh: (list) => fresh.push(...list),
      },
    });
    const runsOf = (n: number) => scheduler.list().filter((r) => r.vars.issue === String(n));
    return {
      scheduler,
      runsOf,
      netUp: () => writeFileSync(netUp, ""),
      /** One check of the watcher, then wait until its jobs have stopped. */
      tick: async () => {
        await watcher.tick();
        await settle(scheduler);
      },
      check: async (at: number) => {
        clock = at;
        await monitor.tick(true);
        return monitor.status.lastError;
      },
      incidents: () => readIncidents(join(data, "monitor-incidents.json")).file.incidents.filter((i) => i.kind === "failed-runs"),
      lastFinish: () => Math.max(...ISSUES.map((n) => Date.parse(need(runsOf(n)[0]?.finishedAt, `the finish time of #${n}`)))),
    };
  };

  /** The first tick starts the three stories (max_per_tick is 3); they fail at "fetch". */
  const startAndFail = async (w: ReturnType<typeof world>) => {
    issues();
    await w.tick();
    for (const n of ISSUES) {
      expect(w.runsOf(n), `step 1: #${n} has one run`).toHaveLength(1);
      const run = need(w.runsOf(n)[0], `step 1: the run of #${n}`);
      expect(run.status, `step 1: the run of #${n} failed`).toBe("failed");
      expect(run.history.at(-1)?.id, `step 1: #${n} failed at fetch`).toBe("fetch");
    }
    // The watcher's label work goes on after the run; it has marked each issue failed when it says so.
    await until(() => ISSUES.every((n) => acts.some((a) => a.includes(`#${n} `) && a.includes("failed"))), "the watcher's failure lines");
    issues("factory:failed");
  };

  const postmortems = () => gh.createdBodies().filter((b) => b.labels.includes(POSTMORTEM_LABEL));

  it("a cut network fails three stories in a row; the watcher restarts them; the incident ends; then the postmortem and its gap stories, each once", async () => {
    const w = world("netflow");
    await startAndFail(w);
    for (const n of ISSUES) {
      const run = need(w.runsOf(n)[0], `step 1: the run of #${n}`);
      expect(isEnvironmentFailure(run), `step 1: #${n} counts as a failure of the environment`).toBe(true);
      expect(acts.some((a) => a.includes(`#${n} failed because of the environment → it is restarted by itself`)), `step 1: #${n} is to be restarted`).toBe(true);
    }
    expect(gh.comments(), "step 1: no failure comment while a restart is due").toEqual([]);
    const ids = ISSUES.map((n) => need(w.runsOf(n)[0], "step 1: a run").runId);
    const last = w.lastFinish();

    // step 2: the monitor records one open incident
    expect(await w.check(last + MIN), "step 2: the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "step 2: one incident").toHaveLength(1);
    expect(open[0], "step 2: it is open and names the repository").toMatchObject({ repo: REPO, kind: "failed-runs" });
    expect(open[0]?.end, "step 2: it has no end").toBeUndefined();
    expect(open[0]?.evidence.runs, "step 2: the three runs are the evidence").toHaveLength(3);
    expect(open[0]?.evidence.steps, "step 2: it names the failed step").toEqual(["fetch"]);
    expect(fresh, "step 2: it was announced once").toHaveLength(1);
    expect(postmortems(), "step 2: no postmortem yet").toEqual([]);

    // step 3: before the backoff nothing is restarted
    clock = last + MIN;
    await w.tick();
    for (const n of ISSUES) {
      expect(w.runsOf(n)[0]?.status, `step 3: #${n} is still failed`).toBe("failed");
      expect(w.runsOf(n)[0]?.envRestarts, `step 3: #${n} was not restarted`).toBeUndefined();
    }

    // step 4: after the backoff the same runs are resumed and succeed
    w.netUp();
    clock = last + 5 * MIN + 1000;
    for (let i = 0; i < 5 && !ISSUES.every((n) => w.runsOf(n)[0]?.status === "succeeded"); i++) await w.tick();
    for (const [i, n] of ISSUES.entries()) {
      expect(w.runsOf(n), `step 4: #${n} has no new run`).toHaveLength(1);
      expect(w.runsOf(n)[0], `step 4: #${n} was resumed and succeeded`).toMatchObject({ runId: ids[i], status: "succeeded", envRestarts: 1 });
    }
    expect(acts.some((a) => /restart 1 of 3/.test(a)), "step 4: the restart is logged").toBe(true);

    // step 5: the incident ends at the first restarted run
    const ok = Math.min(...ISSUES.map((n) => Date.parse(need(w.runsOf(n)[0]?.finishedAt, "step 5: finish time"))));
    expect(await w.check(clock + MIN), "step 5: the monitor check ran").toBeUndefined();
    const ended = need(w.incidents()[0], "step 5: the incident");
    expect(ended.end, "step 5: it ends at the first restarted run").toBe(new Date(ok).toISOString());
    expect(acts.filter((a) => a.includes("incident over (failed-runs)")), "step 5: the end is announced once").toHaveLength(1);
    expect(postmortems(), "step 5: no postmortem yet").toEqual([]);

    // step 6: ten minutes later the postmortem and its gap stories are filed and linked
    expect(await w.check(clock + 10 * MIN), "step 6: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 6: the incident");
    expect(postmortems().map((p) => p.title), "step 6: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(postmortemTitle(done), "step 6: the title names the incident").toMatch(/: Runs failed in a row$/);
    const ref = need(done.postmortem, "step 6: the postmortem record");
    const pmIssue = need(ref.issue, "step 6: the postmortem issue number");
    const gaps = gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));
    expect(gaps.map((g) => g.title), "step 6: the gap stories").toEqual([gapTitle("failed-runs", "chain-test"), gapTitle("failed-runs", "retry")]);
    expect(gaps[0]?.body, "step 6: the chain-test marker").toContain(gapMarker("failed-runs", "chain-test"));
    expect(gaps[1]?.body, "step 6: the retry marker").toContain(gapMarker("failed-runs", "retry"));
    for (const g of gaps) expect(g.body, "step 6: the gap names the postmortem").toContain(`#${pmIssue}`);
    const numbers = (ref.gaps ?? []).map((g) => need(g.issue, "step 6: a gap issue number"));
    expect(numbers, "step 6: both gaps are linked").toHaveLength(2);
    const edit = gh.updatedBodies().filter((u) => u.issue === pmIssue).at(-1);
    for (const n of numbers) expect(edit?.body, `step 6: the postmortem issue lists gap #${n}`).toContain(`#${n}`);

    // step 7: nothing is made twice
    expect(await w.check(clock + 20 * MIN), "step 7: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 7: 1 postmortem and 2 gap stories").toHaveLength(3);
    expect(w.incidents(), "step 7: still one incident").toHaveLength(1);
  });

  // Kept as a chain case: the issue asks for a control with the same wiring. The rule itself is also unit-tested in tests/env-restart.test.ts.
  it("a failure of the code is never restarted, and the incident stays open", async () => {
    const w = world("codeflow");
    issues();
    await w.tick();
    for (const n of ISSUES) {
      const run = need(w.runsOf(n)[0], `the run of #${n}`);
      expect(run.status, `the run of #${n} failed`).toBe("failed");
      expect(isEnvironmentFailure(run), `#${n} is not a failure of the environment`).toBe(false);
    }
    await until(() => ISSUES.every((n) => gh.comments().some((c) => c.issue === n)), "the failure comments");
    issues("factory:failed");
    const last = w.lastFinish();
    w.netUp();
    clock = last + 999 * MIN;
    await w.tick();
    await w.tick();
    for (const n of ISSUES) {
      expect(w.runsOf(n), `#${n} has no new run`).toHaveLength(1);
      expect(w.runsOf(n)[0]?.status, `#${n} is still failed`).toBe("failed");
      expect(w.runsOf(n)[0]?.envRestarts, `#${n} was not restarted`).toBeUndefined();
    }
    // Checked soon after the failures: an incident that stays open for long gets a postmortem too, so this stays near the failures.
    expect(await w.check(last + MIN), "the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "one incident").toHaveLength(1);
    expect(open[0]?.end, "it is still open").toBeUndefined();
    expect(postmortems(), "no postmortem").toEqual([]);
  });
});
