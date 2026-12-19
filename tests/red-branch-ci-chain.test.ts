// The chain of a develop branch that stayed red on GitHub CI (#1328, after #1258): two failed Actions runs → the watcher's CI read
// (ci-watch.json, one bug story) → the red-branch incident after an hour → the postmortem and its gap stories → a green run closes
// the story and the incident ends. Real modules in one process, with the fake gh; no flow run starts (scheduler concurrency 0).
// The incident sources are the production ones (redBranchSources).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ciReds, ciWatchFile, readCi, writeCi } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { checkIncidents, redBranchSources, type IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { alertsOfIncidents } from "../src/server/alert-service.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const MIN = 60_000;
const REPO = "acme/app";
const FAKE_VARS = ["FAKE_GH_ACTION_RUNS", "FAKE_GH_ACTION_JOBS", "FAKE_GH_JOB_LOG", "FAKE_GH_STORIES", "FAKE_GH_COMMENTS_FROM_LOG"];

describe("the red CI chain, from two failed runs on develop to the end of the incident", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let saved: Record<"FACTORY_HOME" | "FACTORY_NO_NOTIFY", string | undefined>;
  let scheduler: Scheduler;
  let dir: string;
  let fresh: Incident[];
  let acts: string[];
  const cfg = (): Config => ({ ...ConfigSchema.parse({ protected_branches: [] }), concurrency: 0 });
  const runsDir = () => join(gh.tmp, "runs");
  const iso = (ms: number) => new Date(ms).toISOString();
  const at = (t0: number, min: number) => new Date(t0 + min * MIN);
  const run = (id: number, conclusion: string, when: number) =>
    ({ id, workflow_id: 7, name: "Build", path: ".github/workflows/build.yml", event: "push", conclusion, created_at: iso(when) });

  const watcher = () => new Watcher(WatcherSchema.parse({
    id: "w", github_repo: REPO, flow: "issue-gitflow", max_per_tick: 5, vars: { test_cmd: "true" },
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const file = () => join(dir, "monitor-incidents.json");
  const sources = (): IncidentSources => ({
    file: file(), repairsFile: join(dir, "repairs.json"), postmortemsDir: join(dir, "postmortems"),
    ...redBranchSources(runsDir(), () => new Set([REPO])),
    fresh: (list) => fresh.push(...list),
    names: () => ({ ...NO_NAMES, repos: [REPO] }),
    gapPolicy: () => ({ allowed: true, buildLabel: "claude-factory" }),
    clean: { scan: async (t) => t },
  });
  const check = (now: Date) => checkIncidents({ now, briefs: [], load: () => undefined, findings: [], sources: sources(), log: () => {}, act: (m) => acts.push(m) });
  const postmortems = (now: Date) => checkPostmortems({ now, load: () => undefined, findings: [], target: REPO, sources: sources(), log: () => {}, act: (m) => acts.push(m) });
  const incidents = () => readIncidents(file()).file.incidents.filter((i) => i.kind === "red-branch");
  const queued = () => scheduler.queue().pending.map((p) => p.issue);

  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY };
    home = mkdtempSync(join(tmpdir(), "red-ci-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    gh = fakeGithub();
  });
  beforeEach(() => {
    rmSync(runsDir(), { recursive: true, force: true });
    rmSync(ciWatchFile(runsDir()), { force: true });
    mkdirSync(runsDir(), { recursive: true });
    dir = mkdtempSync(join(gh.tmp, "case-"));
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    resetIssueListReads();
    process.env.FAKE_GH_STORIES = "1";
    process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
    fresh = [];
    acts = [];
  });
  afterEach(() => {
    for (const key of FAKE_VARS) delete process.env[key];
  });
  afterAll(() => {
    gh.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("two red CI runs on develop: a CI story, a red-branch incident after an hour with its postmortem and gap stories; a green run closes the story and ends the incident", async () => {
    const t0 = Date.now() - 5 * MIN;
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop: [run(2, "failure", t0 + MIN), run(1, "failure", t0)] });
    process.env.FAKE_GH_ACTION_JOBS = JSON.stringify({ jobs: [{ id: 5, name: "unit", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] });
    process.env.FAKE_GH_JOB_LOG = "expected 2, got 3";
    scheduler = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });

    const w = watcher();
    await w.tick();
    expect(w.status.lastError, "step 1: the watcher check ends without an error").toBeUndefined();
    expect(ciReds(ciWatchFile(runsDir())), "step 1: ci-watch.json holds the red develop").toEqual([{ repo: REPO, workflow: 7, name: "Build", branch: "develop", since: iso(t0), runId: 2, story: expect.any(Number) }]);
    const made = gh.createdBodies().filter((b) => b.title === "GitHub CI fails: Build on develop");
    expect(made, "step 1: one CI story is created").toHaveLength(1);
    expect(made[0]?.body, "step 1: it carries the ci-watch marker").toContain("claude-factory ci-watch=");
    const story = gh.bugIssues()[0];
    expect(story?.state, "step 1: the story is open").toBe("open");
    expect(ciReds(ciWatchFile(runsDir()))[0]?.story, "step 1: the red develop names its story").toBe(story?.number);
    expect(queued(), "step 1: the story is queued").toContain(String(story?.number));

    await check(at(t0, 30));
    expect(incidents(), "step 2: no incident before the hour is over").toEqual([]);
    await check(at(t0, 61));
    const found = incidents();
    expect(found.map((i) => ({ repo: i.repo, end: i.end })), "step 2: one open red-branch incident").toEqual([{ repo: REPO, end: undefined }]);
    expect(found[0]?.start, "step 2: it starts with the first red run").toBe(iso(t0));
    expect(found[0]?.evidence.branch, "step 2: it names the branch").toBe("develop");
    expect(found[0]?.evidence.workflowRuns, "step 2: it names the run").toEqual([2]);
    expect(fresh, "step 2: fresh is told once").toHaveLength(1);
    expect(acts.filter((a) => a.startsWith("incident recorded (red-branch)")), "step 2: it is announced once").toHaveLength(1);
    expect(alertsOfIncidents(fresh, at(t0, 61)), "step 2: a red develop is no urgent alert").toEqual([]);
    await check(at(t0, 61));
    expect(incidents(), "step 2: a second check records no second incident").toHaveLength(1);
    expect(fresh, "step 2: fresh is not told again").toHaveLength(1);

    await postmortems(at(t0, 62));
    const ref = incidents()[0]?.postmortem;
    const titles = gh.createdBodies().map((b) => b.title);
    expect(readdirSync(join(dir, "postmortems")), "step 3: one postmortem file").toHaveLength(1);
    expect(titles.filter((t) => /^Postmortem \d{4}-\d{2}-\d{2}: A branch stayed red$/.test(t)), "step 3: one postmortem issue").toHaveLength(1);
    expect(titles, "step 3: the detector gap story").toContain("Add a detector after: A branch stayed red");
    expect(titles, "step 3: the chain-test gap story").toContain("Add a test of the real chain after: A branch stayed red");
    expect(ref?.issue, "step 3: the postmortem issue is saved").toBeDefined();
    expect(ref?.gapsListed, "step 3: the gaps are listed").toBe(true);
    const gapIssues = (ref?.gaps ?? []).map((g) => g.issue);
    expect(gapIssues.length, "step 3: both gaps have a story").toBe(2);
    expect(gapIssues.every((n) => n !== undefined), "step 3: both gap references are saved").toBe(true);
    const text = readFileSync(join(dir, "postmortems", readdirSync(join(dir, "postmortems"))[0]!), "utf8");
    const edited = gh.updatedBodies().find((u) => u.issue === ref?.issue)?.body ?? "";
    for (const n of gapIssues) {
      expect(text, `step 3: the postmortem file links story #${n}`).toContain(`#${n}`);
      expect(edited, `step 3: the postmortem issue links story #${n}`).toContain(`#${n}`);
    }

    // The next CI read is due after 15 minutes: move the last read back instead of waiting.
    const stored = readCi(ciWatchFile(runsDir()), REPO)!;
    writeCi(ciWatchFile(runsDir()), REPO, { ...stored, checkedAt: iso(Date.parse(stored.checkedAt) - 16 * MIN) });
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop: [run(3, "success", t0 + 6 * MIN), run(2, "failure", t0 + MIN), run(1, "failure", t0)] });
    await w.tick();
    expect(w.status.lastError, "step 4: the second watcher check ends without an error").toBeUndefined();
    expect(ciReds(ciWatchFile(runsDir())), "step 4: nothing is red in ci-watch.json").toEqual([]);
    expect(gh.bugIssues().find((i) => i.number === story?.number)?.state, "step 4: the CI story is closed").toBe("closed");
    const over = at(t0, 63);
    await check(over);
    expect(incidents(), "step 4: still one incident").toHaveLength(1);
    expect(incidents()[0]?.end, "step 4: the incident ends").toBe(over.toISOString());
    expect(acts.some((a) => a.startsWith("incident over (red-branch)")), "step 4: the end is announced").toBe(true);
  });
});
