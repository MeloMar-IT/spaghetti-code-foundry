import { describe, expect, it } from "vitest";
import { DELIVER_REASONS, deliveryOutcome, FIX_MARK, mayHaveArrived, parseFixReport, renderFixSection, withFixSection, type DeliveryInput, type FixReportView } from "../src/sonar-deliver.js";
import type { SonarListedFinding } from "../src/sonar-scan.js";

// The decisions of the delivery of the SonarQube fixes (#1406): the outcome, the parsing of sonar-fix.json and the fix part of sonar.md.
const SHA = "a".repeat(40);
const END = `SONAR FIX: ended — 1 fixed\nSONAR FIX: deliver sonar-fix/2026-01-01 ${SHA}`;
const input = (over: Partial<DeliveryInput> = {}): DeliveryInput => ({
  endOutput: END,
  // the places in the run history (FACTORY_RAN_*): the highest ran last
  ran: { merge: 1, risky: 2, tests: 3, push: 4 },
  mergeOutput: "MERGED: x into develop",
  pushOutput: `PUSHED: develop aaaaaaa\nCOMMIT: ${SHA}`,
  pushFailed: false,
  ...over,
});
const reason = (i: DeliveryInput) => {
  const d = deliveryOutcome(i);
  return d.state === "not-delivered" ? d.reason : d.state;
};

describe("deliveryOutcome", () => {
  it("delivered: the push ran last, did not fail and recorded its commit", () => {
    expect(deliveryOutcome(input())).toEqual({ state: "delivered", commit: SHA });
  });

  it("the same output of a failed push is not a delivery", () => {
    expect(reason(input({ pushFailed: true }))).toBe("push");
  });

  it("maps the lines of a refused push to their reason", () => {
    expect(reason(input({ pushOutput: "LOCAL_BUSY\n" }))).toBe("busy");
    expect(reason(input({ pushOutput: "the reliability approval is missing or out of date", pushFailed: true }))).toBe("risky");
    expect(reason(input({ pushOutput: "remote: error: GH013: Repository rule violations found", pushFailed: true }))).toBe("rule");
    expect(reason(input({ pushOutput: "refused: autonomy level does not allow a push", pushFailed: true }))).toBe("rule");
    expect(reason(input({ pushOutput: "something else", pushFailed: true }))).toBe("push");
  });

  it("a push that did not record a commit is not a delivery", () => {
    expect(reason(input({ pushOutput: "PUSHED: develop aaaaaaa" }))).toBe("push");
  });

  it("reads the code of the merge step when it ran last", () => {
    for (const code of ["locked", "fetch", "checkout", "conflicts", "moved"] as const) {
      expect(reason(input({ ran: { merge: 5, risky: 2, tests: 3, push: 4 }, mergeOutput: `SONAR DELIVER: not delivered — ${code}\n` }))).toBe(code);
    }
    expect(reason(input({ ran: { merge: 1, risky: 0, tests: 0, push: 0 }, mergeOutput: "SONAR DELIVER: not delivered — nonsense" }))).toBe("unknown");
  });

  it("a risky gate or a test run that ran last is the reason", () => {
    expect(reason(input({ ran: { merge: 1, risky: 2, tests: 0, push: 0 } }))).toBe("risky");
    expect(reason(input({ ran: { merge: 1, risky: 2, tests: 3, push: 0 } }))).toBe("tests");
  });

  it("a COMMIT line in the output of the tests is ignored", () => {
    expect(reason(input({ ran: { merge: 1, risky: 2, tests: 3, push: 0 }, pushOutput: `COMMIT: ${SHA}` }))).toBe("tests");
  });

  it("nothing to deliver without the deliver line, unknown when no step ran", () => {
    expect(deliveryOutcome(input({ endOutput: "SONAR FIX: nothing to deliver" }))).toEqual({ state: "none" });
    expect(reason(input({ ran: { merge: 0, risky: 0, tests: 0, push: 0 } }))).toBe("unknown");
  });
});

describe("mayHaveArrived", () => {
  const no = (reason: keyof typeof DELIVER_REASONS) => ({ state: "not-delivered", reason }) as const;
  it("asks the remote for any end after a push was tried, also a refusal by a rule", () => {
    const pushed = { merge: 5, risky: 2, tests: 3, push: 4 };
    for (const reason of ["push", "moved", "conflicts", "tests", "risky", "locked", "fetch", "checkout", "unknown", "rule", "busy"] as const) expect(mayHaveArrived(no(reason), pushed)).toBe(true);
  });

  it("does not ask when no push was tried, or when there is nothing to undo", () => {
    expect(mayHaveArrived(no("conflicts"), { merge: 1, risky: 0, tests: 0, push: 0 })).toBe(false);
    expect(mayHaveArrived({ state: "delivered", commit: SHA }, { merge: 1, risky: 2, tests: 3, push: 4 })).toBe(false);
    expect(mayHaveArrived({ state: "none" }, { merge: 0, risky: 0, tests: 0, push: 0 })).toBe(false);
  });
});

const f = (key: string, severity: SonarListedFinding["severity"], over: Partial<SonarListedFinding> = {}): SonarListedFinding => ({ key, severity, rule: "ts:S1", path: "a.ts", line: 3, message: "bad", ...over });
const zero = { Blocker: 0, High: 0, Medium: 0, Low: 0 };
const view = (over: Partial<FixReportView> = {}): FixReportView => ({
  ended: "done",
  branch: "sonar-fix/2026-01-01",
  base: "b".repeat(40),
  head: SHA,
  rounds: 1,
  counts: { fixed: { ...zero, Blocker: 1 }, dropped: zero, open: zero, excepted: zero },
  fixed: [f("F1", "Blocker")],
  excepted: [],
  dropped: [],
  open: [],
  added: [],
  ...over,
});
const asJson = (v: FixReportView) => JSON.stringify({ version: 1, ...v, open: v.open.map((x) => ({ ...x, why: "" })), dropped: v.dropped.map((x) => ({ ...x, why: "" })), excepted: v.excepted.map((x) => ({ ...x, why: "" })) });

describe("parseFixReport", () => {
  it("reads a whole report", () => {
    const parsed = parseFixReport(asJson(view({ open: [f("O1", "High")] })));
    expect(parsed?.open.map((x) => x.key)).toEqual(["O1"]);
    expect(parsed?.counts.fixed.Blocker).toBe(1);
  });

  it("refuses a report that is not whole", () => {
    const base = JSON.parse(asJson(view())) as Record<string, unknown>;
    const bad = (patch: Record<string, unknown>) => parseFixReport(JSON.stringify({ ...base, ...patch }));
    expect(bad({ counts: { ...(base.counts as object), open: { ...zero, High: -1 } } })).toBeUndefined();
    expect(bad({ open: [{ ...f("O1", "High"), severity: "Huge", why: "" }] })).toBeUndefined();
    expect(bad({ open: [{ ...f("O1", "High"), line: 0, why: "" }] })).toBeUndefined();
    for (const field of ["ended", "branch", "base", "head"]) expect(bad({ [field]: 5 })).toBeUndefined();
    for (const field of ["ended", "branch", "base", "head", "rounds", "counts", "fixed", "excepted"]) expect(bad({ [field]: undefined })).toBeUndefined();
    expect(bad({ rounds: 1.5 })).toBeUndefined();
    expect(bad({ fixed: "none" })).toBeUndefined();
    expect(bad({ excepted: [{ ...f("E1", "Medium") }] })).toBeUndefined();
  });

  it("a report without `added` has none; a malformed `added` makes the report unreadable", () => {
    const base = JSON.parse(asJson(view())) as Record<string, unknown>;
    const { added: _added, ...old } = base;
    expect(parseFixReport(JSON.stringify(old))?.added).toEqual([]);
    expect(parseFixReport(JSON.stringify({ ...base, added: [{ rule: "ts:S1", file: "a.ts", line: 4 }] }))?.added).toEqual([{ rule: "ts:S1", file: "a.ts", line: 4 }]);
    for (const added of ["x", [{ rule: 1, file: "a.ts" }], [{ rule: "r" }], [{ rule: "r", file: "a.ts", line: 0 }], [null]]) {
      expect(parseFixReport(JSON.stringify({ ...base, added }))).toBeUndefined();
    }
  });

  it("gives undefined for a missing or broken file", () => {
    expect(parseFixReport("")).toBeUndefined();
    expect(parseFixReport("{not json")).toBeUndefined();
    expect(parseFixReport("[]")).toBeUndefined();
  });
});

describe("renderFixSection", () => {
  it("delivered: the counts per severity, and the open findings sorted by severity and cut at 20", () => {
    const open = [f("L1", "Low"), ...Array.from({ length: 24 }, (_, i) => f(`H${String(i).padStart(2, "0")}`, "High", { path: `p${String(i).padStart(2, "0")}.ts` })), f("B1", "Blocker")];
    const text = renderFixSection(view({ open, counts: { ...view().counts, excepted: { ...zero, Medium: 2 } } }), { state: "delivered", commit: SHA }, "sonar-fix/2026-01-01");
    expect(text.startsWith(`${FIX_MARK}\n`)).toBe(true);
    expect(text).toContain("delivered to `develop` in the merge `aaaaaaa`");
    expect(text).toContain("Fixed: Blocker **1** · High **0** · Medium **0** · Low **0**");
    expect(text).toContain("Still open: Blocker **1** · High **24** · Medium **0** · Low **1**");
    expect(text).toContain("Left as SonarQube is wrong (Claude and Codex agree): **2**");
    expect(text).toContain("fixes delivered");
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(21);
    expect(lines[0]).toContain("**Blocker**");
    expect(lines.at(-1)).toBe("- … and 6 more");
  });

  it("lists the added entries by rule and place, marks whether they were delivered, and cuts the list at 20", () => {
    const added = Array.from({ length: 22 }, (_, i) => ({ rule: "ts:S1", file: `p${i}.ts`, line: i + 1 }));
    const some = renderFixSection(view({ added: added.slice(0, 2) }), { state: "delivered", commit: SHA });
    expect(some).toContain("**Added to `docs/SONAR_EXCEPTIONS.md`** (delivered)");
    expect(some).toContain("- `ts:S1` — `p0.ts:1`");
    const local = renderFixSection(view({ added: added.slice(0, 1) }), { state: "not-delivered", reason: "tests" });
    expect(local).toContain("(kept local, not delivered)");
    const many = renderFixSection(view({ added }), { state: "delivered", commit: SHA });
    expect(many.split("\n").filter((l) => l.startsWith("- `ts:S1`"))).toHaveLength(20);
    expect(many).toContain("- … and 2 more");
    expect(renderFixSection(view(), { state: "delivered", commit: SHA })).not.toContain("SONAR_EXCEPTIONS");
  });

  it("shows an added entry escaped", () => {
    const text = renderFixSection(view({ added: [{ rule: "r<1>`", file: "a`b@user.ts\u202e" }] }), { state: "delivered", commit: SHA });
    const line = text.split("\n").find((l) => l.startsWith("- `")) ?? "";
    expect(line).not.toMatch(/<1>|@user|\u202e/);
    expect(line.length).toBeGreaterThan(5);
  });

  it("not delivered with only Medium and Low findings: the list stays, marked as kept local", () => {
    const text = renderFixSection(view({ open: [f("L1", "Low"), f("M1", "Medium")] }), { state: "not-delivered", reason: "conflicts" });
    expect(text).toContain(`not delivered: ${DELIVER_REASONS.conflicts}`);
    expect(text).toContain("not delivered: the fixes conflict with the newest develop");
    expect(text).toContain("fixes kept local, not delivered");
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(lines.map((l) => /\*\*(\w+)\*\*/.exec(l)?.[1])).toEqual(["Medium", "Low"]);
  });

  it("none: says nothing was fixed, with the ended text escaped; nothing when the loop never ran", () => {
    const text = renderFixSection(view({ ended: "no `slot`\u202e" }), { state: "none" });
    expect(text).toContain("nothing was fixed");
    expect(text).not.toContain("\u202e");
    expect(renderFixSection(view({ rounds: 0 }), { state: "none" })).toBe("");
    expect(renderFixSection(undefined, { state: "none" })).toBe("");
  });

  it("shows finding text escaped: no backtick, angle bracket, mention or text-direction character", () => {
    const evil = f("O1", "High", { message: "`x` <b>bold</b> @user \u202e", path: "a`b.ts", rule: "r<1>" });
    const text = renderFixSection(view({ open: [evil] }), { state: "delivered", commit: SHA });
    const line = text.split("\n").find((l) => l.startsWith("- **High**")) ?? "";
    expect(line).not.toMatch(/<b>|@user|\u202e/);
    expect(line.length).toBeGreaterThan(10);
  });

  it("with an accepted scan: a finding that is gone is not listed, a new one is, and an excepted one is left out", () => {
    const report = view({
      open: [f("O1", "High")],
      excepted: [f("E1", "Medium", { path: "e.ts" })],
      counts: { ...view().counts, excepted: { ...zero, Medium: 1 } },
    });
    const accepted = [f("O2", "High", { path: "z.ts" }), f("N1", "Medium", { path: "n.ts" }), f("E1", "Medium", { path: "e.ts" })];
    const text = renderFixSection(report, { state: "delivered", commit: SHA }, undefined, accepted);
    expect(text).toContain("z.ts");
    expect(text).toContain("n.ts");
    expect(text).not.toContain("a.ts");
    expect(text).not.toContain("e.ts");
    expect(text).toContain("Still open: Blocker **0** · High **1** · Medium **1** · Low **0**");
  });

  it("without an accepted scan: dropped findings stay open and are listed, and the scan does not change that", () => {
    const report = view({ dropped: [f("D1", "High", { path: "d.ts" })], counts: { ...view().counts, dropped: { ...zero, High: 1 } } });
    const plain = renderFixSection(report, { state: "not-delivered", reason: "tests" });
    expect(plain).toContain("d.ts");
    expect(plain).toContain("Still open: Blocker **0** · High **1** · Medium **0** · Low **0**");
    const scanned = renderFixSection(report, { state: "not-delivered", reason: "tests" }, undefined, [f("N1", "Low", { path: "n.ts" })]);
    expect(scanned).toContain("n.ts");
    expect(scanned).not.toContain("d.ts");
  });

  it("a dropped finding that the accepted scan still lists is listed; one it no longer lists is not", () => {
    const report = view({ dropped: [f("D1", "Blocker", { path: "d.ts" }), f("D2", "Low", { path: "g.ts" })] });
    const text = renderFixSection(report, { state: "delivered", commit: SHA }, undefined, [f("D1", "Blocker", { path: "d.ts" })]);
    expect(text).toContain("d.ts");
    expect(text).not.toContain("g.ts");
    expect(text).toContain("Still open: Blocker **1** · High **0** · Medium **0** · Low **0**");
  });
});

describe("withFixSection", () => {
  const scan = "### SonarQube on `develop`\n\n**1** open finding\n";
  const part = renderFixSection(view(), { state: "delivered", commit: SHA });

  it("adds the part once: a repeat replaces it and leaves the scan report as it was", () => {
    const once = withFixSection(scan, part);
    const twice = withFixSection(once, renderFixSection(view(), { state: "not-delivered", reason: "tests" }));
    expect(once.startsWith(scan)).toBe(true);
    expect(twice.startsWith(scan)).toBe(true);
    expect(twice.split(FIX_MARK)).toHaveLength(2);
    expect(withFixSection(twice, renderFixSection(view(), { state: "not-delivered", reason: "tests" }))).toBe(twice);
  });

  it("an empty part takes the old one off", () => {
    expect(withFixSection(withFixSection(scan, part), "")).toBe(scan);
  });
});
