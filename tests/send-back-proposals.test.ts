// test-budget: alone it takes 25-30 s here, 93% of it transforming the imported outcome and story modules; the cases themselves take milliseconds.
import { describe, expect, it } from "vitest";
import { computeOutcomes, OUTCOME_IDS } from "../src/outcomes.js";
import {
  causeMarker, causeRounds, checkStory, checkStoryLabels, isOpen, judge, lookDue, parseProposals, proposalsContent, PROPOSALS_MAX, reviewDue, stateDue,
  topCause, weeklyProposal, windowRounds, type CauseRounds, type Proposal, type ProposalsFile, type WindowRounds,
} from "../src/send-back-proposals.js";

const counts = (o: Partial<Record<"review" | "tests" | "replan" | "baseline" | "other", number>>) => ({ review: 0, tests: 0, replan: 0, baseline: 0, other: 0, ...o });
const window = (byCause = counts({}), counted = 10): WindowRounds => ({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", counted, perStory: 1, byCause, rework: 0 });
const cr = (counted: number, perStory: number | null): CauseRounds => ({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", counted, rounds: 5, perStory });
const proposal = (o: Partial<Proposal> = {}): Proposal => ({ id: "tests-2026-12-15", cause: "tests", kind: "check", at: "2026-12-15T06:30:00.000Z", before: cr(10, 0.5), ...o });
const empty = (): ProposalsFile => ({ version: 1, proposals: [] });
const NOW = new Date("2026-12-15T06:30:00.000Z");

describe("topCause", () => {
  it("picks the cause with the most rounds", () => {
    expect(topCause(counts({ review: 2, tests: 5 }))).toBe("tests");
  });
  it("breaks a tie in the order of the causes", () => {
    expect(topCause(counts({ review: 3, tests: 3 }))).toBe("review");
  });
  it("gives nothing when no cause has rounds", () => {
    expect(topCause(counts({}))).toBeUndefined();
  });
  it("counts other like any cause", () => {
    expect(topCause(counts({ review: 1, other: 4 }))).toBe("other");
  });
});

describe("windowRounds", () => {
  it("reads measure 1 and rework out of an empty window", () => {
    const o = computeOutcomes([], new Map(), { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-15T00:00:00Z"), previousFrom: new Date("2026-12-01T00:00:00Z") });
    const w = windowRounds(o);
    expect(w.counted).toBe(0);
    expect(w.perStory).toBeNull();
    expect(w.byCause).toEqual(counts({}));
    expect(OUTCOME_IDS).toContain("rounds_after_first");
  });
  it("takes the per-cause detail and the counted runs", () => {
    const w = windowRounds({
      from: "a", to: "b", previousFrom: "a", open: 0,
      measures: [{ id: "rounds_after_first", value: 1.5, detail: { ...counts({ review: 3, tests: 3 }), runsWithRounds: 2 }, counted: 4, excluded: 0 },
        { id: "rework", value: 2, detail: {}, counted: 4, excluded: 0 }],
    });
    expect(w).toMatchObject({ counted: 4, perStory: 1.5, rework: 2, byCause: counts({ review: 3, tests: 3 }) });
  });
  it("gives each cause its rounds per story run, to 2 decimals", () => {
    expect(causeRounds(window(counts({ tests: 10 }), 3), "tests").perStory).toBe(3.33);
    expect(causeRounds(window(counts({}), 0), "tests").perStory).toBeNull();
  });
});

describe("weeklyProposal", () => {
  it("makes a rule for review", () => {
    const p = weeklyProposal(empty(), window(counts({ review: 4 })), NOW, true);
    expect(p).toMatchObject({ cause: "review", kind: "rule", id: "review-2026-12-15" });
  });
  it("makes a check for tests", () => {
    expect(weeklyProposal(empty(), window(counts({ tests: 4 })), NOW, true)?.kind).toBe("check");
  });
  it("makes nothing for other, or without rounds", () => {
    expect(weeklyProposal(empty(), window(counts({ other: 4, review: 1 })), NOW, true)).toBeUndefined();
    expect(weeklyProposal(empty(), window(counts({})), NOW, true)).toBeUndefined();
  });
  it("makes nothing while the cause has an open proposal, but does after a judged one", () => {
    const w = window(counts({ tests: 4 }));
    expect(weeklyProposal({ version: 1, proposals: [proposal()] }, w, NOW, true)).toBeUndefined();
    expect(weeklyProposal({ version: 1, proposals: [proposal({ result: "helped" })] }, w, NOW, true)?.cause).toBe("tests");
  });
  it("makes no check proposal when no story can be filed", () => {
    expect(weeklyProposal(empty(), window(counts({ tests: 4 })), NOW, false)).toBeUndefined();
    expect(weeklyProposal(empty(), window(counts({ review: 4 })), NOW, false)?.kind).toBe("rule");
  });
});

describe("judge", () => {
  it("helped when the rounds per story went down", () => {
    expect(judge(cr(10, 0.5), cr(10, 0.4))).toBe("helped");
  });
  it("did not help when they are equal or higher", () => {
    expect(judge(cr(10, 0.5), cr(10, 0.5))).toBe("not_helped");
    expect(judge(cr(10, 0.5), cr(10, 0.9))).toBe("not_helped");
  });
  it("has no data when a window counted no story run", () => {
    expect(judge(cr(0, null), cr(10, 0.4))).toBe("no_data");
    expect(judge(cr(10, 0.5), cr(0, null))).toBe("no_data");
  });
});

describe("timing", () => {
  const eff = "2026-12-01T00:00:00.000Z";
  it("a review is due at 14 days, not before", () => {
    expect(reviewDue(proposal({ effectiveAt: eff }), new Date("2026-12-14T23:00:00.000Z"))).toBe(false);
    expect(reviewDue(proposal({ effectiveAt: eff }), new Date("2026-12-15T00:00:00.000Z"))).toBe(true);
  });
  it("is not due without an effective time or with a result", () => {
    expect(reviewDue(proposal(), NOW)).toBe(false);
    expect(reviewDue(proposal({ effectiveAt: eff, result: "helped" }), NOW)).toBe(false);
    expect(isOpen(proposal({ result: "no_data" }))).toBe(false);
  });
  it("looks for a story at once, then every 6 hours", () => {
    expect(lookDue(proposal(), NOW)).toBe(true);
    const tried = proposal({ attempt: true, triedAt: NOW.toISOString() });
    expect(lookDue(tried, new Date(NOW.getTime() + 5 * 3_600_000))).toBe(false);
    expect(lookDue(tried, new Date(NOW.getTime() + 6 * 3_600_000))).toBe(true);
    expect(lookDue(proposal({ story: { repo: "a/b", issue: 1, url: "https://example.invalid/1" } }), NOW)).toBe(false);
  });
  it("reads a story state only for a filed story not yet in effect", () => {
    const story = { repo: "a/b", issue: 1, url: "https://example.invalid/1" };
    expect(stateDue(proposal({ story }), NOW)).toBe(true);
    expect(stateDue(proposal({ story, effectiveAt: eff }), NOW)).toBe(false);
    expect(stateDue(proposal({ story, lookedAt: NOW.toISOString() }), NOW)).toBe(false);
  });
});

describe("checkStory", () => {
  it("ends with the cause marker, the same for the same cause", () => {
    const a = checkStory(proposal());
    const b = checkStory(proposal({ id: "tests-2026-12-22" }));
    expect(a.body.split("\n").at(-1)).toBe(causeMarker("tests"));
    expect(b.body.split("\n").at(-1)).toBe(a.body.split("\n").at(-1));
    expect(a.title).toBe("Right first time: a check for failing tests");
  });
  it("holds fixed text, numbers and dates", () => {
    expect(checkStory(proposal()).body).toContain("5 rounds in 10 story runs (0.5 rounds per story run)");
  });
  it("has no story for a review or other cause", () => {
    expect(() => checkStory(proposal({ cause: "review", kind: "rule" }))).toThrow();
  });
  it("adds the build label only when allowed", () => {
    expect(checkStoryLabels("build", true).map((l) => l.name)).toEqual(["enhancement", "send-back-check", "build"]);
    expect(checkStoryLabels("build", false).map((l) => l.name)).toEqual(["enhancement", "send-back-check"]);
  });
});

describe("parseProposals", () => {
  it("reads no file as missing", () => {
    expect(parseProposals(undefined).status).toBe("missing");
  });
  it("reads bad JSON, an unknown version and a non-object as unreadable", () => {
    expect(parseProposals("{nope").status).toBe("unreadable");
    expect(parseProposals(JSON.stringify({ version: 2, proposals: [] })).status).toBe("unreadable");
    expect(parseProposals("[]").status).toBe("unreadable");
    expect(parseProposals("null").status).toBe("unreadable");
  });
  it("drops bad entries from a valid file", () => {
    const r = parseProposals(JSON.stringify({ version: 1, proposals: [proposal(), { id: "x" }, 5] }));
    expect(r.status === "ok" && r.file.proposals.length).toBe(1);
  });
  it("keeps the data in a round trip", () => {
    const f: ProposalsFile = {
      version: 1, week: "2026-12-14", start: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", counted: 3, perStory: 1.2, rework: 1, partial: true },
      proposals: [proposal({ attempt: true, triedAt: NOW.toISOString(), story: { repo: "a/b", issue: 4, url: "https://example.invalid/4" }, after: cr(4, 0.2), result: "helped", effectiveAt: NOW.toISOString() })],
    };
    const r = parseProposals(proposalsContent(f));
    expect(r.status === "ok" && r.file).toEqual(f);
  });
  it("keeps the repositories and the confirming rule of a rule proposal in a round trip", () => {
    const f: ProposalsFile = {
      version: 1,
      proposals: [proposal({ repos: ["a/b"], submitted: [{ repo: "a/b", kind: "tests", ref: "abc" }], rule: { repo: "a/b", kind: "tests", ref: "abc", at: NOW.toISOString() } })],
    };
    const r = parseProposals(proposalsContent(f));
    expect(r.status === "ok" && r.file.proposals[0]).toMatchObject({ repos: ["a/b"], submitted: [{ ref: "abc" }], rule: { repo: "a/b", kind: "tests", ref: "abc" } });
  });
  it("caps at 100 proposals and drops the oldest judged ones first", () => {
    const list = Array.from({ length: PROPOSALS_MAX + 2 }, (_, i) => proposal({ id: `p${i}`, at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), ...(i === 0 ? {} : { result: "helped" as const }) }));
    const r = parseProposals(proposalsContent({ version: 1, proposals: list }));
    const ids = r.status === "ok" ? r.file.proposals.map((p) => p.id) : [];
    expect(ids).toHaveLength(PROPOSALS_MAX);
    expect(ids).toContain("p0");
    expect(ids).not.toContain("p1");
    expect(ids).not.toContain("p2");
  });
});
