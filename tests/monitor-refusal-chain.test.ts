import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { FlowSchema } from "../src/flow/schema.js";
import type { Names } from "../src/monitor/clean.js";
import { mergeFindings } from "../src/monitor/findings.js";
import { Reporter } from "../src/monitor/report.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { SloInputCache } from "../src/monitor/slo-input.js";
import { LINES_LEFT_OUT, markerFor } from "../src/monitor/story.js";
import { DENIED_HINT_CHARS } from "../src/steps/claude.js";
import { fakeGithub } from "./helpers/fake-github.js";

/**
 * The chain for refused shell commands: refusals saved in run records (`git -p rm privatefile`, and commands cut at the
 * hint limit inside an open quote), the SLO input, the real `repeated-tool-denial` detector, the live redactor and
 * tools/secret-scan, the Reporter and the fake gh. What is checked is the text that reached GitHub.
 */

const NOW = new Date("2026-10-01T12:00:00Z");
const TARGET = "acme/app";
// None of the private words of the refusals is here: the word filter must not be what hides a leak.
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [TARGET], watchers: [], complete: true };
const config = ConfigSchema.parse({});
const PRIVATE = ["privatefile", "-p rm", "Erika", "Musterfrau", "/Users", "salaries", "quarterly", "bonus"];

const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
/** What the Claude step saves for a refused command: spaces collapsed, cut at the hint limit. */
const cut = (hint: string) => `Bash: ${hint.replace(/\s+/g, " ").slice(0, DENIED_HINT_CHARS)}`;

const CUT = [
  cut('git commit -m "Erika Musterfrau wrote the quarterly salaries and bonus export for every team" -q'),
  cut('rm "/Users/Erika Musterfrau/salaries-2026/quarterly bonus export of the whole company.csv"'),
  cut('"/Users/Erika Musterfrau/bin/quarterly-salaries-export-of-the-bonus-numbers-for-every-team-in-the-company" --all'),
];
const DENIED = ["Bash: git -p rm privatefile", ...CUT];
const LINES = ["tool Bash", "command ?: 3 refusals", "command git commit: 3 refusals", "command git rm: 3 refusals", "command rm: 3 refusals"];

let gh: ReturnType<typeof fakeGithub>;
let runsDir = "";

/** Three failed runs with the refusals, saved and read back from disk. */
function recordedRuns(): RunSummary[] {
  const out: RunSummary[] = [];
  for (let i = 0; i < 3; i++) {
    const runId = `20261001-11550${i}-abcd`;
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId,
      flow: "issue-gitflow",
      flowDef: FlowSchema.parse({ name: "issue-gitflow", steps: [{ id: "build", type: "claude", prompt: "p" }] }),
      task: "t",
      repo: join(runsDir, "repo"),
      status: "failed",
      startedAt: ago(30),
      finishedAt: ago(10),
      reason: 'step "build" failed',
      vars: { github_repo: TARGET },
      history: [{ id: "build", type: "claude", visit: 1, ok: false, output: "", startedAt: ago(20), durationMs: 60_000, logFile: "x", denied: DENIED }],
      totalCostUsd: 0,
      state: { next: null, steps: {}, visits: {} },
      runDir,
    });
    const loaded = loadRun(runsDir, runId);
    if (!loaded) throw new Error(`run ${runId} was not saved`);
    out.push(loaded);
  }
  return out;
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

describe("refused shell commands, from the run record to the issue body", () => {
  beforeAll(() => {
    gh = fakeGithub();
    runsDir = join(gh.tmp, "refusal-runs");
  });
  afterAll(() => {
    try {
      rmSync(runsDir, { recursive: true, force: true });
    } finally {
      gh.restore();
    }
  });

  it("publishes the names of refused commands and none of their arguments", async () => {
    const runs = recordedRuns();
    for (const run of runs) {
      expect(run.history[0]?.denied).toEqual(DENIED);
    }
    for (const d of CUT) {
      const hint = d.slice("Bash: ".length);
      expect(hint).toHaveLength(DENIED_HINT_CHARS);
      expect((hint.match(/"/g) ?? []).length).toBe(1);
    }

    const built = await new SloInputCache().build(runs, new Map(), NOW, config.monitor);
    expect(built.measures).toHaveLength(3);
    for (const m of built.measures) {
      expect(m.toolDenials?.map((t) => ({ tool: t.tool, commands: t.commands }))).toEqual([{ tool: "Bash", commands: ["git rm", "git commit", "rm", "?"] }]);
    }

    const detector = SLO_DETECTORS.find((d) => d.name === "repeated-tool-denial");
    if (!detector) throw new Error("no repeated-tool-denial detector");
    const found = detector.run({
      now: NOW, asleep: false, config: config.monitor, runs: [], watchers: [], log: [],
      queue: { pending: [], active: [], concurrency: 1 }, monitorId: "m", ...built,
    });
    expect(found).toHaveLength(1);
    const [finding] = found;
    if (!finding) throw new Error("the detector found nothing");
    expect(finding.evidence.lines).toEqual(LINES);
    expect(finding.evidence.counts).toMatchObject({ denials: 12, runs: 3 });

    const before = gh.createdBodies().length;
    const list = mergeFindings([], found, NOW).findings;
    const [kept] = list;
    if (!kept) throw new Error("no finding was kept");
    const result = await reporter().storyNow(list, kept.fingerprint, NOW, "admin-1", () => {});
    expect(result).toMatchObject({ ok: true, made: true });

    const made = gh.createdBodies().slice(before);
    expect(made).toHaveLength(1);
    const story = made[0];
    if (!story) throw new Error("no story was made");
    expect(story.body).toContain(markerFor(kept.fingerprint));
    const lines = story.body.split("\n");
    for (const line of LINES) expect(lines).toContain(line);
    expect(story.body).not.toContain(LINES_LEFT_OUT);
    expect(story.body).not.toContain("more log line");
    const text = `${story.title}\n${story.body}`;
    for (const bad of PRIVATE) expect(text).not.toContain(bad);
  });
});
