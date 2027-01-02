import { describe, expect, it } from "vitest";
import { refusedCommandReason } from "../src/agents/command-allow.js";
import type { RunSummary } from "../src/engine/state.js";
import { runNextStep } from "../src/next-step.js";
import { defaultsToNote, isNothingToAnswerNote, isRefusedCommandStop, nothingToAnswerComment, nothingToAnswerMarker, postsFailureComment, refusedStop } from "../src/queue/blocked-stop.js";
import { labelFor, labelNames } from "../src/queue/status-labels.js";
import { questionedDuringRun } from "../src/queue/waiting-issues.js";
import { actsFor, buildTurn } from "../src/your-turn.js";

const L = labelNames({});
const PLAIN = refusedCommandReason("fix_findings", "npx foo");
const STORY = refusedCommandReason("fix_findings", "npx foo", "Run npx foo");
const run = (reason: string | undefined, over: Partial<RunSummary> = {}): RunSummary => ({
  runId: "r1", flow: "f", flowDef: { name: "f", steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: "4" }, repo: "/x", status: "stopped", runDir: "/x/r1", reason,
  startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [], ...over,
} as unknown as RunSummary);

describe("refusedStop", () => {
  it("reads the step of a plain reason and of a story reason", () => {
    expect(refusedStop(PLAIN)).toEqual({ step: "fix_findings", storyAsks: false });
    expect(refusedStop(STORY)).toEqual({ step: "fix_findings", storyAsks: true });
  });
  it("reads a step id of any length the flow schema allows, and a sub-flow step", () => {
    const long = `s${"a".repeat(149)}`;
    expect(refusedStop(refusedCommandReason(long, "npx foo"))).toEqual({ step: long, storyAsks: false });
    expect(refusedStop(refusedCommandReason("sub/fix_findings", "npx foo"))?.step).toBe("sub/fix_findings");
  });
  it("is undefined for any other reason", () => {
    expect(refusedStop('stopped at step "ask_for_info" — needs attention')).toBeUndefined();
    expect(refusedStop(undefined)).toBeUndefined();
    expect(refusedStop("step \"a b\" is blocked by a refused command: x")).toBeUndefined();
  });
  it("stays fast on a long reason without a match", () => {
    const t = Date.now();
    expect(refusedStop("step \"".repeat(20_000))).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(2000);
  });
  it("only a stopped run counts", () => {
    expect(isRefusedCommandStop({ status: "stopped", reason: PLAIN })).toBe(true);
    expect(isRefusedCommandStop({ status: "failed", reason: PLAIN })).toBe(false);
  });
});

describe("labelFor", () => {
  it("a refused command stop is failed, also when the command holds a word that means another stop", () => {
    expect(labelFor(run(PLAIN), L)).toBe(L.failed);
    expect(labelFor(run(refusedCommandReason("s", "magick interrupted.png out.png")), L)).toBe(L.failed);
    expect(labelFor(run(refusedCommandReason("s", "echo daily budget")), L)).toBe(L.failed);
  });
  it("other stops keep their label", () => {
    expect(labelFor(run('stopped at step "review" — needs attention'), L)).toBe(L.needsInfo);
    expect(labelFor(run("daily budget used up"), L)).toBe(L.queued);
    expect(labelFor(run("boom", { status: "failed" }), L)).toBe(L.failed);
  });
});

describe("the record of a refused command stop", () => {
  const next = (reason: string) => runNextStep(run(reason), { watched: true, failedLabel: L.failed });
  it("is stopped, for You, names the step and not the command, and offers the retry", () => {
    const n = next(PLAIN);
    expect(n).toMatchObject({ kind: "stopped", who: "You", refusedStep: "fix_findings" });
    expect(n.why).toContain("fix_findings");
    expect(n.action).toBe("Allow the command, then retry from the failing step");
    expect(`${n.why} ${n.text} ${n.action}`).not.toContain("npx foo");
  });
  it("stays stopped when the command holds interrupted or daily budget", () => {
    for (const c of ["magick interrupted.png output.png", "echo daily budget", "echo usage limit reached"]) {
      expect(next(refusedCommandReason("fix_findings", c))).toMatchObject({ kind: "stopped", refusedStep: "fix_findings" });
    }
  });
  it("a story that asks for the command says to change the story, with no retry", () => {
    const n = next(STORY);
    expect(n.kind).toBe("stopped");
    expect(n.refusedStep).toBeUndefined();
    expect(n.action).toBe("Change the story, then start it again");
  });
  it("a stop at a question step is still about questions", () => {
    expect(next('stopped at step "reliability_question"').kind).toBe("planner_questions");
  });
});

describe("actsFor and buildTurn", () => {
  it("a stopped item offers resume only with a failing step, a watcher and an issue", () => {
    expect(actsFor("stopped", "w", 4, false, true)).toEqual(["resume"]);
    expect(actsFor("stopped", "w", 4, true, true)).toEqual([]);
    expect(actsFor("stopped", "w", 4)).toEqual([]);
    expect(actsFor("stopped", undefined, 4, false, true)).toEqual([]);
  });
  it("the question and approval kinds are unchanged", () => {
    expect(actsFor("questions", "w", 4)).toEqual(["defaults", "answer"]);
    expect(actsFor("approval", "w", 4)).toEqual(["approve", "reject"]);
    expect(actsFor("failed", "w", 4)).toEqual(["retry", "retry_hint"]);
  });
  it("buildTurn gives the item the act", () => {
    const n = runNextStep(run(PLAIN), { watched: true, failedLabel: L.failed });
    const { all } = buildTurn([{ key: "k", next: n, stamp: "s", dismissable: true, watcher: "w" }]);
    expect(all[0]?.acts).toEqual(["resume"]);
  });
});

describe("the note on a /defaults", () => {
  const person = (body: string, createdAt: string) => ({ author: { login: "marcel" }, body, createdAt });
  const r = { runId: "r1", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z" };
  it("finds a person's /defaults after the stop", () => {
    expect(defaultsToNote([person("/defaults", "2026-01-01T02:00:00Z")], r)?.body).toBe("/defaults");
    expect(defaultsToNote([person("ok\n  /defaults please", "2026-01-01T02:00:00Z")], r)).toBeDefined();
  });
  it("ignores one from before the stop, one mid-line, one by the Foundry", () => {
    expect(defaultsToNote([person("/defaults", "2025-12-31T23:00:00Z")], r)).toBeUndefined();
    expect(defaultsToNote([person("see /defaults", "2026-01-01T02:00:00Z")], r)).toBeUndefined();
    expect(defaultsToNote([person("/defaults <!-- spaghetti-code-foundry auto-defaults -->", "2026-01-01T02:00:00Z")], r)).toBeUndefined();
  });
  it("this run's note suppresses it; another run's note does not", () => {
    const d = person("/defaults", "2026-01-01T02:00:00Z");
    expect(defaultsToNote([d, person(nothingToAnswerMarker("r1"), "2026-01-01T03:00:00Z")], r)).toBeUndefined();
    expect(defaultsToNote([d, person(nothingToAnswerMarker("r2"), "2026-01-01T03:00:00Z")], r)).toBeDefined();
  });
  it("the note holds the marker, the why and the action, and never the command", () => {
    const n = runNextStep(run(PLAIN), { watched: true, failedLabel: L.failed, forUser: true });
    const text = nothingToAnswerComment("r1", n);
    expect(text).toContain(nothingToAnswerMarker("r1"));
    expect(text).toContain(n.why);
    expect(text).toContain(n.action);
    expect(text).not.toContain("npx foo");
    expect(isNothingToAnswerNote({ body: text })).toBe(true);
  });
  it("is not a question: a bot note after a question does not count as asked", () => {
    const q = { author: { login: "bot" }, body: "**Q1.** Which? <!-- claude-factory run=r1 -->", createdAt: "2026-01-01T00:00:30Z" };
    expect(questionedDuringRun([q], r)).toBe(true);
    expect(questionedDuringRun([{ ...q, createdAt: "2025-12-31T00:00:00Z" }], r)).toBe(false);
    expect(questionedDuringRun([{ ...q, body: nothingToAnswerComment("r1", { why: "a", action: "b" }) }], r)).toBe(false);
  });
  it("the failure comment is not posted for a stop", () => {
    expect(postsFailureComment(L.failed, { status: "failed" }, L.failed)).toBe(true);
    expect(postsFailureComment(L.failed, { status: "stopped" }, L.failed)).toBe(false);
    expect(postsFailureComment(L.needsInfo, { status: "failed" }, L.failed)).toBe(false);
  });
});
