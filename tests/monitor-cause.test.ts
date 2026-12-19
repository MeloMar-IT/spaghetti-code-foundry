import { describe, expect, it } from "vitest";
import type { RestIssue } from "../src/github.js";
import { causeHash, causeHashIn, causeMarkerFor, causeOf, fixNoteFor, joinStory, openSiblings, recoveredCause, storyMarkerKey, storyMates } from "../src/monitor/cause.js";
import { adoptIssue } from "../src/monitor/report.js";
import { markerFor } from "../src/monitor/story.js";
import type { Evidence, Finding, StoryRef } from "../src/monitor/findings.js";
import { checkFixes, forgetFix } from "../src/monitor/fix.js";
import { describeEntry, reachesActivity, type LogEntry } from "../src/monitor/guard.js";

const TARGET = "acme/app";
const NOW = new Date(2026, 9, 3, 12, 0, 0);
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const evidence = (over: Partial<Evidence> = {}): Evidence => ({ flows: ["issue-gitflow"], steps: ["build"], lines: ["AssertionError: boom"], repos: [TARGET], ...over });
const story = (over: Partial<StoryRef> = {}): StoryRef => ({ repo: TARGET, issue: 101, url: "u", at: ago(48), seen: 1, ...over });
const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  detector: "same-step-failing", fingerprint: `same-step-failing|${id}`, severity: "major", summary: "s", about: "project", repo: TARGET,
  evidence: evidence(), firstSeen: ago(72), lastSeen: NOW.toISOString(), count: 2, gone: false, ...over,
});
const CAUSE = causeOf(finding("x"))!;
const lead = (id: string, over: Partial<StoryRef> = {}) => finding(id, { report: story({ cause: CAUSE, ...over }) });

describe("causeOf", () => {
  it("is the same for both detectors, also when only the spacing of the line differs", () => {
    expect(CAUSE).toBe("acme/app|issue-gitflow|build|AssertionError: boom");
    expect(causeOf(finding("b", { detector: "unexplained-failure" }))).toBe(CAUSE);
    expect(causeOf(finding("b", { repo: "ACME/App", evidence: evidence({ lines: ["  AssertionError:   boom "] }) }))).toBe(CAUSE);
  });

  it("differs for another step, flow, line or repository", () => {
    for (const over of [{ evidence: evidence({ steps: ["test"] }) }, { evidence: evidence({ flows: ["hotfix"] }) }, { evidence: evidence({ lines: ["other"] }) }, { repo: "acme/other" }]) {
      expect(causeOf(finding("b", over))).not.toBe(CAUSE);
    }
  });

  it("is missing for other detectors and for evidence that does not name one step and its error", () => {
    expect(causeOf(finding("b", { detector: "restart-loop" }))).toBeUndefined();
    const bad: Partial<Evidence>[] = [{ lines: undefined }, { lines: [" "] }, { steps: [] }, { steps: [""] }, { flows: ["a", "b"] }, { flows: [3 as never] }, { steps: [{} as never] }, { lines: [7 as never] }];
    for (const over of bad) expect(causeOf(finding("b", { evidence: evidence(over) }))).toBeUndefined();
  });
});

describe("openSiblings", () => {
  const f = finding("new", { detector: "unexplained-failure" });
  const of = (...others: Finding[]) => openSiblings(f, [f, ...others], TARGET).map((x) => x.report!.issue);

  it("finds the open stories of the same cause, the lowest issue number first", () => {
    expect(of(lead("a", { issue: 109 }), lead("b", { issue: 105, repo: "ACME/app" }))).toEqual([105, 109]);
  });

  it("leaves out closed, muted and foreign stories, other causes, and stories the finding had", () => {
    expect(of(lead("a", { closedAt: ago(1) }), lead("b", { muted: true }), lead("c", { repo: "acme/other" }), lead("d", { cause: "other" }))).toEqual([]);
    expect(openSiblings({ ...f, report: story({ closedAt: ago(1) }) }, [lead("a")], TARGET)).toEqual([]);
    expect(openSiblings({ ...f, earlier: [{ repo: TARGET, issue: 101 }] }, [lead("a")], TARGET)).toEqual([]);
  });

  it("goes by the cause of the story, not by the line the lead shows now", () => {
    const moved = { ...lead("a"), evidence: evidence({ lines: ["a newer error"] }) };
    expect(of(moved)).toEqual([101]);
    const later = finding("late", { evidence: evidence({ lines: ["a newer error"] }) });
    expect(openSiblings(later, [moved], TARGET)).toEqual([]);
  });

  it("without a stored cause trusts only an unexplained failure, whose line cannot change", () => {
    expect(of(finding("a", { report: story() }))).toEqual([]);
    expect(of(finding("a", { detector: "unexplained-failure", report: story() }))).toEqual([101]);
  });
});

describe("joinStory", () => {
  it("copies the story without its fix state, names the marker owner and counts a try", () => {
    const f = finding("new", { due: ago(1), skipped: ["day_limit"], needsYou: ago(1), tries: 0 });
    const from = lead("a", { clockAt: ago(5), seenAfter: ago(2), lookedAt: ago(9) });
    joinStory(f, from, NOW.toISOString());
    expect(f.report).toEqual({ repo: TARGET, issue: 101, url: "u", at: ago(48), seen: 0, lookedAt: NOW.toISOString(), cause: CAUSE, shares: from.fingerprint });
    expect([f.tries, f.due, f.skipped, f.needsYou]).toEqual([1, undefined, undefined, undefined]);
  });

  it("keeps the marker owner when the lead joined the story itself", () => {
    const f = finding("new");
    joinStory(f, lead("b", { shares: "same-step-failing|a" }), NOW.toISOString());
    expect(storyMarkerKey(f)).toBe("same-step-failing|a");
    expect(storyMarkerKey(finding("alone"))).toBe("same-step-failing|alone");
  });
});

describe("the not-seen-since-the-fix comment of a shared story", () => {
  const fixed = lead("a", { fixedAt: ago(1) });

  it("is posted alone or when all are fixed, waits for a watched one and is dropped when one came back", () => {
    expect(fixNoteFor(fixed, [fixed])).toBe("post");
    expect(fixNoteFor(fixed, [fixed, lead("b", { fixedAt: ago(1) })])).toBe("post");
    expect(fixNoteFor(fixed, [fixed, lead("b")])).toBe("wait");
    expect(fixNoteFor(fixed, [fixed, lead("b", { seenAfter: ago(1) })])).toBe("drop");
    expect(fixNoteFor(fixed, [fixed, lead("b", { muted: true })])).toBe("post");
    expect(storyMates(fixed, [fixed, lead("b", { issue: 5 })])).toEqual([]);
  });

  const closed = (over: Partial<StoryRef> = {}) => ({ closedAt: ago(48), clockAt: ago(30), workedMs: 23 * 3_600_000, ...over });
  const check = (list: Finding[]) => checkFixes(list, { target: TARGET, now: NOW, waitDays: 7, worked: 2 * 3_600_000 }).findings;

  it("each finding is fixed only when it stayed away itself", () => {
    const away = { ...lead("a", closed()), lastSeen: ago(2) };
    const back = { ...lead("b", closed()), missedAt: ago(1) };
    const [a, b] = check([away, back]);
    expect(a!.report!.fixedAt).toBe(NOW.toISOString());
    expect(b!.report!.fixedAt).toBeUndefined();
    expect(b!.report!.seenAfter).toBe(NOW.toISOString());
    expect([a!.report!.fixNote, a!.report!.noNote, b!.report!.noNote]).toEqual([undefined, true, true]);
  });

  it("stays dropped after the one that came back has a newer story", () => {
    const [a, b] = check([{ ...lead("a", closed({ workedMs: 0 })), lastSeen: ago(2) }, { ...lead("b", closed()), missedAt: ago(1) }]);
    const moved = { ...b!, report: story({ issue: 102 }) };
    const later = checkFixes([a!, moved], { target: TARGET, now: NOW, waitDays: 7, worked: 24 * 3_600_000 }).findings[0]!;
    expect(later.report!.fixedAt).toBe(NOW.toISOString());
    expect(later.report!.fixNote).toBeUndefined();
    expect(forgetFix(later.report!).noNote).toBeUndefined();
  });

  it("leaves a story with one finding alone", () => {
    const [a] = check([{ ...lead("a", closed()), missedAt: ago(1) }]);
    expect(a!.report!.seenAfter).toBeDefined();
    expect(a!.report!.noNote).toBeUndefined();
  });
});

describe("the log line of a shared story", () => {
  it("reaches the activity only when an admin asked, as a check has its own action", () => {
    const e: LogEntry = { event: "story-shared", detector: "same-step-failing", issue: 101 };
    expect(describeEntry(e)).toBe("bug story #101 shared (same-step-failing): a finding with the same cause has it");
    expect(reachesActivity(e)).toBe(false);
    expect(reachesActivity({ ...e, by: "cli" })).toBe(true);
    expect(reachesActivity({ event: "story-made", by: "cli" })).toBe(false);
    expect(reachesActivity({ event: "story-skipped" })).toBe(true);
  });
});

describe("the cause kept in the story text (#1407)", () => {
  const moved = (over: Partial<Finding> = {}) => finding("a", { evidence: evidence({ lines: ["a newer error"] }), ...over });
  const text = (cause?: string) => ["text\n", ...(cause ? [causeMarkerFor(cause)] : []), markerFor("same-step-failing|a")].join("\n");
  const issue = (body: string) => ({ number: 101, state: "open", state_reason: null, title: "A story", html_url: "u", created_at: ago(48), closed_at: null, body, labels: [] }) as unknown as RestIssue;
  const otherB = () => moved({ detector: "unexplained-failure", fingerprint: "unexplained-failure|b" });

  it("is a short stable hash that can be read back", () => {
    expect(causeHash(CAUSE)).toMatch(/^[0-9a-f]{16}$/);
    expect(causeHash(CAUSE)).not.toBe(causeHash(`${CAUSE}!`));
    expect(causeHashIn(causeMarkerFor(CAUSE))).toBe(causeHash(CAUSE));
    expect([undefined, null, "<!-- claude-factory monitor-cause=xyz -->"].map((b) => causeHashIn(b))).toEqual([undefined, undefined, undefined]);
  });

  it("recovers a cause only when it is proven", () => {
    expect(recoveredCause(finding("a"), text(CAUSE))).toBe(CAUSE);
    expect(recoveredCause(moved(), text(CAUSE))).toBeUndefined();
    expect(recoveredCause(finding("a"), text())).toBeUndefined();
    expect(recoveredCause(finding("a", { detector: "unexplained-failure" }), text())).toBe(CAUSE);
    expect(recoveredCause(finding("a", { detector: "restart-loop" }), text(CAUSE))).toBeUndefined();
  });

  it("gives a story taken up after the error changed no cause, so the new error does not join it", () => {
    const f = moved();
    adoptIssue(f, issue(text(CAUSE)), TARGET, NOW.toISOString());
    expect(f.report).toMatchObject({ issue: 101 });
    expect(f.report!.cause).toBeUndefined();
    expect(openSiblings(otherB(), [f, otherB()], TARGET)).toEqual([]);
  });

  it("gives a story taken up with the same error its cause, so findings of it join", () => {
    const f = finding("a");
    adoptIssue(f, issue(text(CAUSE)), TARGET, NOW.toISOString());
    expect(f.report!.cause).toBe(CAUSE);
    expect(openSiblings(finding("b"), [f], TARGET)).toEqual([f]);
  });

  it("keeps the stored cause of a story it knows", () => {
    const f = moved({ report: story({ cause: CAUSE }) });
    adoptIssue(f, issue(text()), TARGET, NOW.toISOString());
    expect(f.report!.cause).toBe(CAUSE);
  });
});
