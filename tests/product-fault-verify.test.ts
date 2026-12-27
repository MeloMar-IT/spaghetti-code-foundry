import { describe, expect, it } from "vitest";
import { AlertInputError, parseHealth } from "../src/product-faults/model.js";
import type { FaultCheck, FaultSnap } from "../src/product-faults/store.js";
import { backComment, checkMarker, fingerprint, goneComment, newAfter, pickSnapshot, releaseFor, verifyDecision, type VerifyInput } from "../src/product-faults/verify.js";
import { closedIssues, type ClosingRelease } from "../src/release/tag-claims.js";

// The pure decision of a fault check after its release (#1806): no server, no files.

const T = (iso: string): number => Date.parse(iso);
const MADE = "2026-01-10T00:00:00.000Z";
const UNTIL = "2026-01-11T00:00:00.000Z";
const SHA = "a".repeat(40);
const ID = "b".repeat(64);
const snap = (at: string, count: number, healthCount = 0): FaultSnap => ({ at, count, healthCount });
const input = (over: Partial<VerifyInput> & { check?: Partial<VerifyInput["check"]> } = {}): VerifyInput => ({
  check: { state: "verifying", madeAt: MADE, until: UNTIL, ...over.check },
  fault: over.fault ?? { count: 2, lastSeen: "2026-01-09T00:00:00.000Z" },
  health: over.health,
  snaps: over.snaps ?? [snap("2026-01-09T12:00:00.000Z", 2)],
  now: over.now ?? T("2026-01-10T12:00:00.000Z"),
});
const check = (over: Partial<FaultCheck> = {}): FaultCheck => ({ issue: 3, tag: "release-2026-01-10", sha: SHA, madeAt: MADE, until: UNTIL, hours: 24, state: "verifying", ...over });

describe("newAfter and pickSnapshot", () => {
  it("counts an event only when it is later than the release and the count rose since before it", () => {
    const madeAt = T(MADE);
    expect(newAfter({ last: "2026-01-10T00:00:00.001Z", count: 3 }, madeAt, 2)).toBe(true);
    expect(newAfter({ last: MADE, count: 3 }, madeAt, 2)).toBe(false); // at the same moment
    expect(newAfter({ last: "2026-01-10T05:00:00.000Z", count: 2 }, madeAt, 2)).toBe(false); // counted before the release
    expect(newAfter({ last: "2026-01-10T05:00:00.000Z", count: 2 }, madeAt, undefined)).toBe(true); // no count from before: the safer choice
    expect(newAfter({ last: undefined, count: 5 }, madeAt, undefined)).toBe(false);
  });

  it("uses the newest snapshot at or before the release, never a later one", () => {
    const snaps = [snap("2026-01-09T00:00:00.000Z", 1), snap("2026-01-10T00:00:00.000Z", 2), snap("2026-01-10T06:00:00.000Z", 5)];
    expect(pickSnapshot(snaps, T(MADE))?.count).toBe(2);
    expect(pickSnapshot(snaps, T("2026-01-08T00:00:00.000Z"))).toBeUndefined();
    expect(pickSnapshot([], T(MADE))).toBeUndefined();
  });
});

describe("verifyDecision", () => {
  it("waits while the window runs and nothing came", () => {
    expect(verifyDecision(input())).toEqual({ kind: "wait" });
  });

  it("is gone when the window is over, with the counts of now as the baseline", () => {
    const r = verifyDecision(input({ now: T(UNTIL), health: { at: "2026-01-09T00:00:00.000Z", count: 4 } }));
    expect(r).toEqual({ kind: "gone", baseline: { count: 2, healthCount: 4 } });
  });

  it("is back by an alert after the release, also when it came during the release before anyone looked", () => {
    expect(verifyDecision(input({ fault: { count: 3, lastSeen: "2026-01-10T00:00:01.000Z" } }))).toEqual({ kind: "back", by: "alert" });
  });

  it("does not count an alert at exactly the moment of the release", () => {
    expect(verifyDecision(input({ fault: { count: 3, lastSeen: MADE } })).kind).toBe("wait");
  });

  it("does not count an alert that was in the count before the release, even when its time is later", () => {
    expect(verifyDecision(input({ fault: { count: 2, lastSeen: "2026-01-10T01:00:00.000Z" }, snaps: [snap("2026-01-09T23:00:00.000Z", 2)] })).kind).toBe("wait");
  });

  it("is back when an alert came in the window and another after it: the count of a late look does not hide it", () => {
    // seen first at the end of the window: several alerts since the snapshot
    const r = verifyDecision(input({ fault: { count: 6, lastSeen: "2026-01-11T03:00:00.000Z" }, now: T("2026-01-11T04:00:00.000Z") }));
    expect(r).toEqual({ kind: "back", by: "alert" });
  });

  it("is back by a failed health check after the release, and ignores one from before", () => {
    expect(verifyDecision(input({ health: { at: "2026-01-10T02:00:00.000Z", count: 1 } }))).toEqual({ kind: "back", by: "health" });
    expect(verifyDecision(input({ health: { at: "2026-01-09T02:00:00.000Z", count: 1 } })).kind).toBe("wait");
    expect(verifyDecision(input({ health: { at: "2026-01-10T02:00:00.000Z", count: 1 }, snaps: [snap("2026-01-09T12:00:00.000Z", 2, 1)] })).kind).toBe("wait");
  });

  it("names the alert when an alert and a health failure come together", () => {
    const r = verifyDecision(input({ fault: { count: 3, lastSeen: "2026-01-10T01:00:00.000Z" }, health: { at: "2026-01-10T02:00:00.000Z", count: 1 } }));
    expect(r).toEqual({ kind: "back", by: "alert" });
  });

  it("watches a gone fault: a count above the baseline is back with no new release; the same count is not", () => {
    const gone = { state: "gone" as const, baseline: { count: 2, healthCount: 1 } };
    expect(verifyDecision(input({ check: gone, now: T("2026-02-01T00:00:00.000Z") })).kind).toBe("wait");
    expect(verifyDecision(input({ check: gone, fault: { count: 3, lastSeen: "2026-02-01T00:00:00.000Z" } }))).toEqual({ kind: "back", by: "alert" });
    expect(verifyDecision(input({ check: gone, health: { at: "2026-02-01T00:00:00.000Z", count: 2 } }))).toEqual({ kind: "back", by: "health" });
    expect(verifyDecision(input({ check: { state: "gone" } })).kind).toBe("wait"); // no baseline: nothing to compare
  });

  it("is final once back", () => {
    expect(verifyDecision(input({ check: { state: "back" }, fault: { count: 9, lastSeen: "2026-02-01T00:00:00.000Z" } })).kind).toBe("wait");
  });
});

describe("releaseFor", () => {
  const rel = (sha: string, madeAt: string, closes: number[]): ClosingRelease => ({ sha, rec: { state: "wait", name: "release-x", at: madeAt, madeAt, closes, checks: [] } });

  it("finds the release that names the story with a fault check line, which GitHub does not close", () => {
    const named: ClosingRelease = { sha: "4".repeat(40), rec: { state: "made", name: "release-x", at: "2026-01-08T00:00:00.000Z", madeAt: "2026-01-08T00:00:00.000Z", closes: [], checks: [7] } };
    expect(releaseFor(7, "2026-01-01T00:00:00.000Z", [named])?.sha).toBe("4".repeat(40));
    expect(releaseFor(8, "2026-01-01T00:00:00.000Z", [named])).toBeUndefined();
  });

  it("takes the newest release that closes the story, and ignores one made before the story", () => {
    const list = [rel("1".repeat(40), "2026-01-05T00:00:00.000Z", [3]), rel("2".repeat(40), "2026-01-08T00:00:00.000Z", [3, 4]), rel("3".repeat(40), "2026-01-09T00:00:00.000Z", [4])];
    expect(releaseFor(3, "2026-01-01T00:00:00.000Z", list)?.sha).toBe("2".repeat(40));
    expect(releaseFor(3, "2026-01-06T00:00:00.000Z", list)?.sha).toBe("2".repeat(40));
    expect(releaseFor(3, "2026-01-08T00:00:00.000Z", list)).toBeUndefined();
    expect(releaseFor(7, "2026-01-01T00:00:00.000Z", list)).toBeUndefined();
  });
});

describe("closedIssues", () => {
  it("reads whole Closes lines: case and spaces do not matter, no duplicates, ascending", () => {
    expect(closedIssues("Closes #9\n  closes   #3  \nCLOSES #9\r\nsee Closes #4 above\nCloses #5, #6\nCloses #x")).toEqual([3, 9]);
  });

  it("keeps every issue of a body (up to 10,000), and reads a large body in linear time", () => {
    const many = Array.from({ length: 150 }, (_, n) => `Closes #${n + 1}`).join("\n");
    expect(closedIssues(many)).toHaveLength(150);
    const big = `${" ".repeat(1_000_000)}\nCloses #1`;
    const t = Date.now();
    expect(closedIssues(big)).toEqual([1]);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("parseHealth", () => {
  it("is undefined for any body that is not a health result (that is an alert)", () => {
    expect(parseHealth({ title: "x" })).toBeUndefined();
    expect(parseHealth({ kind: "error", title: "x" })).toBeUndefined();
    expect(parseHealth([])).toBeUndefined();
  });

  it("reads ok and a short name, and refuses anything else", () => {
    expect(parseHealth({ kind: "health", ok: false, name: "db" })).toEqual({ ok: false, name: "db" });
    expect(parseHealth({ kind: "health", ok: true })).toEqual({ ok: true });
    expect(() => parseHealth({ kind: "health", ok: "no" })).toThrow(AlertInputError);
    expect(() => parseHealth({ kind: "health", ok: true, name: "n".repeat(201) })).toThrow(AlertInputError);
  });
});

describe("fingerprint and the comments", () => {
  it("changes with each input", () => {
    const f = { count: 2, lastSeen: MADE };
    const c = { sha: SHA, madeAt: MADE, state: "gone" as const };
    const base = fingerprint(f, undefined, c);
    expect(new Set([
      base, fingerprint({ ...f, count: 3 }, undefined, c), fingerprint({ ...f, lastSeen: UNTIL }, undefined, c),
      fingerprint(f, { at: UNTIL, count: 1 }, c), fingerprint(f, { at: UNTIL, count: 2 }, c),
      fingerprint(f, undefined, { ...c, sha: "c".repeat(40) }), fingerprint(f, undefined, { ...c, madeAt: UNTIL }), fingerprint(f, undefined, { ...c, state: "back" }),
    ]).size).toBe(8);
  });

  it("names the tag and the window in the gone comment, with a marker per release and kind", () => {
    const t = goneComment("acme/shop", ID, check());
    expect(t).toContain("release-2026-01-10");
    expect(t).toContain("24 hours, from 2026-01-10T00:00:00.000Z to 2026-01-11T00:00:00.000Z");
    expect(t.trimEnd().endsWith(checkMarker("acme/shop", ID, SHA, "gone"))).toBe(true);
    expect(checkMarker("acme/shop", ID, SHA, "gone")).not.toBe(checkMarker("acme/shop", ID, SHA, "back"));
    expect(checkMarker("acme/shop", ID, SHA, "gone")).not.toBe(checkMarker("acme/shop", ID, "c".repeat(40), "gone"));
    expect(goneComment("acme/shop", ID, check({ hours: 1 }))).toContain("1 hour,");
  });

  it("says in the back comment that the fault came back, and names no alert text", () => {
    const t = backComment("acme/shop", ID, check({ state: "back", by: "health" }));
    expect(t).toContain("health check");
    expect(t).toContain("release-2026-01-10");
    expect(backComment("acme/shop", ID, check({ state: "back", by: "alert" }))).toContain("reported the fault again");
  });
});
