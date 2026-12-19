import { describe, expect, it } from "vitest";
import {
  decideHold,
  holdInputContent,
  holdLine,
  keptRecords,
  keyHash,
  newSerious,
  parseHoldInput,
  parseRecordOut,
  parseScanned,
  pickBaseline,
  RECORD_MAX_KEYS,
  recordOutContent,
  renderHold,
  type SonarScanRecord,
} from "../src/sonar-hold.js";
import type { SonarListedFinding, SonarSeverity } from "../src/sonar-scan.js";

// The decisions of the release hold (#1536). Pure functions only.
const sha = (c: string) => c.repeat(40);
const at = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const record = (commit: string, day: number, ...keys: string[]): SonarScanRecord => ({ commit: sha(commit), at: at(day), keys: keys.map(keyHash) });
const finding = (key: string, severity: SonarSeverity, over: Partial<SonarListedFinding> = {}): SonarListedFinding => ({
  key, severity, rule: "ts:S1", path: "p:src/a.ts", line: 4, message: "a message", ...over,
});
const branches = { develop: "develop", main: "main" };
const held = (n: number) => ({ state: "held" as const, found: Array.from({ length: n }, (_, i) => finding(`K${i}`, "High")) });

describe("the baseline", () => {
  const records = [record("a", 1), record("b", 3), record("c", 2)];
  it("is the newest record whose commit reached main", () => {
    expect(pickBaseline(records, () => true)?.commit).toBe(sha("b"));
    expect(pickBaseline(records, (c) => c !== sha("b"))?.commit).toBe(sha("c"));
    expect(pickBaseline(records, () => false)).toBeUndefined();
    expect(pickBaseline([], () => true)).toBeUndefined();
  });
});

describe("new serious findings", () => {
  it("are Blockers and Highs whose key was not open before; a changed severity is not new", () => {
    const open = [finding("H", "High"), finding("B", "Blocker"), finding("M", "Medium"), finding("L", "Low"), finding("was-info", "High")];
    expect(newSerious(open, record("a", 1, "was-info")).map((f) => f.key)).toEqual(["B", "H"]);
  });

  it("decides held, clear, no record and not checked", () => {
    const open = [finding("H", "High")];
    expect(decideHold(open, record("a", 1), "").state).toBe("held");
    expect(decideHold(open, record("a", 1, "H"), "").state).toBe("clear");
    expect(decideHold(open, undefined, "").state).toBe("no-record");
    expect(decideHold(undefined, record("a", 1), "no list")).toEqual({ state: "not-checked", why: "no list" });
  });

  it("starts the route line with held only for a held release", () => {
    expect(holdLine(held(2))).toBe("SONAR HOLD: held — 2 new Blocker or High findings");
    for (const o of [{ state: "clear" }, { state: "no-record" }, { state: "not-checked", why: "x" }] as const) expect(holdLine(o)).toMatch(/^SONAR HOLD: not held/);
  });
});

describe("the part of the pull request", () => {
  it("says why it is a draft and lists severity, rule, message and place", () => {
    const text = renderHold(held(1), branches, false);
    expect(text).toContain("Held as a draft: new serious SonarQube findings");
    expect(text).toContain("- **High** `ts:S1` `a message` — `p:src/a.ts:4`");
    expect(text).toContain("mark the pull request ready");
  });

  it("keeps server text on one safe line and lists at most 20", () => {
    const hostile = renderHold({ state: "held", found: [finding("K", "High", { message: "`x`\n<img> @someone" })] }, branches, false);
    expect(hostile).not.toContain("<img>");
    expect(hostile.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
    const many = renderHold(held(25), branches, false);
    expect(many.split("\n").filter((l) => l.startsWith("- **"))).toHaveLength(20);
    expect(many).toContain("… and 5 more");
  });

  it("speaks of no draft for a local project, and has one line when nothing is held", () => {
    expect(renderHold(held(1), branches, true)).not.toMatch(/draft|pull request/i);
    expect(renderHold({ state: "clear" }, branches, false)).toContain("no new Blocker or High finding");
    expect(renderHold({ state: "no-record" }, branches, false)).toContain("no earlier scan");
    expect(renderHold({ state: "not-checked", why: "no list" }, branches, false)).toContain("not checked — no list");
  });
});

describe("the files of the step", () => {
  it("reads its input back, and refuses a broken one", () => {
    const records = [record("a", 1, "K")];
    expect(parseHoldInput(holdInputContent(true, records))).toEqual({ hold: true, records });
    expect(parseHoldInput(holdInputContent(false, null))).toEqual({ hold: false, records: null });
    for (const bad of ["", "{", '{"version":2,"hold":true,"records":[]}', '{"version":1,"hold":true,"records":[{"commit":"x","at":"","keys":[]}]}']) expect(parseHoldInput(bad)).toBeUndefined();
  });

  it("refuses a record with a wrong version, commit, key or too many keys", () => {
    const good = recordOutContent(sha("a"), [keyHash("K")], "");
    expect(parseRecordOut(good)).toEqual({ commit: sha("a"), keys: [keyHash("K")], base: "" });
    expect(parseRecordOut(good.replace('"version":1', '"version":2'))).toBeUndefined();
    expect(parseRecordOut(recordOutContent("main", [], ""))).toBeUndefined();
    expect(parseRecordOut(recordOutContent(sha("a"), [], "main"))).toBeUndefined();
    expect(parseRecordOut(recordOutContent(sha("a"), [1 as unknown as string], ""))).toBeUndefined();
    expect(parseRecordOut(recordOutContent(sha("a"), Array.from({ length: RECORD_MAX_KEYS + 1 }, () => keyHash("K")), ""))).toBeUndefined();
  });

  it("takes the keys of every severity, Info too, and none when the Info keys are missing", () => {
    const file = (over: object) => JSON.stringify({ version: 1, commit: sha("a"), findings: [finding("H", "High")], ...over });
    expect(parseScanned(file({ infoKeys: ["I"] }))?.keys).toEqual([keyHash("H"), keyHash("I")]);
    expect(parseScanned(file({ infoMissing: true }))?.keys).toBeUndefined();
    expect(parseScanned(file({ commit: undefined }))).toBeUndefined();
  });

  it("keeps one record per commit, the newest five and the baseline", () => {
    const eight = Array.from({ length: 8 }, (_, i) => record(String(i), i + 1));
    const kept = keptRecords(eight, record("f", 20), sha("0"));
    expect(kept.map((r) => r.commit)).toEqual(["f", "7", "6", "5", "4", "0"].map(sha));
    expect(keptRecords([record("a", 1, "old")], record("a", 2, "new"), "")).toEqual([record("a", 2, "new")]);
  });
});
