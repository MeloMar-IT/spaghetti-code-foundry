import { describe, expect, it } from "vitest";
import { claimsStep, parseClaims, parseOpinion, type ClaimsInput } from "../src/sonar-claims.js";
import { codeFingerprint, exceptionId } from "../src/sonar-exceptions.js";
import { afterGuard, afterReview, agreedExceptions, CLAIMS_MAX, fixReport, leaveBatch, nextBatch, parseState, reopenChanged, refuseAgreed, staleAgreed, startState, type FixState } from "../src/sonar-fix.js";
import type { SonarListedFinding, SonarSeverity } from "../src/sonar-scan.js";

// "SonarQube is wrong" about a Medium finding (#1405): the claim, Codex's second opinion and the decision, as pure functions.
const f = (key: string, severity: SonarSeverity, line = 1): SonarListedFinding => ({ key, severity, rule: "ts:S1", path: "src/a.ts", line, message: "bad" });
const NONE: ClaimsInput = { codeFresh: false, codeAnswer: "", codeAgent: "Claude", opinionFresh: false, opinion: "", opinionFailed: false, opinionAgent: "Codex", lastAsk: "" };
const code = (answer: string, over: Partial<ClaimsInput> = {}): ClaimsInput => ({ ...NONE, codeFresh: true, codeAnswer: answer, ...over });
const opinion = (answer: string, ask: number, over: Partial<ClaimsInput> = {}): ClaimsInput => ({ ...NONE, opinionFresh: true, opinion: answer, lastAsk: `ASK: ${ask}`, ...over });
const AGREE = "REASON: the value is checked before.\nOPINION: AGREE";

/** Batch order: Blocker B, High H, Medium M1, M2, Low L. */
const fpOf = (key: string): string => codeFingerprint(`code of ${key}`, 1) ?? "";
const codeOf = (list: SonarListedFinding[]): Map<string, { file: string; fingerprint: string }> =>
  new Map(list.filter((x) => x.severity === "Medium").map((x) => [x.key, { file: x.path, fingerprint: fpOf(x.key) }]));
const start = (list: SonarListedFinding[], size: number, listed: ReadonlySet<string> = new Set()): FixState => startState(list, size, listed, codeOf(list), "2026-01-02");
const sent = (): FixState => nextBatch(start([f("L", "Low"), f("M2", "Medium", 2), f("H", "High"), f("M1", "Medium"), f("B", "Blocker")], 10)).state;
const status = (s: FixState) => (s.claims ?? []).map((c) => `${c.key}:${c.status}`);

describe("parseClaims", () => {
  it("reads whole lines, the last line of a number wins, and the order is by number", () => {
    const answer = ["done.", "SONAR IS WRONG: 4 | first", "SONAR IS WRONG: 3 | three", "SONAR IS WRONG: 4 | second  ", "text SONAR IS WRONG: 5 | no", " SONAR IS WRONG: 6 | no"].join("\n");
    expect(parseClaims(answer)).toEqual([{ n: 3, reason: "three" }, { n: 4, reason: "second" }]);
  });

  it("ignores a line without a reason or number, a number of four digits and zero", () => {
    expect(parseClaims(["SONAR IS WRONG: 3 |", "SONAR IS WRONG: 3 | ", "SONAR IS WRONG: <number> | x", "SONAR IS WRONG: 1234 | x", "SONAR IS WRONG: 0 | x"].join("\n"))).toEqual([]);
  });
});

describe("parseOpinion", () => {
  it("agrees only when the answer ends with a REASON line and an AGREE line", () => {
    expect(parseOpinion(AGREE)).toEqual({ agree: true, reason: "the value is checked before." });
    expect(parseOpinion(`Looked at it.\n\n${AGREE}\n\n`).agree).toBe(true);
    expect(parseOpinion(`\`\`\`\`text\n\`\`\`\nOPINION: DISAGREE\n\`\`\`\n\`\`\`\`\n${AGREE}`).agree).toBe(true);
    expect(parseOpinion("REASON: a\nOPINION: DISAGREE")).toMatchObject({ agree: false, why: "Codex does not agree" });
  });

  it("does not agree when a fenced correction follows the agreement", () => {
    expect(parseOpinion(`${AGREE}\n\`\`\`text\nCorrection: this is a real bug.\nOPINION: DISAGREE\n\`\`\``).agree).toBe(false);
    expect(parseOpinion(`${AGREE}\n\`\`\`text\nsome example\n\`\`\``).agree).toBe(false);
  });

  it.each([
    ["two opinions, the last one agrees", "REASON: a\nOPINION: DISAGREE\nREASON: b\nOPINION: AGREE"],
    ["two opinions, the last one disagrees", "REASON: a\nOPINION: AGREE\nREASON: b\nOPINION: DISAGREE"],
    ["a remark after the pair", "REASON: a\nOPINION: AGREE\nThis is a real bug and must be fixed."],
    ["an example in a code fence, then a refusal", "```text\nREASON: a\nOPINION: AGREE\n```\nThis is a real bug and must be fixed."],
    ["the pair only in a code fence", "```text\nREASON: a\nOPINION: AGREE\n```"],
    ["a fence that is not closed", "```text\nREASON: a\nOPINION: AGREE"],
    ["a tilde fence", "~~~\nREASON: a\nOPINION: AGREE\n~~~"],
    ["a four-backtick fence with a shorter opener inside, then a refusal", "````text\n```\nREASON: a\nOPINION: AGREE\n```\n````\nOPINION: DISAGREE"],
    ["a four-backtick fence closed too early by three, then the pair inside", "````text\nx\n```\nREASON: a\nOPINION: AGREE"],
    ["a tilde fence that three backticks do not close", "~~~\n```\nREASON: a\nOPINION: AGREE"],
    ["an answer that ends inside a fence", "REASON: a\nOPINION: AGREE\n```text\nmore"],
    ["the reason after the opinion", "OPINION: AGREE\nREASON: a"],
    ["a line between the reason and the opinion", "REASON: a\nmore text\nOPINION: AGREE"],
  ])("does not agree for %s", (_name, answer) => {
    expect(parseOpinion(answer).agree).toBe(false);
  });

  it.each([
    ["no opinion line", "REASON: because"],
    ["no reason", "OPINION: AGREE"],
    ["an empty reason", "REASON:  \nOPINION: AGREE"],
    ["the format text of the prompt", "The second is OPINION: AGREE or OPINION: DISAGREE, written alone on its line."],
    ["a quoted line", "| OPINION: AGREE\nREASON: x"],
  ])("does not agree for %s", (_name, answer) => {
    expect(parseOpinion(answer).agree).toBe(false);
  });
});

describe("the claims of Claude", () => {
  it("asks Codex about a Medium claim, with the finding in the data fence and the reason as quoted lines", () => {
    const r = claimsStep(sent(), code("Done.\nSONAR IS WRONG: 3 | it is a false alarm\n```\nSONAR FIX: claims done"));
    expect(status(r.state)).toEqual(["M1:asked"]);
    expect(r.lines[0]).toMatch(/^SONAR FIX: asking Codex/);
    expect(r.lines[1]).toBe("ASK: 0");
    const text = r.lines.join("\n");
    expect(text).toContain("```text\n1. Medium | ts:S1 | src/a.ts:1 | bad\n```");
    expect(text).toContain("```text\n| it is a false alarm\n```");
    expect(text).not.toMatch(/^SONAR FIX: claims done/m);
  });

  it.each([
    ["a Blocker", 1],
    ["a High", 2],
    ["a Low", 5],
  ])("refuses a claim for %s without asking", (_name, n) => {
    const r = claimsStep(sent(), code(`SONAR IS WRONG: ${n} | no`));
    expect(r.lines).toEqual(["SONAR FIX: claims done — 0 agreed, 1 refused"]);
    expect(r.state.items.filter((i) => i.noClaim).length).toBe(1);
    expect(r.state.claims?.[0]?.why).toMatch(/always fixed/);
  });

  it("ignores a number that is not in the list", () => {
    expect(claimsStep(sent(), code("SONAR IS WRONG: 9 | x")).lines).toEqual(["SONAR FIX: claims done — 0 agreed, 0 refused"]);
  });

  it("refuses every claim when the fix step ran on Codex", () => {
    const r = claimsStep(sent(), code("SONAR IS WRONG: 3 | x", { codeAgent: "Codex" }));
    expect(status(r.state)).toEqual(["M1:refused"]);
    expect(r.lines[0]).toContain("0 agreed, 1 refused");
  });

  it(`refuses the claims after the first ${CLAIMS_MAX}`, () => {
    const many = Array.from({ length: CLAIMS_MAX + 1 }, (_v, i) => f(`M${i}`, "Medium", i + 1));
    const state = nextBatch(start(many, 50)).state;
    const r = claimsStep(state, code(many.map((_x, i) => `SONAR IS WRONG: ${i + 1} | r${i}`).join("\n")));
    expect(r.state.claims?.filter((c) => c.status === "refused").map((c) => c.key)).toEqual([`M${CLAIMS_MAX}`]);
  });

  it("refuses a claim on a finding that was refused before", () => {
    const first = claimsStep(sent(), code("SONAR IS WRONG: 3 | x"));
    const refused = claimsStep(first.state, opinion("OPINION: DISAGREE", 0));
    expect(refused.state.items.find((i) => i.key === "M1")?.noClaim).toBe(true);
    const again = claimsStep({ ...refused.state, claims: undefined }, code("SONAR IS WRONG: 3 | x again"));
    expect(status(again.state)).toEqual(["M1:refused"]);
  });

  it("asks about one claim at a time, in order", () => {
    const one = claimsStep(sent(), code("SONAR IS WRONG: 3 | a\nSONAR IS WRONG: 4 | b"));
    expect(status(one.state)).toEqual(["M1:asked", "M2:pending"]);
    const two = claimsStep(one.state, opinion(AGREE, 0));
    expect(status(two.state)).toEqual(["M1:agreed", "M2:asked"]);
    expect(two.lines[1]).toBe("ASK: 1");
    const done = claimsStep(two.state, opinion("REASON: no\nOPINION: DISAGREE", 1));
    expect(done.lines).toEqual(["SONAR FIX: claims done — 1 agreed, 1 refused"]);
  });
});

describe("the opinion of Codex", () => {
  const asked = () => claimsStep(sent(), code("SONAR IS WRONG: 3 | a")).state;

  it("an agreement with a reason is recorded, and the finding is agreed", () => {
    const r = claimsStep(asked(), opinion(AGREE, 0));
    expect(r.lines).toEqual(["SONAR FIX: claims done — 1 agreed, 0 refused"]);
    expect(agreedExceptions(r.state)).toEqual([
      { key: "M1", severity: "Medium", rule: "ts:S1", path: "src/a.ts", line: 1, fingerprint: fpOf("M1"), date: "2026-01-02", security: true, claude: "a", codex: "the value is checked before." },
    ]);
  });

  it("an agreed finding is a security finding unless it was classified as none", () => {
    const list = [{ ...f("M1", "Medium"), security: false }];
    const state = nextBatch(start(list, 10)).state;
    const r = claimsStep(claimsStep(state, code("SONAR IS WRONG: 1 | a")).state, opinion(AGREE, 0)).state;
    expect(agreedExceptions(r)[0]?.security).toBe(false);
  });

  it("refuses a claim on a finding whose code could not be read, and the finding has to be fixed", () => {
    const state = nextBatch(startState([f("M1", "Medium")], 10, new Set(), new Map(), "2026-01-02")).state;
    const r = claimsStep(state, code("SONAR IS WRONG: 1 | a"));
    expect(r.state.claims?.[0]).toMatchObject({ status: "refused", why: "the flagged code could not be read" });
    expect(r.state.items[0]?.noClaim).toBe(true);
    expect(r.lines).toEqual(["SONAR FIX: claims done — 0 agreed, 1 refused"]);
  });

  it("an agreed claim without a date in the state is not an exception", () => {
    const state = nextBatch(startState([f("M1", "Medium")], 10, new Set(), codeOf([f("M1", "Medium")]))).state;
    const r = claimsStep(claimsStep(state, code("SONAR IS WRONG: 1 | a")).state, opinion(AGREE, 0)).state;
    expect(agreedExceptions(r)).toEqual([]);
  });

  it.each([
    ["DISAGREE", { opinion: "REASON: x\nOPINION: DISAGREE" }],
    ["no OPINION line", { opinion: "I think so." }],
    ["AGREE without a reason", { opinion: "OPINION: AGREE" }],
    ["a failed step", { opinionFailed: true }],
    ["another agent", { opinionAgent: "Claude" }],
    ["no agent", { opinionAgent: "" }],
  ])("is no agreement: %s", (_name, over) => {
    const r = claimsStep(asked(), opinion(AGREE, 0, over));
    expect(r.lines).toEqual(["SONAR FIX: claims done — 0 agreed, 1 refused"]);
    expect(agreedExceptions(r.state)).toEqual([]);
    expect(r.state.items.find((i) => i.key === "M1")?.noClaim).toBe(true);
  });

  it("records nothing for a stale answer", () => {
    const r = claimsStep(asked(), { ...opinion(AGREE, 0), opinionFresh: false });
    expect(status(r.state)).toEqual(["M1:asked"]);
    expect(r.lines[1]).toBe("ASK: 0");
  });

  it("changes nothing when the claim is no longer asked, or the ask names another claim", () => {
    const done = claimsStep(asked(), opinion("OPINION: DISAGREE", 0)).state;
    expect(claimsStep(done, opinion(AGREE, 0)).state).toEqual(done);
    expect(status(claimsStep(asked(), opinion(AGREE, 7)).state)).toEqual(["M1:asked"]);
  });

  it("does not take the answer for a claim when there is no ASK line", () => {
    expect(status(claimsStep(asked(), { ...opinion(AGREE, 0), lastAsk: "SONAR FIX: claims done" }).state)).toEqual(["M1:asked"]);
  });
});

describe("a change of the flagged code between batches and in a round", () => {
  const id = exceptionId({ rule: "ts:S1", path: "src/a.ts", fingerprint: fpOf("M1") });
  const excepted = (): FixState => start([f("M1", "Medium")], 10, new Set([id]));
  const agreedOne = () => agreedExceptions(claimsStep(claimsStep(sent(), code("SONAR IS WRONG: 3 | a")).state, opinion(AGREE, 0)).state);

  it("an excepted finding whose code has another fingerprint is open again and can be sent", () => {
    expect(excepted().items[0]?.state).toBe("excepted");
    const r = reopenChanged(excepted(), new Map([["M1", fpOf("changed")]]));
    expect(r.items[0]).toMatchObject({ state: "open", tried: false });
    expect(nextBatch(r).lines.join("\n")).toContain("1. Medium");
  });

  it("the same fingerprint keeps it excepted; code that cannot be read reopens it", () => {
    expect(reopenChanged(excepted(), new Map([["M1", fpOf("M1")]])).items[0]?.state).toBe("excepted");
    expect(reopenChanged(excepted(), new Map()).items[0]?.state).toBe("open");
  });

  it("an open finding is left as it is", () => {
    const open = start([f("M1", "Medium")], 10);
    expect(reopenChanged(open, new Map([["M1", fpOf("changed")]]))).toEqual(open);
  });

  it("an agreed exception is stale when its code changed or cannot be read, and not otherwise", () => {
    const ex = agreedOne();
    expect(ex).toHaveLength(1);
    expect(staleAgreed(ex, new Map([["M1", fpOf("M1")]]))).toEqual([]);
    expect(staleAgreed(ex, new Map([["M1", fpOf("changed")]]))).toHaveLength(1);
    expect(staleAgreed(ex, new Map())).toHaveLength(1);
  });
});

describe("what the claims do to the state", () => {
  const agreed = () => claimsStep(claimsStep(sent(), code("SONAR IS WRONG: 3 | a")).state, opinion(AGREE, 0)).state;

  it("approved and still listed: the finding is excepted, with both reasons; not listed: fixed", () => {
    const listed = afterReview(agreed(), "approve", new Set(["M1", "M2", "L"]), "");
    expect(listed.items.find((i) => i.key === "M1")).toMatchObject({ state: "excepted", claude: "a", codex: "the value is checked before." });
    expect(listed.claims).toBeUndefined();
    expect(listed.items.find((i) => i.key === "M1")?.added).toBe(true);
    const gone = afterReview(agreed(), "approve", new Set(), "");
    expect(gone.items.find((i) => i.key === "M1")?.state).toBe("fixed");
    // the entry is in the kept commit although the rescan no longer lists the finding
    expect(gone.items.find((i) => i.key === "M1")?.added).toBe(true);
    expect(fixReport(gone, { branch: "b", base: "a".repeat(40), head: "b".repeat(40) }).added).toEqual([{ rule: "ts:S1", file: "src/a.ts", line: 1 }]);
    const rejected = afterReview(agreed(), "reject", new Set(), "no");
    expect(rejected.items.some((i) => i.added)).toBe(false);
    expect(fixReport(rejected, { branch: "b", base: "a".repeat(40), head: "b".repeat(40) }).added).toEqual([]);
  });

  it("a claim that was refused leaves the finding open, and it comes back with the note to fix it", () => {
    const refused = claimsStep(claimsStep(sent(), code("SONAR IS WRONG: 3 | a")).state, opinion("OPINION: DISAGREE", 0)).state;
    const left = afterReview(refused, "approve", new Set(["M1"]), "");
    expect(left.items.find((i) => i.key === "M1")).toMatchObject({ state: "open", tried: false, noClaim: true });
    const next = nextBatch(left);
    expect(next.lines.join("\n")).toContain("These findings may not be left as SonarQube is wrong; fix them: 1");
  });

  it("a send back and a reject clear the claims; a pass keeps them", () => {
    expect(afterGuard(agreed(), false, "no").state.claims).toBeUndefined();
    expect(afterGuard(agreed(), true, "").state.claims).toHaveLength(1);
    expect(afterReview(agreed(), "reject", new Set(), "no").claims).toBeUndefined();
    expect(leaveBatch(agreed()).claims).toBeUndefined();
  });

  it("refuseAgreed turns agreed claims into refused ones and marks their findings", () => {
    const r = refuseAgreed(agreed(), "no write");
    expect(agreedExceptions(r)).toEqual([]);
    expect(r.items.find((i) => i.key === "M1")?.noClaim).toBe(true);
    expect(r.claims?.[0]).toMatchObject({ status: "refused", why: "no write" });
  });

  it("a listed Medium finding is excepted at the start and never sent; a listed High is sent", () => {
    const list = [f("M1", "Medium"), f("H1", "High")];
    const id = (key: string) => exceptionId({ rule: "ts:S1", path: "src/a.ts", fingerprint: fpOf(key) });
    const state = startState(list, 10, new Set([id("M1"), id("H1")]), new Map([...codeOf(list), ["H1", { file: "src/a.ts", fingerprint: fpOf("H1") }]]), "2026-01-02");
    expect(state.items.map((i) => [i.key, i.state])).toEqual([["H1", "open"], ["M1", "excepted"]]);
    expect(nextBatch(state).lines.join("\n")).not.toContain("Medium");
  });

  it("a Medium finding stays open when the fingerprint changed, when there is no code for it, or when the rule differs", () => {
    const list = [f("M1", "Medium")];
    const listed = new Set([exceptionId({ rule: "ts:S1", path: "src/a.ts", fingerprint: fpOf("M1") })]);
    expect(startState(list, 10, listed, codeOf(list)).items[0]?.state).toBe("excepted");
    expect(startState(list, 10, listed, new Map([["M1", { file: "src/a.ts", fingerprint: fpOf("other") }]])).items[0]?.state).toBe("open");
    expect(startState(list, 10, listed, new Map()).items[0]?.state).toBe("open");
    expect(startState([{ ...f("M1", "Medium"), rule: "ts:S2" }], 10, listed, codeOf(list)).items[0]?.state).toBe("open");
    expect(startState(list, 10, new Set(), codeOf(list)).items[0]?.state).toBe("open");
  });

  it("an item has the code and the state has the date; an old state without them is read", () => {
    const state = start([f("M1", "Medium")], 10);
    expect(state.date).toBe("2026-01-02");
    expect(parseState(JSON.stringify(state))).toEqual(state);
    expect(parseState(JSON.stringify({ ...state, date: "today" }))).toBeUndefined();
    expect(parseState(JSON.stringify({ ...state, items: [{ ...state.items[0], fingerprint: undefined }] }))).toBeUndefined();
  });

  it("an old state without the new fields is read, and a state with claims is read back", () => {
    const old = JSON.stringify({ ...sent(), items: sent().items.map(({ noClaim: _n, claude: _c, codex: _x, ...rest }) => rest) });
    expect(parseState(old)).toEqual(sent());
    const older = JSON.stringify({ ...sent(), date: undefined, items: sent().items.map(({ file: _f, fingerprint: _p, added: _a, ...rest }) => rest) });
    expect(parseState(older)?.date).toBeUndefined();
    expect(parseState(older)?.items.every((i) => i.file === undefined)).toBe(true);
    const withClaims = agreed();
    expect(parseState(JSON.stringify(withClaims))).toEqual(withClaims);
    expect(parseState(JSON.stringify({ ...withClaims, claims: [{ key: "x" }] }))).toBeUndefined();
    expect(parseState(JSON.stringify({ ...withClaims, claims: "x" }))).toBeUndefined();
    expect(parseState(JSON.stringify({ ...withClaims, items: [{ ...withClaims.items[0], noClaim: "yes" }] }))).toBeUndefined();
  });

  it("the report lists the excepted findings with the reasons, and the open ones", () => {
    const state = afterReview(agreed(), "approve", new Set(["M1", "M2"]), "");
    const report = fixReport(state, { branch: "sonar-fix/2026-01-02", base: "a".repeat(40), head: "b".repeat(40) });
    expect(report.counts.excepted).toEqual({ Blocker: 0, High: 0, Medium: 1, Low: 0 });
    expect(report.excepted).toEqual([{ ...f("M1", "Medium"), why: "Claude and Codex agree that SonarQube is wrong", claude: "a", codex: "the value is checked before." }]);
    expect(report.added).toEqual([{ rule: "ts:S1", file: "src/a.ts", line: 1 }]);
    expect(JSON.stringify(report.added)).not.toContain("bad");
    expect(report.open.map((i) => i.key)).toEqual(["M2", "H", "L"].filter((k) => state.items.some((i) => i.key === k && i.state === "open")));
  });
});
