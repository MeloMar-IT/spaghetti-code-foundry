// Stories for the gaps of a postmortem against the fake gh: one per gap, a covered gap is linked, the autonomy level, no duplicates.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AUTONOMY_LEVELS } from "../src/governance/autonomy.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import type { RunSummary } from "../src/engine/state.js";
import { gapMarker } from "../src/monitor/gaps.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { failedRun as runRecord } from "./helpers/failed-run.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const A = "acme/alpha";
const ID = "0123456789ab";
const incident = (over: Partial<Incident> = {}): Incident => ({
  id: ID, kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k", start: new Date(NOW.getTime() - 90 * 60_000).toISOString(),
  seenAt: NOW.toISOString(), summary: "3 runs of acme/app failed in a row.", evidence: {}, ...over,
});

/** A run that failed at `step` with `error`, `minutes` before NOW. */
const failedRun = (error: string, minutes: number, step: string): RunSummary =>
  runRecord({ runId: `run-${minutes}`, step, error, at: new Date(NOW.getTime() - minutes * 60_000).toISOString() });

describe("stories for the gaps of a postmortem", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let file: string;
  let sources: IncidentSources;
  let logs: string[];
  let level: (typeof AUTONOMY_LEVELS)[number];
  let epic: number | undefined;
  let runs: Record<string, RunSummary>;

  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    const dir = mkdtempSync(join(gh.tmp, "case-"));
    file = join(dir, "monitor-incidents.json");
    logs = [];
    runs = {};
    level = "delivery-handoff";
    epic = 1038;
    sources = {
      file, postmortemsDir: join(dir, "postmortems"), repairsFile: join(dir, "repairs.jsonl"), names: () => ({ ...NO_NAMES, repos: ["acme/app"] }),
      clean: { scan: async (t) => t }, gapPolicy: () => gapPolicyFor(level, "build"),
    };
    saveIncidents({ version: 1, incidents: [incident()] }, file);
  });
  afterEach(() => {
    delete process.env.FAKE_GH_FAIL_API;
  });

  const check = (now = NOW, target: string | undefined = A) =>
    checkPostmortems({ now, load: (d) => runs[d], findings: [], target, epic, sources, log: (l) => logs.push(l), act: () => {} });
  const ref = () => readIncidents(file).file.incidents[0]!.postmortem!;
  const stories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));
  const fileText = () => readFileSync(join(sources.postmortemsDir!, readdirSync(sources.postmortemsDir!)[0]!), "utf8");

  it("files one story per gap, with the epic and the build label, and lists them in the file and the issue", async () => {
    await check();
    // The postmortem is issue 101; the two stories are 102 and 103.
    expect(stories()).toHaveLength(2);
    expect(stories().map((s) => s.title)).toEqual(["Add a test of the real chain after: Runs failed in a row", "Add a retry after: Runs failed in a row"]);
    for (const s of stories()) {
      expect(s.labels).toEqual(["enhancement", "postmortem-gap", "build"]);
      expect(s.body).toContain("**Epic:** #1038");
      expect(s.body).toContain("Postmortem: #101");
    }
    expect(stories()[0]!.body).toContain(gapMarker("failed-runs", "chain-test"));
    expect(ref().gaps).toMatchObject([{ kind: "chain-test", repo: A, issue: 102 }, { kind: "retry", repo: A, issue: 103 }]);
    expect(ref().gapsListed).toBe(true);
    expect(fileText()).toMatch(/## Gaps[\s\S]*Add a test of the real chain after: Runs failed in a row: story #102[\s\S]*Add a retry after: Runs failed in a row: story #103/);
    const edit = gh.updatedBodies().at(-1)!;
    expect(edit.issue).toBe(101);
    expect(edit.body).toContain("story #102");
    expect(edit.body).toContain("story #103");
    expect(edit.body).not.toContain("acme");
    expect(gh.labels()).toEqual(expect.arrayContaining(["postmortem-gap", "enhancement", "build"]));
  });

  it("links a gap that an open story covers, and files no story for it", async () => {
    const open: FakeIssue = {
      number: 40, state: "open", state_reason: null, title: "Add a retry", body: `Earlier.\n\n${gapMarker("failed-runs", "retry")}`,
      labels: [{ name: "postmortem-gap" }] as never, html_url: `https://github.com/${A}/issues/40`, created_at: "2026-06-01T00:00:00Z", closed_at: null,
    };
    gh.setBugIssues([open]);
    await check();
    expect(stories()).toHaveLength(1);
    expect(stories()[0]!.title).toContain("real chain");
    expect(ref().gaps![1]).toMatchObject({ kind: "retry", issue: 40, covered: true });
    expect(ref().gaps![1]!.held).toBeUndefined();
    expect(fileText()).toContain("Add a retry after: Runs failed in a row: story #40, an open story that was there already");
  });

  it.each(AUTONOMY_LEVELS)("at the level %s: the build label and the epic only when it allows a story to be built", async (lvl) => {
    level = lvl;
    await check();
    const allowed = lvl === "delivery-handoff";
    expect(stories()).toHaveLength(2);
    for (const s of stories()) {
      expect(s.labels.includes("build")).toBe(allowed);
      expect(s.body.includes("**Epic:**")).toBe(allowed);
    }
    expect(ref().gaps!.map((g) => g.held === true)).toEqual([!allowed, !allowed]);
    // Listed in any case.
    expect(ref().gapsListed).toBe(true);
  });

  it("files no duplicates when checked again, nor after a crash that lost the answer or the save", async () => {
    await check();
    await check(later(1));
    expect(stories()).toHaveLength(2);
    // A save was lost: the record forgets the second story but knows it may have been made.
    const data = readIncidents(file).file;
    const p = data.incidents[0]!.postmortem!;
    p.gaps![1] = { kind: "retry", attempt: true };
    delete p.gapsListed;
    saveIncidents(data, file);
    await check(later(2));
    expect(stories()).toHaveLength(2);
    expect(ref().gaps![1]).toMatchObject({ kind: "retry", issue: 103 });
    expect(ref().gaps![1]!.covered).toBeUndefined();
    expect(ref().gapsListed).toBe(true);
    // A crash between the two stories: the record has only the first.
    const again = readIncidents(file).file;
    again.incidents[0]!.postmortem!.gaps = [{ kind: "chain-test", repo: A, issue: 102 }, { kind: "retry" }];
    delete again.incidents[0]!.postmortem!.gapsListed;
    saveIncidents(again, file);
    await check(later(3));
    // No story is made twice for the gap that was found; the other is linked as one that was there already.
    expect(stories()).toHaveLength(2);
  });

  it("keeps the gaps pending while GitHub fails, and goes on at the next check", async () => {
    // The postmortem issue is filed first (no policy: no gap story yet), then GitHub fails.
    const policy = sources.gapPolicy;
    delete sources.gapPolicy;
    await check();
    sources.gapPolicy = policy;
    process.env.FAKE_GH_FAIL_API = "create";
    await check(later(1));
    expect(stories()).toEqual([]);
    expect(ref().gapsTriedAt).toBeDefined();
    expect(ref().gapsListed).toBeUndefined();
    delete process.env.FAKE_GH_FAIL_API;
    await check(later(2));
    expect(stories()).toHaveLength(2);
    expect(ref().gapsListed).toBe(true);
  });

  it("files no gap story without a policy, and no epic line without an epic", async () => {
    delete sources.gapPolicy;
    await check();
    expect(stories()).toEqual([]);
    sources.gapPolicy = () => gapPolicyFor("delivery-handoff", "build");
    epic = undefined;
    await check(later(1));
    expect(stories()).toHaveLength(2);
    expect(stories()[0]!.body).not.toContain("Epic");
  });

  const withEvidence = (evidence: Incident["evidence"]) => saveIncidents({ version: 1, incidents: [incident({ evidence })] }, file);

  it("names the failed step and a redacted error in each story (#1973)", async () => {
    // A fake token and a fake home path; the injected redactor removes them the way the live redactor removes real ones.
    const secret = "fake-token-for-test";
    sources.clean = {
      scan: async (t) => t,
      redactor: () => ({ redact: (t: string) => t.replaceAll(secret, "<token>").replaceAll("/Users/alice/app", "<path>") }),
    };
    runs = { r1: failedRun("exit code 1", 30, "test"), r2: failedRun(`token ${secret} in /Users/alice/app`, 10, "test") };
    withEvidence({ runs: ["r1", "r2"], steps: ["test"] });
    await check();
    expect(stories()).toHaveLength(2);
    for (const s of stories()) {
      expect(s.body).toContain("### What failed");
      expect(s.body).toContain("Step `test`");
      expect(s.body).toContain("<token>");
      expect(s.body).toContain("<path>");
      expect(s.body).not.toContain(secret);
      expect(s.body).not.toContain("/Users/");
    }
  });
});
