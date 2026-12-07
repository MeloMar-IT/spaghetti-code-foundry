// Long input that made the old regular expressions take seconds or never end, and the
// tricky matches the rewrites must keep (#1198).
import { describe, expect, it } from "vitest";
import { cleanDifference } from "../src/contracts/stories.js";
import { parsePlanChecks } from "../src/engine/plan-checks.js";
import { parseNote } from "../src/failure-explain.js";
import { failureSummary, safeSentence } from "../src/failure.js";
import { headingText } from "../src/heading-text.js";
import { safeWords } from "../src/monitor/clean.js";
import { questionKinds, takesRecommendationOnly } from "../src/queue/owner-action.js";
import { quickChecks } from "../src/refinement/backlog.js";
import { splitSections } from "../src/refinement/issue-import.js";
import { scrubCredentials } from "../src/repos/local-branch.js";
import { dependenciesIn, importsIn } from "../src/skills/repo-profile-detect.js";
import { findRefusedLines } from "../src/stories/refused-lines.js";

const LONG = 50_000;
const gap = " ".repeat(LONG);

describe("headings", () => {
  it("drops the closing hashes and nothing else", () => {
    expect(headingText("Title ##  ")).toBe("Title");
    expect(headingText("C#")).toBe("C");
    expect(headingText("a# #")).toBe("a#");
    expect(headingText("##")).toBe("");
  });

  it("reads a heading with a very long gap", () => {
    expect(splitSections(`### a${gap}b ##\ntext`).sections).toEqual([{ heading: `a${gap}b`, lines: ["text"] }]);
    expect(quickChecks({ number: 1, title: "t", body: `## a${gap}b\n## Open questions${gap}##\n- [ ]${gap}why?` }, new Set()).questions).toBe(false);
    expect(findRefusedLines(`## Tests${gap}x\n1/1 under heavy load`)).toHaveLength(1);
  });
});

describe("CHECK lines", () => {
  const parts = (line: string) => parsePlanChecks(line).checks.map((c) => [c.try, c.expect]);

  it("splits at the first Expect and drops the dash", () => {
    for (const dash of ["—", "–", "--", "-", "---", ""]) expect(parts(`CHECK: Try: a ${dash} Expect: b `)).toEqual([["a", "b"]]);
    expect(parts("- check: try: a — expect: Expect: b")).toEqual([["a", "Expect: b"]]);
    for (const line of ["CHECK: Try: Expect: b", "CHECK: Try: a Expect:   ", "CHECK: Try: a"]) expect(parts(line)).toEqual([]);
  });

  it("takes a very long gap", () => {
    expect(parts(`CHECK: Try: a${gap}b — Expect: c`)).toEqual([["a b", "c"]]);
  });
});

describe("text from outside", () => {
  it("removes addresses, also one right after another", () => {
    expect(cleanDifference("to a@b.cd+e@f.gh now", { redact: (t) => t })).toBe("to [removed: an address][removed: an address] now");
    expect(cleanDifference("x".repeat(LONG), { redact: (t) => t })).toContain("x");
  });

  it("hides credentials in URLs", () => {
    expect(scrubCredentials("see git+https://me:pw@host/x and a1://u@h")).toBe("see git+https://***@host/x and a1://***@h");
    expect(scrubCredentials("a".repeat(LONG))).toHaveLength(300);
  });

  it("turns links into their label", () => {
    expect(safeSentence("[a[b](u) and [c] and [d](")).toBe("a[b and [c] and [d](");
    expect(safeSentence("[".repeat(LONG))).toHaveLength(240);
  });

  it("does not hang on a name of dots", () => {
    const run = { status: "failed", reason: `a${".".repeat(200)}`, history: [], resumes: 0 } as never;
    expect(failureSummary(run).why).toBeTruthy();
  });

  it("reads KIND and WHY after many blank lines", () => {
    expect(parseNote(`${"\n".repeat(LONG)}  KIND: code\n\n  WHY:\n  it broke`)).toEqual({ kind: "code", why: "it broke" });
    expect(parseNote("KIND: code\nWHY:   ")).toBeUndefined();
  });

  it("trims the punctuation around a word", () => {
    expect(safeWords(`("the")`)).toBe(`("the")`);
    expect(safeWords(`the ${")".repeat(LONG)}x`)).toBe("the …");
  });

  it("reads questions and signatures", () => {
    expect(questionKinds("**Q1. One**\n\n\n  **Needs** : \nfile `a`")[0]!.needs).toBe("file `a`");
    expect(takesRecommendationOnly("/defaults\n\n— Ann, via Spaghetti Code Foundry\n")).toBe(true);
    expect(takesRecommendationOnly(`${"—".repeat(LONG)} x`)).toBe(false);
    expect(takesRecommendationOnly(`/defaults${"\n".repeat(LONG)}x`)).toBe(false);
  });
});

describe("rules now read in steps", () => {
  const refused = (line: string) => findRefusedLines(`## Tests\n${line}`).length;

  it("finds load tests, also on a long line", () => {
    for (const line of ["passes 3 of 5 times under load", "works under heavy load", "1/1 ok under cpu load"]) expect(refused(line)).toBe(1);
    for (const line of ["3 of 5 done. It is under load", "under load, 3 of 5", "stays under load"]) expect(refused(line)).toBe(0);
    expect(refused("1/1 ".repeat(LONG))).toBe(0);
  });

  it("knows a value sentence", () => {
    const value = (body: string) => quickChecks({ number: 1, title: "t", body }, new Set()).value;
    expect(value("As a user, I want a button,\nso that it works.")).toBe(true);
    expect(value("As a user I want a button.")).toBe(false);
    expect(value("As … I want … so that …")).toBe(false);
    expect(value(`as a${" i want a".repeat(5000)}`)).toBe(false);
  });

  it("reads imports and go.mod comments as before", () => {
    const modules = (text: string) => importsIn("a.ts", text).map((i) => i.module);
    expect(modules("import type { A } from 'one';\nimport  from 'two';\nexport * from 'three';")).toEqual(["one", "two", "three"]);
    expect(modules("import from 'four';")).toEqual([]);
    expect(dependenciesIn("go.mod", "require example.com/a v1.0.0 // indirect")).toHaveLength(1);
  });
});
