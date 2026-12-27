import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  budgetFindings, collectFindings, confirmFindings, locate, merge, readLedger, readSnapshot, reliabilityFindings, reliabilityVerdict, render,
  reviewFindings, roundCause, securityFindings, stopLine, tagged, testFindings, testsFailed, words, writeSnapshot,
} from "../tools/findings-list.mjs";

// The one list of findings of issue-gitflow (#1755): pure functions and the two passes, on a temporary run folder.
interface Finding {
  id: string; sources: string[]; severity: string; file?: string; line?: number; text: string; blocking: boolean; ref?: string;
}
const found = (list: unknown): Finding[] => list as Finding[];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "findings-list-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The reliability ledger (reliability-findings.json, written by tools/risky-findings.mjs): the findings are read from this file, never
// from the printed text of risky_collect, which the engine cuts to its last 20,000 characters.
interface Round { review: number; findings: Array<{ id: string; severity: string; text: string; blocking: boolean }> }
const entry = (id: string, severity: string, text: string, blocking: boolean) => ({ id, severity, scope: "changed", causedByFix: false, text, blocking });
const ROUND: Round = {
  review: 5,
  findings: [
    entry("F1", "high", "[high] [changed] src/queue.ts:10 a crash loses the queue; write the file first", true),
    entry("F2", "medium", "[medium] [changed] src/queue.ts:40 a second run repeats the send", false),
  ],
};
const writeLedger = (rounds: Round[]) => writeFileSync(join(dir, "reliability-findings.json"), JSON.stringify({ reviews: rounds.at(-1)?.review ?? 0, rounds }));
const BLOCKED_REVIEW = "[high] [changed] src/queue.ts:10 a crash loses the queue\nVERDICT: CHANGES";
const APPROVED_REVIEW = "Fine.\nSEVERITY: none\nVERDICT: APPROVE";
/** The environment of a reliability review that ran as step number `ran`, and of the risky_collect after it. */
const reliability = (review: string, ran = 5) => ({ FACTORY_RAN_RELIABILITY_REVIEW: String(ran), FACTORY_OUT_RELIABILITY_REVIEW: review, FACTORY_RAN_RISKY_COLLECT: String(ran + 1) });

describe("locate", () => {
  it("finds a file and a line by tokens", () => {
    expect(locate("[high] src/a.ts:12 wrong result")).toEqual({ file: "src/a.ts", line: 12 });
    expect(locate("see `src/a.ts:12-20`, it is wrong")).toEqual({ file: "src/a.ts", line: 12 });
    expect(locate("(tools/x.mjs) has no timeout")).toEqual({ file: "tools/x.mjs" });
    expect(locate("no place here, e.g. a thing. v1.2 is fine")).toEqual({});
    expect(locate("https://example.invalid/a.html:3")).toEqual({});
    expect(locate("../../etc/passwd.txt:1")).toEqual({});
  });

  it("stays fast on long input", () => {
    const long = `${"a.".repeat(50_000)} ${"/".repeat(100_000)} ${"x".repeat(200_000)}`;
    const start = performance.now();
    expect(locate(long)).toEqual({});
    expect(words(long.slice(0, 50_000)).length).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("the sources", () => {
  it("failing tests and a failed static check block", () => {
    const list = found(testFindings("...\nresult: FAILED (exit 1)", ["a.test.ts > one", "b.test.ts > two"], "exit 2\nsrc/a.ts(3): error TS1"));
    expect(list.map((f) => [f.sources, f.blocking])).toEqual([[["static"], true], [["tests"], true]]);
    expect(list[1]!.text).toContain("a.test.ts > one; b.test.ts > two");
    expect(list[1]!.text).toContain("exit 1");
    // a static failure with passing tests is one finding
    expect(testFindings("result: PASSED", [], "exit 2", false)).toHaveLength(1);
    expect(testFindings("result: PASSED", [], "", false)).toEqual([]);
  });

  it("an OVER line of the test budget is listed, and never blocks", () => {
    const out = ["ok    a.test.ts  1 s", "OVER  b.test.ts  30 s (budget 20 s) — no test-budget: reason in the file", "OVER  c.test.ts  30 s (budget 20 s) — reason in the file: slow by design"].join("\n");
    const list = found(budgetFindings(out));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sources: ["budget"], blocking: false });
  });

  it("a code review: tagged lines (also of an approval), nothing for a bare approval, one finding for CHANGES without a line", () => {
    const review = "- [high] src/a.ts:12 wrong result, fix it\n[low] a nit\nSEVERITY: high\nVERDICT: CHANGES";
    const list = found(reviewFindings(review));
    expect(list.map((f) => [f.severity, f.blocking, f.file, f.line])).toEqual([["high", false, "src/a.ts", 12], ["low", false, undefined, undefined]]);
    expect(reviewFindings("fine\nVERDICT: APPROVE")).toEqual([]);
    const kept = found(reviewFindings("[low] a nit\nVERDICT: APPROVE"));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ sources: ["review"], severity: "low", blocking: false });
    const located = found(reviewFindings("[medium] src/a.ts:3 x\nVERDICT: APPROVE"));
    expect([located[0]!.file, located[0]!.line, located[0]!.blocking]).toEqual(["src/a.ts", 3, false]);
    expect(reviewFindings("")).toEqual([]);
    const none = found(reviewFindings("Please change the loop.\nVERDICT: CHANGES"));
    expect(none).toHaveLength(1);
    expect(none[0]).toMatchObject({ sources: ["review"], blocking: false });
  });

  it("a security review: its points never block; an approval lists its low points; no verdict gives one finding", () => {
    const list = found(securityFindings("[high] src/api.ts:5 input reaches a shell\n[low] src/x.ts:1 a header\nVERDICT: CHANGES"));
    expect(list.map((f) => [f.sources, f.severity, f.blocking])).toEqual([[["security"], "high", false], [["security"], "low", false]]);
    expect(found(securityFindings("[low] src/x.ts:1 a header\nVERDICT: APPROVE"))).toHaveLength(1);
    expect(securityFindings("nothing wrong\nVERDICT: APPROVE")).toEqual([]);
    expect(found(securityFindings("it looks odd"))).toHaveLength(1);
  });

  it("tagged() keeps the source and the rule that decides what blocks", () => {
    const list = found(tagged("[high] [changed] a.ts:1 x\n[high] [untouched] a.ts:2 y", "reliability", (l: string) => !l.includes("[untouched]")));
    expect(list.map((f) => f.blocking)).toEqual([true, false]);
  });

  it("the reliability findings of a ledger round: its ids, severity, place and what blocks", () => {
    const list = found(reliabilityFindings(ROUND));
    expect(list.map((f) => [f.ref, f.severity, f.blocking, f.file, f.line])).toEqual([["F1", "high", true, "src/queue.ts", 10], ["F2", "medium", false, "src/queue.ts", 40]]);
    expect(reliabilityFindings(undefined)).toEqual([]);
    expect(reliabilityFindings({ findings: [] })).toEqual([]);
  });

  it("readLedger: no file is no ledger; a file that cannot be read or is not a ledger throws", () => {
    expect(readLedger(dir)).toBeUndefined();
    writeLedger([ROUND]);
    expect(readLedger(dir)!.rounds).toHaveLength(1);
    for (const bad of ["not json", "{}", JSON.stringify({ rounds: [{ findings: [{ text: 3 }] }] }), JSON.stringify({ rounds: [null] })]) {
      writeFileSync(join(dir, "reliability-findings.json"), bad);
      expect(() => readLedger(dir), bad).toThrow();
    }
    rmSync(join(dir, "reliability-findings.json"));
    mkdirSync(join(dir, "reliability-findings.json"));
    expect(() => readLedger(dir)).toThrow(/cannot be read/);
  });

  it("the reliability verdict: a [high] of the changed code blocks, APPROVE passes, anything else is unclear", () => {
    expect(reliabilityVerdict("[high] [changed] a.ts:1 x\nVERDICT: APPROVE")).toBe("blocked");
    expect(reliabilityVerdict("[high] [untouched] a.ts:1 x\n[medium] y\nVERDICT: APPROVE")).toBe("approved");
    expect(reliabilityVerdict("[medium] y\nVERDICT: CHANGES")).toBe("unclear");
    expect(reliabilityVerdict("")).toBe("unclear");
  });
});

describe("merge", () => {
  const code = (text: string, source = "review", severity = "high", blocking = false): Finding => ({ id: "", sources: [source], severity, text, blocking, ...locate(text) });

  it("two sources on the same file and line with the same words are one entry: both sources, the higher severity, blocks if either does", () => {
    const list = found(merge([[code("src/a.ts:12 the loop never ends", "review", "medium")], [code("src/a.ts:12 The loop never ends.", "security", "high", true)]]));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sources: ["review", "security"], severity: "high", blocking: true, file: "src/a.ts", line: 12 });
  });

  it("the same file and line with other words stay two entries", () => {
    const list = found(merge([[code("src/a.ts:12 the loop never ends")], [code("src/a.ts:12 the secret is logged", "security")]]));
    expect(list).toHaveLength(2);
  });

  it("without a line: the same file and words are one entry, other lines are not", () => {
    expect(found(merge([[code("src/a.ts the loop never ends")], [code("src/a.ts: the loop never ends", "security")]]))).toHaveLength(1);
    expect(found(merge([[code("src/a.ts:1 the loop never ends")], [code("src/a.ts:2 the loop never ends", "security")]]))).toHaveLength(2);
    // a finding with a line and one without are not the same
    expect(found(merge([[code("src/a.ts:1 the loop never ends")], [code("src/a.ts the loop never ends", "security")]]))).toHaveLength(2);
  });

  it("findings without a file are never merged", () => {
    expect(found(merge([[code("the loop never ends")], [code("the loop never ends", "security")]]))).toHaveLength(2);
  });

  it("gives ids by source, keeps the ledger id of a reliability finding, and is the same for the same input", () => {
    const lists = [
      testFindings("result: FAILED (exit 1)", []), reviewFindings("[high] a.ts:1 x\n[low] y\nVERDICT: CHANGES"), securityFindings("[medium] s.ts:2 z\nVERDICT: CHANGES"),
      reliabilityFindings(ROUND),
    ];
    const list = found(merge(lists));
    expect(list.map((f) => f.id)).toEqual(["T1", "C1", "C2", "S1", "F1", "F2"]);
    expect(found(merge(lists))).toEqual(list);
  });
});

describe("render", () => {
  it("prints the blocking findings first", () => {
    const list = found(merge([reviewFindings("[low] a.ts:1 nit\nVERDICT: CHANGES"), testFindings("result: FAILED (exit 1)", [])]));
    const text = render(list);
    expect(text.split("\n")[0]).toBe("FINDINGS: 2 (1 block)");
    expect(text.indexOf("BLOCKS")).toBeLessThan(text.indexOf("- open"));
  });

  it("cuts a long list short, with the blocker still printed first and the rest left to the file", () => {
    const many = Array.from({ length: 300 }, (_, i) => `[low] src/f${i}.ts:1 ${"word ".repeat(120)}`).join("\n");
    const list = found(merge([reviewFindings(`${many}\nVERDICT: CHANGES`), testFindings("result: FAILED (exit 1)", [])]));
    expect(list).toHaveLength(301);
    const text = render(list);
    expect(text.length).toBeLessThan(15_000);
    expect(text).toMatch(/… \d+ more in findings\.json/);
    expect(text.split("\n")[1]).toContain("BLOCKS");
    // the file keeps all of them
    writeSnapshot(dir, { version: 1, collect: { cause: roundCause(list), findings: list } });
    expect(readSnapshot(dir).collect!.findings).toHaveLength(301);
  });

  it("strips control characters; the body is kept in the finding, and only the printed line is cut", () => {
    const list = found(reviewFindings(`[high] a.ts:1 bad\u0007 \u001b[31mtext\u0000 ${"x".repeat(2000)}\nVERDICT: CHANGES`));
    expect(list[0]!.text).not.toMatch(/[\u0000-\u001f]/);
    expect(list[0]!.text.length).toBeGreaterThan(600);
    const printed = render(list).split("\n")[1]!;
    expect(printed.length).toBeLessThan(700);
  });

  it("a multiline point keeps its explanation and fix in the body; the next point starts a new finding", () => {
    const review = "- [high] src/a.ts:12 wrong result\n  The loop skips the last item.\n  Fix: use <= in the bound.\n- [low] a nit\nVERDICT: CHANGES";
    const list = found(reviewFindings(review));
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ file: "src/a.ts", line: 12, severity: "high" });
    expect(list[0]!.text).toBe("[high] src/a.ts:12 wrong result The loop skips the last item. Fix: use <= in the bound.");
    expect(list[1]!.text).toBe("[low] a nit");
  });

  it("a file named in a body does not move a point that has no file in its tagged line", () => {
    const list = found(reviewFindings("- [high] the loop is wrong\n  see src/other.ts:3 for the caller\nVERDICT: CHANGES"));
    expect(list[0]).not.toHaveProperty("file");
    expect(list[0]!.text).toContain("src/other.ts:3");
  });
});

describe("roundCause", () => {
  it("is tests for a tests, static-check or chain finding, and review otherwise", () => {
    expect(roundCause(found(testFindings("result: FAILED (exit 1)", [])))).toBe("tests");
    expect(roundCause(found(testFindings("", [], "exit 2", false)))).toBe("tests");
    expect(roundCause(found(reviewFindings("[low] a.ts:1 x\nVERDICT: CHANGES")))).toBe("review");
    expect(roundCause([])).toBe("review");
  });
});

describe("the collect pass", () => {
  const ENV = (extra: Record<string, string> = {}) => ({
    FACTORY_RAN_RUN_TESTS: "1", FACTORY_RAN_TEST_BUDGET_1: "2", FACTORY_RAN_REVIEW_1: "3", FACTORY_OUT_RUN_TESTS: "result: PASSED", FACTORY_OUT_TEST_BUDGET_1: "ok  a.test.ts  1 s",
    FACTORY_OUT_REVIEW_1: "fine\nVERDICT: APPROVE", ...extra,
  });

  it("the tagged points of an approving code review reach the list, and do not block (#1898)", () => {
    const r = collectFindings(ENV({ FACTORY_OUT_REVIEW_1: "[medium] src/a.ts:3 a missing check\nVERDICT: APPROVE" }), dir);
    const list = found(r.findings);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sources: ["review"], severity: "medium", blocking: false });
    expect(r.text.trimEnd().endsWith("NEXT: fix")).toBe(true);
  });

  it("an empty list prints NEXT: none and writes the file", () => {
    const r = collectFindings(ENV(), dir);
    expect(r.findings).toEqual([]);
    expect(r.text).toContain("FINDINGS: 0 (0 block)");
    expect(r.text).toContain("ROUND_CAUSE: review");
    expect(r.text.trimEnd().endsWith("NEXT: none")).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "findings.json"), "utf8"))).toMatchObject({ version: 1, collect: { findings: [] } });
  });

  it("merges all five sources, with a static failure kept next to failing tests", () => {
    writeFileSync(join(dir, "static-failed"), "exit 2\nsrc/a.ts(3): error TS1\n");
    writeFileSync(join(dir, "failed-tests.txt"), "a.test.ts > one\n");
    writeLedger([ROUND]);
    const r = collectFindings(ENV({
      FACTORY_FAILED_RUN_TESTS: "1", FACTORY_OUT_RUN_TESTS: "result: FAILED (exit 1)",
      FACTORY_OUT_TEST_BUDGET_1: "OVER  b.test.ts  30 s (budget 20 s) — no test-budget: reason in the file",
      FACTORY_OUT_REVIEW_1: "[high] src/a.ts:12 a crash\nVERDICT: CHANGES",
      FACTORY_RAN_SECURITY_REVIEW: "4", FACTORY_OUT_SECURITY_REVIEW: "[high] src/api.ts:5 input reaches a shell\nVERDICT: CHANGES",
      ...reliability(BLOCKED_REVIEW), FACTORY_RAN_RISKY_CHECK: "4", FACTORY_OUT_RISKY_CHECK: "FAILED  tests/core.test.js — exit 1\nRISKY: missing",
    }), dir);
    const sources = found(r.findings).map((f) => f.sources.join("+")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(sources).toEqual(["budget", "chain", "reliability", "reliability", "review", "security", "static", "tests"]);
    expect(found(r.findings).filter((f) => f.blocking).map((f) => f.sources[0]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(["chain", "reliability", "static", "tests"]);
    expect(r.text).toContain("ROUND_CAUSE: tests");
    expect(r.text).toContain("NEXT: fix");
    expect(r.text.split("\n")[1]).toContain("BLOCKS");
    expect(found(r.findings).find((f) => f.sources[0] === "chain")!.text).toContain("tests/core.test.js");
  });

  it("a missing chain proof blocks, also when the reliability review approves", () => {
    // the chain status is read from risky_check, not from what risky_collect printed
    writeLedger([{ review: 5, findings: [] }]);
    const r = collectFindings(ENV({ ...reliability(APPROVED_REVIEW), FACTORY_RAN_RISKY_CHECK: "4", FACTORY_OUT_RISKY_CHECK: "RISKY: missing" }), dir);
    expect(found(r.findings).map((f) => [f.sources[0], f.blocking])).toEqual([["chain", true]]);
  });

  it("an approved reliability review still lists its medium and low points, without blocking", () => {
    writeLedger([{ review: 5, findings: [entry("F1", "medium", "[medium] [changed] src/q.ts:4 a retry has no limit", false), entry("F2", "low", "[low] [untouched] src/old.ts:9 no timeout", false)] }]);
    const r = collectFindings(ENV(reliability(APPROVED_REVIEW)), dir);
    expect(found(r.findings).map((f) => [f.ref, f.blocking])).toEqual([["F1", false], ["F2", false]]);
    expect(r.text).toContain("NEXT: fix");
  });

  it("a reliability review with no VERDICT: APPROVE and no tagged finding is one blocking finding", () => {
    writeLedger([{ review: 5, findings: [] }]);
    const r = collectFindings(ENV(reliability("I looked at it.")), dir);
    expect(found(r.findings)).toHaveLength(1);
    expect(found(r.findings)[0]).toMatchObject({ sources: ["reliability"], blocking: true });
    // a review that left no output at all has no verdict either
    expect(found(collectFindings(ENV(reliability("")), dir).findings)[0]).toMatchObject({ blocking: true });
    // an unclear verdict next to a blocking point is not an extra finding
    writeLedger([ROUND]);
    const some = collectFindings(ENV(reliability("[medium] y\nVERDICT: CHANGES")), dir);
    expect(found(some.findings).map((f) => f.ref)).toEqual(["F1", "F2"]);
  });

  it("a step that did not run is not read (an old output of an earlier pass stays out)", () => {
    writeLedger([ROUND]);
    const r = collectFindings({ FACTORY_OUT_REVIEW_1: "[high] a.ts:1 x\nVERDICT: CHANGES", FACTORY_OUT_RELIABILITY_REVIEW: BLOCKED_REVIEW }, dir);
    expect(r.findings).toEqual([]);
  });

  it("a long ledger: the findings come from the file, so a cut printout loses no blocker (#1755)", () => {
    const many = Array.from({ length: 41 }, (_, i) => entry(`F${i + 1}`, i % 20 === 0 ? "high" : "medium", `[${i % 20 === 0 ? "high" : "medium"}] [changed] src/f${i}.ts:1 problem number ${i}`, i % 20 === 0));
    writeLedger([{ review: 5, findings: many }]);
    // what the engine keeps of the printed ledger: the tail, with no verdict line and no Round header
    const cut = many.slice(-3).map((f) => `- ${f.id}: ${f.text}  <- does not block`).join("\n");
    const r = collectFindings(ENV({ ...reliability(BLOCKED_REVIEW), FACTORY_OUT_RISKY_COLLECT: cut }), dir);
    expect(r.findings).toHaveLength(41);
    expect(found(r.findings).filter((f) => f.blocking).map((f) => f.ref)).toEqual(["F1", "F21", "F41"]);
    expect(r.text).toContain("FINDINGS: 41 (3 block)");
  });

  it("stops the pass when the ledger has no round for the newest review, or is not a ledger", () => {
    const env = ENV(reliability(BLOCKED_REVIEW));
    expect(() => collectFindings(env, dir), "no ledger file").toThrow(/no round/);
    writeLedger([{ ...ROUND, review: 4 }]);
    expect(() => collectFindings(env, dir), "an older round only").toThrow(/no round/);
    writeLedger([]);
    expect(() => collectFindings(env, dir), "no round at all").toThrow(/no round/);
    writeFileSync(join(dir, "reliability-findings.json"), "{ not json");
    expect(() => collectFindings(env, dir), "a broken file").toThrow(/not valid JSON/);
    // the review that ran is not the one of this pass
    writeLedger([ROUND]);
    expect(() => collectFindings(ENV({ ...reliability(BLOCKED_REVIEW), FACTORY_RAN_RELIABILITY_REVIEW: "0" }), dir)).toThrow();
    expect(() => readSnapshot(dir)).not.toThrow();
  });

  it("a rerun with the same input gives the same file", () => {
    const env = ENV({ FACTORY_OUT_REVIEW_1: "[high] src/a.ts:12 a crash\n[low] b.ts:1 nit\nVERDICT: CHANGES" });
    collectFindings(env, dir);
    const first = readFileSync(join(dir, "findings.json"), "utf8");
    collectFindings(env, dir);
    expect(readFileSync(join(dir, "findings.json"), "utf8")).toBe(first);
  });
});

describe("the confirm pass", () => {
  const FIXED = "7";
  const ENV = (extra: Record<string, string> = {}) => ({
    FACTORY_RAN_FIX_FINDINGS: FIXED, FACTORY_RAN_RUN_TESTS_1: "8", FACTORY_RAN_TEST_BUDGET_2: "9", FACTORY_RAN_REVIEW_2: "10",
    FACTORY_OUT_RUN_TESTS_1: "result: PASSED", FACTORY_OUT_REVIEW_2: "fine\nVERDICT: APPROVE",
    // the outputs of the first pass are still there: they are not read
    FACTORY_RAN_RUN_TESTS: "1", FACTORY_FAILED_RUN_TESTS: "1", FACTORY_OUT_RUN_TESTS: "result: FAILED (exit 1)", FACTORY_RAN_REVIEW_1: "3", FACTORY_OUT_REVIEW_1: "[high] a.ts:1 x\nVERDICT: CHANGES",
    ...extra,
  });
  beforeEach(() => {
    collectFindings({ FACTORY_RAN_RUN_TESTS: "1", FACTORY_FAILED_RUN_TESTS: "1", FACTORY_OUT_RUN_TESTS: "result: FAILED (exit 1)" }, dir);
  });

  it("nothing left: ok, and the first list stays in the file next to the second", () => {
    const r = confirmFindings(ENV(), dir);
    expect(r.ok).toBe(true);
    expect(r.text).toContain("FINDINGS_LEFT: 0 (0 block)");
    const saved = readSnapshot(dir);
    expect(saved.collect!.findings).toHaveLength(1);
    expect(saved.confirm!.findings).toEqual([]);
  });

  const STILL_FAILING = { FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: "result: FAILED (exit 1)" };

  it("failing tests after the first fix ask for one more fix round", () => {
    const r = confirmFindings(ENV(STILL_FAILING), dir, true);
    expect(r.ok).toBe(true);
    expect(r.text).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(r.text).toMatch(/\nNEXT: fix$/);
  });

  it("failing tests after the second fix stop the run, with the list", () => {
    const r = confirmFindings(ENV({ ...STILL_FAILING, FACTORY_RAN_FINDINGS_LIST: "5", FACTORY_RAN_FINDINGS_CONFIRM: "6" }), dir, true);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("after the last fix round");
    expect(r.text).not.toContain("NEXT: fix");
  });

  it("failing tests after the fix stop the run, with the list", () => {
    const r = confirmFindings(ENV({ FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: "      Tests  1 failed | 3 passed (4)\nresult: FAILED (exit 1)" }), dir);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("FINDINGS_LEFT: 1 (1 block)");
    expect(r.text).toContain("no second fix pass");
    const last = r.text.split("\n").at(-1)!;
    expect(last.startsWith("FINDINGS_STOP: story — the confirm pass failed: 1 blocking finding(s)")).toBe(true);
    expect(last).toContain("T1 tests");
  });

  it("a blocker of the reliability ledger is a story stop; with nothing blocking there is no stop line", () => {
    writeLedger([{ ...ROUND, review: 10 }]);
    const r = confirmFindings(ENV(reliability(BLOCKED_REVIEW, 10)), dir);
    const last = r.text.split("\n").at(-1)!;
    expect(last.startsWith("FINDINGS_STOP: story — ")).toBe(true);
    expect(last).toContain("F1 reliability");
    expect(confirmFindings(ENV(), dir).text).not.toContain("FINDINGS_STOP");
  });

  it("a review with no clear verdict is a check stop, and its finding has check: true", () => {
    writeLedger([{ review: 10, findings: [entry("F1", "medium", "[medium] [changed] src/q.ts:4 a retry has no limit", false)] }]);
    const r = confirmFindings(ENV(reliability("[medium] [changed] src/q.ts:4 a retry\nVERDICT: CHANGES", 10)), dir);
    expect(r.text.split("\n").at(-1)!.startsWith("FINDINGS_STOP: check — ")).toBe(true);
    const f = found(r.findings).find((x) => x.blocking) as Finding & { check?: boolean };
    expect(f.check).toBe(true);
    expect(f.text).toContain("no blocking [high] [changed] finding; read the review");
  });

  it("a chain test with a FAILED proof is a story stop; NO SLOT, TIMEOUT or no proof is a check stop", () => {
    writeLedger([{ review: 10, findings: [] }]);
    const chain = (out: string) => confirmFindings(ENV({ ...reliability(APPROVED_REVIEW, 10), FACTORY_RAN_RISKY_CHECK: "9", FACTORY_OUT_RISKY_CHECK: out }), dir).text.split("\n").at(-1)!;
    expect(chain("FAILED  tests/core.test.js — exit 1\nRISKY: missing").startsWith("FINDINGS_STOP: story")).toBe(true);
    expect(chain("NO SLOT  tests/core.test.js\nTIMEOUT  tests/b.test.js\nRISKY: missing").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(chain("RISKY: missing").startsWith("FINDINGS_STOP: check")).toBe(true);
  });

  it("a mixed chain result (FAILED next to TIMEOUT, NO SLOT or CANNOT CHECK) is a check stop", () => {
    writeLedger([{ review: 10, findings: [] }]);
    const chain = (out: string) => confirmFindings(ENV({ ...reliability(APPROVED_REVIEW, 10), FACTORY_RAN_RISKY_CHECK: "9", FACTORY_OUT_RISKY_CHECK: out }), dir).text.split("\n").at(-1)!;
    for (const other of ["TIMEOUT  tests/b.test.js", "NO SLOT  tests/b.test.js", "CANNOT CHECK  tests/b.test.js"]) {
      expect(chain(`FAILED  tests/a.test.js — exit 1\n${other}\nRISKY: missing`).startsWith("FINDINGS_STOP: check")).toBe(true);
      expect(chain(`${other}\nFAILED  tests/a.test.js — exit 1\nRISKY: missing`).startsWith("FINDINGS_STOP: check")).toBe(true);
    }
  });

  it("tests that never gave a verdict (stopped, no slot, could not start, no result) are a check stop; a real failure is a story stop", () => {
    const stop = (out: string, failedNames = "") => {
      writeFileSync(join(dir, "failed-tests.txt"), failedNames);
      return confirmFindings(ENV({ FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: out }), dir).text.split("\n").at(-1)!;
    };
    expect(stop("test-slot: no free workspace slot after 60 s — not running\nresult: FAILED (exit 1)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("test-slot: stopped after 900 s — the time limit is 900 s\nresult: FAILED (exit 124)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("test-silence: stopped — no output for 20 min, twice\nresult: FAILED (exit 125)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("test lanes: the large lane could not start (ENOENT) — part of the suite did not run").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("npm: command not found").startsWith("FINDINGS_STOP: check")).toBe(true);
    // the complete output of the wrapper when the command cannot start, with the runner's own summary
    expect(stop("test-slot: cannot run npm test: spawn npm ENOENT\nresult: FAILED (exit 127)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("npm: command not found\nresult: FAILED (exit 127)").startsWith("FINDINGS_STOP: check")).toBe(true);
    // killed (tools/test-slot ends with 1), a missing npm script, a signal: a failed summary alone is no proof that a test failed
    expect(stop("result: FAILED (exit 1)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop("tests: no JUnit XML reports found (see the output above)\nresult: FAILED (exit 1)").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop('npm error Missing script: "test"\nresult: FAILED (exit 1)').startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop(" FAIL  a.test.ts > one\nresult: FAILED (exit 137)").startsWith("FINDINGS_STOP: check")).toBe(true);
    // the list of an earlier run is still in the folder when this run named no test
    expect(stop("result: FAILED (exit 1)", "a.test.ts\tone\n").startsWith("FINDINGS_STOP: check")).toBe(true);
    expect(stop(" FAIL  a.test.ts > one\nresult: FAILED (exit 1)", "a.test.ts\tone\n").startsWith("FINDINGS_STOP: story")).toBe(true);
  });

  it("testsFailed: a named or counted failure of each runner is proof, a count of 0 is not", () => {
    for (const proof of [
      " FAIL  a.test.ts > one", "\u001b[31m      Tests  2 failed\u001b[39m | 3 passed (5)", " Test Files  1 failed (1)", "Tests:       1 failed, 2 passed, 3 total",
      "tests: 5 run, 4 passed, 1 failed, 0 skipped (1 report files)", "FAILED tests/a.py::test_x - assert 0", "===== 1 failed, 2 passed in 0.1s =====",
      "--- FAIL: TestX (0.00s)", "# fail 1", "test result: FAILED. 3 passed; 1 failed; 0 ignored", "12 tests completed, 3 failed",
    ]) expect(testsFailed(`${proof}\nresult: FAILED (exit 1)`), proof).toBe(true);
    for (const none of ["", "      Tests  3 passed (3)", "tests: 5 run, 5 passed, 0 failed, 0 skipped (1 report files)", "# fail 0", "Killed: 9"]) {
      expect(testsFailed(`${none}\nresult: FAILED (exit 1)`), none).toBe(false);
    }
    // GitHub: a red answer needs a named test, and a job that was stopped is no verdict
    const github = (end: string) => `github tests: failed on GitHub for 12345678 (the tests ran there twice)\nWorkflow "Tests" ended as ${end}: https://example.invalid/1`;
    expect(testsFailed(`${github("failure")}\ntests named on GitHub:\n  FAIL  a.test.ts > one\nresult: FAILED (on GitHub)`)).toBe(true);
    expect(testsFailed(`${github("failure")}\nresult: FAILED (on GitHub)`)).toBe(false);
    expect(testsFailed(`${github("timed_out")}\n  FAIL  a.test.ts > one\nresult: FAILED (on GitHub)`)).toBe(false);
  });

  it("a failed static check is the story's when the tests passed, and a check stop when the tests gave no verdict", () => {
    writeFileSync(join(dir, "static-failed"), "exit 2\nsrc/a.ts(3): error TS1");
    const stop = (out: string) => confirmFindings(ENV({ FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: out }), dir).text.split("\n").at(-1)!;
    expect(stop("result: PASSED").startsWith("FINDINGS_STOP: story")).toBe(true);
    expect(stop("result: FAILED (exit 1)").startsWith("FINDINGS_STOP: check")).toBe(true);
  });

  it("a check blocker makes the stop a check stop and is named first", () => {
    writeLedger([{ review: 10, findings: [] }]);
    const r = confirmFindings(ENV({ ...reliability("I looked.", 10), FACTORY_FAILED_RUN_TESTS_1: "1", FACTORY_OUT_RUN_TESTS_1: " FAIL  a.test.ts > one\nresult: FAILED (exit 1)" }), dir);
    const last = r.text.split("\n").at(-1)!;
    expect(last.startsWith("FINDINGS_STOP: check — ")).toBe(true);
    expect(last.indexOf("reliability")).toBeLessThan(last.indexOf("tests"));
  });

  it("stopLine names at most 5 blockers, and nothing for an empty list", () => {
    const list = Array.from({ length: 7 }, (_, i) => ({ id: `T${i + 1}`, sources: ["tests"], severity: "high", text: "x", blocking: true }));
    const line = stopLine(list);
    expect(line).toContain("T5 tests");
    expect(line).not.toContain("T6 tests");
    expect(line).toContain("2 more");
    expect(stopLine([])).toBe("");
  });

  it("merging keeps check: true in both orders, and the snapshot reads the key", () => {
    const a = { sources: ["chain"], severity: "high", file: "src/q.ts", text: "a retry has no limit", blocking: true, check: true };
    const b = { sources: ["review"], severity: "high", file: "src/q.ts", text: "a retry has no limit", blocking: true };
    expect((merge([[a], [b]]) as Array<{ check?: boolean }>)[0]!.check).toBe(true);
    expect((merge([[b], [a]]) as Array<{ check?: boolean }>)[0]!.check).toBe(true);
    const snap = (check: unknown) => writeSnapshot(dir, { version: 1, collect: { cause: "tests", findings: [{ id: "T1", ...a, check }] } });
    snap(true);
    expect(readSnapshot(dir).collect!.findings).toHaveLength(1);
    snap("x");
    expect(() => readSnapshot(dir)).toThrow();
  });

  it("only non-blocking points left: ok, and they are listed", () => {
    const r = confirmFindings(ENV({ FACTORY_OUT_REVIEW_2: "[high] src/a.ts:3 still odd\nVERDICT: CHANGES" }), dir);
    expect(r.ok).toBe(true);
    expect(r.text).toContain("FINDINGS_LEFT: 1 (0 block)");
  });

  it("a run saved with the older step (no second round asked) stops on a blocker, as before", () => {
    const r = confirmFindings(ENV(STILL_FAILING), dir);
    expect(r.ok).toBe(false);
    expect(r.text).not.toContain("NEXT: fix");
  });

  it("a reliability blocker that is still there stops the run", () => {
    writeLedger([{ ...ROUND, review: 10 }]);
    const r = confirmFindings(ENV(reliability(BLOCKED_REVIEW, 10)), dir);
    expect(r.ok).toBe(false);
    expect(found(r.findings).map((f) => [f.ref, f.blocking])).toEqual([["F1", true], ["F2", false]]);
  });

  it("a reliability review with no verdict stops the run even when the ledger has only non-blocking points", () => {
    writeLedger([{ review: 10, findings: [entry("F1", "medium", "[medium] [changed] src/q.ts:4 a retry has no limit", false)] }]);
    const r = confirmFindings(ENV(reliability("[medium] [changed] src/q.ts:4 a retry has no limit\nVERDICT: CHANGES", 10)), dir);
    expect(r.ok).toBe(false);
    expect(found(r.findings).map((f) => [f.ref ?? f.sources[0], f.blocking])).toEqual([["F1", false], ["reliability", true]]);
    // with a clear approval the same ledger passes
    const ok = confirmFindings(ENV(reliability(APPROVED_REVIEW, 10)), dir);
    expect(ok.ok).toBe(true);
  });

  it("a reliability review of the first pass is not read in the confirm pass", () => {
    writeLedger([ROUND]);
    const r = confirmFindings(ENV(reliability(BLOCKED_REVIEW, 5)), dir);
    expect(r.ok).toBe(true);
    expect(r.findings).toEqual([]);
  });
});

describe("the file", () => {
  it("a failed write exits as an error and keeps the old file", () => {
    collectFindings({}, dir);
    const before = readFileSync(join(dir, "findings.json"), "utf8");
    // a folder in place of the temporary file: the write fails
    mkdirSync(join(dir, "findings.json.tmp"));
    expect(() => collectFindings({ FACTORY_RAN_REVIEW_1: "1", FACTORY_OUT_REVIEW_1: "[low] a.ts:1 x\nVERDICT: CHANGES" }, dir)).toThrow();
    expect(readFileSync(join(dir, "findings.json"), "utf8")).toBe(before);
  });

  it("a failed rename exits as an error, keeps the old file and leaves no temporary file", () => {
    // a folder in place of findings.json: the rename fails
    mkdirSync(join(dir, "findings.json"));
    expect(() => writeSnapshot(dir, { version: 1 })).toThrow();
    expect(() => readFileSync(join(dir, "findings.json.tmp"))).toThrow();
  });

  it("an invalid stored snapshot stops the confirm pass and is left as it is", () => {
    for (const bad of ["not json", "[]", '{"version":2}', '{"version":1,"collect":{"findings":[{"id":1}]}}', '{"version":1,"extra":true}']) {
      writeFileSync(join(dir, "findings.json"), bad);
      expect(() => confirmFindings({}, dir), bad).toThrow();
      expect(readFileSync(join(dir, "findings.json"), "utf8")).toBe(bad);
    }
  });
});

describe("regressions of the review of #1755: code in brackets, fail closed", () => {
  it("code in brackets is not a tag: items[0] and items[1] at the same place are two findings", () => {
    const review = "- [high] src/a.ts:12 items[0] is read before the check\n- [high] src/a.ts:12 items[1] is read after the end\nVERDICT: CHANGES";
    const list = found(merge([reviewFindings(review)]));
    expect(list).toHaveLength(2);
    expect(words("[high] items[0] x")).not.toBe(words("[high] items[1] x"));
    // a recognised tag is still left out of the comparison
    expect(words("[high] [changed] src/a.ts:1 x")).toBe(words("[medium] src/a.ts:1 x"));
  });

  it("a blocked reliability verdict with no blocking ledger entry still blocks the collect pass", () => {
    writeLedger([{ review: 5, findings: [] }]);
    const r = collectFindings(reliability(BLOCKED_REVIEW), dir);
    expect(r.findings).toHaveLength(1);
    expect(found(r.findings)[0]).toMatchObject({ sources: ["reliability"], blocking: true });
    expect(r.text).toContain("NEXT: fix");
  });

  it("a blocked verdict whose ledger entry is recorded as blocking adds nothing", () => {
    writeLedger([{ review: 5, findings: [ROUND.findings[0]!] }]);
    expect(found(collectFindings(reliability(BLOCKED_REVIEW), dir).findings).map((f) => f.ref)).toEqual(["F1"]);
  });

  it("a static-check marker that cannot be read stops the pass, so no failure is lost", () => {
    mkdirSync(join(dir, "static-failed"));
    expect(() => collectFindings({ FACTORY_RAN_RUN_TESTS: "1", FACTORY_OUT_RUN_TESTS: "result: PASSED" }, dir)).toThrow(/static-failed cannot be read/);
  });

  it("a missing marker or failed-test list is not an error: they are simply empty", () => {
    const r = collectFindings({ FACTORY_RAN_RUN_TESTS: "1", FACTORY_OUT_RUN_TESTS: "result: PASSED" }, dir);
    expect(r.findings).toEqual([]);
  });
});
