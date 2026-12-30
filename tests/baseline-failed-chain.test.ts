// The chain of runs that stop because the tests fail before any change (#2094, from postmortem #2093): the real baseline_tests and
// baseline_failed of issue-gitflow run through the real scheduler and engine → the monitor records one "failed-runs" incident that
// names baseline_failed → a green run ends it → the postmortem and its gap stories, each once.
// Real: both steps (and the tools they call), the scheduler, the engine, the monitor; the fake gh. Stubs with the real ids:
// pull_ticket (writes the issue text) and done. Not covered: the steps before pull_ticket, and the red-base hold of a watcher.
// test-budget: the red runs run a real test command twice and several node tools, so the file takes longer than a unit test.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { failureSummary } from "../src/failure.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { causeSigns, noCommonCause } from "../src/monitor/common-cause.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { failure, rootFailure } from "../src/monitor/detectors.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { readIncidents, type Incident } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { POSTMORTEM_LABEL, postmortemTitle } from "../src/monitor/postmortem.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { settle } from "./helpers/confirm-chain.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { realGit, toolPath } from "./helpers/tool-path.js";

const REPO = "acme/app";
const MIN = 60_000;
const GITFLOW = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

const MKDIR = "mkdir -p target";
const RED_CMD = [
  MKDIR,
  "printf '<testsuite tests=\"1\"><testcase classname=\"a.B\" name=\"c\"><failure message=\"x\">boom</failure></testcase></testsuite>' > target/TEST-a.xml",
  "exit 1",
].join("\n");
const GREEN_CMD = [MKDIR, "printf '<testsuite tests=\"1\"><testcase classname=\"a.B\" name=\"c\"/></testsuite>' > target/TEST-a.xml", "exit 0"].join("\n");

function gitflowStep(id: string): ShellStep {
  const step = GITFLOW.steps.find((x) => x.id === id);
  if (step?.type !== "shell") throw new Error(`issue-gitflow has no shell step "${id}"`);
  return step;
}

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** The flow: the real baseline_tests and baseline_failed, with stubs that have the real ids around them. */
function baselineChainFlow(): Flow {
  return parseFlow(
    JSON.stringify({
      name: "chain-baseline",
      workspace: "inplace",
      steps: [
        { id: "pull_ticket", type: "shell", run: "printf 'Add a button.\\n' > \"{{run.dir}}/issue-body.md\"", on_success: "baseline_tests" },
        { ...gitflowStep("baseline_tests"), on_success: "done" },
        gitflowStep("baseline_failed"),
        { id: "done", type: "shell", run: "echo done", jump_only: true },
      ],
    }),
  );
}

/** A git repository with a develop branch and an origin/develop that equals it. */
function makeRepo(dir: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const r = spawnSync(realGit(), args, { cwd: repo, encoding: "utf8", timeout: 20_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git("init", "-q", "-b", "develop");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(repo, ".git", "info", "exclude"), "target/\n");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
  return repo;
}

describe("the chain of runs stopped by red tests before any change (baseline_failed)", { timeout: 180_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let originalPath: string | undefined;
  let scheduler: Scheduler | undefined;
  let acts: string[];
  let fresh: Incident[];
  const ids: string[] = [];

  beforeAll(() => {
    // A git that works comes first on PATH for the fake gh and for the steps (#2091); gh.restore() puts back the PATH it saw.
    originalPath = process.env.PATH;
    process.env.PATH = toolPath(originalPath ?? "");
    gh = fakeGithub();
  });
  afterAll(() => {
    gh.restore();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  beforeEach(() => {
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    acts = [];
    fresh = [];
  });
  afterEach(async () => {
    // A run still going when a case ends is cancelled, and nothing starts any more.
    const s = scheduler;
    scheduler = undefined;
    for (const id of ids.splice(0)) s?.cancel(id);
    s?.close();
    if (s) await settle(s);
  });

  const world = () => {
    const data = mkdtempSync(join(gh.tmp, "chain-"));
    const repo = makeRepo(data);
    const flow = baselineChainFlow();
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
    const run = async (outcome: "red" | "green") => {
      const vars = {
        github_repo: REPO, issue: "6", develop_branch: "develop", github_tests: "no", reuse_test_results: "no",
        quick_test_cmd: "", test_slots: "0", static_check_cmd: "off", test_cmd: outcome === "red" ? RED_CMD : GREEN_CMD,
      };
      const id = s.submit({ kind: "run", flow, task: "t", repo, vars });
      ids.push(id);
      await settle(s, 60_000);
      const summary = need(s.get(id), "the run");
      return { id, summary, finishedAt: Date.parse(need(summary.finishedAt, "the finish time of the run")) };
    };
    const check = async (at: number) => {
      clock = at;
      await monitor.tick(true);
      return monitor.status.lastError;
    };
    const incidents = () => readIncidents(join(data, "monitor-incidents.json")).file.incidents.filter((i) => i.kind === "failed-runs");
    return { flow, run, check, incidents, postmortemDir: join(data, "postmortems") };
  };

  const postmortems = () => gh.createdBodies().filter((b) => b.labels.includes(POSTMORTEM_LABEL));
  const gapStories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));

  it("three runs stop at baseline_failed; one incident names it; a green run ends it; then the postmortem and its gap stories, each once", async () => {
    const w = world();

    // step 0: the real steps keep their shape
    const tests = w.flow.steps.find((x) => x.id === "baseline_tests") as ShellStep;
    const stop = w.flow.steps.find((x) => x.id === "baseline_failed") as ShellStep;
    expect(tests.on_failure, "step 0: baseline_tests fails to baseline_failed").toBe("baseline_failed");
    expect(tests.run, "step 0: the known-red pass is there").toContain('baseline-tests" known-red');
    expect(tests.run, "step 0: the red pass is there").toContain('baseline-tests" red');
    expect(stop, "step 0: the real exits of baseline_failed").toMatchObject({ jump_only: true, on_failure: "fail", resume_from: "pull_ticket" });
    expect(GITFLOW.steps.some((x) => x.id === stop.resume_from), "step 0: the resume point exists in the real flow").toBe(true);

    // step 1: three runs stop at baseline_failed
    const failed = [await w.run("red"), await w.run("red"), await w.run("red")];
    for (const f of failed) {
      const h = f.summary.history;
      expect(f.summary.status, `step 1: run ${f.id} failed`).toBe("failed");
      expect(h.map((x) => x.id), "step 1: the run stopped at baseline_failed").toEqual(["pull_ticket", "baseline_tests", "baseline_failed"]);
      const rec = need(h[1], "step 1: the baseline_tests record");
      expect(rec.ok, "step 1: baseline_tests failed").toBe(false);
      expect(rec.output, "step 1: the stop line").toContain("BASELINE: stopped — the issue names no failing tests to fix");
      expect(rec.output, "step 1: the failing test is named").toContain("a.B.c");
      expect(h[2]?.output, "step 1: the stop text").toContain("The tests already fail on develop before any change — not starting.");
      expect(failure(f.summary).step, "step 1: the failed step").toBe("baseline_failed");
      expect(rootFailure(f.summary).step, "step 1: the root of the failure").toBe("baseline_tests");
      const why = failureSummary(f.summary);
      expect(why.cause, "step 1: the cause").toBe("code");
      expect(why.why, "step 1: the reason").toContain("The tests failed before any change");
    }
    const signs = failed.map((f) => causeSigns(f.summary));
    for (const s of signs) expect(s.length, "step 1: each run has signs of a cause").toBeGreaterThan(0);
    expect(noCommonCause(signs), "step 1: the runs are not mixed (#1973)").toBe(false);
    const last = need(failed[2], "step 1: the third run").finishedAt;

    // step 2: the monitor records one open incident naming baseline_failed
    expect(await w.check(last + MIN), "step 2: the monitor check ran").toBeUndefined();
    const open = w.incidents();
    expect(open, "step 2: one incident").toHaveLength(1);
    expect(open[0], "step 2: it names the repository").toMatchObject({ repo: REPO, kind: "failed-runs" });
    expect(open[0]?.end, "step 2: it has no end").toBeUndefined();
    expect(open[0]?.evidence.steps, "step 2: it names the failed step").toEqual(["baseline_failed"]);
    expect(open[0]?.evidence.runs, "step 2: the three runs are the evidence").toHaveLength(3);
    expect(fresh.map((i) => i.id), "step 2: it was announced once").toEqual(open.map((i) => i.id));
    expect(postmortems(), "step 2: no postmortem yet").toEqual([]);

    // step 3: a green run ends the incident
    const ok = await w.run("green");
    expect(ok.summary.status, "step 3: the run succeeded").toBe("succeeded");
    expect(ok.summary.history.map((x) => x.id), "step 3: the history").toEqual(["pull_ticket", "baseline_tests", "done"]);
    expect(ok.summary.history[1]?.output, "step 3: the tests passed").toContain("result: PASSED");
    expect(await w.check(ok.finishedAt + MIN), "step 3: the monitor check ran").toBeUndefined();
    expect(need(w.incidents()[0], "step 3: the incident").end, "step 3: it ends at the green run").toBe(new Date(ok.finishedAt).toISOString());
    expect(postmortems(), "step 3: no postmortem yet").toEqual([]);

    // step 4: the postmortem names the step; both gap stories are filed
    expect(await w.check(ok.finishedAt + 11 * MIN), "step 4: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 4: the incident");
    expect(postmortems().map((p) => p.title), "step 4: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(postmortemTitle(done), "step 4: the title").toMatch(/: Runs failed in a row$/);
    const ref = need(done.postmortem, "step 4: the postmortem record");
    const pmIssue = need(ref.issue, "step 4: the postmortem issue number");
    expect(readFileSync(join(w.postmortemDir, ref.file), "utf8"), "step 4: the timeline names the step").toContain("failed at step `baseline_failed`");
    const gaps = gapStories();
    expect(gaps.map((g) => g.title), "step 4: the gap stories").toEqual([gapTitle("failed-runs", "chain-test"), gapTitle("failed-runs", "retry")]);
    expect(gaps[0]?.body, "step 4: the chain-test marker").toContain(gapMarker("failed-runs", "chain-test"));
    expect(gaps[0]?.body, "step 4: the chain-test story says what failed").toContain("### What failed");
    expect(gaps[0]?.body, "step 4: the chain-test story names the step").toContain("- Step `baseline_failed`:");
    for (const g of gaps) expect(g.body, "step 4: the gap names the postmortem").toContain(`#${pmIssue}`);

    // step 5: nothing is made twice
    expect(await w.check(ok.finishedAt + 20 * MIN), "step 5: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 5: 1 postmortem and 2 gap stories").toHaveLength(3);
    expect(w.incidents(), "step 5: still one incident").toHaveLength(1);
  });
});
