import { describe, expect, it } from "vitest";
import { aboutTime, laterDue, LATER_FOR_MS, looksLikeLoad, retryFailed, scheduleLater, type TryOutcome } from "../src/self-update-later.js";
import { loadUpdateState, saveUpdateState, type UpdateState } from "../src/self-update-state.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const A = "a".repeat(40);
const B = "b".repeat(40);
const H = 3_600_000;
const t0 = Date.parse("2026-01-01T00:00:00Z");
const tests = (...names: string[]): TryOutcome => ({ stage: "test", tests: names });

describe("looksLikeLoad", () => {
  it("is false when every try failed the same tests, in any order, or with no names", () => {
    expect(looksLikeLoad([tests("x", "y"), tests("y", "x"), tests("x", "y")])).toBe(false);
    expect(looksLikeLoad([{ stage: "test" }, { stage: "test" }, { stage: "test" }])).toBe(false);
  });
  it("is true when the failing tests differ, or when a try ran out of time", () => {
    expect(looksLikeLoad([tests("x"), tests("y"), tests("x")])).toBe(true);
    expect(looksLikeLoad([tests("x"), { stage: "test", timedOut: true }, tests("x")])).toBe(true);
  });
  it("is false when the same tests failed in every try, even when one of them also timed out", () => {
    expect(looksLikeLoad([tests("x"), tests("x"), { stage: "test", tests: ["x"], timedOut: true }])).toBe(false);
    expect(looksLikeLoad([tests("x"), { stage: "test", timedOut: true }, tests("x")])).toBe(true);
  });
  it("is false for a build failure, also with a timeout", () => {
    expect(looksLikeLoad([{ stage: "build" }, { stage: "build" }, { stage: "build" }])).toBe(false);
    expect(looksLikeLoad([{ stage: "build" }, { stage: "build" }, { stage: "test", timedOut: true }])).toBe(false);
  });
  it("is false for install or set-up failures without a timeout, true when mixed with the tests", () => {
    expect(looksLikeLoad([{ stage: "install" }, { stage: "install" }, { stage: "install" }])).toBe(false);
    expect(looksLikeLoad([{ stage: "setup" }, { stage: "install" }, { stage: "install" }])).toBe(false);
    expect(looksLikeLoad([{ stage: "install" }, tests("x"), tests("x")])).toBe(true);
    expect(looksLikeLoad([])).toBe(false);
  });
});

describe("scheduleLater", () => {
  it("waits 1, 3, 6 hours, then a day", () => {
    const waits = [0, 1, 2, 3].map((rounds) => {
      const l = scheduleLater({ commit: A, since: new Date(t0).toISOString(), rounds }, A, true, t0 + rounds * H);
      return Date.parse(l!.nextAt!) - (t0 + rounds * H);
    });
    expect(waits).toEqual([1 * H, 3 * H, 6 * H, 24 * H]);
    // round 4 and later: a day again (until the limit)
    expect(Date.parse(scheduleLater({ commit: A, since: new Date(t0).toISOString(), rounds: 4 }, A, true, t0 + 20 * H)!.nextAt!)).toBe(t0 + 44 * H);
  });
  it("starts again for another commit, and gives nothing for a failure that is not load-like", () => {
    const first = scheduleLater(undefined, A, true, t0)!;
    expect(first).toEqual({ commit: A, since: new Date(t0).toISOString(), rounds: 0, nextAt: new Date(t0 + H).toISOString() });
    const other = scheduleLater({ commit: A, since: new Date(t0).toISOString(), rounds: 3 }, B, true, t0 + 10 * H)!;
    expect(other).toMatchObject({ commit: B, rounds: 0, since: new Date(t0 + 10 * H).toISOString() });
    expect(scheduleLater(first, A, false, t0)).toBeUndefined();
  });
  it("schedules nothing past since + 72 hours, and keeps what is exactly at the limit", () => {
    const prev = { commit: A, since: new Date(t0).toISOString(), rounds: 3 };
    expect(scheduleLater(prev, A, true, t0 + LATER_FOR_MS - 24 * H)).toBeDefined();
    expect(scheduleLater(prev, A, true, t0 + LATER_FOR_MS - 24 * H + 1)).toBeUndefined();
  });
});

describe("laterDue", () => {
  const later = { commit: A, since: new Date(t0).toISOString(), rounds: 1, nextAt: new Date(t0 + H).toISOString() };
  it("tells never, wait and due", () => {
    expect(laterDue(undefined, A, t0)).toBe("never");
    expect(laterDue(later, B, t0)).toBe("never");
    expect(laterDue({ ...later, nextAt: undefined }, A, t0 + H)).toBe("never");
    expect(laterDue(later, A, t0 + H - 1)).toBe("wait");
    expect(laterDue(later, A, t0 + H)).toBe("due");
    expect(laterDue({ ...later, nextAt: "soon" }, A, t0 + H)).toBe("due");
  });
  it("is never once the schedule is expired", () => {
    expect(laterDue(later, A, t0 + LATER_FOR_MS)).toBe("due");
    expect(laterDue(later, A, t0 + LATER_FOR_MS + 1)).toBe("never");
  });
});

describe("retryFailed", () => {
  const failed = (stage: "test" | "start" | "apply") => ({ commit: A, stage, at: "x" });
  it("clears failed, tested and retry of that commit, and keeps later", () => {
    const later = { commit: A, since: "x", rounds: 1 };
    const s: UpdateState = { failed: failed("test"), tested: { commit: A, at: "x" }, retry: { commit: A, tries: 1, at: "x" }, later };
    expect(retryFailed(s)).toBe(A);
    expect(s).toMatchObject({ failed: undefined, tested: undefined, retry: undefined, later });
    expect(s.needsSupervisor).toBeUndefined();
    const other: UpdateState = { failed: failed("test"), tested: { commit: B, at: "x" }, retry: { commit: B, tries: 1, at: "x" } };
    retryFailed(other);
    expect(other.tested?.commit).toBe(B);
    expect(other.retry?.commit).toBe(B);
  });
  it("sets needsSupervisor for a start or apply failure, and does nothing without a failure", () => {
    const s: UpdateState = { failed: failed("start") };
    retryFailed(s);
    expect(s.needsSupervisor).toBe(A);
    const a: UpdateState = { failed: failed("apply") };
    retryFailed(a);
    expect(a.needsSupervisor).toBe(A);
    expect(retryFailed({})).toBeUndefined();
  });
});

describe("aboutTime", () => {
  it("speaks in minutes below an hour and in hours above", () => {
    expect(aboutTime(45 * 60_000)).toBe("about 45 minutes");
    expect(aboutTime(60 * 60_000)).toBe("about 1 hour");
    expect(aboutTime(3 * H)).toBe("about 3 hours");
    expect(aboutTime(24 * H)).toBe("about 24 hours");
    expect(aboutTime(0)).toBe("about 1 minute");
  });
});

describe("the record with the schedule", () => {
  it("loads new fields, and a record without them", () => {
    const file = join(mkdtempSync(join(tmpdir(), "scf-later-")), "self-update.json");
    const state: UpdateState = {
      failed: { commit: A, stage: "test", at: "x", tries: 3, load: true },
      retry: { commit: B, tries: 1, at: "x", stage: "test", history: [{ stage: "test", tests: ["x"], timedOut: true }] },
      later: { commit: A, since: "x", rounds: 0, nextAt: "y" },
    };
    saveUpdateState(state, file);
    expect(loadUpdateState(file)).toEqual({ state, broken: false });
    writeFileSync(file, JSON.stringify({ failed: { commit: A, stage: "test", at: "x" } }));
    expect(loadUpdateState(file).broken).toBe(false);
  });
});
