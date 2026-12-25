import { describe, expect, it } from "vitest";
import { readSarif, SARIF_LIMITS } from "../src/sarif.js";

const doc = (runs: unknown, version: unknown = "2.1.0"): string => JSON.stringify({ version, runs });
const run = (results: unknown[], driver: Record<string, unknown> = { name: "tool-a" }, extra: Record<string, unknown> = {}) => ({ tool: { driver }, results, ...extra });
const result = (extra: Record<string, unknown> = {}) => ({
  ruleId: "r1",
  level: "error",
  message: { text: "bad thing" },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 7 } } }],
  ...extra,
});

describe("readSarif", () => {
  it("reads all fields of a minimal result", () => {
    const r = readSarif(doc([run([result()])]));
    expect(r).toEqual({ ok: true, truncated: false, incomplete: false, findings: [{ tool: "tool-a", rule: "r1", level: "error", file: "src/a.ts", line: 7, message: "bad thing" }] });
  });

  it("takes the rule and the level from the rule list, and warning as the default level", () => {
    const rules = [{ id: "from-list", defaultConfiguration: { level: "note" }, shortDescription: { text: "short" } }];
    const r = readSarif(doc([run([{ ruleIndex: 0 }, { ruleId: "x", message: { markdown: "md" } }], { name: "t", rules })]));
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    expect(r.findings[0]).toMatchObject({ rule: "from-list", level: "note", message: "short", file: "", line: 0 });
    expect(r.findings[1]).toMatchObject({ rule: "x", level: "warning", message: "md" });
  });

  it("finds the file through the artifact index", () => {
    const loc = [{ physicalLocation: { artifactLocation: { index: 0 } } }];
    const r = readSarif(doc([run([result({ locations: loc })], { name: "t" }, { artifacts: [{ location: { uri: "b/c.go" } }] })]));
    expect(r.ok && r.findings[0]?.file).toBe("b/c.go");
  });

  it.each([
    ["a result that is not a failure", { kind: "pass" }],
    ["a suppressed result", { suppressions: [{}] }],
    ["an absent baseline state", { baselineState: "absent" }],
    ["level none", { level: "none" }],
  ])("skips %s", (_name, extra) => {
    const r = readSarif(doc([run([result(extra)])]));
    expect(r).toEqual({ ok: true, findings: [], truncated: false, incomplete: false });
  });

  it.each([
    ["text that is not JSON", "not json {"],
    ["another version", doc([], "2.0.0")],
    ["runs that is not an array", doc({})],
    ["a number", "3"],
  ])("is not readable for %s", (_name, text) => {
    expect(readSarif(text).ok).toBe(false);
  });

  it("checks the size in bytes, not in characters, before it parses", () => {
    const limits = { ...SARIF_LIMITS, maxBytes: 100 };
    const text = "é".repeat(60); // 60 characters, 120 bytes
    expect(text.length).toBeLessThan(100);
    expect(readSarif(text, limits)).toEqual({ ok: false, error: "too large" });
  });

  it("does not throw on entries of the wrong type", () => {
    const r = readSarif(doc([null, 3, run([null, 3, "x", {}, result({ locations: "no", message: 5 })])]));
    expect(r.ok && r.incomplete).toBe(true);
  });

  it.each([
    ["results that are not a list", [run("invalid" as unknown as unknown[])]],
    ["results that are absent", [{ tool: { driver: { name: "t" } } }]],
    ["a run that is not an object", ["x"]],
    ["a failed invocation with no results", [run([], { name: "t" }, { invocations: [{ executionSuccessful: false }] })]],
  ])("marks the scan incomplete for %s, and keeps no finding", (_name, runs) => {
    const r = readSarif(doc(runs));
    expect(r).toEqual({ ok: true, findings: [], truncated: false, incomplete: true });
  });

  it("keeps the readable findings of an incomplete scan", () => {
    const r = readSarif(doc([run([result()], { name: "t" }, { invocations: [{ executionSuccessful: false }] }), run("bad" as unknown as unknown[])]));
    expect(r.ok && [r.findings.length, r.incomplete]).toEqual([1, true]);
  });

  it("a complete scan with no results and a good invocation is not incomplete", () => {
    const r = readSarif(doc([run([], { name: "t" }, { invocations: [{ executionSuccessful: true }] })]));
    expect(r.ok && r.incomplete).toBe(false);
  });

  it("reports truncated at the run and result caps", () => {
    const limits = { ...SARIF_LIMITS, maxRuns: 1, maxResults: 2 };
    const many = readSarif(doc([run([result(), result(), result()])]), limits);
    expect(many.ok && [many.truncated, many.incomplete, many.findings.length]).toEqual([true, true, 2]);
    const runs = readSarif(doc([run([result()]), run([result()])]), limits);
    expect(runs.ok && [runs.truncated, runs.findings.length]).toEqual([true, 1]);
  });

  it("cuts long text", () => {
    const r = readSarif(doc([run([result({ message: { text: "m".repeat(50_000) } })])]));
    expect(r.ok && r.findings[0]?.message.length).toBe(SARIF_LIMITS.maxText * 4);
  });

  it("does not throw on deeply nested input", () => {
    const deep = "[".repeat(10_000) + "]".repeat(10_000);
    expect(readSarif(deep).ok).toBe(false);
    expect(readSarif(`{"version":"2.1.0","runs":${deep}}`)).toBeDefined();
  });
});

describe("the identity fields of the merge gate (#1720)", () => {
  const where = (region: Record<string, unknown>) => [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region } }];
  const first = (text: string) => {
    const r = readSarif(text);
    if (!r.ok) throw new Error(r.error);
    return r;
  };

  it("reads the snippet text and the string partial fingerprints as sorted lines", () => {
    const r = first(doc([run([result({ locations: where({ startLine: 2, snippet: { text: " eval(x) " } }), partialFingerprints: { b: "2", a: "1", n: 3 } })])]));
    expect(r.findings[0]).toMatchObject({ snippet: " eval(x) ", partial: "a=1\nb=2" });
    expect(r.findings[0]?.identityCut).toBeUndefined();
  });

  it("leaves the keys out when the result has none of them", () => {
    expect(Object.keys(first(doc([run([result()])])).findings[0] ?? {}).sort()).toEqual(["file", "level", "line", "message", "rule", "tool"]);
  });

  it("marks a text longer than the limit as cut", () => {
    const long = "x".repeat(SARIF_LIMITS.maxText * 4 + 1);
    const r = first(doc([run([result({ locations: where({ startLine: 1, snippet: { text: long } }) })])]));
    expect(r.findings[0]?.identityCut).toBe(true);
    expect(r.findings[0]?.snippet?.length).toBe(SARIF_LIMITS.maxText * 4);
  });

  it("marks a run without a tool name, and a result without a rule or a message, as malformed", () => {
    const bare = readSarif('{"version":"2.1.0","runs":[{"results":[{}]}]}');
    expect(bare).toMatchObject({ ok: true, malformed: true });
    expect(readSarif(doc([run([result({ ruleId: undefined })])]))).toMatchObject({ malformed: true });
    expect(readSarif(doc([run([result({ message: undefined })])]))).toMatchObject({ malformed: true });
    expect(readSarif(doc([run([result()], {})]))).toMatchObject({ malformed: true });
  });

  it("checks every result before it filters or gives a default: a kind, level or baseline state outside the schema is malformed", () => {
    // each of these was read as "no finding" or as a warning, with no flag
    const bad = [{ kind: "invalid", level: "error" }, { level: "invalid" }, { baselineState: "invalid" }, { kind: 7 }];
    for (const extra of bad) expect(readSarif(doc([run([result(extra)])])), JSON.stringify(extra)).toMatchObject({ ok: true, malformed: true });
    // a result the reader leaves out (a pass, a suppressed one) is checked too
    expect(readSarif(doc([run([result({ kind: "pass", ruleId: undefined })])]))).toMatchObject({ malformed: true });
    expect(readSarif(doc([run([result({ kind: "pass", message: undefined })])]))).toMatchObject({ malformed: true });
    // values the schema allows are not malformed
    for (const extra of [{ kind: "pass" }, { kind: "informational" }, { level: "none" }, { baselineState: "unchanged" }]) {
      expect(readSarif(doc([run([result(extra)])])), JSON.stringify(extra)).not.toHaveProperty("malformed");
    }
  });

  it("has no malformed key for a well formed document", () => {
    expect(Object.keys(first(doc([run([result()])])))).not.toContain("malformed");
  });

  it("calls a document without runs incomplete", () => {
    expect(readSarif(doc([]))).toEqual({ ok: true, findings: [], truncated: false, incomplete: true });
  });
});
