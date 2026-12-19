import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { FlowSchema } from "../src/flow/schema.js";
import type { Names } from "../src/monitor/clean.js";
import { DETECTORS, type DetectorInput } from "../src/monitor/detectors.js";
import { mergeFindings, type Finding } from "../src/monitor/findings.js";
import { Reporter } from "../src/monitor/report.js";
import { markerFor, moreLinesLeftOut } from "../src/monitor/story.js";
import { fakeGithub } from "./helpers/fake-github.js";

/**
 * The whole chain of a bug story: a failed shell step's output, the real detector, the real redactor and secret scan,
 * the Reporter and the fake gh. What is checked is the text that reached GitHub.
 */

const NOW = new Date("2026-10-01T12:00:00Z");
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: ["Jane Doe"], emails: ["jane@globex.example"], repos: [TARGET, "globex/payroll"], watchers: [], complete: true };
// A clearly fake Slack-shaped value: only the real secret scan catches it. The marker tells the push scan it is a test value.
const FAKE_TOKEN = "xoxb-fake-test-value-0123"; // factory:allow-secret
const ERROR = "output did not match pass_if /ok/";
const OUTPUT = [
  "collecting the suite",
  "AssertionError: expected 2 to be 3",
  `npm ERR! denied for token ${FAKE_TOKEN}`,
  "cannot push to globex/payroll as Jane Doe jane@globex.example",
  "failed to open D:\\work\\x.log",
  "",
].join("\n");

const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const failedRun = (): RunSummary => ({
  runId: "20261001-115500-abcd",
  flow: "issue-gitflow",
  flowDef: FlowSchema.parse({ name: "issue-gitflow", steps: [{ id: "build", type: "shell", run: "true" }] }),
  task: "t",
  repo: "/tmp/none",
  status: "failed",
  startedAt: ago(10),
  finishedAt: ago(5),
  reason: `step "build" failed: ${ERROR}`,
  vars: { github_repo: TARGET },
  history: [{ id: "build", type: "shell", visit: 1, ok: false, error: ERROR, output: OUTPUT, startedAt: ago(6), durationMs: 1, logFile: "x" }],
  totalCostUsd: 0,
  state: { next: null, steps: {}, visits: {} },
  runDir: "/tmp/none",
});

/** The findings the Monitor would keep for the failed run. */
function detected(): Finding[] {
  const detector = DETECTORS.find((d) => d.name === "unexplained-failure");
  if (!detector) throw new Error("no unexplained-failure detector");
  const input: DetectorInput = {
    now: NOW, asleep: false, config: ConfigSchema.parse({}).monitor, runs: [failedRun()], watchers: [], log: [],
    queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon",
  };
  return mergeFindings([], detector.run(input), NOW).findings;
}

// No `clean` and no `guard`: the live redactor and tools/secret-scan do the cleaning.
const reporter = () =>
  new Reporter({
    config: () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: { per_day: 3, per_check: 1 } } }).monitor,
    buildLabel: () => "go",
    names: () => NAMES,
    builtinSteps: () => ({ "issue-gitflow": ["build"] }),
    log: () => {},
  });

function expectSafeStory(story: { title: string; body: string } | undefined): void {
  if (!story) throw new Error("no story was made");
  const lines = story.body.split("\n");
  expect(lines).toContain("expected 2 to be 3");
  expect(lines).toContain("npm … denied for token <token>");
  expect(lines).toContain("cannot push to another repository as <user> <email>");
  expect(story.body).toContain("output did not match pass_if");
  expect(story.body).toContain(moreLinesLeftOut(1));
  const text = `${story.title}\n${story.body}`;
  for (const bad of ["globex", "payroll", "Jane", "Doe", "jane@", "xoxb", "fake-test-value", "D:\\", "x.log", "collecting the suite"]) {
    expect(text).not.toContain(bad);
  }
}

describe("the story of a failed shell step, from its output to the issue body", () => {
  // One fake GitHub per file: building it runs git. The issues it holds are cleared before each test.
  let gh: ReturnType<typeof fakeGithub>;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => gh.setBugIssues([]));

  /** The bodies the fake gh was asked to create during this test. */
  const createdSince = (before: number) => gh.createdBodies().slice(before);

  it("is filed by the automatic check with only the safe error lines", async () => {
    const before = gh.createdBodies().length;
    const [found] = detected();
    if (!found) throw new Error("the detector found nothing");
    expect(found.detector).toBe("unexplained-failure");
    // The raw token is still in the evidence: the cleaning has something to remove.
    expect(found.evidence.lines).toHaveLength(5);
    expect(found.evidence.lines?.join("\n")).toContain(FAKE_TOKEN);

    // A minor finding is ripe after three days.
    const result = await reporter().report([{ ...found, days: ["2026-09-29", "2026-09-30", "2026-10-01"] }], NOW, () => {});

    expect(result.made).toBe(1);
    const made = createdSince(before);
    expect(made).toHaveLength(1);
    expect(made[0]?.labels).toEqual(["bug", "go"]);
    expect(made[0]?.body).toContain(markerFor(found.fingerprint));
    expectSafeStory(made[0]);
  });

  it("has the same safe text when an admin asks for the story now", async () => {
    const before = gh.createdBodies().length;
    const list = detected();
    const [found] = list;
    if (!found) throw new Error("the detector found nothing");

    const result = await reporter().storyNow(list, found.fingerprint, NOW, "admin-1", () => {});

    expect(result).toMatchObject({ ok: true, made: true });
    const made = createdSince(before);
    expect(made).toHaveLength(1);
    expectSafeStory(made[0]);
  });
});
