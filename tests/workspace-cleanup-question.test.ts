import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { listRunBriefs, loadRun, saveRun, type RunStatus, type RunSummary } from "../src/engine/state.js";
import { cleanWorkspaces, QUESTION_KEEP_DAYS, questionKeepDays, waitsForReliabilityAnswer, type WorkspaceCleanupOptions } from "../src/engine/workspace-cleanup.js";
import { parseFlow } from "../src/flow/load.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const WHY = "waits for an answer to a reliability question";
const QUESTION = 'stopped at step "reliability_question" — needs attention';

let tmp: string;
let runsDir: string;
let n = 0;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ws-question-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const EMPTY_FLOW = "name: f\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: \"true\"}\n";

/** A run on disk with a workspace folder that holds a file. */
function makeRun(status: RunStatus, endedDaysAgo: number, reason?: string): RunSummary {
  const runId = `20261201-1300${String(++n).padStart(2, "0")}-abcd`;
  const runDir = join(runsDir, runId);
  const workdir = join(runDir, "workspace");
  mkdirSync(join(workdir, "src"), { recursive: true });
  writeFileSync(join(workdir, "src", "big.txt"), "x".repeat(100));
  const s: RunSummary = {
    runId, flow: "f", task: "t", status, startedAt: ago(endedDaysAgo + 0.1), finishedAt: ago(endedDaysAgo), reason,
    vars: {}, repo: "", history: [], totalCostUsd: 0, runDir, workdir, state: { next: null, steps: {}, visits: {} },
    flowDef: parseFlow(EMPTY_FLOW),
  };
  saveRun(s);
  return s;
}

/** The run on disk; a missing one fails the test at once. */
function loaded(runId: string): RunSummary {
  const s = loadRun(runsDir, runId);
  if (!s) throw new Error(`run ${runId} is not on disk`);
  return s;
}
const question = (days: number) => makeRun("stopped", days, QUESTION);

const opts = (over: Partial<WorkspaceCleanupOptions> = {}): WorkspaceCleanupOptions => ({
  runsDir, days: () => 3, now: () => NOW, isBusy: () => false, isScheduled: () => false, holders: () => new Set(), yieldTurn: async () => {},
  candidates: (match) => listRunBriefs(runsDir).filter(match),
  remove: (dir) => rm(dir, { recursive: true, force: true }),
  ...over,
});
const hasWorkspace = (s: RunSummary) => existsSync(join(s.runDir, "workspace"));

describe("the clean-up and a run that waits for an answer to a reliability question (#1811)", () => {
  it("keeps at least 14 days, or the configured days when longer", () => {
    expect(QUESTION_KEEP_DAYS).toBe(14);
    expect(questionKeepDays(3)).toBe(14);
    expect(questionKeepDays(30)).toBe(30);
  });

  it("knows a run that waits: stopped at reliability_question, with or without a sub-flow prefix", () => {
    expect(waitsForReliabilityAnswer({ status: "stopped", reason: QUESTION })).toBe(true);
    expect(waitsForReliabilityAnswer({ status: "stopped", reason: 'stopped at step "deliver/reliability_question" — needs attention' })).toBe(true);
    expect(waitsForReliabilityAnswer({ status: "failed", reason: QUESTION })).toBe(false);
    expect(waitsForReliabilityAnswer({ status: "stopped", reason: 'stopped at step "review" — needs attention' })).toBe(false);
    expect(waitsForReliabilityAnswer({ status: "stopped", reason: 'stopped at step "ask_for_info" — needs attention' })).toBe(false);
    expect(waitsForReliabilityAnswer({ status: "stopped" })).toBe(false);
  });

  it("keeps a question run past the normal period and removes a normal stopped run", async () => {
    const q = question(5);
    const plain = makeRun("stopped", 5, 'stopped at step "review" — needs attention');
    const r = await cleanWorkspaces(opts());
    expect(r.kept).toEqual([{ runId: q.runId, why: WHY }]);
    expect(r.removed).toEqual([plain.runId]);
    expect(hasWorkspace(q)).toBe(true);
    expect(loaded(q.runId).workspaceRemovedAt).toBeUndefined();
  });

  it("does not apply the low-disk rule to a question run", async () => {
    const young = question(2);
    const old = question(10);
    const failed = makeRun("failed", 2);
    const r = await cleanWorkspaces(opts({ diskLow: () => true }));
    expect(r.removed).toEqual([failed.runId]);
    expect(hasWorkspace(young)).toBe(true);
    expect(hasWorkspace(old)).toBe(true);
  });

  it("keeps it until 14 days have passed on an advanced clock, then removes it and says when", async () => {
    const s = question(0);
    const at = (days: number) => opts({ now: () => NOW + days * DAY, diskLow: () => true });
    for (const days of [4, 13.9]) {
      const r = await cleanWorkspaces(at(days));
      expect(r.removed).toEqual([]);
      expect(hasWorkspace(s)).toBe(true);
    }
    const r = await cleanWorkspaces(at(15));
    expect(r.removed).toEqual([s.runId]);
    expect(hasWorkspace(s)).toBe(false);
    expect(loaded(s.runId).workspaceRemovedAt).toBe(new Date(NOW + 15 * DAY).toISOString());
  });

  it("uses the configured days when they are longer than 14", async () => {
    const young = question(20);
    const old = question(31);
    const r = await cleanWorkspaces(opts({ days: () => 30 }));
    expect(r.removed).toEqual([old.runId]);
    expect(hasWorkspace(young)).toBe(true);
  });

  it("checks again under the driver lock: a run that became a question stop is kept", async () => {
    const s = makeRun("failed", 20);
    const r = await cleanWorkspaces(opts({
      isScheduled: () => {
        saveRun({ ...s, status: "stopped", reason: QUESTION, finishedAt: ago(5) });
        return false;
      },
    }));
    expect(r.kept).toEqual([{ runId: s.runId, why: WHY }]);
    expect(r.removed).toEqual([]);
    expect(hasWorkspace(s)).toBe(true);
  });
});

describe("a resume after the clean-up goes on from the uncommitted changes (#1811)", () => {
  const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
  const cfg: Config = ConfigSchema.parse({ protected_branches: [] });

  it("keeps the changes of the coder through a low-disk clean-up", async () => {
    const flow = parseFlow(`
name: t
workspace: empty
steps:
  - id: code
    type: shell
    run: git init -q && echo one > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit -qm one && echo two > a.txt && echo new > new.txt
  - id: reliability_question
    type: shell
    run: echo asked
    on_success: stop
    resume_from: address_reliability
  - id: address_reliability
    type: shell
    run: git status --porcelain && cat a.txt
`);
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const s = await runFlow(flow, { task: "t", repo, runsDir, claudeBin, config: cfg });
    expect([s.status, s.reason]).toEqual(["stopped", QUESTION]);
    if (!s.finishedAt) throw new Error("the stopped run has no finishedAt");
    const later = Date.parse(s.finishedAt) + 5 * DAY;
    const r = await cleanWorkspaces(opts({ now: () => later, diskLow: () => true }));
    expect(r.kept).toEqual([{ runId: s.runId, why: WHY }]);
    expect(r.removed).toEqual([]);
    const done = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: cfg });
    expect(done.status).toBe("succeeded");
    const out = done.history.find((h) => h.id === "address_reliability")?.output ?? "";
    expect(out).toContain(" M a.txt");
    expect(out).toContain("?? new.txt");
    expect(out).toContain("two");
    expect(done.workspaceRemovedAt).toBeUndefined();
  });
});
