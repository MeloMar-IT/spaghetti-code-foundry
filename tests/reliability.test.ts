// Reliability targets (#1031): unit tests of the pure computation and of the two small records. No server, no git, no child process.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { healingAtEnd, healingOf, healingReadInFull, healingRunOf, inheritedHealing, noteSuccess, storyKeyOf } from "../src/monitor/healing.js";
import { detectableTime, mergeFindings, readFindings, saveFindings } from "../src/monitor/findings.js";
import type { EvidenceEvent } from "../src/evidence/schema.js";
import { EVIDENCE_EVENT_VERSION } from "../src/evidence/version.js";
import type { PolicyDecision } from "../src/policy/schema.js";
import { outcomeFactsOf, type OutcomeFacts } from "../src/outcome-facts.js";
import { UpRecorder, downBetween, markUp, noteRelease, readReleases, readUpFile, recordRelease, releasesFile, upFile, upMinutes, type UpRecord } from "../src/reliability/record.js";
import { DEFAULT_SETTINGS, TARGET_DEFINITIONS, TARGET_IDS, budgetOf, computeReliability, faultEvents, helpResumes, pendingAnalysis, redIntervals, releaseEvents, storyEvents, type ReliabilityInput } from "../src/reliability/targets.js";
import { ConfigSchema } from "../src/config.js";
import { startHeartbeat } from "../src/heartbeat.js";

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 86_400_000;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const SHA = (c: string) => c.repeat(40);

let n = 0;
function run(issue: number, over: Partial<RunSummary> = {}): RunSummary {
  return { runId: `r${++n}`, flow: "story", flowDef: {} as never, task: "", vars: { github_repo: "o/a", issue: String(issue) }, repo: "o/a", status: "succeeded", runDir: `/x/r${n}`, startedAt: ago(5 * HOUR), finishedAt: ago(4 * HOUR), totalCostUsd: 0, history: [], state: {} as never, ...over } as RunSummary;
}
function facts(runs: RunSummary[], over: Record<string, Partial<OutcomeFacts>> = {}): Map<string, OutcomeFacts> {
  return new Map(runs.map((r) => [r.runId, {
    runId: r.runId, evidence: { stream: true, read: true, manifest: true, incomplete: false }, pushed: true, delivered: r.status === "succeeded", policyBlocks: 0, observeDenies: 0,
    policyBadAt: [], linesSkipped: 0, models: [], policies: [], approvals: { decided: 0, totalMs: 0, maxMs: 0 }, resumes: 0, ...over[r.runId],
  } as OutcomeFacts]));
}
const empty = (): ReliabilityInput => ({ now: NOW, runs: [], facts: new Map(), releases: [], incidents: [], findings: [], up: { version: 1, days: {} } });
const result = (input: ReliabilityInput, id: (typeof TARGET_IDS)[number], days = 7) => computeReliability(input).find((t) => t.id === id)!.windows.find((w) => w.days === days)!;

describe("the definitions", () => {
  it("has five targets with a definition, what is left out and a setting that exists", () => {
    expect(TARGET_DEFINITIONS.map((d) => d.id)).toEqual([...TARGET_IDS]);
    const config = ConfigSchema.parse({}).reliability as Record<string, number>;
    for (const d of TARGET_DEFINITIONS) {
      expect(d.definition.length).toBeGreaterThan(20);
      expect(d.exclusions.length).toBeGreaterThan(5);
      expect(config[d.setting.replace("reliability.", "")]).toBeDefined();
    }
  });

  it("takes its defaults from the config schema", () => {
    expect(ConfigSchema.parse({}).reliability).toEqual(DEFAULT_SETTINGS);
  });

  it("refuses an objective above 1 and an unknown key", () => {
    expect(() => ConfigSchema.parse({ reliability: { health_up: 1.2 } })).toThrow();
    expect(() => ConfigSchema.parse({ reliability: { nope: 1 } })).toThrow();
  });
});

describe("the error budget", () => {
  it("allows (1 - objective) of what was counted and says what is left", () => {
    expect(budgetOf(0.9, 1, 20)).toEqual({ allowed: 2, used: 1, left: 1, leftShare: 0.5 });
  });
  it("goes below 0 when it is overspent", () => {
    expect(budgetOf(0.9, 5, 20)).toMatchObject({ left: -3, leftShare: -1.5 });
  });
  it("has no share when nothing is allowed", () => {
    expect(budgetOf(1, 0, 10)).toMatchObject({ allowed: 0, left: 0, leftShare: null });
  });
});

describe("a story the Foundry started again as a new run (#2174)", () => {
  const FAILED_AT = ago(8 * HOUR);
  const RESTART_AT = ago(7 * HOUR);
  const DONE_AT = ago(6 * HOUR);
  const goods = (runs: RunSummary[]) => storyEvents(runs, facts(runs)).events.map((e) => e.good);
  const keyOf = (r: RunSummary): string => storyKeyOf(healingRunOf(r)) ?? "";
  const caseIdOf = (r: RunSummary): string => healingOf(r.healing)?.cases[0]?.id ?? "";
  // a stored record as a damaged run.json could hold it (the type of RunSummary.healing is the parsed form)
  const storeRaw = (r: RunSummary, raw: unknown): void => { Object.assign(r, { healing: raw }); };
  // a failed run (8 hours ago) and a later run of the same issue, started by `by` and delivered
  function pair(issue: number, by: "rule" | "owner", over?: Partial<RunSummary>): [RunSummary, RunSummary] {
    const failed = run(issue, { status: "failed", startedAt: ago(9 * HOUR), finishedAt: FAILED_AT });
    failed.healing = healingAtEnd(undefined, { outcome: "failed", envFailed: true, failedStep: { id: "implement" } }, { at: FAILED_AT, runId: failed.runId, interrupted: false });
    const restart = run(issue, { startedAt: RESTART_AT, finishedAt: DONE_AT, ...over });
    restart.healing = noteSuccess(inheritedHealing([healingRunOf(failed)], keyOf(failed), { at: RESTART_AT, by }), DONE_AT);
    return [failed, restart];
  }

  it("counts a restart by a rule as good and one by a person as bad", () => {
    expect(goods(pair(1, "rule"))).toEqual([true]);
    expect(goods(pair(2, "owner"))).toEqual([false]);
  });

  it("counts a rule start followed by a person as bad", () => {
    const [failed, restart] = pair(3, "rule", { status: "failed" });
    const delivered = run(3, { startedAt: ago(5 * HOUR), finishedAt: ago(4 * HOUR) });
    delivered.healing = noteSuccess(inheritedHealing([healingRunOf(failed), healingRunOf(restart)], keyOf(failed), { at: delivered.startedAt, by: "owner" }), delivered.finishedAt ?? DONE_AT);
    expect(goods([failed, restart, delivered])).toEqual([false]);
  });

  it("counts help when there is no record, a cancelled run, or a copy that started too early", () => {
    expect(goods([run(4, { status: "failed", finishedAt: FAILED_AT }), run(4)])).toEqual([false]);
    const [cancelledFailed, cancelledRestart] = pair(6, "rule");
    cancelledFailed.status = "cancelled";
    expect(goods([cancelledFailed, cancelledRestart])).toEqual([false]);
    const [early, earlyRestart] = pair(7, "rule", { startedAt: ago(8.5 * HOUR) });
    expect(goods([early, earlyRestart])).toEqual([false]);
  });

  it("counts a failure that no later run linked to as help, also when the later run only has unlinked starts", () => {
    const failed = run(5, { status: "failed", finishedAt: FAILED_AT });
    const restart = run(5, { startedAt: RESTART_AT, finishedAt: DONE_AT });
    restart.healing = { cases: [], unlinked: { starts: [{ at: RESTART_AT, by: "rule" }], endedAt: DONE_AT } };
    expect(goods([failed, restart])).toEqual([false]);
  });

  it("counts a restart by a rule that came in unlinked, once the history reads again (#2174)", () => {
    const [failed] = pair(12, "rule");
    const restart = run(12, { startedAt: RESTART_AT, finishedAt: DONE_AT });
    restart.healing = { cases: [], unlinked: { starts: [{ at: RESTART_AT, by: "rule" }], endedAt: DONE_AT } };
    expect(goods([failed, restart])).toEqual([true]);
  });

  it("counts a restart by a person that came in unlinked as bad (#2174)", () => {
    const [failed] = pair(13, "rule");
    const restart = run(13, { startedAt: RESTART_AT, finishedAt: DONE_AT });
    restart.healing = { cases: [], unlinked: { starts: [{ at: RESTART_AT, by: "owner" }], endedAt: DONE_AT } };
    expect(goods([failed, restart])).toEqual([false]);
  });

  it("does not let a run after the delivery change its verdict (#2174)", () => {
    const [failed, restart] = pair(14, "rule");
    const later = run(14, { startedAt: ago(3 * HOUR), finishedAt: ago(2 * HOUR) });
    storeRaw(later, { cases: "x" });
    expect(goods([failed, restart, later])).toEqual([true]);
  });

  it("counts help for damaged records, and never throws", () => {
    const [a, b] = pair(8, "rule");
    storeRaw(b, { cases: "x" });
    expect(goods([a, b])).toEqual([false]);
    const [c, d] = pair(9, "rule");
    storeRaw(d, { cases: [{ id: caseIdOf(c), at: FAILED_AT, cause: "environment", failures: 0, rules: 1, owner: { at: "x", last: "not a date", cause: "code" } }] });
    expect(goods([c, d])).toEqual([false]);
    const [e, f] = pair(10, "rule");
    storeRaw(f, { cases: [{ id: caseIdOf(e), at: FAILED_AT, cause: "environment", failures: 0, rules: 1 }, { id: 5 }] });
    expect(goods([e, f])).toEqual([false]);
  });

  it("keeps the budget of the issue's evidence: 30 stories, 3 restarted by rules", () => {
    const build = (by: "rule" | "owner"): RunSummary[] => {
      const runs: RunSummary[] = [];
      for (let i = 0; i < 30; i++) runs.push(...(i < 3 ? pair(100 + i, by) : [run(100 + i)]));
      return runs;
    };
    const byRule = { ...empty(), runs: build("rule") };
    byRule.facts = facts(byRule.runs);
    expect(result(byRule, "stories_unaided")).toMatchObject({ bad: 0, good: 30 });
    const byPerson = { ...empty(), runs: build("owner") };
    byPerson.facts = facts(byPerson.runs);
    expect(result(byPerson, "stories_unaided")).toMatchObject({ bad: 3, good: 27 });
  });

  it("healingReadInFull", () => {
    const [failed, restart] = pair(11, "owner");
    const copy = { id: caseIdOf(failed), at: FAILED_AT, cause: "environment", failures: 0, rules: 1 };
    expect(healingReadInFull(undefined)).toBe(true);
    expect(healingReadInFull(restart.healing)).toBe(true);
    expect(healingReadInFull({ cases: [{ ...copy, owner: { at: "x", last: "y", cause: "code" } }] })).toBe(false);
    expect(healingReadInFull({ cases: [copy, { id: 1 }] })).toBe(false);
    expect(healingReadInFull("x")).toBe(false);
  });
});

describe("stories done without help (target 1)", () => {
  it("counts a story delivered by one run as good, and one that needed a resume, an approval or an earlier failure as bad", () => {
    const clean = run(1);
    const resumed = run(2);
    const approved = run(3);
    const failedFirst = run(4, { status: "failed", finishedAt: ago(8 * HOUR) });
    const retried = run(4);
    const runs = [clean, resumed, approved, failedFirst, retried];
    const fx = facts(runs, { [resumed.runId]: { resumes: 1 }, [approved.runId]: { approvals: { decided: 1, totalMs: 1, maxMs: 1 } } });
    const { events } = storyEvents(runs, fx);
    expect(events.filter((e) => e.good)).toHaveLength(1);
    expect(events.filter((e) => !e.good)).toHaveLength(3);
  });

  it("does not count a resume the Foundry made itself as help, but counts one by a person or of an unknown maker (#2139)", () => {
    const own = run(1);
    const person = run(2);
    const runs = [own, person];
    const fx = facts(runs, { [own.runId]: { resumes: 2, personResumes: 0 }, [person.runId]: { resumes: 1, personResumes: 1 } });
    expect(storyEvents(runs, fx).events.map((e) => e.good).sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
  });

  it("counts every resume when the record of the run is not whole (#2139)", () => {
    const incomplete = run(1);
    const noCount = run(2);
    const earlier = run(3, { resumes: 1, finishedAt: ago(8 * HOUR) });
    const noFacts = run(3);
    const runs = [incomplete, noCount, earlier, noFacts];
    const fx = facts(runs, {
      [incomplete.runId]: { resumes: 1, personResumes: 0, evidence: { stream: true, read: true, manifest: true, incomplete: true } },
      [noCount.runId]: { resumes: 1 },
    });
    fx.delete(earlier.runId);
    const { events } = storyEvents(runs, fx);
    expect(events).toHaveLength(3);
    expect(events.every((e) => !e.good)).toBe(true);
  });

  it("counts a story whose stream lost its only resume as bad, with the real facts (#2139)", () => {
    const r = run(1, { resumes: 1 });
    const decision: PolicyDecision = { policy: { id: "p", version: "1" }, boundary: "push", mode: "enforce", outcome: "allow", reasonCode: "policy.no-rule-matched", version: 1, packSha256: "a".repeat(64), inputSha256: "b".repeat(64), evaluatedAt: ago(4 * HOUR) };
    const evs = [
      { version: EVIDENCE_EVENT_VERSION, id: "e1", seq: 1, runId: r.runId, time: ago(5 * HOUR), type: "run.started" },
      { version: EVIDENCE_EVENT_VERSION, id: "e3", seq: 2, runId: r.runId, time: ago(4 * HOUR), type: "policy.decided", decision },
      { version: EVIDENCE_EVENT_VERSION, id: "e2", seq: 3, runId: r.runId, time: ago(4 * HOUR), type: "run.completed" },
    ] satisfies EvidenceEvent[];
    const f = outcomeFactsOf(r, evs, { stream: true, read: true, manifest: true, incomplete: false });
    expect(f.personResumes).toBeUndefined();
    expect(storyEvents([r], new Map([[r.runId, f]])).events.map((e) => e.good)).toEqual([false]);
  });

  it("keeps a story with only the Foundry's own resumes within the budget (#2139)", () => {
    const runs = Array.from({ length: 10 }, (_, i) => run(i + 1));
    const fx = facts(runs, { [runs[9]!.runId]: { resumes: 2, personResumes: 0 } });
    const t = result({ ...empty(), runs, facts: fx }, "stories_unaided");
    expect(t).toMatchObject({ good: 10, bad: 0 });
  });

  describe("without whole evidence (#2169)", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const rule = (n: number) => Array.from({ length: n }, () => ({ at, from: "claim_areas", by: "rule" as const }));
    // the facts say the run was delivered, but its evidence is not whole: the record of run.json decides
    const damaged = (runs: RunSummary[]) => facts(runs, Object.fromEntries(runs.map((r) => [r.runId, { evidence: { stream: true, read: true, manifest: true, incomplete: true } }])));
    const goodOf = (runs: RunSummary[]) => storyEvents(runs, damaged(runs));

    it("counts a story with only its own resumes in run.json as good, also past the 50 of the log", () => {
      const a = run(1, { resumes: 2, resumeLog: rule(2), resumesByRule: 2 });
      const capped = run(2, { resumes: 60, resumeLog: rule(50), resumesByRule: 60 });
      expect(goodOf([a, capped]).events.map((e) => e.good)).toEqual([true, true]);
    });

    it("counts a resume by a person, an approval and an answer as help, with no assumed mark", () => {
      const owner = run(1, { resumes: 1, resumeLog: [{ at, from: "a", by: "owner" }] });
      const ownerNoCounter = run(2, { resumeLog: [{ at, from: "a", by: "owner" }] });
      const answered = run(3, { answers: [{ at, by: "x", text: "y" } as never] });
      const approved = run(4);
      const fx = facts([approved], { [approved.runId]: { approvals: { decided: 1, totalMs: 1, maxMs: 1 } } });
      const events = [...goodOf([owner, ownerNoCounter, answered]).events, ...storyEvents([approved], fx).events];
      expect(events.map((e) => e.good)).toEqual([false, false, false, false]);
      expect(events.some((e) => e.assumed)).toBe(false);
    });

    it("counts an earlier failed run as help, also when the later run had only its own resumes", () => {
      const failed = run(1, { status: "failed", finishedAt: ago(8 * HOUR) });
      const later = run(1, { resumes: 1, resumeLog: rule(1), resumesByRule: 1 });
      const { events } = goodOf([failed, later]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ good: false });
      expect(events[0]!.assumed).toBeUndefined();
    });

    it("marks a resume with no recorded maker as help that is assumed, and the window says how many", () => {
      const old = run(1, { resumes: 1, resumeLog: [{ at, from: "a" }] });
      const none = run(2, { resumes: 1 });
      const fine = run(3);
      const runs = [old, none, fine];
      const { events } = goodOf(runs);
      expect(events.filter((e) => e.assumed)).toHaveLength(2);
      expect(result({ ...empty(), runs, facts: damaged(runs) }, "stories_unaided")).toMatchObject({ good: 1, bad: 2, assumed: 2 });
      expect(result({ ...empty(), runs: [fine], facts: damaged([fine]) }, "stories_unaided")).not.toHaveProperty("assumed");
    });

    it("keeps a person's resume when the counters are missing, malformed or inconsistent", () => {
      const bad = [
        run(1, { resumes: Number.NaN, resumeLog: [{ at, from: "a", by: "owner" }] }),
        run(2, { resumes: "3" as never, resumesByRule: "3" as never, resumeLog: "x" as never }),
        run(3, { resumes: 1, resumesByRule: 5, resumeLog: [null as never, { at, from: "a", by: "owner" }] }),
        run(4, { resumes: 2, resumesByRule: -1 }),
      ];
      expect(goodOf(bad).events.map((e) => e.good)).toEqual([false, false, false, false]);
      expect(helpResumes(bad[2]!, undefined)).toEqual({ help: 1, unknown: 0 });
      expect(helpResumes(bad[3]!, undefined)).toEqual({ help: 2, unknown: 2 });
    });

    it("counts a run with whole evidence by the evidence, not by run.json", () => {
      const r = run(1, { resumes: 1 });
      expect(helpResumes(r, facts([r], { [r.runId]: { resumes: 1, personResumes: 0, unknownResumes: 0 } }).get(r.runId))).toEqual({ help: 0, unknown: 0 });
      expect(helpResumes(r, facts([r], { [r.runId]: { resumes: 1, personResumes: 1, unknownResumes: 1 } }).get(r.runId))).toEqual({ help: 1, unknown: 1 });
    });

    it("has pending stories only for help, not for its own resumes", () => {
      const running = (over: Partial<RunSummary>) => run(1, { status: "running", finishedAt: undefined, ...over });
      const none = new Map<string, OutcomeFacts>();
      expect(pendingAnalysis([running({ resumes: 2, resumeLog: rule(2), resumesByRule: 2 })], none).count).toBe(0);
      expect(pendingAnalysis([running({ resumes: 1, resumeLog: [{ at, from: "a", by: "owner" }] })], none).count).toBe(1);
      expect(pendingAnalysis([running({ resumes: 1 })], none).count).toBe(1);
      expect(pendingAnalysis([running({ answers: [{ at } as never] })], none).count).toBe(1);
    });

    it("says in the definition what counts", () => {
      const text = TARGET_DEFINITIONS.find((d) => d.id === "stories_unaided")!.definition;
      expect(text).toContain("code area");
      expect(text).toContain("answer");
      expect(text).toContain("1 January 2027");
    });
  });

  it("counts a story whose newest run failed as bad, and leaves out one that is still open, cancelled or a pull request", () => {
    const failed = run(1, { status: "failed" });
    const open = run(2, { status: "running", finishedAt: undefined });
    const cancelled = run(3, { status: "cancelled" });
    const pr = run(4, { vars: { github_repo: "o/a", pr: "9" } });
    const runs = [failed, open, cancelled, pr];
    const { events, leftOut } = storyEvents(runs, facts(runs));
    expect(events).toEqual([{ at: Date.parse(failed.finishedAt!), good: false }]);
    expect(leftOut).toBe(2);
  });

  it("leaves refinement runs out", () => {
    const r = run(1, { source: "refinement session 1" });
    expect(storyEvents([r], facts([r])).events).toHaveLength(0);
  });

  it("gives the value and the budget over 7 and 30 days, by when the story ended", () => {
    const recent = Array.from({ length: 9 }, (_, i) => run(10 + i));
    const bad = run(30, { status: "failed" });
    const old = run(31, { finishedAt: ago(10 * 24 * HOUR), startedAt: ago(10 * 24 * HOUR + HOUR) });
    const runs = [...recent, bad, old];
    const input = { ...empty(), runs, facts: facts(runs) };
    expect(result(input, "stories_unaided", 7)).toMatchObject({ good: 9, bad: 1, counted: 10, value: 0.9, met: true, budget: { allowed: 1, used: 1, left: 0 } });
    expect(result(input, "stories_unaided", 30)).toMatchObject({ good: 10, bad: 1, counted: 11 });
  });

  it("has no value and no verdict when nothing was counted", () => {
    expect(result(empty(), "stories_unaided")).toMatchObject({ value: null, met: null, counted: 0 });
  });
});

describe("a release installed in time (target 2)", () => {
  const limit = 24 * HOUR;
  it("is good within the limit, bad after it, and bad when still not installed past the limit", () => {
    const { events, leftOut } = releaseEvents([
      { commit: SHA("a"), seenAt: ago(30 * HOUR), installedAt: ago(20 * HOUR) },
      { commit: SHA("b"), seenAt: ago(60 * HOUR), installedAt: ago(10 * HOUR) },
      { commit: SHA("c"), seenAt: ago(30 * HOUR) },
      { commit: SHA("d"), seenAt: ago(2 * HOUR) },
    ], NOW, limit);
    expect(events.map((e) => e.good)).toEqual([true, false, false]);
    expect(leftOut).toBe(1);
  });

  it("uses the limit of the settings", () => {
    const input = { ...empty(), releases: [{ commit: SHA("a"), seenAt: ago(30 * HOUR), installedAt: ago(20 * HOUR) }] };
    expect(computeReliability(input, { ...DEFAULT_SETTINGS, release_hours: 6 }).find((t) => t.id === "release_installed")!.windows[0]).toMatchObject({ bad: 1, good: 0 });
    expect(result(input, "release_installed")).toMatchObject({ bad: 0, good: 1 });
  });

  it("notes a new commit of main once, not the running one, and an install closes the earlier ones", () => {
    const file = { version: 1 as const, releases: [] };
    expect(noteRelease(file, { main: SHA("a"), running: SHA("0"), now: NOW })).toBe(true);
    expect(noteRelease(file, { main: SHA("a"), running: SHA("0"), now: new Date(NOW.getTime() + MIN) })).toBe(false);
    expect(noteRelease(file, { main: SHA("0"), running: SHA("0"), now: NOW })).toBe(false);
    expect(noteRelease(file, { main: SHA("b"), running: SHA("0"), now: new Date(NOW.getTime() + HOUR) })).toBe(true);
    // an install between the two: the first is closed, the second (seen later) is not
    expect(noteRelease(file, { running: SHA("a"), installedAt: new Date(NOW.getTime() + 30 * MIN).toISOString(), now: new Date(NOW.getTime() + 2 * HOUR) })).toBe(true);
    expect(file.releases[0]!.installedAt).toBe(new Date(NOW.getTime() + 30 * MIN).toISOString());
    expect(file.releases[1]!.installedAt).toBeUndefined();
  });

  describe("the file", () => {
    const dirs: string[] = [];
    afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
    const dir = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), "rel-"))) - 1]!;

    it("is written and read back, and a broken file reads as empty", () => {
      const d = dir();
      recordRelease(releasesFile(d), { main: SHA("a"), running: SHA("0"), now: NOW });
      expect(readReleases(releasesFile(d)).releases).toEqual([{ commit: SHA("a"), seenAt: NOW.toISOString() }]);
      expect(readReleases(join(d, "nothing.json")).releases).toEqual([]);
    });
  });
});

describe("develop and main not red (target 3)", () => {
  it("counts the time after the first hour of a red branch, to its end", () => {
    const input = { ...empty(), incidents: [{ kind: "red-branch" as const, start: ago(5 * HOUR), end: ago(2 * HOUR) }] };
    // red from -5 h to -2 h: the first hour is allowed, so 2 hours are bad
    expect(result(input, "branches_green")).toMatchObject({ bad: 120, counted: 7 * 1440, good: 7 * 1440 - 120 });
  });

  it("counts an open incident up to now, clips it to the window and does not count two branches twice", () => {
    const spans = redIntervals([
      { kind: "red-branch", start: ago(10 * HOUR) },
      { kind: "red-branch", start: ago(8 * HOUR), end: ago(4 * HOUR) },
      { kind: "failed-runs", start: ago(10 * HOUR) },
    ], NOW);
    expect(spans).toEqual([[NOW.getTime() - 9 * HOUR, NOW.getTime()]]);
    const input = { ...empty(), incidents: [{ kind: "red-branch" as const, start: ago(8 * 24 * HOUR) }] };
    // red for 8 days: all of the 7-day window except nothing (the first hour is long past)
    expect(result(input, "branches_green", 7)).toMatchObject({ bad: 7 * 1440, good: 0, met: false });
  });

  it("is fully good with no incident", () => {
    expect(result(empty(), "branches_green")).toMatchObject({ bad: 0, value: 1, met: true });
  });
});

describe("a fault found in time (target 4)", () => {
  const limit = 60 * MIN;
  it("compares the first sight with when it could be found and leaves out a fault with no such time, also an old record with evidenceAt", () => {
    const { events, leftOut } = faultEvents([
      { firstSeen: ago(1 * HOUR), detectableAt: ago(90 * MIN) },
      { firstSeen: ago(1 * HOUR), detectableAt: ago(3 * HOUR) },
      { firstSeen: ago(1 * HOUR) },
      { firstSeen: ago(1 * HOUR), evidenceAt: ago(5 * HOUR) } as { firstSeen: string },
    ], limit);
    expect(events.map((e) => e.good)).toEqual([true, false]);
    expect(leftOut).toBe(2);
  });

  const base = { detector: "d", fingerprint: "f", severity: "minor" as const, summary: "s", about: "foundry" as const };

  it("detectableTime takes reportableAt (capped at now), else the earliest evidence time that is not in the future", () => {
    const future = new Date(NOW.getTime() + HOUR).toISOString();
    const now = NOW.getTime();
    expect(detectableTime({ evidence: { times: [ago(3 * HOUR), ago(2 * HOUR), future, "nope"] } }, now)).toBe(ago(3 * HOUR));
    expect(detectableTime({ evidence: { times: [ago(3 * HOUR)] }, reportableAt: ago(10 * MIN) }, now)).toBe(ago(10 * MIN));
    expect(detectableTime({ evidence: {}, reportableAt: future }, now)).toBe(NOW.toISOString());
    expect(detectableTime({ evidence: { times: [ago(HOUR)] }, reportableAt: "nope" }, now)).toBe(ago(HOUR));
    expect(detectableTime({ evidence: {} }, now)).toBeUndefined();
  });

  it("the monitor stores both times when it first sees a fault, keeps them and never stores reportableAt", () => {
    const input = { ...base, evidence: { times: [ago(3 * HOUR), ago(2 * HOUR), new Date(NOW.getTime() + HOUR).toISOString()] } };
    const first = mergeFindings([], [input], NOW).findings[0]!;
    expect(first.evidenceAt).toBe(ago(3 * HOUR));
    expect(first.detectableAt).toBe(ago(3 * HOUR));
    const withDue = mergeFindings([], [{ ...input, reportableAt: ago(30 * MIN) }], NOW).findings[0]!;
    expect(withDue.detectableAt).toBe(ago(30 * MIN));
    expect("reportableAt" in withDue).toBe(false);
    const later = mergeFindings([first], [{ ...input, evidence: { times: [ago(10 * MIN)] }, reportableAt: ago(5 * MIN) }], new Date(NOW.getTime() + 5 * MIN)).findings[0]!;
    expect(later.evidenceAt).toBe(ago(3 * HOUR));
    expect(later.detectableAt).toBe(ago(3 * HOUR));
    expect(later.firstSeen).toBe(first.firstSeen);
    expect("reportableAt" in later).toBe(false);
    expect(mergeFindings([], [{ ...input, evidence: {} }], NOW).findings[0]!.detectableAt).toBeUndefined();
  });

  it("a stored finding without detectableAt does not get one later, and one that was gone gets a new one", () => {
    const input = { ...base, evidence: { times: [ago(HOUR)] } };
    const old = { ...mergeFindings([], [input], NOW).findings[0]! };
    delete old.detectableAt;
    const again = mergeFindings([old], [input], new Date(NOW.getTime() + MIN)).findings[0]!;
    expect(again.detectableAt).toBeUndefined();
    const back = mergeFindings([{ ...old, gone: true }], [input], new Date(NOW.getTime() + MIN)).findings[0]!;
    expect(back.detectableAt).toBe(ago(HOUR));
  });

  it("reads an old record, a valid detectableAt and a malformed one: all three stay, only the bad field goes", () => {
    const dir = mkdtempSync(join(tmpdir(), "found-"));
    const file = join(dir, "monitor-findings.json");
    try {
      const mk = (fingerprint: string, extra: Record<string, unknown>) => ({ ...mergeFindings([], [{ ...base, fingerprint, evidence: { times: [ago(HOUR)] } }], NOW).findings[0]!, ...extra });
      const oldShape = mk("a", {});
      delete oldShape.detectableAt;
      saveFindings([oldShape, mk("b", { detectableAt: ago(20 * MIN) }), mk("c", { detectableAt: "nope" })], file);
      const read = readFindings(file).findings;
      expect(read.map((f) => f.fingerprint)).toEqual(["a", "b", "c"]);
      expect(read.map((f) => f.detectableAt)).toEqual([undefined, ago(20 * MIN), undefined]);
      expect(read[0]!.evidenceAt).toBe(ago(HOUR));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the value in a window by when the fault was first seen", () => {
    const input = { ...empty(), findings: [{ firstSeen: ago(HOUR), detectableAt: ago(HOUR + 10 * MIN) }, { firstSeen: ago(2 * HOUR), detectableAt: ago(5 * HOUR) }] };
    expect(result(input, "fault_found")).toMatchObject({ good: 1, bad: 1, value: 0.5, met: false });
  });
});

describe("the server answers its health route (target 5)", () => {
  const rec = (): UpRecord => ({ version: 1, days: {} });
  it("counts the minutes with a mark, and not the minutes before the first one", () => {
    const r = rec();
    const start = Math.floor(NOW.getTime() / MIN) * MIN - 100 * MIN;
    for (let i = 0; i < 100; i++) if (i !== 40 && i !== 41) markUp(r, new Date(start + i * MIN));
    expect(upMinutes(r, new Date(start - 50 * MIN), NOW)).toEqual({ up: 98, total: 100 });
  });

  it("marks a minute once and writes once a minute at most", () => {
    const r = rec();
    expect(markUp(r, NOW)).toBe(true);
    expect(markUp(r, new Date(NOW.getTime() + 20_000))).toBe(false);
  });

  it("has no value before the first record, and gives the budget after it", () => {
    expect(result(empty(), "health_up")).toMatchObject({ value: null, met: null });
    const r = rec();
    const start = Math.floor(NOW.getTime() / MIN) * MIN - 1000 * MIN;
    for (let i = 0; i < 1000; i++) if (i % 100 !== 5) markUp(r, new Date(start + i * MIN));
    expect(result({ ...empty(), up: r }, "health_up")).toMatchObject({ good: 990, bad: 10, counted: 1000, value: 0.99, met: false });
  });

  describe("the recorder", () => {
    const dirs: string[] = [];
    afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
    it("writes the file the API reads, and drops days after 35", () => {
      const d = mkdtempSync(join(tmpdir(), "up-"));
      dirs.push(d);
      const rec1 = new UpRecorder(upFile(d));
      rec1.mark(new Date(NOW.getTime() - 40 * 24 * HOUR));
      rec1.mark(NOW);
      const read = readUpFile(d);
      expect(Object.keys(read.days)).toEqual(["2026-12-06"]);
      expect(JSON.parse(readFileSync(upFile(d), "utf8")).version).toBe(1);
      expect(upMinutes(read, new Date(NOW.getTime() - HOUR), new Date(NOW.getTime() + 2 * MIN)).up).toBe(1);
    });
  });
});

describe("a server gap and the faults (#1916)", () => {
  const T = NOW.getTime();
  /** Every minute of [from, to) marked, except those in `gap`. */
  const upFor = (from: number, to: number, gap?: [number, number]): UpRecord => {
    const rec: UpRecord = { version: 1, days: {} };
    for (let m = from; m < to; m += MIN) if (!gap || m < gap[0] || m >= gap[1]) markUp(rec, new Date(m));
    return rec;
  };
  const gap: [number, number] = [T - 4 * HOUR, T - 2 * HOUR];
  const late = { firstSeen: ago(HOUR), detectableAt: ago(5 * HOUR) };

  it("downBetween: all marked, one unmarked minute, before the first minute, no first minute", () => {
    expect(downBetween(upFor(T - 6 * HOUR, T), T - 5 * HOUR, T - HOUR)).toBe(false);
    expect(downBetween(upFor(T - 6 * HOUR, T, [T - 3 * HOUR, T - 3 * HOUR + MIN]), T - 5 * HOUR, T - HOUR)).toBe(true);
    expect(downBetween(upFor(T - 3 * HOUR, T), T - 5 * HOUR, T - HOUR)).toBe(true);
    expect(downBetween({ version: 1, days: {} }, T - 5 * HOUR, T - HOUR)).toBeUndefined();
    expect(downBetween(upFor(T - 3 * HOUR, T), Number.NaN, T)).toBeUndefined();
  });

  it("downBetween does not judge the partial minutes at either end", () => {
    const rec = upFor(T - 6 * HOUR, T, [T - 5 * HOUR - MIN, T - 5 * HOUR]);
    expect(downBetween(rec, T - 5 * HOUR - 30_000, T - 4 * HOUR)).toBe(false); // starts inside the unmarked minute
    expect(downBetween(rec, T - 5 * HOUR - MIN, T - 4 * HOUR)).toBe(true);
    expect(downBetween(rec, T - 4 * HOUR, T - 4 * HOUR + 30_000)).toBe(false); // shorter than a minute
  });

  it("downBetween counts a missing day inside the kept history as down", () => {
    const rec = upFor(T - 6 * HOUR, T);
    rec.days = {};
    expect(downBetween(rec, T - 5 * HOUR, T - HOUR)).toBe(true);
  });

  it("downBetween does not count pruned history as down, but still counts a gap in the kept days (#1916)", () => {
    // 40 days marked, so the days before the last day less 35 are pruned by markUp
    const rec = upFor(T - 40 * DAY, T);
    expect(rec.days[new Date(T - 38 * DAY).toISOString().slice(0, 10)]).toBeUndefined();
    expect(downBetween(rec, T - 38 * DAY, T - 37 * DAY)).toBe(false);
    expect(downBetween(upFor(T - 40 * DAY, T, [T - 3 * HOUR, T - 2 * HOUR]), T - 4 * HOUR, T - HOUR)).toBe(true);
  });

  it("leaves a late fault out only for confirmed downtime: a fault of 29 days ago with continuous uptime is counted (#1916)", () => {
    const rec = upFor(T - 40 * DAY, T);
    const old = { firstSeen: new Date(T - 29 * DAY).toISOString(), detectableAt: new Date(T - 36 * DAY).toISOString() };
    expect(faultEvents([old], 60 * MIN, rec)).toEqual({ events: [{ at: T - 29 * DAY, good: false }], leftOut: 0 });
  });

  it("leaves a late fault out when the server was down in its wait, and counts it when it was up", () => {
    expect(faultEvents([late], 60 * MIN, upFor(T - 6 * HOUR, T))).toEqual({ events: [{ at: T - HOUR, good: false }], leftOut: 0 });
    expect(faultEvents([late], 60 * MIN, upFor(T - 6 * HOUR, T, gap))).toEqual({ events: [], leftOut: 1 });
  });

  it("leaves out a fault found in time too when its wait crosses a gap", () => {
    const quick = { firstSeen: ago(HOUR), detectableAt: ago(HOUR + 30 * MIN) };
    const hole = upFor(T - 6 * HOUR, T, [T - HOUR - 20 * MIN, T - HOUR - 10 * MIN]);
    expect(faultEvents([quick], 60 * MIN, hole)).toMatchObject({ events: [], leftOut: 1 });
    expect(faultEvents([quick], 60 * MIN, upFor(T - 6 * HOUR, T)).events.map((e) => e.good)).toEqual([true]);
  });

  it("judges as before without a record or with an empty one", () => {
    for (const up of [undefined, { version: 1, days: {} } as UpRecord]) {
      expect(faultEvents([late], 60 * MIN, up)).toEqual({ events: [{ at: T - HOUR, good: false }], leftOut: 0 });
    }
  });

  it("computeReliability uses monitorUp, else up, and health_up keeps counting the gap", () => {
    const up = upFor(T - 6 * HOUR, T, gap);
    const after = { firstSeen: ago(MIN), detectableAt: ago(90 * MIN) }; // a wait of 89 minutes, after the gap
    const input = { ...empty(), up, findings: [late, after] };
    expect(result(input, "fault_found")).toMatchObject({ bad: 1, left_out: 1 });
    expect(result({ ...empty(), up: { version: 1, days: {} }, monitorUp: up, findings: [late, after] }, "fault_found")).toMatchObject({ bad: 1, left_out: 1 });
    expect(result(input, "health_up").bad).toBeGreaterThan(0);
  });

  it("names the exclusion in the definition", () => {
    expect(TARGET_DEFINITIONS.find((d) => d.id === "fault_found")!.exclusions).toMatch(/not running/);
  });
});

describe("computeReliability", () => {
  it("never throws and always answers every target for both windows", () => {
    const out = computeReliability({ ...empty(), runs: [null as never], releases: [{ commit: "x", seenAt: "nope" }], findings: [{ firstSeen: "bad" }] });
    expect(out.map((t) => t.id)).toEqual([...TARGET_IDS]);
    for (const t of out) expect(t.windows.map((w) => w.days)).toEqual([7, 30]);
  });
});

describe("the heartbeat", () => {
  it("marks the minute it is written in, for the up-minutes", () => {
    const d = mkdtempSync(join(tmpdir(), "hb-"));
    try {
      const stop = startHeartbeat({
        dir: d, log: () => {}, now: () => NOW, everyMs: 3_600_000,
        source: () => ({ pid: 1, startedAt: NOW.toISOString(), queue: { pending: [], active: [], concurrency: 1 }, watchers: [], draining: false, restartWaits: false }),
      });
      stop();
      expect(upMinutes(readUpFile(d), new Date(NOW.getTime() - MIN), new Date(NOW.getTime() + 2 * MIN)).up).toBe(1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
