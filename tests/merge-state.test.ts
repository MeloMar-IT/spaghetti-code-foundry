import { describe, expect, it } from "vitest";
import { mergeState, mergeStateLine } from "../src/stories/merge-state.js";

// The parser of what the merge block reads from GitHub (#1861): pure unit tests.
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const view = (over: Record<string, unknown> = {}) => ({
  state: "OPEN", headRefOid: SHA, baseRefName: "develop", reviewDecision: "APPROVED", reviews: [{ state: "APPROVED", authorAssociation: "MEMBER", commit: { oid: SHA } }], ...over,
});

describe("mergeStateLine", () => {
  it("prints five words for an approved pull request", () => {
    expect(mergeStateLine(view())).toBe(`${SHA} develop APPROVED yes OPEN`);
  });

  it("says no when the only approval is on an earlier commit", () => {
    expect(mergeStateLine(view({ reviews: [{ state: "APPROVED", authorAssociation: "MEMBER", commit: { oid: OLD } }] }))).toBe(`${SHA} develop APPROVED no OPEN`);
  });

  it("does not count a dismissed or a commented review on the head", () => {
    for (const state of ["DISMISSED", "COMMENTED", "CHANGES_REQUESTED"]) {
      expect(mergeState(view({ reviews: [{ state, commit: { oid: SHA } }] })).approvedOnHead, state).toBe(false);
    }
  });

  it("counts only an approval of an owner, a member or a collaborator", () => {
    for (const authorAssociation of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(mergeState(view({ reviews: [{ state: "APPROVED", authorAssociation, commit: { oid: SHA } }] })).approvedOnHead, authorAssociation).toBe(true);
    }
    for (const authorAssociation of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", "", 7, undefined]) {
      expect(mergeState(view({ reviews: [{ state: "APPROVED", authorAssociation, commit: { oid: SHA } }] })).approvedOnHead, String(authorAssociation)).toBe(false);
    }
  });

  it("says no for a missing reviews field, a review without a commit and junk entries", () => {
    expect(mergeState(view({ reviews: undefined })).approvedOnHead).toBe(false);
    expect(mergeState(view({ reviews: [{ state: "APPROVED" }, null, 5, "x", { state: "APPROVED", commit: null }] })).approvedOnHead).toBe(false);
  });

  it("maps an empty, null or unknown decision to NONE", () => {
    for (const reviewDecision of ["", null, undefined, "SOMETHING", 7]) {
      expect(mergeState(view({ reviewDecision })).decision, String(reviewDecision)).toBe("NONE");
    }
    expect(mergeState(view({ reviewDecision: "CHANGES_REQUESTED" })).decision).toBe("CHANGES_REQUESTED");
    expect(mergeState(view({ reviewDecision: "REVIEW_REQUIRED" })).decision).toBe("REVIEW_REQUIRED");
  });

  it("accepts a merged pull request", () => {
    expect(mergeStateLine(view({ state: "MERGED" }))).toBe(`${SHA} develop APPROVED yes MERGED`);
  });

  it("refuses a closed pull request and names its state; a state with odd characters is not echoed", () => {
    expect(() => mergeState(view({ state: "CLOSED" }))).toThrow(/not open \(CLOSED\)/);
    let text = "";
    try {
      mergeState(view({ state: "$(x) evil" }));
    } catch (e) {
      text = (e as Error).message;
    }
    expect(text).toMatch(/not open/);
    expect(text).not.toContain("evil");
  });

  it.each([["short", "abc"], ["upper case", "A".repeat(40)], ["not hex", "g".repeat(40)], ["a command", "$(x)"], ["a number", 5], ["missing", undefined]])("refuses a head that is %s", (_n, headRefOid) => {
    expect(() => mergeState(view({ headRefOid }))).toThrow(/commit id/);
  });

  it.each([["a space", "a b"], ["a command", "$(x)"], ["an option", "-x"], ["too long", "a".repeat(101)], ["empty", ""], ["missing", undefined]])("refuses a base with %s", (_n, baseRefName) => {
    expect(() => mergeState(view({ baseRefName }))).toThrow(/base branch/);
  });

  it.each([["null", null], ["an array", []], ["a string", "x"]])("refuses %s", (_n, raw) => {
    expect(() => mergeState(raw)).toThrow(/did not answer/);
  });

  it("does not put a reviewer or a review text into the result", () => {
    const line = mergeStateLine(view({ reviews: [{ state: "APPROVED", authorAssociation: "OWNER", commit: { oid: SHA }, author: { login: "alice" }, body: "secret text" }] }));
    expect(line).not.toMatch(/alice|secret/);
  });
});
