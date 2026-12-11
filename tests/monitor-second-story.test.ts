import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RestIssue } from "../src/github.js";
import type { Names } from "../src/monitor/clean.js";
import { episodeOf, type Finding, type FindingInvestigation } from "../src/monitor/findings.js";
import { adoptIssue, Reporter } from "../src/monitor/report.js";
import { markerFor } from "../src/monitor/story.js";
import { NOT_DIFFERENT_TODO } from "../src/monitor/story-shape.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

// A problem that came back after its bug story was fixed (#1360): the second story, and what a person gets after two tries.
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };
const CLEAN = { scan: async (t: string) => t };
const NOW = new Date(2026, 9, 1, 12, 0, 0);
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
const FP = "restart-loop|a";

const BUG = {
  verdict: "bug" as const,
  title: "The timer of the watcher check is never cleared",
  cause: "The timer is not cleared.",
  where: [] as string[],
  criteria: ["The timer is cleared when the watcher stops."],
  verify: "npm test -- tests/watcher-move.test.ts",
};

/** A finding whose story #41 was closed, whose fix ran (the clock started) and whose problem came back. */
const cameBack = (over: Partial<Finding> = {}): Finding => ({
  detector: "restart-loop", fingerprint: FP, severity: "critical", summary: "A run restarts in a loop.", about: "foundry",
  evidence: { counts: { runs: 2 }, lines: ["exit code 1"] }, firstSeen: hours(-100), lastSeen: NOW.toISOString(), count: 5, streak: 5, gone: false, tries: 1,
  report: {
    repo: TARGET, issue: 41, url: `https://github.com/${TARGET}/issues/41`, at: hours(-50), seen: 3, lookedAt: hours(-1), closedAt: hours(-20), fixCommit: "a".repeat(40),
    clockAt: hours(-10), clockWhy: "update", seenAfter: hours(-2), attempt: { title: "Stop the restart loop of the first story", cause: "The run is resumed at once." }, changed: ["src/queue/watcher.ts"],
  },
  ...over,
});

describe("the second story of a problem that came back", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let asked: Finding[];
  let verdict: Partial<FindingInvestigation> & { verdict: FindingInvestigation["verdict"] };
  let names: Names;
  let before = 0;

  const cfg = () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: { per_day: 9, per_check: 3 } } }).monitor;
  const reporter = (investigate = true) => new Reporter({
    config: cfg, buildLabel: () => "go", names: () => names, builtinSteps: () => ({}), log: () => {}, clean: CLEAN,
    ...(investigate ? { investigate: async (f: Finding, t: string, now: Date) => { asked.push(f); return { episode: episodeOf(f), ...verdict, at: now.toISOString(), for: t }; } } : {}),
  });
  const bodies = () => gh.createdBodies().slice(before).map((b) => b.body);
  /** Story #41 is closed on GitHub at the time the finding says. */
  const closedOnGitHub = (f: Finding) => {
    const issue: FakeIssue = {
      number: f.report!.issue, state: "closed", state_reason: "completed", title: "Stop the restart loop of the first story", body: `The first story.\n\n${markerFor(f.fingerprint)}`,
      labels: [{ name: "bug" }], html_url: f.report!.url, created_at: f.report!.at, closed_at: f.report!.closedAt!,
    };
    gh.setBugIssues([issue]);
  };
  const run = async (f: Finding, r = reporter()) => {
    closedOnGitHub(f);
    return (await r.report([f], NOW, () => {})).findings[0]!;
  };

  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    before = gh.createdBodies().length;
    gh.setBugIssues([]);
    asked = [];
    verdict = { ...BUG, tried: "It waited before a run was resumed, but the timer kept running.", different: "This one clears the timer when the watcher stops." };
    names = NAMES;
  });

  it("a buildable story has Tried before with the earlier story, its files, and what was tried and how this one differs", async () => {
    const f = await run(cameBack());
    expect(asked).toHaveLength(1);
    expect(bodies()).toHaveLength(1);
    const body = bodies()[0]!;
    expect(body).toContain("## Tried before\n");
    for (const part of ["Story #41", "Stop the restart loop of the first story", "`src/queue/watcher.ts`", "**Inferred:** It waited before a run was resumed", "**This story's line:** This one clears the timer"]) {
      expect(body).toContain(part);
    }
    // After Context, before Evidence.
    expect(body.indexOf("## Context")).toBeLessThan(body.indexOf("## Tried before"));
    expect(body.indexOf("## Tried before")).toBeLessThan(body.indexOf("## Evidence"));
    // The new story stores what it tried.
    expect(f.report).toMatchObject({ attempt: { title: BUG.title, cause: BUG.cause } });
    expect(f.report!.issue).not.toBe(41);
  });

  it("a stored title with a name registered after it was stored is left out of the story", async () => {
    names = { ...NAMES, users: ["Marvin Gardenia"] };
    await run(cameBack({ report: { ...cameBack().report!, attempt: { title: "Gardenia hotfix for the restart loop" } } }));
    expect(bodies()[0]).toContain("## Tried before");
    expect(bodies()[0]).not.toMatch(/gardenia/i);
  });

  it.each([
    ["no different line", { different: undefined }],
    ["no account of what was tried", { tried: undefined }],
  ])("an answer with %s makes no story: a person decides, with the follow-up to-do", async (_name, over) => {
    verdict = { ...verdict, ...over };
    const f = await run(cameBack());
    expect(bodies()).toEqual([]);
    expect(f.needsYou).toBeDefined();
    expect(f.due).toBeUndefined();
    expect(f.investigation).toMatchObject({ verdict: "person", why: "not_buildable", todo: NOT_DIFFERENT_TODO });
  });

  it("a problem that never had a story needs no different line", async () => {
    verdict = { ...BUG };
    const { report: _earlier, tries: _tries, ...fresh } = cameBack();
    const f = await reporter().report([fresh as Finding], NOW, () => {});
    expect(asked).toHaveLength(1);
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).not.toContain("## Tried before");
    expect(f.findings[0]!.report).toBeDefined();
  });

  it("with investigation off the template story has Tried before with the monitor's facts", async () => {
    await run(cameBack(), reporter(false));
    expect(asked).toEqual([]);
    const body = bodies()[0]!;
    expect(body).toContain("## What happened");
    expect(body).toContain("## Tried before\n");
    expect(body).toContain("Story #41");
    expect(body).toContain("`src/queue/watcher.ts`");
    expect(body).toContain("take a different line");
  });

  it("after two tries no third story is made and no investigation is asked; both stories keep what they tried", async () => {
    const first = cameBack();
    const second = cameBack({
      tries: 2, earlier: [{ repo: TARGET, issue: 41, closedAt: first.report!.closedAt, attempt: { title: "Stop the restart loop of the first story" }, changed: ["src/queue/watcher.ts"] }],
      report: { ...first.report!, issue: 42, url: `https://github.com/${TARGET}/issues/42`, attempt: { title: BUG.title, cause: BUG.cause }, changed: ["src/queue/timer.ts"] },
    });
    const f = await run(second);
    expect(asked).toEqual([]);
    expect(bodies()).toEqual([]);
    expect(f.needsYou).toBeDefined();
    expect(f.earlier).toMatchObject([{ issue: 41, attempt: { title: "Stop the restart loop of the first story" } }]);
    expect(f.report).toMatchObject({ issue: 42, attempt: { title: BUG.title } });
  });

  it("an issue taken up after a lost save stores its title as what it tried", () => {
    const f = cameBack({ report: undefined, tries: 0 });
    const issue = { number: 77, state: "open", state_reason: null, title: "The story that was made before the save was lost", html_url: `https://github.com/${TARGET}/issues/77`, created_at: hours(-1), closed_at: null, body: "x", labels: [] } as unknown as RestIssue;
    adoptIssue(f, issue, TARGET, NOW.toISOString());
    expect(f.report).toMatchObject({ issue: 77, attempt: { title: "The story that was made before the save was lost" } });
    // A title with a hidden comment is not kept.
    const g = cameBack({ report: undefined, tries: 0 });
    adoptIssue(g, { ...issue, title: "Odd <!-- x --> title" } as RestIssue, TARGET, NOW.toISOString());
    expect(g.report!.attempt).toBeUndefined();
  });
});
