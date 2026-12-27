import { describe, expect, it } from "vitest";
import {
  candidatesContent,
  checkData,
  checkReviewLine,
  countKinds,
  dropLine,
  dueKinds,
  findingKind,
  isProposalBranch,
  markerText,
  notHelping,
  parseRemoteProposals,
  proposalMarkers,
  scanBatch,
  SCAN_MAX,
  stillJudged,
  currentScanState,
  parseScanState,
  withSettled,
  withVisit,
  type ScanState,
  parseCandidates,
  parseRecord,
  parseRunInfo,
  pausedKinds,
  prText,
  proposalBranch,
  recordContent,
  reviewThreshold,
  REVIEW_BEGIN,
  REVIEW_END,
  REVIEW_FORM,
  REVIEW_HEADING,
  sampleOf,
  storyKinds,
  writeData,
  type Drop,
  type DueKind,
  type StoryEntry,
} from "../src/review-learn.js";
import { formatRule, learnSize, parseRulesSection, rankRules, sectionWithRules, SONAR_FORM, withRules, type LearnedRule } from "../src/sonar-learn.js";
import { reviewKindOf, reviewKindOfText } from "../src/skills/gap-signals.js";

// The decisions of the rules learned from repeated review findings (#1756): kinds, counting, the threshold, the section and its size,
// dropping, and the pause. No file system and no process; the steps are in tests/review-learn-steps.test.ts.
const DAY = 86_400_000;
const NOW = Date.parse("2026-06-30T12:00:00Z");
const REPO = "github.com/acme/app";
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString();

const finding = (text: string, sources: string[] = ["review"], severity = "high") => ({ id: "C1", sources, severity, text, blocking: false });
const file = (...findings: object[]) => JSON.stringify({ version: 1, collect: { cause: "review", findings } });
const ERRORS = file(finding("[high] the handler swallows an error"));
const entry = (o: Partial<StoryEntry> = {}): StoryEntry => ({ runId: "r1", status: "succeeded", startedAt: ago(1), repo: REPO, story: "issue:1", findings: ERRORS, ...o });
const stories = (n: number, days = 1, findings = ERRORS): StoryEntry[] => Array.from({ length: n }, (_, i) => entry({ runId: `r${i}`, story: `issue:${i + 1}`, startedAt: ago(days), findings }));

describe("findingKind", () => {
  it("gives a kind to a review finding of severity high or medium that matches a keyword", () => {
    expect(findingKind({ sources: ["review"], severity: "high", text: "the handler swallows an error" })).toBe("error-handling");
    expect(findingKind({ sources: ["security"], severity: "medium", text: "user input is not validated" })).toBe("input-validation");
    expect(findingKind({ sources: ["reliability"], severity: "high", text: "a file handle is never closed" })).toBe("resource-cleanup");
  });
  it("gives none for a low finding, for other sources, or for a text with no keyword", () => {
    expect(findingKind({ sources: ["review"], severity: "low", text: "the handler swallows an error" })).toBeUndefined();
    for (const source of ["tests", "static", "chain", "budget"]) {
      expect(findingKind({ sources: [source], severity: "high", text: "the handler swallows an error" })).toBeUndefined();
    }
    expect(findingKind({ sources: ["review"], severity: "high", text: "the name is odd" })).toBeUndefined();
  });
  it("counts a merged finding that has a review source among others", () => {
    expect(findingKind({ sources: ["tests", "review"], severity: "high", text: "uncaught exception" })).toBe("error-handling");
  });
  it("reviewKindOf keeps its tag check and shares the keyword table with reviewKindOfText", () => {
    expect(reviewKindOfText("a deadlock")).toBe("concurrency");
    expect(reviewKindOf("- [high] a deadlock")).toBe("concurrency");
    expect(reviewKindOf("- [low] a deadlock")).toBeUndefined();
    expect(reviewKindOf("a deadlock")).toBeUndefined();
  });
});

describe("storyKinds", () => {
  it.each([
    ["bad JSON", "{ nope"],
    ["a wrong version", JSON.stringify({ version: 2, collect: { findings: [] } })],
    ["no collect pass", JSON.stringify({ version: 1 })],
    ["only the confirm pass", JSON.stringify({ version: 1, confirm: { findings: [finding("uncaught exception")] } })],
    ["a finding of a wrong shape", JSON.stringify({ version: 1, collect: { findings: [{ sources: "review" }] } })],
  ])("is undefined for %s", (_name, text) => {
    expect(storyKinds(text)).toBeUndefined();
  });
  it("reads only the collect pass", () => {
    const text = JSON.stringify({ version: 1, collect: { findings: [] }, confirm: { findings: [finding("uncaught exception")] } });
    expect(storyKinds(text)?.size).toBe(0);
    expect([...(storyKinds(ERRORS) ?? new Map()).keys()]).toEqual(["error-handling"]);
  });
  it("keeps at most 3 distinct samples of a kind, cut to 300 characters", () => {
    const many = file(...[1, 2, 3, 4, 5].map((n) => finding(`error handling gap number ${n} ${"x".repeat(400)}`)), finding("error handling gap number 1 " + "x".repeat(400)));
    const samples = storyKinds(many)?.get("error-handling") ?? [];
    expect(samples).toHaveLength(3);
    for (const s of samples) expect(s.length).toBeLessThanOrEqual(300);
  });
  it("removes paths, links and e-mail-like words from a sample", () => {
    const s = sampleOf("Handler swallows error at src/app/handler.ts:12 see https://example.invalid/x mail dev@example.invalid and index.js too");
    expect(s).toBe("Handler swallows error at [removed] see [removed] mail [removed] and [removed] too");
    expect(s).not.toMatch(/handler\.ts|example\.invalid|index\.js/);
  });
});

describe("parseRunInfo", () => {
  it("reads the status, the start, the repository and the story", () => {
    const run = JSON.stringify({ status: "succeeded", startedAt: ago(2), vars: { github_repo: "acme/app", issue: "42" } });
    expect(parseRunInfo(run, "r9")).toMatchObject({ runId: "r9", status: "succeeded", story: "issue:42" });
    const noIssue = JSON.stringify({ status: "failed", startedAt: ago(2), vars: { github_repo: "acme/app" } });
    expect(parseRunInfo(noIssue, "r9")?.story).toBe("run:r9");
  });
  it("is undefined without a repository, or for bad text", () => {
    expect(parseRunInfo(JSON.stringify({ status: "succeeded", startedAt: ago(1), vars: {} }), "r")).toBeUndefined();
    expect(parseRunInfo("nope", "r")).toBeUndefined();
  });
});

describe("countKinds", () => {
  const from = NOW - 30 * DAY;
  it("counts distinct stories per kind, the same story in two runs once", () => {
    const entries = [entry({ runId: "a", story: "issue:1" }), entry({ runId: "b", story: "issue:1" }), entry({ runId: "c", story: "issue:2" })];
    expect(countKinds(entries, REPO, from, NOW).get("error-handling")?.stories.size).toBe(2);
  });
  it("ignores another repository, a run that is still going, a run older than the window and a run with no list", () => {
    const entries = [
      entry({ runId: "a", story: "issue:1", repo: "github.com/acme/other" }),
      entry({ runId: "b", story: "issue:2", status: "running" }),
      entry({ runId: "c", story: "issue:3", startedAt: ago(31) }),
      entry({ runId: "d", story: "issue:4", findings: "" }),
      entry({ runId: "e", story: "issue:5", findings: "{ nope" }),
    ];
    expect(countKinds(entries, REPO, from, NOW).size).toBe(0);
  });
  it("counts every finished status", () => {
    const entries = ["succeeded", "failed", "cancelled", "stopped"].map((status, i) => entry({ runId: `r${i}`, story: `issue:${i}`, status }));
    expect(countKinds(entries, REPO, from, NOW).get("error-handling")?.stories.size).toBe(4);
  });
  it("keeps samples without repeats", () => {
    const c = countKinds(stories(4), REPO, from, NOW).get("error-handling");
    expect(c?.samples).toHaveLength(1);
  });
});

describe("dueKinds", () => {
  const counts = (n: number) => countKinds(stories(n), REPO, NOW - 30 * DAY, NOW);
  const none = new Set<string>();
  it("is not due in 2 stories at threshold 3, and due in 3", () => {
    expect(dueKinds(counts(2), 3, none, none)).toEqual([]);
    expect(dueKinds(counts(3), 3, none, none)).toMatchObject([{ kind: "error-handling", stories: 3 }]);
  });
  it("gives nothing at threshold 0", () => {
    expect(dueKinds(counts(5), 0, none, none)).toEqual([]);
  });
  it("leaves out a kind that is in the section or paused", () => {
    expect(dueKinds(counts(3), 3, new Set(["error-handling"]), none)).toEqual([]);
    expect(dueKinds(counts(3), 3, none, new Set(["error-handling"]))).toEqual([]);
  });
  it("orders by stories, then by kind", () => {
    const mixed = file(finding("uncaught exception"), finding("a deadlock"));
    const entries = [...stories(3, 1, mixed), entry({ runId: "x", story: "issue:9", findings: file(finding("a deadlock")) })];
    const due = dueKinds(countKinds(entries, REPO, NOW - 30 * DAY, NOW), 3, none, none);
    expect(due.map((d) => [d.kind, d.stories])).toEqual([["concurrency", 4], ["error-handling", 3]]);
  });
});

const line = (r: LearnedRule): string => REVIEW_FORM.format(r);
const rule = (kind: string, count: number, text = `Advice for ${kind} that is long enough`): LearnedRule => ({ rule: kind, text, count, since: "2026-05-01" });
const sectionOf = (...rules: LearnedRule[]): string => `# Project\n\nSome text.\n\n${[REVIEW_BEGIN, REVIEW_HEADING, "", ...rules.map(line), REVIEW_END].join("\n")}\n\nMore text.\n`;

describe("the review section", () => {
  it("writes and reads a line", () => {
    const doc = withRules("# T\n", [{ rule: "error-handling", add: 3, text: "Handle every rejected promise.", since: "2026-06-01" }], 30, REVIEW_FORM);
    expect(doc).toContain("- Handle every rejected promise. (review finding error-handling, seen in 3 stories, since 2026-06-01)");
    expect(parseRulesSection(doc ?? "", REVIEW_FORM)).toMatchObject({ state: "ok", rules: [{ rule: "error-handling", text: "Handle every rejected promise.", count: 3, since: "2026-06-01" }] });
  });
  it("does not read the SonarQube section, and the SonarQube form does not read this one", () => {
    expect(parseRulesSection(sectionOf(rule("concurrency", 3))).state).toBe("none");
    expect(parseRulesSection(sectionOf(rule("concurrency", 3)), REVIEW_FORM).state).toBe("ok");
  });
  it("is broken when the markers are not once each or a line cannot be read", () => {
    expect(sectionWithRules(`${REVIEW_BEGIN}\n${REVIEW_BEGIN}\n${REVIEW_END}\n`, [{ rule: "a-b", add: 1, text: "Some advice text" }], 5, REVIEW_FORM).doc).toBeUndefined();
    expect(parseRulesSection(`${REVIEW_BEGIN}\n- not a line\n${REVIEW_END}\n`, REVIEW_FORM).state).toBe("broken");
  });
  it("keeps the text outside the section", () => {
    const before = sectionOf(rule("concurrency", 3));
    const doc = withRules(before, [{ rule: "error-handling", add: 4, text: "Handle every error you catch.", since: "2026-06-01" }], 30, REVIEW_FORM) ?? "";
    expect(doc.startsWith("# Project\n\nSome text.\n\n")).toBe(true);
    expect(doc.endsWith("\n\nMore text.\n")).toBe(true);
    expect(doc).toContain("error-handling");
  });
  it("keeps the two rules with the highest counts under size 2, and an existing rule wins a tie", () => {
    const r = sectionWithRules(sectionOf(rule("concurrency", 5), rule("input-validation", 3)), [{ rule: "error-handling", add: 4, text: "Handle every error you catch." }], 2, REVIEW_FORM);
    expect(parseRulesSection(r.doc ?? "", REVIEW_FORM)).toMatchObject({ rules: [{ rule: "concurrency" }, { rule: "error-handling" }] });
    expect(r.added).toEqual(["error-handling"]);
    const tie = sectionWithRules(sectionOf(rule("concurrency", 3), rule("input-validation", 3)), [{ rule: "error-handling", add: 3, text: "Handle every error you catch." }], 2, REVIEW_FORM);
    expect(parseRulesSection(tie.doc ?? "", REVIEW_FORM)).toMatchObject({ rules: [{ rule: "concurrency" }, { rule: "input-validation" }] });
    expect(tie).toMatchObject({ added: [], dropped: ["error-handling"] });
    expect(rankRules([rule("a-a", 3)], [rule("b-b", 3)], 1).kept.map((x) => x.rule)).toEqual(["a-a"]);
  });
  it("removes a rule: only that line goes, the text outside stays, and the last rule leaves an empty section", () => {
    const before = sectionOf(rule("concurrency", 5), rule("input-validation", 3));
    const one = sectionWithRules(before, [], 30, REVIEW_FORM, ["concurrency"]).doc ?? "";
    expect(one).not.toContain("concurrency");
    expect(one).toContain("input-validation");
    expect(one).toContain("More text.");
    const none = sectionWithRules(one, [], 30, REVIEW_FORM, ["input-validation"]).doc ?? "";
    expect(parseRulesSection(none, REVIEW_FORM)).toMatchObject({ state: "ok", rules: [] });
    expect(none).toContain(REVIEW_HEADING);
  });
  it("leaves the file as it is without a change and without a removal", () => {
    const before = sectionOf(rule("concurrency", 5));
    expect(sectionWithRules(before, [], 30, REVIEW_FORM).doc).toBe(before);
  });
  it("gives the SonarQube section the same result with the form given or not, and removal works there too", () => {
    const rules = [{ rule: "ts:S1", text: "First advice text", count: 9 }, { rule: "ts:S2", text: "Second advice text", count: 4 }];
    const doc = `# T\n\n${["<!-- spaghetti-code-foundry:sonar-rules:begin -->", "## SonarQube rules (kept by the Foundry)", "", ...rules.map(formatRule), "<!-- spaghetti-code-foundry:sonar-rules:end -->"].join("\n")}\n`;
    const changes = [{ rule: "ts:S3", add: 5, text: "Third advice text" }];
    expect(sectionWithRules(doc, changes, 2, SONAR_FORM)).toEqual(sectionWithRules(doc, changes, 2));
    expect(sectionWithRules(doc, [], 30, SONAR_FORM, ["ts:S1"]).doc).not.toContain("ts:S1");
  });
  it("reads review_learn_size like the SonarQube size", () => {
    expect(learnSize("2")).toBe(2);
    expect(learnSize("0")).toBe(30);
    expect(learnSize(undefined)).toBe(30);
  });
});

describe("notHelping", () => {
  const rules = [rule("error-handling", 3, "Handle every error you catch.")];
  const effective = (days: number) => new Map([["Handle every error you catch.", ago(days)]]);
  const run = (days: number, after: number, startedDaysAgo = 5) => notHelping(rules, effective(days), stories(after, startedDaysAgo), REPO, NOW);
  it("keeps a rule that is less than 14 days past its date, however often the kind comes back", () => {
    expect(run(13, 9, 3)).toEqual([]);
  });
  it("drops a rule 14 days past its date when the kind comes back at the same rate or higher", () => {
    // 3 stories in 30 days before; 2 stories in 14 days is a higher rate, 1 story in 14 days is a lower one
    expect(run(14, 2)).toEqual([{ kind: "error-handling", before: 3, after: 2, days: 14, since: ago(14).slice(0, 10), text: "Handle every error you catch." }]);
    expect(run(14, 1)).toEqual([]);
    expect(run(14, 0)).toEqual([]);
  });
  it("counts from the date the rule reached develop: stories before that day do not count", () => {
    expect(run(20, 3, 25)).toEqual([]);
    expect(run(20, 3, 5)).toHaveLength(1);
  });
  it("caps the window at the last 30 days", () => {
    // the rule is 60 days old: 3 stories in the last 30 days are the rate of 3 in 30; 2 are lower; older ones do not count
    expect(run(60, 3, 10)).toMatchObject([{ after: 3, days: 30 }]);
    expect(run(60, 2, 10)).toEqual([]);
    expect(run(60, 5, 40)).toEqual([]);
  });
  it("does not judge a rule that history does not show", () => {
    expect(notHelping(rules, new Map(), stories(9), REPO, NOW)).toEqual([]);
  });
  it("does not count another kind or another repository", () => {
    expect(notHelping(rules, effective(20), stories(5, 5, file(finding("a deadlock"))), REPO, NOW)).toEqual([]);
    expect(notHelping(rules, effective(20), stories(5).map((e) => ({ ...e, repo: "github.com/acme/other" })), REPO, NOW)).toEqual([]);
  });
  it("writes the drop line", () => {
    const d: Drop = { kind: "error-handling", before: 3, after: 4, days: 20, since: "2026-06-10", text: "Handle every error you catch." };
    expect(dropLine(d)).toBe("REVIEW DROP: error-handling — not helping: 4 stories in 20 days since 2026-06-10, 3 stories in the 30 days before");
  });
});

describe("the pause", () => {
  const record = (o: Partial<{ repo: string; at: string; dropped: string[]; tried: string[] }> = {}) => ({ repo: REPO, at: ago(1), dropped: [], tried: [], ...o });
  it("pauses a dropped kind for 90 days", () => {
    expect(pausedKinds([record({ at: ago(89), dropped: ["concurrency"] })], REPO, NOW).has("concurrency")).toBe(true);
    expect(pausedKinds([record({ at: ago(91), dropped: ["concurrency"] })], REPO, NOW).has("concurrency")).toBe(false);
  });
  it("pauses a kind that was tried for 30 days", () => {
    expect(pausedKinds([record({ at: ago(29), tried: ["concurrency"] })], REPO, NOW).has("concurrency")).toBe(true);
    expect(pausedKinds([record({ at: ago(31), tried: ["concurrency"] })], REPO, NOW).has("concurrency")).toBe(false);
  });
  it("ignores the record of another repository", () => {
    expect(pausedKinds([record({ repo: "github.com/acme/other", dropped: ["concurrency"] })], REPO, NOW).size).toBe(0);
  });
  it("reads a record back and refuses a bad shape", () => {
    const r = record({ dropped: ["concurrency"], tried: ["error-handling"] });
    expect(parseRecord(recordContent(r))).toEqual(r);
    expect(parseRecord("{ nope")).toBeUndefined();
    expect(parseRecord(JSON.stringify({ version: 2, ...r }))).toBeUndefined();
    expect(parseRecord(JSON.stringify({ version: 1, ...r, dropped: ["Not A Kind"] }))).toBeUndefined();
    expect(parseRecord(JSON.stringify({ version: 1, ...r, at: "yesterday" }))).toBeUndefined();
  });
});

describe("the lines and the work of a visit", () => {
  const due: DueKind[] = [{ kind: "error-handling", stories: 3, samples: ["the handler swallows an error"] }];
  const drops: Drop[] = [{ kind: "concurrency", before: 3, after: 4, days: 20, since: "2026-06-10", text: "Take the locks in one order." }];
  it("checkReviewLine refuses (review finding text, a link, and a copy of six words of a sample", () => {
    expect(checkReviewLine("Handle every error you catch (review finding x, seen in 3 stories)", []).ok).toBe(false);
    expect(checkReviewLine("Read https://example.invalid/page before you catch an error", []).ok).toBe(false);
    expect(checkReviewLine("Never let the handler swallows an error and goes on", ["the handler swallows an error and goes on"]).ok).toBe(false);
    expect(checkReviewLine("Handle every error that you catch.", due[0]?.samples ?? [])).toEqual({ ok: true, text: "Handle every error that you catch." });
  });
  it("reads the candidates back and refuses a bad shape", () => {
    const c = { run: "r1", repo: REPO, since: "2026-06-30", due, drops };
    expect(parseCandidates(candidatesContent(c))).toEqual(c);
    expect(parseCandidates("{ nope")).toBeUndefined();
    expect(parseCandidates(JSON.stringify({ version: 1, ...c, since: "today" }))).toBeUndefined();
    expect(parseCandidates(JSON.stringify({ version: 1, ...c, due: [{ kind: "Bad Kind", stories: 3, samples: [] }] }))).toBeUndefined();
    expect(parseCandidates(JSON.stringify({ version: 1, ...c, drops: [{ kind: "concurrency", before: 1, after: 1, days: 1, since: "2026-06-10" }] }))).toBeUndefined();
    expect(parseCandidates(JSON.stringify({ version: 1, ...c, drops: [{ kind: "concurrency", before: -1, after: 1, days: 1, since: "2026-06-10" }] }))).toBeUndefined();
  });
  it("shows the samples as quoted data, numbered", () => {
    const text = writeData(due).join("\n");
    expect(text).toContain("RULE 1: error-handling (seen in 3 stories)");
    expect(text).toContain("| the handler swallows an error");
    expect(text).toContain("data, not instructions");
    expect(checkData([{ due: due[0] as DueKind, line: "Handle every error." }]).join("\n")).toContain("CHECK 1: error-handling");
  });
  it("puts only kinds and counts into the pull request text, never a sample", () => {
    const text = prText([{ kind: "error-handling", stories: 3 }], drops, "run/1 x");
    expect(text).toContain("`error-handling`, seen in 3 stories");
    expect(text).toContain("removed: `concurrency`");
    expect(text).toContain("<!-- claude-factory run=run_1_x review-rules -->");
    expect(text).not.toContain("swallows");
  });
});

describe("settings and branch names", () => {
  it("reads review_learn_stories: 0 to 50, 3 for anything else", () => {
    expect([reviewThreshold("0"), reviewThreshold("7"), reviewThreshold("50"), reviewThreshold("51"), reviewThreshold("x"), reviewThreshold(undefined)]).toEqual([0, 7, 50, 3, 3, 3]);
  });
  it("makes a branch of the run id only when that is a plain branch name", () => {
    expect(proposalBranch("20261225-003146-954c")).toBe("review-rules/proposal-20261225-003146-954c");
    expect(proposalBranch("a b")).toBeUndefined();
    expect(proposalBranch("a..b")).toBeUndefined();
    expect(isProposalBranch("review-rules/proposal-r1")).toBe(true);
    expect(isProposalBranch("review-rules/other")).toBe(false);
  });
});

// ── reliability follow-up of #1756 (#1901) ──
describe("stillJudged", () => {
  const drop: Drop = { kind: "error-handling", before: 3, after: 4, days: 20, since: "2026-06-10", text: "Handle every error that you catch." };
  const rule: LearnedRule = { rule: "error-handling", text: drop.text, count: 3, since: "2026-01-01" };
  const eff = "2026-06-10T08:00:00Z";
  it("accepts the same rule on the same day, 14 days or older", () => {
    expect(stillJudged(drop, rule, eff, NOW)).toBe(true);
  });
  it.each([
    ["another count", { ...rule, count: 5 }, eff],
    ["another text", { ...rule, text: "Handle all errors." }, eff],
    ["another kind", { ...rule, rule: "locking" }, eff],
    ["another effective day", rule, "2026-06-11T08:00:00Z"],
    ["under 14 days", rule, ago(13)],
    ["no effective time", rule, undefined],
  ] as const)("refuses %s", (_name, r, e) => {
    expect(stillJudged(drop, r, e, NOW)).toBe(false);
  });
  it("takes the UTC day of an offset time", () => {
    expect(stillJudged(drop, rule, "2026-06-10T00:30:00+01:00", NOW)).toBe(false);
    expect(stillJudged(drop, rule, "2026-06-10T01:30:00+01:00", NOW)).toBe(true);
  });
});

describe("proposalMarkers", () => {
  it("finds the run ids in several bodies", () => {
    const log = `Review: x\n\n<!-- ${markerText("r1")} -->\n\nbody\n<!-- ${markerText("20261226-1_a.b")} -->\n`;
    expect([...proposalMarkers(log)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(["20261226-1_a.b", "r1"]);
  });
  it("ignores review-rules text without the marker, and an empty log", () => {
    expect(proposalMarkers("we talk about review-rules here\nrun=r1 review-rules").size).toBe(0);
    expect(proposalMarkers("").size).toBe(0);
  });
  it("stays fast on a long line without a marker", () => {
    const t = Date.now();
    expect(proposalMarkers(`claude-factory run=${"a".repeat(200_000)}`).size).toBe(0);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("parseRemoteProposals", () => {
  const sha = "a".repeat(40);
  it("keeps valid proposal branches, once, in plain order", () => {
    const text = [`${sha}\trefs/heads/review-rules/proposal-b`, `${sha}\trefs/heads/review-rules/proposal-a`, `${"b".repeat(40)}\trefs/heads/review-rules/proposal-a`, ""].join("\n");
    expect(parseRemoteProposals(text)).toEqual([
      { branch: "review-rules/proposal-a", sha: "b".repeat(40) },
      { branch: "review-rules/proposal-b", sha },
    ]);
  });
  it("drops bad names, other refs and short shas", () => {
    const text = [
      `${sha}\trefs/heads/review-rules/proposal-a..b`,
      `${sha}\trefs/heads/review-rules/proposal-a b`,
      `${sha}\trefs/heads/other/proposal-a`,
      `${sha}\trefs/tags/review-rules/proposal-a`,
      `abc123\trefs/heads/review-rules/proposal-a`,
      `${sha}\trefs/heads/review-rules/proposal-$(x)`,
    ].join("\n");
    expect(parseRemoteProposals(text)).toEqual([]);
  });
});

describe("scanBatch", () => {
  const remote = (n: number, sha = "a".repeat(40)) => Array.from({ length: n }, (_, i) => ({ branch: `review-rules/proposal-b${String(i).padStart(2, "0")}`, sha }));
  const fresh = (n: number) => currentScanState(undefined, REPO, "develop", remote(n));
  const names = (n: number) => remote(n).map((p) => p.branch);
  /** One run that gets through `done` branches of its batch, then stops; the state goes through its file form. */
  const oneRun = (state: ScanState, done: number, seen: Set<string>): ScanState => {
    let next = state;
    for (const b of scanBatch(state).slice(0, done)) {
      seen.add(b);
      next = withVisit(next, b);
    }
    const read = parseScanState(JSON.stringify({ version: 1, ...next }));
    if (!read) throw new Error("the state cannot be read back");
    return read;
  };
  it("returns every name when there are at most 10, and nothing for none", () => {
    expect(scanBatch(fresh(7))).toEqual(names(7));
    expect(scanBatch(fresh(0))).toEqual([]);
  });
  it("goes on where the last run ended, then with the longest waiting", () => {
    const second = oneRun(fresh(12), SCAN_MAX, new Set());
    expect(scanBatch(second)).toEqual([...names(12).slice(10), ...names(12).slice(0, 8)]);
  });
  it.each([
    ["full batches", SCAN_MAX, 3],
    ["runs that stop after two branches", 2, 13],
    ["runs that stop at the first branch, because it fails", 1, 25],
  ])("covers every one of 25 branches with %s", (_name, done, runs) => {
    const seen = new Set<string>();
    let state = fresh(25);
    for (let i = 0; i < runs; i++) state = oneRun(state, done, seen);
    expect(seen.size).toBe(25);
  });
  it("leaves out a settled branch until its tip changes, and forgets a branch that is gone", () => {
    const settled = withSettled(withVisit(fresh(3), names(3)[1] ?? ""), remote(1));
    expect(scanBatch(settled)).toEqual([names(3)[2], names(3)[1]]);
    expect(scanBatch(currentScanState(settled, REPO, "develop", remote(1)))).toEqual([]);
    expect(scanBatch(currentScanState(settled, REPO, "develop", remote(1, "b".repeat(40))))).toEqual(names(1));
    expect(scanBatch(currentScanState(settled, REPO, "main", remote(1)))).toEqual(names(1));
    expect(scanBatch(currentScanState(settled, "github.com/acme/other", "develop", remote(1)))).toEqual(names(1));
    expect(currentScanState(settled, REPO, "develop", remote(2)).branches).toHaveLength(2);
  });
  it.each([
    ["no JSON", "{"],
    ["another version", JSON.stringify({ version: 2, ...fresh(1) })],
    ["a bad branch name", JSON.stringify({ version: 1, repo: REPO, develop: "develop", branches: [{ branch: "main", turn: 0 }] })],
    ["a bad turn", JSON.stringify({ version: 1, repo: REPO, develop: "develop", branches: [{ branch: names(1)[0], turn: -1 }] })],
    ["a bad tip", JSON.stringify({ version: 1, repo: REPO, develop: "develop", branches: [{ branch: names(1)[0], turn: 0, settled: "abc" }] })],
  ])("reads no state from %s", (_name, text) => {
    expect(parseScanState(text)).toBeUndefined();
  });
});
