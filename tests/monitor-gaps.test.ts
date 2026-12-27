// The gaps of an incident: the fixed list, the story text, the autonomy rule, the Gaps section, and the Your turn item. No GitHub.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUTONOMY_LEVELS } from "../src/governance/autonomy.js";
import { gapPolicyFor, heldGaps } from "../src/monitor/gap-stories.js";
import { GAP_KINDS, GAPS_OF, gapHash, gapLines, gapMarker, gapsOf, gapStory, gapTitle, withGaps, failuresByStep, NO_COMMON_CAUSE_INTRO, NO_COMMON_CAUSE_LINE } from "../src/monitor/gaps.js";
import { INCIDENT_KINDS, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { gapStoryLabels } from "../src/monitor/report.js";
import { hashIn, markerFor, markerHash } from "../src/monitor/story.js";
import { heldGapStories } from "../src/server/your-turn.js";
import { buildTurn } from "../src/your-turn.js";

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: "0123456789ab", kind: "red-branch", subject: "s", key: "k", start: "2026-06-10T10:00:00.000Z", seenAt: "2026-06-10T10:00:00.000Z",
  summary: "x", evidence: {}, ...over,
});

describe("the gaps of an incident", () => {
  it("are chosen from a fixed list of three kinds, a few for each kind of incident", () => {
    expect([...GAP_KINDS]).toEqual(["detector", "chain-test", "retry", "cause-test", "early-signal"]);
    for (const k of INCIDENT_KINDS) {
      expect(GAPS_OF[k].length, k).toBeGreaterThan(0);
      expect(new Set(GAPS_OF[k]).size, k).toBe(GAPS_OF[k].length);
      for (const g of GAPS_OF[k]) expect(GAP_KINDS, k).toContain(g);
    }
    expect(gapsOf({ kind: "release" }).map((g) => g.kind)).toEqual(["detector", "retry"]);
  });

  it("make a story with a hidden marker per gap, the postmortem, and no text of the record", () => {
    const s = gapStory(incident(), "detector", { postmortem: "#7" });
    expect(s.title).toBe(gapTitle("red-branch", "detector"));
    expect(s.body).toContain("Postmortem: #7");
    expect(s.body).toContain(gapMarker("red-branch", "detector"));
    expect(hashIn(s.body)).toBe(gapHash("red-branch", "detector"));
    expect(s.body).not.toContain("Epic");
    expect(gapStory(incident(), "detector", { postmortem: "#7", epic: 1038 }).body).toContain("**Epic:** #1038");
    expect(gapHash("red-branch", "detector")).not.toBe(gapHash("red-branch", "retry"));
    expect(gapHash("red-branch", "detector")).not.toBe(gapHash("release", "detector"));
  });
});

describe("the autonomy level of the repository", () => {
  const expected: Record<(typeof AUTONOMY_LEVELS)[number], boolean> = { observe: false, "plan-only": false, "guarded-write": false, "delivery-handoff": true };
  it.each(AUTONOMY_LEVELS)("%s: the build label and the epic line only where a story may push", (level) => {
    const p = gapPolicyFor(level, "build");
    expect(p.allowed).toBe(expected[level]);
    const names = gapStoryLabels(p.buildLabel, p.allowed).map((l) => l.name);
    expect(names.includes("build")).toBe(expected[level]);
    expect(names).toContain("postmortem-gap");
  });
  it("gives no build label when no watcher builds the repository", () => {
    expect(gapStoryLabels(undefined, true).map((l) => l.name)).toEqual(["enhancement", "postmortem-gap"]);
  });
});

describe("the Gaps section", () => {
  const text = "# T\n\n## What helped\n\nx\n\n<!-- claude-factory monitor=abc -->\n";
  const gaps = [{ kind: "detector" as const, repo: "o/a", issue: 12 }, { kind: "retry" as const, repo: "o/b", issue: 13, covered: true as const }, { kind: "chain-test" as const }];

  it("lists each gap with its story number, and says so when a story is in another repository or was there already", () => {
    const lines = gapLines({ kind: "release" }, gaps, "o/a");
    expect(lines[0]).toContain("story #12");
    expect(lines[0]).not.toContain("another");
    expect(lines[1]).toContain("story #13 (in another repository), an open story that was there already");
    expect(lines[2]).toContain("no story yet");
  });

  it("goes in before the marker, and is made again without a second section", () => {
    const once = withGaps(text, ["- a: story #1"]);
    expect(once).toContain("## Gaps\n");
    expect(once.indexOf("## Gaps")).toBeLessThan(once.indexOf("<!-- claude-factory"));
    expect(once.endsWith("<!-- claude-factory monitor=abc -->\n")).toBe(true);
    const again = withGaps(once, ["- a: story #2"]);
    expect(again.match(/## Gaps/g)).toHaveLength(1);
    expect(again).toContain("story #2");
    expect(again).not.toContain("story #1");
    expect(withGaps(again, ["- a: story #2"])).toBe(again);
  });
});

describe("Your turn", () => {
  it("shows a story made without the build label, once, and not one that is built or covered", () => {
    const dir = mkdtempSync(join(tmpdir(), "gaps-"));
    const file = join(dir, "monitor-incidents.json");
    process.env.FACTORY_HOME = dir;
    const held = { kind: "detector" as const, repo: "o/a", issue: 31, held: true as const };
    const open = { kind: "chain-test" as const, repo: "o/a", issue: 32 };
    saveIncidents({ version: 1, incidents: [incident({ postmortem: { file: "f.md", at: "2026-06-10T11:00:00.000Z", repo: "o/a", issue: 5, gaps: [held, open] } })] }, file);
    expect(readIncidents(file).file.incidents[0]!.postmortem!.gaps).toEqual([held, open]);
    expect(heldGaps(readIncidents(file).file.incidents).map((h) => h.gap.issue)).toEqual([31]);
    const sources = heldGapStories("monitor");
    expect(sources).toHaveLength(1);
    expect(sources[0]!.next).toMatchObject({ kind: "monitor_needs_you", who: "You", stories: [{ issue: 31 }] });
    expect(sources[0]!.next.why).toContain("without the build label");
    const turn = buildTurn(sources);
    expect(turn.data.count).toBe(1);
    expect(turn.data.groups[0]!.items[0]!.dismissable).toBe(true);
    // Dismissed: it is gone from the page.
    expect(buildTurn(sources, { dismissed: { [sources[0]!.key]: { since: sources[0]!.stamp } } }).data.count).toBe(0);
  });
});

describe("the gaps of a product fault (#1807)", () => {
  const ID_A = "aaaaaaaaaaaa";
  const ID_B = "bbbbbbbbbbbb";

  it("are the test for the cause and the earlier signal", () => {
    expect(GAPS_OF["product-fault"]).toEqual(["cause-test", "early-signal"]);
    expect(gapTitle("product-fault", "cause-test")).toBe("Add a test for the cause after: A serious product fault");
    expect(gapTitle("product-fault", "early-signal")).toBe("Report this fault sooner after: A serious product fault");
  });

  it("keep the old markers of the old kinds byte for byte", () => {
    expect(gapMarker("failed-runs", "chain-test")).toBe(markerFor("postmortem-gap|failed-runs|chain-test"));
    expect(gapHash("red-branch", "detector")).toBe(markerHash("postmortem-gap|red-branch|detector"));
    // An id given for an old kind changes nothing.
    expect(gapMarker("release", "retry", ID_A)).toBe(markerFor("postmortem-gap|release|retry"));
  });

  it("have a marker with the incident id: two faults never share a story", () => {
    expect(gapHash("product-fault", "cause-test", ID_A)).not.toBe(gapHash("product-fault", "cause-test", ID_B));
    expect(gapHash("product-fault", "cause-test", ID_A)).not.toBe(gapHash("product-fault", "early-signal", ID_A));
    expect(gapHash("product-fault", "cause-test", ID_A)).toBe(markerHash(`postmortem-gap|product-fault|${ID_A}|cause-test`));
  });

  it("tell the bug story in the text, carry the id marker, and have no epic line", () => {
    const s = gapStory(incident({ kind: "product-fault", id: ID_A, evidence: { story: 7 } }), "cause-test", { postmortem: "#9" });
    expect(s.title).toBe("Add a test for the cause after: A serious product fault");
    expect(s.body).toContain("Bug story: #7");
    expect(s.body).toContain("Postmortem: #9");
    expect(s.body).toContain(gapMarker("product-fault", "cause-test", ID_A));
    expect(s.body).not.toContain("Epic");
  });
});

describe("the failed steps of a gap story (#1973)", () => {
  const failed = incident({ kind: "failed-runs" });

  it("names each failed step before 'What to do', and keeps the marker last", () => {
    const body = gapStory(failed, "retry", { postmortem: "#7", failures: [{ step: "test", error: "exit code 1" }, { step: "build", error: undefined }, { step: "a`b", error: "x" }] }).body;
    expect(body).toContain("### What failed");
    expect(body).toContain("- Step `test`: `exit code 1`");
    expect(body).toContain("- Step `build`: (left out)");
    expect(body).toContain("- Step `a'b`: `x`");
    expect(body.indexOf("### What failed")).toBeLessThan(body.indexOf("### What to do"));
    expect(hashIn(body)).toBe(gapHash("failed-runs", "retry"));
  });

  it("has no such section without failures, and the text is the old one", () => {
    const o = { postmortem: "#7" };
    expect(gapStory(failed, "retry", o).body).not.toContain("What failed");
    expect(gapStory(failed, "retry", { ...o, failures: [] }).body).toBe(gapStory(failed, "retry", o).body);
  });

  it("writes at most 5 lines", () => {
    const failures = Array.from({ length: 8 }, (_, n) => ({ step: `s${n}`, error: "e" }));
    expect(gapStory(failed, "retry", { postmortem: "#7", failures }).body.match(/^- Step /gm)).toHaveLength(5);
  });

  it("keeps one entry per step, with the newest error, newest first", () => {
    const out = failuresByStep([
      { at: "2026-06-10T10:00:00Z", step: "test", error: "old" },
      { at: "2026-06-10T12:00:00Z", step: "test", error: "newest" },
      { at: "2026-06-10T11:00:00Z", step: "test", error: "mid" },
      { at: "2026-06-10T13:00:00Z", step: "build", error: "b" },
      { at: "not a date", step: "plan", error: "p" },
      { at: "2026-06-10T14:00:00Z", step: "", error: "dropped" },
    ]);
    expect(out).toEqual([{ step: "build", error: "b" }, { step: "test", error: "newest" }, { step: "plan", error: "p" }]);
    const many = Array.from({ length: 7 }, (_, n) => ({ at: `2026-06-10T1${n}:00:00Z`, step: `s${n}`, error: "e" }));
    expect(failuresByStep(many)).toHaveLength(5);
  });

  it("writes the no-common-cause line into the Gaps section, once", () => {
    const text = withGaps("# T\n\n<!-- claude-factory x -->", [NO_COMMON_CAUSE_LINE], NO_COMMON_CAUSE_INTRO);
    expect(text).toContain(NO_COMMON_CAUSE_LINE);
    expect(text).toContain(NO_COMMON_CAUSE_INTRO);
    expect(text).not.toContain("Each gap has one story");
    expect(withGaps(text, [NO_COMMON_CAUSE_LINE], NO_COMMON_CAUSE_INTRO)).toBe(text);
  });
});
