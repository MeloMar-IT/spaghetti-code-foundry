import { describe, expect, it } from "vitest";
import { acceptedContent, approvalContent, approvalSide, parseApproval } from "../src/sonar-fix-approval.js";
import { GUARD_LINES, guardReplay, guardSettled, nextBatch, parseFindingsFile, parseState, startState } from "../src/sonar-fix.js";

const f = (key: string, severity = "High") => ({ key, severity: severity as "High", rule: "ts:S1", path: "a.ts", line: 1, message: "bad" });
const state = () => startState([f("A"), f("B")], 1);
const sha = "a".repeat(40);
const record = (accepted: ReturnType<typeof f>[] | null = null) => ({
  branch: "sonar-fix/2026-01-01",
  commit: sha,
  before: { state: state(), accepted },
  after: { state: { ...state(), round: 1 }, accepted: [f("B")] },
});

describe("the approval record", () => {
  it.each([null, [f("A")]])("reads what it wrote, with the earlier scan %j", (accepted) => {
    const r = record(accepted);
    expect(parseApproval(approvalContent(r))).toEqual({ version: 1, ...r });
  });

  it("refuses what is not whole", () => {
    const good = JSON.parse(approvalContent(record())) as Record<string, unknown>;
    const bad = [
      "",
      "{",
      JSON.stringify({ ...good, version: 2 }),
      JSON.stringify({ ...good, commit: "abc" }),
      JSON.stringify({ ...good, commit: "A".repeat(40) }),
      JSON.stringify({ ...good, branch: "" }),
      JSON.stringify({ ...good, after: undefined }),
      JSON.stringify({ ...good, after: { state: { version: 1 }, accepted: [] } }),
      JSON.stringify({ ...good, after: { state: state(), accepted: [{ severity: "High" }] } }),
    ];
    for (const text of bad) expect(parseApproval(text)).toBeUndefined();
  });

  it("settles by the commit the engine recorded", () => {
    const a = parseApproval(approvalContent(record()));
    expect(a).toBeDefined();
    if (!a) return;
    const at = (good: string, branch = a.branch) => ({ branch, base: "b".repeat(40), good });
    expect(approvalSide(a, at(sha))).toBe("after");
    expect(approvalSide(a, at("c".repeat(40)))).toBe("before");
    expect(approvalSide(a, at(sha, "sonar-fix/2026-01-02"))).toBe("drop");
    expect(approvalSide(a, undefined)).toBe("drop");
  });

  it("writes accepted.json in the format that is read back", () => {
    expect(parseFindingsFile(acceptedContent([f("A"), f("B")]))).toEqual([f("A"), f("B")]);
  });
});

describe("the saved guard refusal", () => {
  it("is read back, and a state without it still reads", () => {
    const s = guardSettled(state(), "refused");
    expect(parseState(JSON.stringify(s))).toEqual(s);
    expect(parseState(JSON.stringify(state()))?.guarded).toBeUndefined();
  });

  it.each([{ round: -1, line: "refused" }, { round: 0, line: "x" }, "text"])("refuses %j", (guarded) => {
    expect(parseState(JSON.stringify({ ...state(), guarded }))).toBeUndefined();
  });

  it("is given again for its own round only", () => {
    for (const kind of ["sent back", "refused", "not committed"] as const) {
      expect(guardReplay(guardSettled(state(), kind))).toBe(GUARD_LINES[kind]);
      expect(GUARD_LINES[kind]).toMatch(/^SONAR FIX: (sent back|refused)/);
    }
    expect(guardReplay(state())).toBeUndefined();
    expect(guardReplay({ ...guardSettled(state(), "refused"), round: 2 })).toBeUndefined();
  });

  it("is cleared by the next batch", () => {
    const sent = nextBatch(state()).state;
    const next = nextBatch(guardSettled({ ...sent, sent: false, refusals: 1, feedback: ["| x"] }, "sent back"));
    expect(next.state.guarded).toBeUndefined();
    expect(next.state.round).toBe(2);
    const done = nextBatch(guardSettled({ ...sent, ended: "stop" }, "refused"));
    expect(done.state.guarded).toBeUndefined();
  });
});
