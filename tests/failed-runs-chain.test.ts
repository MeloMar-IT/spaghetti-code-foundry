// The whole chain after runs failed in a row (#1245, from postmortem #1244): three runs fail through the real scheduler and
// engine → the monitor records one "failed-runs" incident → a successful run ends it → the postmortem and its gap stories.
// The second chain (#1870, postmortem #1869): runs that fail at the real wait_develop of issue-gitflow while another run holds
// the merge turn of develop, with the 8-hour wait cut to a fraction of a second.
// The third chain (#1979, postmortem #1978): runs that stop at the real findings_confirm of issue-gitflow after the second fix round.
// Real modules in one process, with the fake gh; no real GitHub. Not covered: the failure comments of a watcher, and the steps
// between run_tests_1 and findings_confirm of the real flow (test_budget_2, review_2, the security and risky steps).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { lockRoot } from "../src/engine/running.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { failure, rootFailure } from "../src/monitor/detectors.js";
import { developTurnTimeout } from "../src/monitor/develop-turn.js";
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

const SHORT_WAIT_SEC = "0.2";
const HOLDER = "holder";
const DEVELOP_LOCKED = "develop stayed locked for 8 hours — another run holds the merge turn and does not finish; look at that run";
const GITFLOW = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

function gitflowStep(id: string): ShellStep {
  const step = GITFLOW.steps.find((x) => x.id === id);
  if (step?.type !== "shell") throw new Error(`issue-gitflow has no shell step "${id}"`);
  return step;
}

/** The real wait_develop, with its one --wait-sec made short. Throws when the step no longer has exactly one. */
function shortWait(): ShellStep {
  const step = gitflowStep("wait_develop");
  if ((step.run.match(/--wait-sec \d+/g) ?? []).length !== 1) throw new Error('wait_develop must have exactly one "--wait-sec N"');
  return { ...step, run: step.run.replace(/--wait-sec \d+/, `--wait-sec ${SHORT_WAIT_SEC}`) };
}

/** The real merge_develop with its real WAIT_DEVELOP route (the other routes lead to steps this flow does not have). */
function mergeDevelop(): ShellStep {
  const step = gitflowStep("merge_develop");
  const routes = (step.routes ?? []).filter((r) => r.goto === "wait_develop");
  if (routes.length !== 1) throw new Error("merge_develop must have one route to wait_develop");
  return { ...step, jump_only: false, routes, on_success: "merged" };
}

const DEVELOP_FLOW: Flow = parseFlow(
  JSON.stringify({
    name: "chain-develop",
    workspace: "empty",
    vars: { develop_branch: "develop", feature_prefix: "feature/" },
    steps: [mergeDevelop(), shortWait(), { id: "merged", type: "shell", run: "echo merged" }],
  }),
);

const TESTS_FAILED = "echo ' Tests  1 failed | 2 passed'; echo 'result: FAILED (exit 1)'; exit 1";
const TESTS_PASSED = "echo ' Tests  3 passed'; echo 'result: PASSED'";

/** The real findings_list (the real collect pass), sending a run with findings to the fix stub instead of rule_fix. */
function findingsList(): ShellStep {
  const step = gitflowStep("findings_list");
  if (!step.run.includes('findings-list.mjs" collect')) throw new Error("findings_list must call findings-list.mjs collect");
  return { ...step, on_success: "fix_findings" };
}

// The third chain (#1979, postmortem #1978): the real findings_list and findings_confirm of issue-gitflow, with small stubs
// (the real step ids, which the real steps read as FACTORY_RAN_<ID>) for the steps around them.
const CONFIRM_FLOW: Flow = parseFlow(
  JSON.stringify({
    name: "chain-confirm",
    workspace: "empty",
    steps: [
      { id: "run_tests", type: "shell", run: TESTS_FAILED, on_success: "findings_list", on_failure: "findings_list" },
      findingsList(),
      { id: "fix_findings", type: "shell", run: "echo 'fixed what the list names'", jump_only: true, max_visits: 2, on_success: "run_tests_1" },
      {
        id: "run_tests_1", type: "shell", jump_only: true, max_visits: 2, on_success: "findings_confirm", on_failure: "findings_confirm",
        run: `if [ "$FACTORY_VAR_OUTCOME" = fixed ]; then ${TESTS_PASSED}; else ${TESTS_FAILED}; fi`,
      },
      gitflowStep("findings_confirm"),
      { id: "docs", type: "shell", run: "echo documented", jump_only: true },
    ],
  }),
);

const lock = (...args: string[]) =>
  spawnSync(resolve("tools/area-lock"), args, {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, FACTORY_LOCK_DIR: lockRoot(), FACTORY_VAR_GITHUB_REPO: REPO },
  });

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The findings of one pass in findings.json (collect or confirm). A missing or malformed section gives [], so the case fails on it. */
function findingsOf(snap: unknown, pass: string): unknown[] {
  const section = isRecord(snap) ? snap[pass] : undefined;
  if (!isRecord(section)) return [];
  const list: unknown = section.findings;
  return Array.isArray(list) ? list : [];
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
    try {
      if (s) await settle(s);
    } finally {
      try {
        // Letting go of a lock nobody holds is a no-op; a failing release would block the next case.
        expect(lock("release", HOLDER).status, "the holder let go of the merge turn").toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    }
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
    const runOf = async (flow: Flow, vars: Record<string, string>) => {
      const id = s.submit({ kind: "run", flow, task: "t", repo: data, vars });
      ids.push(id);
      await settle(s);
      const summary = need(s.get(id), "the run");
      return { id, summary, finishedAt: Date.parse(need(summary.finishedAt, "the finish time of the run")) };
    };
    const run = (outcome: "ok" | "fail") => runOf(FLOW, { github_repo: REPO, outcome });
    const runDevelop = () => runOf(DEVELOP_FLOW, { github_repo: REPO, issue: "6" });
    const runConfirm = (outcome: "fail" | "fixed") => runOf(CONFIRM_FLOW, { github_repo: REPO, outcome });
    const check = async (at: number) => {
      clock = at;
      await monitor.tick(true);
      return monitor.status.lastError;
    };
    const incidents = () => readIncidents(join(data, "monitor-incidents.json")).file.incidents.filter((i) => i.kind === "failed-runs");
    return { s, data, run, runDevelop, runConfirm, check, incidents, monitor, postmortemDir: join(data, "postmortems") };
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

  it("runs that cannot get develop in time fail at the real wait_develop; one incident names it; then the postmortem and its gap stories", async () => {
    vi.stubEnv("AREA_LOCK_POLL_MS", "50");
    const w = world();

    // step 0: another run holds the merge turn; the wait of the step is short
    const holderDir = join(w.data, "holder");
    mkdirSync(holderDir);
    writeFileSync(join(holderDir, "run.json"), JSON.stringify({ status: "running" }));
    expect(lock("acquire", HOLDER, holderDir, "@develop", "--wait-sec", "0").status, "step 0: the holder takes the merge turn").toBe(0);
    const waitStep = DEVELOP_FLOW.steps.find((x) => x.id === "wait_develop") as ShellStep;
    expect(waitStep.run.match(/--wait-sec [\d.]+/g), "step 0: the wait is short").toEqual([`--wait-sec ${SHORT_WAIT_SEC}`]);
    const route = (DEVELOP_FLOW.steps[0] as ShellStep).routes;
    expect(route, "step 0: the real route to wait_develop").toEqual([{ if: "^WAIT_DEVELOP\\s*$", goto: "wait_develop" }]);

    // step 1: three runs fail at wait_develop
    const failed = [await w.runDevelop(), await w.runDevelop(), await w.runDevelop()];
    for (const f of failed) {
      expect(f.summary.status, `step 1: run ${f.id} failed`).toBe("failed");
      expect(f.summary.history.map((h) => h.id), "step 1: the history").toEqual(["merge_develop", "wait_develop"]);
      expect(f.summary.history[0]?.output, "step 1: merge_develop sends the run to the wait").toMatch(/^WAIT_DEVELOP$/m);
      expect(failure(f.summary).step, "step 1: the failed step").toBe("wait_develop");
      const rec = need(f.summary.history[1], "step 1: the wait_develop record");
      expect(rec.ok, "step 1: wait_develop failed").toBe(false);
      expect(rec.output, "step 1: the message of the incident").toContain(DEVELOP_LOCKED);
      expect(rec.output, "step 1: the line of area-lock").toContain("TIMEOUT: waiting for run holder (@develop)");
      expect(developTurnTimeout(rootFailure(f.summary)), "step 1: the detector of #1878 reads it").toBe("holder");
    }
    const last = need(failed[2], "step 1: the third run").finishedAt;

    // step 2: one open incident naming wait_develop
    expect(await w.check(last + MIN), "step 2: the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "step 2: one incident").toHaveLength(1);
    expect(open[0], "step 2: it names the repository").toMatchObject({ repo: REPO, kind: "failed-runs" });
    expect(open[0]?.end, "step 2: it has no end").toBeUndefined();
    expect(open[0]?.evidence.steps, "step 2: it names the failed step").toEqual(["wait_develop"]);
    expect(open[0]?.evidence.runs, "step 2: the three runs are the evidence").toHaveLength(3);
    expect(fresh.map((i) => i.id), "step 2: it was announced once").toEqual(open.map((i) => i.id));
    expect(postmortems(), "step 2: no postmortem yet").toEqual([]);

    // step 3: the holder lets go, a successful run ends the incident
    expect(lock("release", HOLDER).status, "step 3: the holder lets go").toBe(0);
    const ok = await w.run("ok");
    expect(ok.summary.status, "step 3: the run succeeded").toBe("succeeded");
    expect(await w.check(ok.finishedAt + MIN), "step 3: the monitor check ran").toBeUndefined();
    expect(need(w.incidents()[0], "step 3: the incident").end, "step 3: it ends at the successful run").toBe(new Date(ok.finishedAt).toISOString());
    expect(postmortems(), "step 3: no postmortem yet").toEqual([]);

    // step 4: the postmortem names the step; both gap stories are filed
    expect(await w.check(ok.finishedAt + 11 * MIN), "step 4: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 4: the incident");
    expect(postmortems().map((p) => p.title), "step 4: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(postmortemTitle(done), "step 4: the title").toMatch(/: Runs failed in a row$/);
    const ref = need(done.postmortem, "step 4: the postmortem record");
    expect(readFileSync(join(w.postmortemDir, ref.file), "utf8"), "step 4: the timeline names the step").toContain("failed at step `wait_develop`");
    expect(gapStories().map((g) => g.title), "step 4: the gap stories").toEqual([gapTitle("failed-runs", "chain-test"), gapTitle("failed-runs", "retry")]);

    // step 5: nothing is made twice
    expect(await w.check(ok.finishedAt + 20 * MIN), "step 5: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 5: 1 postmortem and 2 gap stories").toHaveLength(3);
  });

  it("runs that keep a blocking finding after the second fix round fail at the real findings_confirm; one incident names it; then the postmortem and its gap stories", async () => {
    const w = world();

    // step 0: the real steps keep their shape
    const confirm = CONFIRM_FLOW.steps.find((x) => x.id === "findings_confirm") as ShellStep;
    expect(confirm.routes, "step 0: the real route to the second fix round").toEqual([{ if: "^NEXT: fix$", goto: "fix_findings" }]);
    expect(confirm, "step 0: the real exits of findings_confirm").toMatchObject({ on_success: "docs", on_failure: "fail", max_visits: 2, jump_only: true });
    expect(confirm.run, "step 0: the second round is asked for").toContain('confirm "{{run.dir}}" --second-round');
    expect((CONFIRM_FLOW.steps.find((x) => x.id === "findings_list") as ShellStep).on_success, "step 0: the list leads to the fix").toBe("fix_findings");

    // step 1: three runs stop at the second visit of findings_confirm
    const failed = [await w.runConfirm("fail"), await w.runConfirm("fail"), await w.runConfirm("fail")];
    for (const f of failed) {
      const h = f.summary.history;
      expect(f.summary.status, `step 1: run ${f.id} failed`).toBe("failed");
      expect(h.map((x) => x.id), "step 1: the history").toEqual([
        "run_tests", "findings_list", "fix_findings", "run_tests_1", "findings_confirm", "fix_findings", "run_tests_1", "findings_confirm",
      ]);
      expect(h[1]?.output, "step 1: the collect pass asks for a fix").toMatch(/^NEXT: fix$/m);
      expect(h[4]?.ok, "step 1: the first confirm passes").toBe(true);
      expect(h[4]?.output, "step 1: the second fix round is offered").toMatch(/^NEXT: fix$/m);
      expect(h[7]?.ok, "step 1: the second confirm fails").toBe(false);
      expect(h[7]?.output, "step 1: the stop line").toContain("FINDINGS_STOP: story — the confirm pass failed: 1 blocking finding(s) left after the last fix round");
      expect(failure(f.summary).step, "step 1: the failed step").toBe("findings_confirm");
      const snap: unknown = JSON.parse(readFileSync(join(f.summary.runDir, "findings.json"), "utf8"));
      expect(findingsOf(snap, "collect")[0], "step 1: the collect pass kept the blocker").toMatchObject({ id: "T1", blocking: true });
      expect(findingsOf(snap, "confirm")[0], "step 1: the confirm pass found it again").toMatchObject({ id: "T1", blocking: true });
    }
    const last = need(failed[2], "step 1: the third run").finishedAt;

    // step 2: one open incident naming findings_confirm
    expect(await w.check(last + MIN), "step 2: the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "step 2: one incident").toHaveLength(1);
    expect(open[0], "step 2: it names the repository").toMatchObject({ repo: REPO, kind: "failed-runs" });
    expect(open[0]?.end, "step 2: it has no end").toBeUndefined();
    expect(open[0]?.evidence.steps, "step 2: it names the failed step").toEqual(["findings_confirm"]);
    expect(open[0]?.evidence.runs, "step 2: the three runs are the evidence").toHaveLength(3);
    expect(fresh.map((i) => i.id), "step 2: it was announced once").toEqual(open.map((i) => i.id));
    expect(postmortems(), "step 2: no postmortem yet").toEqual([]);

    // step 3: a run whose tests pass after the fix goes through the real findings_confirm and ends the incident
    const ok = await w.runConfirm("fixed");
    expect(ok.summary.status, "step 3: the run succeeded").toBe("succeeded");
    expect(ok.summary.history.map((x) => x.id).slice(-3), "step 3: the end of the history").toEqual(["run_tests_1", "findings_confirm", "docs"]);
    expect(ok.summary.history.find((x) => x.id === "findings_confirm")?.output, "step 3: nothing is left").toContain("FINDINGS_LEFT: 0 (0 block)");
    expect(await w.check(ok.finishedAt + MIN), "step 3: the monitor check ran").toBeUndefined();
    expect(need(w.incidents()[0], "step 3: the incident").end, "step 3: it ends at the successful run").toBe(new Date(ok.finishedAt).toISOString());
    expect(postmortems(), "step 3: no postmortem yet").toEqual([]);

    // step 4: the postmortem names the step; both gap stories are filed
    expect(await w.check(ok.finishedAt + 11 * MIN), "step 4: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 4: the incident");
    expect(postmortems().map((p) => p.title), "step 4: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(postmortemTitle(done), "step 4: the title").toMatch(/: Runs failed in a row$/);
    const ref = need(done.postmortem, "step 4: the postmortem record");
    expect(readFileSync(join(w.postmortemDir, ref.file), "utf8"), "step 4: the timeline names the step").toContain("failed at step `findings_confirm`");
    expect(gapStories().map((g) => g.title), "step 4: the gap stories").toEqual([gapTitle("failed-runs", "chain-test"), gapTitle("failed-runs", "retry")]);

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
