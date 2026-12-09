// The whole chain after runs failed in a row (#1245, from postmortem #1244): three runs fail through the real scheduler and
// engine → the monitor records one "failed-runs" incident → a successful run ends it → the postmortem and its gap stories.
// Real modules in one process, with the fake gh; no real GitHub. Not covered: the failure comments of a watcher.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { readIncidents, type Incident } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { POSTMORTEM_LABEL, postmortemTitle } from "../src/monitor/postmortem.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const MIN = 60_000;
const FLOW = parseFlow(
  "name: chain-runs\nworkspace: empty\nsteps:\n  - id: build\n    type: shell\n    run: '[ \"$FACTORY_VAR_OUTCOME\" = ok ] || { echo \"the build broke\"; exit 1; }'\n",
);

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits until the scheduler has no job left, for at most `ms`. A job that does not stop in time fails the case. */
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

describe("the chain of runs that failed in a row, from the failed runs to the gap stories", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let acts: string[];
  let fresh: Incident[];
  let scheduler: Scheduler | undefined;
  const ids: string[] = [];

  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    acts = [];
    fresh = [];
  });
  afterEach(async () => {
    // A run still going when a case ends (a failed case, a timeout) is cancelled, and nothing starts any more.
    // The case waits until they have stopped, so no run writes into the next case or after gh.restore().
    const s = scheduler;
    scheduler = undefined;
    for (const id of ids.splice(0)) s?.cancel(id);
    s?.close();
    if (s) await settle(s);
  });

  const world = () => {
    const data = mkdtempSync(join(gh.tmp, "chain-"));
    const config = ConfigSchema.parse({ protected_branches: [], concurrency: 1, monitor: { report_to: REPO } });
    const s = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
    scheduler = s;
    let clock = Date.now();
    const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: s, watchers: () => [], thresholds: () => config.monitor, log: (l) => acts.push(l),
      file: join(data, "monitor-findings.json"), now: () => new Date(clock), detectors: [],
      incidents: {
        file: join(data, "monitor-incidents.json"), postmortemsDir: join(data, "postmortems"), repairsFile: join(data, "monitor-repairs.jsonl"),
        names: () => ({ ...NO_NAMES, repos: [REPO] }), clean: { scan: async (x: string) => x },
        gapPolicy: () => gapPolicyFor("delivery-handoff", "build"), fresh: (list) => fresh.push(...list),
      },
    });
    /** Runs one run to its end, one at a time, so the finish times are in order. The wait has a limit. */
    const run = async (outcome: "ok" | "fail") => {
      const id = s.submit({ kind: "run", flow: FLOW, task: "t", repo: data, vars: { github_repo: REPO, outcome } });
      ids.push(id);
      await settle(s);
      const summary = need(s.get(id), "the run");
      return { id, summary, finishedAt: Date.parse(need(summary.finishedAt, "the finish time of the run")) };
    };
    const check = async (at: number) => {
      clock = at;
      await monitor.tick(true);
      return monitor.status.lastError;
    };
    const incidents = () => readIncidents(join(data, "monitor-incidents.json")).file.incidents.filter((i) => i.kind === "failed-runs");
    return { s, run, check, incidents, monitor, postmortemDir: join(data, "postmortems") };
  };

  const postmortems = () => gh.createdBodies().filter((b) => b.labels.includes(POSTMORTEM_LABEL));
  const gapStories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));

  it("three failed runs make one incident; a successful run ends it; then the postmortem and its gap stories, each once", async () => {
    const w = world();

    // step 1: three runs fail
    const failed = [await w.run("fail"), await w.run("fail"), await w.run("fail")];
    for (const f of failed) expect(f.summary.status, `step 1: run ${f.id} failed`).toBe("failed");
    expect(w.s.briefs().filter((b) => b.githubRepo === REPO), "step 1: the scheduler lists the runs").toHaveLength(3);
    const last = need(failed[2], "step 1: the third run").finishedAt;

    // step 2: the monitor records one open incident with the runs as evidence
    expect(await w.check(last + MIN), "step 2: the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "step 2: one incident").toHaveLength(1);
    expect(open[0], "step 2: it is open and names the repository").toMatchObject({ repo: REPO, kind: "failed-runs" });
    expect(open[0]?.end, "step 2: it has no end").toBeUndefined();
    expect(open[0]?.evidence.steps, "step 2: it names the failed step").toEqual(["build"]);
    expect(open[0]?.evidence.runs, "step 2: the three runs are the evidence").toHaveLength(3);
    expect(fresh.map((i) => i.id), "step 2: it was announced once").toEqual(open.map((i) => i.id));
    expect(acts.filter((a) => a.includes("incident recorded (failed-runs)")), "step 2: one line").toHaveLength(1);
    expect(postmortems(), "step 2: no postmortem yet").toEqual([]);

    // step 3: a successful run ends the incident; it is too early for the postmortem
    const ok = await w.run("ok");
    expect(ok.summary.status, "step 3: the run succeeded").toBe("succeeded");
    expect(await w.check(ok.finishedAt + MIN), "step 3: the monitor check ran").toBeUndefined();
    const ended = need(w.incidents()[0], "step 3: the incident");
    expect(ended.end, "step 3: it ends at the successful run").toBe(new Date(ok.finishedAt).toISOString());
    expect(acts.filter((a) => a.includes("incident over (failed-runs)")), "step 3: the end is announced once").toHaveLength(1);
    expect(postmortems(), "step 3: no postmortem yet").toEqual([]);

    // step 4: ten minutes after the end the postmortem is filed, and its gaps get their stories
    expect(await w.check(ok.finishedAt + 11 * MIN), "step 4: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 4: the incident");
    expect(postmortems().map((p) => p.title), "step 4: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(postmortemTitle(done), "step 4: the title names the incident").toMatch(/: Runs failed in a row$/);
    expect(existsSync(w.postmortemDir) ? readdirSync(w.postmortemDir) : [], "step 4: one postmortem file").toHaveLength(1);
    const ref = need(done.postmortem, "step 4: the postmortem record");
    expect(ref, "step 4: the postmortem is in the repository").toMatchObject({ repo: REPO, gapsListed: true });
    const pmIssue = need(ref.issue, "step 4: the postmortem issue number");
    const gaps = gapStories();
    expect(gaps.map((g) => g.title), "step 4: the gap stories").toEqual([gapTitle("failed-runs", "chain-test"), gapTitle("failed-runs", "retry")]);
    expect(gaps[0]?.body, "step 4: the chain-test marker").toContain(gapMarker("failed-runs", "chain-test"));
    expect(gaps[1]?.body, "step 4: the retry marker").toContain(gapMarker("failed-runs", "retry"));
    for (const g of gaps) expect(g.body, "step 4: the gap names the postmortem").toContain(`#${pmIssue}`);
    const numbers = (ref.gaps ?? []).map((g) => need(g.issue, "step 4: a gap issue number"));
    expect(numbers, "step 4: both gaps are linked").toHaveLength(2);
    const edit = gh.updatedBodies().filter((u) => u.issue === pmIssue).at(-1);
    const file = readFileSync(join(w.postmortemDir, ref.file), "utf8");
    for (const n of numbers) {
      expect(edit?.body, `step 4: the postmortem issue lists gap #${n}`).toContain(`#${n}`);
      expect(file, `step 4: the postmortem file lists gap #${n}`).toContain(`#${n}`);
    }

    // step 5: nothing is made twice
    expect(await w.check(ok.finishedAt + 20 * MIN), "step 5: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 5: 1 postmortem and 2 gap stories").toHaveLength(3);
    expect(w.incidents(), "step 5: still one incident").toHaveLength(1);
  });

  it("two failed runs and then a successful run record no incident", async () => {
    const w = world();
    await w.run("fail");
    await w.run("fail");
    const ok = await w.run("ok");
    expect(await w.check(ok.finishedAt + MIN), "the first check ran").toBeUndefined();
    expect(await w.check(ok.finishedAt + 11 * MIN), "the second check ran").toBeUndefined();
    expect(w.incidents(), "no incident").toEqual([]);
    expect(fresh, "nothing announced").toEqual([]);
    expect(gh.createdBodies(), "no postmortem and no story").toEqual([]);
    expect(existsSync(w.postmortemDir) ? readdirSync(w.postmortemDir) : [], "no postmortem file").toEqual([]);
  });
});
