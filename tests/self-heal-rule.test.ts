import { describe, expect, it } from "vitest";
import "../src/help/store.js"; // loads first: the store, the guard and the credentials import each other
import { explainError, explainRule } from "../src/errors.js";
import type { RunBrief, RunSummary } from "../src/engine/state.js";
import { healPrompt, healStoryDraft } from "../src/help/self-heal-answer.js";
import { healKey } from "../src/help/self-heal.js";
import { healCandidate, healFingerprint, previousStoryRun, ruleFailureNotSolved, shouldLookInto, stillFailsAt } from "../src/help/self-heal-runs.js";
import { unexplainedFingerprint } from "../src/monitor/detectors.js";

type Rec = RunSummary["history"][number];
const rec = (id: string, error?: string, over: Partial<Rec> = {}): Rec => ({ id, type: "shell", visit: 1, ok: error === undefined, ...(error === undefined ? {} : { error }), output: "", ...over }) as Rec;
const all = () => true;

/** A failed story run in memory. */
function run(id: string, history: Rec[], over: Partial<RunSummary> = {}): RunSummary {
  return { runId: id, flow: "issue-gitflow", status: "failed", startedAt: "2026-03-01T09:00:00.000Z", vars: { github_repo: "acme/app", issue: "7" }, history, ...over } as unknown as RunSummary;
}
const twice = (error = "exit code 1"): Rec[] => [rec("a", error), rec("a", error)];

describe("explainRule", () => {
  it("gives nothing for no reason, an unexplained error and a watcher-only text", () => {
    expect(explainRule("")).toBeUndefined();
    expect(explainRule(undefined)).toBeUndefined();
    expect(explainRule("zorp broke")).toBeUndefined();
    expect(explainRule("the check took longer than 5 min", "run")).toBeUndefined();
  });

  it("marks the rules only a person can fix", () => {
    const person = [
      "signed out — The Foundry has no AI sign-in",
      "set a token for this repository under My repositories",
      "GitHub refused the token of this repository",
      "a deploy key gives git access only to this repository",
      "the GitHub App is not installed on this repository",
      "codex CLI not found",
      "autonomy L1 does not allow merge; raise it",
      "run budget of $5 reached",
      "claude result: error_max_budget_usd",
      "the run container service did not answer",
    ];
    for (const text of person) expect(explainRule(text)?.personOnly, text).toBe(true);
  });

  it("leaves the other rules open, with the words of explainError", () => {
    for (const text of ["exit code 1", "claude exited with code 1 and no result", "timed out", "internal error: x", "claude result: error_max_turns"]) {
      const r = explainRule(text);
      const e = explainError(text);
      expect(r?.personOnly, text).toBe(false);
      expect({ what: r?.what, why: r?.why, todo: r?.todo }, text).toEqual({ what: e.what, why: e.why, todo: e.todo });
    }
  });
});

describe("ruleFailureNotSolved", () => {
  it("takes a step that failed twice with the same explained error in the run", () => {
    expect(ruleFailureNotSolved(run("r1", twice()))).toMatchObject({ kind: "rule", step: "a", line: "exit code 1", tried: { where: "run" }, repo: "acme/app" });
  });

  it("does not take a first failure", () => {
    expect(ruleFailureNotSolved(run("r1", [rec("a", "exit code 1")]))).toBeUndefined();
  });

  it("takes a failure the previous run had at the same step", () => {
    const previous = run("r0", [rec("a", "exit code 1")]);
    expect(ruleFailureNotSolved(run("r1", [rec("a", "exit code 1")]), previous)).toMatchObject({ kind: "rule", tried: { where: "previous", run: "r0" } });
  });

  it("does not take a previous run that failed at another step or with another error", () => {
    const now = run("r1", [rec("a", "exit code 1")]);
    expect(ruleFailureNotSolved(now, run("r0", [rec("b", "exit code 1")]))).toBeUndefined();
    expect(ruleFailureNotSolved(now, run("r0", [rec("a", "exit code 2")]))).toBeUndefined();
  });

  it("does not take another parent", () => {
    expect(ruleFailureNotSolved(run("r1", [rec("a", "exit code 1", { parent: "p" }), rec("a", "exit code 1")]))).toBeUndefined();
  });

  it("never takes a rule only a person can fix, repeated", () => {
    expect(ruleFailureNotSolved(run("r1", twice("set a token for this repository under My repositories")))).toBeUndefined();
    expect(ruleFailureNotSolved(run("r1", twice("claude result: error_max_budget_usd")))).toBeUndefined();
  });

  it("never takes a run a person-only rule stopped, even after repeated step failures", () => {
    const stopped = run("r1", twice(), { reason: "run budget of $5 reached" });
    expect(ruleFailureNotSolved(stopped)).toBeUndefined();
    expect(stillFailsAt(stopped, "a", "rule")).toBe(false);
  });

  it("never takes a run a restart stopped, an unexplained error or a run that did not fail", () => {
    expect(ruleFailureNotSolved(run("r1", twice(), { reason: "interrupted by a restart of the server" }))).toBeUndefined();
    expect(ruleFailureNotSolved(run("r1", twice("zorp broke")))).toBeUndefined();
    expect(ruleFailureNotSolved(run("r1", twice(), { status: "stopped" }))).toBeUndefined();
  });
});

describe("previousStoryRun", () => {
  const brief = (runId: string, startedAt: string, over: Partial<RunBrief> = {}): RunBrief =>
    ({ runId, dirName: runId, startedAt, githubRepo: "acme/app", issue: "7", flow: "issue-gitflow", status: "failed", ...over }) as RunBrief;
  const me = { runId: "r5", startedAt: "2026-03-01T09:00:00.000Z", vars: { github_repo: "acme/app", issue: "7" } };
  const schedulerOf = (briefs: RunBrief[], get: (id: string) => RunSummary | undefined = (id) => run(id, [])) => ({ briefs: () => briefs, get });

  it("takes the newest earlier run of the same repository and issue", () => {
    const s = schedulerOf([
      brief("r1", "2026-03-01T07:00:00.000Z"),
      brief("r2", "2026-03-01T08:00:00.000Z"),
      brief("r3", "2026-03-01T08:30:00.000Z", { issue: "8" }),
      brief("r4", "2026-03-01T08:40:00.000Z", { githubRepo: "acme/other" }),
      brief("r5", "2026-03-01T07:50:00.000Z"),
      brief("r6", "2026-03-01T10:00:00.000Z"),
      brief("r7", "2026-03-01T09:00:00.000Z"),
    ]);
    expect(previousStoryRun(s, me)?.runId).toBe("r2");
  });

  it("breaks a tie between earlier runs by the smaller run id", () => {
    const s = schedulerOf([brief("r9", "2026-03-01T08:00:00.000Z"), brief("r2", "2026-03-01T08:00:00.000Z"), brief("r3", "2026-03-01T08:00:00.000Z")]);
    expect(previousStoryRun(s, me)?.runId).toBe("r2");
  });

  it("gives nothing without an earlier run, without the story's vars, or when the run cannot be read", () => {
    expect(previousStoryRun(schedulerOf([brief("r7", "2026-03-01T09:00:00.000Z")]), me)).toBeUndefined();
    expect(previousStoryRun(schedulerOf([brief("r1", "2026-03-01T07:00:00.000Z")]), { ...me, vars: {} })).toBeUndefined();
    const broken = schedulerOf([brief("r1", "2026-03-01T07:00:00.000Z")], () => {
      throw new Error("unreadable");
    });
    expect(previousStoryRun(broken, me)).toBeUndefined();
  });
});

describe("shouldLookInto with acting alone", () => {
  it("takes a repeated rule failure only when acting alone is on", () => {
    const r = run("r1", twice());
    expect(shouldLookInto(r, all)).toBeUndefined();
    expect(shouldLookInto(r, all, { actOn: false })).toBeUndefined();
    expect(shouldLookInto(r, all, { actOn: true })).toMatchObject({ kind: "rule", tried: { where: "run" } });
    const once = run("r2", [rec("a", "exit code 1")]);
    expect(shouldLookInto(once, all, { actOn: true })).toBeUndefined();
    expect(shouldLookInto(once, all, { actOn: true, previous: run("r0", [rec("a", "exit code 1")]) })).toMatchObject({ kind: "rule", tried: { where: "previous", run: "r0" } });
  });

  it("takes an unexplained failure as before, without a kind", () => {
    const r = run("r1", [rec("a", "zorp broke")]);
    for (const look of [undefined, { actOn: false }, { actOn: true }]) {
      const f = shouldLookInto(r, all, look);
      expect(f).toMatchObject({ step: "a", line: "zorp broke" });
      expect(f?.kind).toBeUndefined();
    }
  });

  it("gives the kind and the fingerprint of the candidate", () => {
    expect(healCandidate(run("r1", twice()), all, { actOn: true })).toMatchObject({ step: "a", kind: "rule", fingerprint: "rule-failure|acme/app|issue-gitflow|a|exit code 1" });
    expect(healCandidate(run("r1", [rec("a", "zorp broke")]), all, { actOn: true })).not.toHaveProperty("kind");
  });
});

describe("keys and fingerprints", () => {
  it("keeps the two kinds apart, and the old key as it was", () => {
    const f = { step: "a", line: "exit code 1", repo: "acme/app" };
    expect(healFingerprint("issue-gitflow", { ...f, kind: "rule" } as never)).not.toBe(unexplainedFingerprint("issue-gitflow", f));
    expect(healFingerprint("issue-gitflow", f)).toBe(unexplainedFingerprint("issue-gitflow", f));
    expect(healKey("r", "a")).toBe("r|a");
    expect(healKey("r", "a", "rule")).toBe("r|a|rule");
  });
});

describe("stillFailsAt", () => {
  it("checks the kind of the failure", () => {
    expect(stillFailsAt(run("r1", twice()), "a", "rule")).toBe(true);
    expect(stillFailsAt(run("r1", twice()), "b", "rule")).toBe(false);
    expect(stillFailsAt(run("r1", twice()), "a")).toBe(false);
    expect(stillFailsAt(run("r1", [rec("a", "zorp broke")]), "a")).toBe(true);
    expect(stillFailsAt(run("r1", [rec("a", "zorp broke")]), "a", "rule")).toBe(false);
    expect(stillFailsAt(run("r1", twice("GitHub refused the token of this repository")), "a", "rule")).toBe(false);
  });
});

describe("the words of the prompt and the story", () => {
  const ready = { offered: [], excerpts: [] };
  const tools = { log: [] } as never;

  it("names the rule and what was tried; an unexplained failure keeps its words", () => {
    const withRule = healPrompt({ run: "r1" }, ready, tools, false, [], { rule: "The step a failed, because its command ended with an error.", tried: "The same step failed in the story's previous run r0." });
    expect(withRule).toContain("a fixed rule of the Foundry explains");
    expect(withRule).toContain("its command ended with an error");
    expect(withRule).toContain("previous run r0");
    expect(healPrompt({ run: "r1" }, ready, tools)).toContain("no rule of the Foundry explains");
  });

  it("opens the story of a rule failure with the rule sentence", () => {
    const base = { run: "r1", flow: "issue-gitflow", step: "a", cause: "c", confirmed: true };
    expect(healStoryDraft({ ...base, rule: true }).text).toContain("a fixed rule explains, and the repair it leads to did not solve it");
    expect(healStoryDraft(base).text).toContain("no rule of the Foundry explains");
  });
});
