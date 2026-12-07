// The incidents section of the weekly reliability report (#1135): unit tests with fixed incidents. No server, no git.
import { describe, expect, it } from "vitest";
import { INCIDENT_KINDS, type Incident } from "../src/monitor/incidents.js";
import { GAPS_OF } from "../src/monitor/gaps.js";
import { kindTitle } from "../src/monitor/postmortem.js";
import { MAX_LISTED, NO_INCIDENTS_LINE, weekIncidents } from "../src/reliability/week-incidents.js";

const NOW = new Date("2026-06-15T06:00:00.000Z");
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const inc = (id: string, over: Partial<Incident> = {}): Incident => ({
  id, kind: "red-branch", repo: "acme/app", subject: "s", key: `k${id}`, start: ago(2), seenAt: ago(2), summary: "x", evidence: {}, ...over,
});

describe("the incidents section of the weekly report", () => {
  it("lists kind, repository, time, the postmortem link and each gap story with its state", () => {
    const withPm = inc("aaaaaaaaaaaa", {
      end: ago(1.9),
      postmortem: {
        file: "f.md", at: ago(1.8), repo: "acme/app", issue: 7, url: "https://github.com/acme/app/issues/7",
        gaps: [
          { kind: "detector", repo: "acme/app", issue: 8, url: "https://github.com/acme/app/issues/8" },
          { kind: "chain-test", repo: "acme/app", issue: 9, url: "https://github.com/acme/app/issues/9", covered: true },
          { kind: "retry", repo: "acme/app", held: true },
        ],
      },
    });
    const state = (_repo: string, n: number) => (n === 8 ? "closed" as const : n === 9 ? "open" as const : undefined);
    const out = weekIncidents([withPm], NOW, state);
    expect(out.incidents).toHaveLength(1);
    expect(out.incidents[0]).toMatchObject({ kind: "red-branch", repo: "acme/app", start: ago(2), postmortem: "https://github.com/acme/app/issues/7" });
    expect(out.incidents[0]!.gaps).toEqual([
      { gap: "detector", state: "closed", issue: 8, url: "https://github.com/acme/app/issues/8" },
      { gap: "chain test", state: "covered by an open story", issue: 9, url: "https://github.com/acme/app/issues/9" },
      { gap: "retry", state: "waiting for the owner" },
    ]);
    const text = out.lines.join("\n");
    expect(text).toContain("A branch stayed red, acme/app, 2026-06-13 06:00");
    expect(text).toContain("[postmortem](https://github.com/acme/app/issues/7)");
    expect(text).toContain("[#8](https://github.com/acme/app/issues/8), closed");
    expect(text).toContain("Gap, retry: no story, waiting for the owner");
  });

  it("a week without incidents says so in one line", () => {
    const out = weekIncidents([], NOW);
    expect(out.lines).toEqual([NO_INCIDENTS_LINE]);
    expect(out.incidents).toEqual([]);
  });

  it("leaves out incidents from before the week (and from the future or with a bad time)", () => {
    const out = weekIncidents([inc("aaaaaaaaaaaa", { start: ago(8) }), inc("bbbbbbbbbbbb", { start: ago(7) }), inc("cccccccccccc", { start: ago(-1) }), inc("dddddddddddd", { start: "nope" }), inc("eeeeeeeeeeee", { start: ago(6.9) })], NOW);
    expect(out.incidents.map((i) => i.id)).toEqual(["eeeeeeeeeeee"]);
    // only old incidents: the same one line as an empty week
    expect(weekIncidents([inc("aaaaaaaaaaaa", { start: ago(30) })], NOW).lines).toEqual([NO_INCIDENTS_LINE]);
  });

  it("says what is missing: no postmortem yet, issue not filed yet, a still open incident, a gap not filed", () => {
    const out = weekIncidents([
      inc("aaaaaaaaaaaa", { start: ago(1) }),
      inc("bbbbbbbbbbbb", { start: ago(2), postmortem: { file: "f.md", at: ago(2), gaps: [{ kind: "detector" }] } }),
    ], NOW);
    const text = out.lines.join("\n");
    expect(text).toContain("still open. no postmortem yet.");
    expect(text).toContain("postmortem written, issue not filed yet");
    expect(text).toContain("Gap, detector: no story, not filed yet");
    expect(out.incidents[0]!.id).toBe("aaaaaaaaaaaa"); // newest first
  });

  it("does not turn a bad link or markup in a record into markup", () => {
    const out = weekIncidents([inc("aaaaaaaaaaaa", { repo: "a/b](http://x) *", postmortem: { file: "f.md", at: ago(1), issue: 1, url: "javascript:alert(1)" } })], NOW);
    const text = out.lines.join("\n");
    expect(text).not.toContain("javascript:");
    expect(text).not.toContain("](http://x)");
    expect(text).toContain("postmortem written, issue not filed yet");
  });

  it("lists at most MAX_LISTED incidents and counts the rest", () => {
    const many = Array.from({ length: MAX_LISTED + 3 }, (_, n) => inc(n.toString(16).padStart(12, "0"), { start: ago(1 + n / 100) }));
    const out = weekIncidents(many, NOW);
    expect(out.incidents).toHaveLength(MAX_LISTED);
    expect(out.more).toBe(3);
    expect(out.lines.at(-1)).toBe("- 3 more incidents are not listed.");
  });

  it("every incident kind has a title and gap rules, the budget kind too", () => {
    for (const k of INCIDENT_KINDS) {
      expect(kindTitle(k).length).toBeGreaterThan(3);
      expect(GAPS_OF[k].length).toBeGreaterThan(0);
    }
  });
});
