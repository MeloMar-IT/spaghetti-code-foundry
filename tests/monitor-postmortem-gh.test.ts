// Postmortem issues against the fake gh: filed once, adopted after a lost save, pending while GitHub or a target is missing.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { NO_NAMES, type Names } from "../src/monitor/clean.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { postmortemMarker } from "../src/monitor/postmortem.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const ago = (min: number) => later(-min).toISOString();
const A = "acme/alpha";
const B = "acme/beta";
const ID = "0123456789ab";
const incident = (over: Partial<Incident> = {}): Incident => ({
  id: ID, kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k", start: ago(90), seenAt: ago(90),
  summary: "3 runs of acme/app failed in a row.", evidence: {}, ...over,
});

describe("postmortem issues", () => {
  // One fake gh for the file: its git remote is slow to make. Each test starts from an empty repository and its own folder.
  let gh: ReturnType<typeof fakeGithub>;
  let file: string;
  let names: Names;
  let sources: IncidentSources;
  let logs: string[];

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
    names = { ...NO_NAMES, repos: ["acme/app"] };
    logs = [];
    sources = { file, postmortemsDir: join(dir, "postmortems"), repairsFile: join(dir, "repairs.jsonl"), names: () => names, clean: { scan: async (t) => t } };
    saveIncidents({ version: 1, incidents: [incident()] }, file);
  });
  afterEach(() => {
    delete process.env.FAKE_GH_FAIL_API;
    delete sources.ghTimeoutMs;
  });

  const check = (target: string | undefined, now = NOW) =>
    checkPostmortems({ now, load: () => undefined, findings: [], target, sources, log: (l) => logs.push(l), act: () => {} });
  const ref = (n = 0) => readIncidents(file).file.incidents[n]!.postmortem!;
  /** Forgets that the issue was filed, as after a save that was lost. */
  const lose = (attemptRepo = A) => {
    const data = readIncidents(file).file;
    const { repo: _r, issue: _i, url: _u, ...rest } = data.incidents[0]!.postmortem!;
    data.incidents[0]!.postmortem = { ...rest, attempt: { repo: attemptRepo, at: NOW.toISOString(), pages: 1 } };
    saveIncidents(data, file);
  };
  const issue = (n: number, body = "other", created = NOW.toISOString()): FakeIssue => ({
    number: n, state: "open", state_reason: null, title: "t", body, labels: [], html_url: `https://github.com/${A}/issues/${n}`, created_at: created, closed_at: null,
  });

  it("files once, with the label and the marker", async () => {
    await check(A);
    await check(A, later(1));
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]).toMatchObject({ title: "Postmortem 2026-06-10: Runs failed in a row", labels: ["postmortem"] });
    expect(gh.createdBodies()[0]!.body).toContain(postmortemMarker(ID));
    expect(gh.createdBodies()[0]!.body).not.toContain("acme");
    expect(gh.labels()).toContain("postmortem");
    expect(ref()).toMatchObject({ repo: A, issue: 101 });
    expect(ref().attempt).toBeUndefined();
  });

  it("adopts the issue after a lost save: closed, without its label, past the first page, and after the target changed", async () => {
    await check(A);
    const made = gh.bugIssues()[0]!;
    // 120 newer issues push it to the second page.
    gh.setBugIssues([{ ...made, state: "closed", labels: [] }, ...Array.from({ length: 120 }, (_, n) => issue(200 + n))]);
    lose();
    await check(B, later(1)); // one page of A does not reach it
    expect(ref().issue).toBeUndefined();
    expect(ref().attempt).toMatchObject({ repo: A, pages: 2 });
    await check(B, later(2));
    expect(ref()).toMatchObject({ repo: A, issue: made.number });
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("files in the new target only after the old one has none, with no name of the old one", async () => {
    await check(undefined);
    expect(ref().issue).toBeUndefined();
    // A person added the name of the old target to the file; the cleaner takes it out again.
    const dir = sources.postmortemsDir!;
    const path = join(dir, readdirSync(dir)[0]!);
    writeFileSync(path, `${readFileSync(path, "utf8")}\nSee \`${A}\`.\n`);
    names = { ...names, repos: [...names.repos, A] };
    lose(A);
    await check(B, later(1));
    expect(ref()).toMatchObject({ repo: B });
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]!.body).not.toContain("alpha");
    expect(gh.createdBodies()[0]!.body).toContain("See (left out).");
  });

  it("stays pending without a target or GitHub, and files exactly one eight days later", async () => {
    await check(undefined);
    expect(readdirSync(sources.postmortemsDir!)).toHaveLength(1);
    for (const [n, what] of ["list", "create"].entries()) {
      process.env.FAKE_GH_FAIL_API = what;
      await check(A, later(n + 1));
      expect(ref().issue).toBeUndefined();
    }
    delete process.env.FAKE_GH_FAIL_API;
    await check(A, later(8 * 24 * 60));
    await check(A, later(8 * 24 * 60 + 1));
    expect(gh.createdBodies()).toHaveLength(1);
    expect(ref().issue).toBe(101);
  });

  it("ends a call that hangs by its time limit, and goes on at the next check", async () => {
    const release = gh.hold("/issues?");
    sources.ghTimeoutMs = 300;
    await check(A);
    expect(ref().triedAt).toBeDefined();
    expect(gh.createdBodies()).toEqual([]);
    release();
    delete sources.ghTimeoutMs;
    await check(A, later(1));
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("files at most one issue per check", async () => {
    saveIncidents({ version: 1, incidents: [incident(), incident({ id: "bbbbbbbbbbbb", key: "k2" })] }, file);
    await check(A);
    expect(gh.createdBodies()).toHaveLength(1);
    await check(A, later(1));
    expect(gh.createdBodies()).toHaveLength(2);
  });

  it("goes from failed runs to a file and one issue through the monitor, and not again after a restart", async () => {
    saveIncidents({ version: 1, incidents: [] }, file);
    const dir = sources.postmortemsDir!.replace(/\/postmortems$/, "");
    const out = sources.postmortemsDir!;
    const names3 = ["r1", "r2", "r3"];
    const briefs = names3.map((n, i) => {
      const at = ago(90 - i);
      return { runId: n, dirName: n, flow: "f", status: "failed", startedAt: at, finishedAt: at, updatedAt: at, runDir: `/x/${n}`, githubRepo: "acme/app" };
    });
    const scheduler = new Scheduler({ runsDir: join(dir, "runs"), config: () => ConfigSchema.parse({}) } as unknown as ConstructorParameters<typeof Scheduler>[0]);
    Object.assign(scheduler, {
      briefs: () => briefs,
      briefsAsync: async () => briefs,
      getStrict: (d: string) => scheduler.get(d),
      get: (d: string) => ({ dirName: d, runId: d, flow: "f", vars: { github_repo: "acme/app" }, status: "failed", startedAt: ago(90), finishedAt: briefs.find((b) => b.dirName === d)?.finishedAt, history: [{ id: "build", status: "failed", error: "exit code 1" }] }),
    });
    let signIns = 0;
    const monitor = () =>
      new Monitor(WatcherSchema.parse({ id: "monitor", source: "monitor" }), {
        scheduler, watchers: () => [], thresholds: () => ConfigSchema.parse({ monitor: { report_to: A } }).monitor, log: (l) => logs.push(l),
        file: join(dir, "monitor-findings.json"), now: () => NOW, detectors: [],
        // The production cleaner and secret scan.
        incidents: { ...sources, clean: undefined, baseReds: () => [], ciReds: () => [], signIn: async (fn) => (signIns++, fn()) },
      });
    await monitor().tick();
    expect(readdirSync(out), logs.join("\n")).toHaveLength(1);
    const text = readFileSync(join(out, readdirSync(out)[0]!), "utf8");
    expect(text).toContain("exit code 1");
    expect(text).not.toContain("acme");
    expect(gh.createdBodies(), logs.join("\n")).toHaveLength(1);
    expect(signIns).toBe(1);
    await monitor().tick();
    expect(gh.createdBodies()).toHaveLength(1);
    expect(readdirSync(out)).toHaveLength(1);
  });
});
